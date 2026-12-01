import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { STUDIO_KEY_PROVIDERS, STUDIO_ROUTES } from "../../../packages/core/src/provider-endpoints.ts";
import { PROVIDER_RECORDS } from "../../../packages/core/src/provider-records.ts";
import type { StudioDecisionAnchor } from "../../../packages/pipeline/src/hosted/studio/route-hold.ts";
import { StudioAdmissionHeld } from "../../../packages/pipeline/src/hosted/studio/admission.ts";
import fetchPolicies from "../server/media-fetch-policies.json";
import { studioFetchPolicy } from "../server/fetch-policy.ts";
import { PROVIDER_STANDING, studioResultPolicy, studioRouteHold, studioRouteHoldOf } from "../server/route-holds.ts";
import { studioMediaRuntimeOf } from "../server/runtime.ts";

/** The lookup a fixture with a result-host row for every route would give. */
const everyRowPresent = () => ({ name: "studio.fal", types: ["image/png"] });
const noRow = () => null;

function stated(anchor: StudioDecisionAnchor): boolean {
  const path = new URL(`../../../${anchor.document}`, import.meta.url);
  if (!existsSync(path)) return false;
  const [start, end = start] = anchor.lines.split("-").map(Number) as [number, number?];
  return readFileSync(path, "utf8").split("\n").slice(start - 1, end).join("\n").includes(anchor.quote);
}

describe("route holds", () => {
  test("3D delivery is held on both 3D routes", () => {
    for (const route of STUDIO_ROUTES.filter((item) => item.operationClass === "model-3d")) {
      expect(studioRouteHold({ provider: route.provider, operationClass: "model-3d" }, route.endpointId, everyRowPresent)?.kind).toBe("mesh_delivery");
    }
  });

  test("Oxen is deferred by the owner, and a result-host row for Oxen does not lift it", () => {
    const oxen = { provider: "oxen", operationClass: "shot-video", model: "any" } as const;
    expect(studioRouteHold(oxen, "oxen.video", noRow)).toMatchObject({ kind: "deferred", reason: "deferred by the owner" });
    const withRow = studioRouteHold(oxen, "oxen.video", everyRowPresent);
    expect(withRow?.kind).toBe("deferred");
    expect(studioResultPolicy(oxen, "oxen.video", everyRowPresent)).toBeNull();
    expect(studioRouteHoldOf("oxen", "shot-video", everyRowPresent)?.kind).toBe("deferred");
  });

  test("negative control: the same row lifts the hold on a route that is not deferred", () => {
    const kie = { provider: "kie", operationClass: "shot-video", model: "any" } as const;
    expect(studioRouteHold(kie, "kie.video", noRow)?.kind).toBe("result_route_unverified");
    expect(studioRouteHold(kie, "kie.video", everyRowPresent)).toBeNull();
    expect(studioResultPolicy(kie, "kie.video", everyRowPresent)).toEqual({ name: "studio.fal", types: ["image/png"] });
  });

  test("direct audio and language routes have no result route to verify", () => {
    expect(studioRouteHoldOf("elevenLabs", "final-voice", noRow)).toBeNull();
    expect(studioRouteHoldOf("elevenLabs", "sound-effect", noRow)).toBeNull();
    expect(studioRouteHoldOf("openai", "model-review", noRow)).toBeNull();
    expect(studioRouteHoldOf("gemini", "agent-authoring", noRow)).toBeNull();
    expect(studioRouteHoldOf("luma", "shot-video", noRow)).toBeNull();
  });

  test("over the real table: one deferred, two 3D, eighteen unverified, twelve running", () => {
    const counts: Record<string, number> = {};
    for (const route of STUDIO_ROUTES) {
      const kind = studioRouteHold({ provider: route.provider, operationClass: route.operationClass }, route.endpointId, studioFetchPolicy)?.kind ?? "runs";
      counts[kind] = (counts[kind] ?? 0) + 1;
    }
    expect(counts).toEqual({ mesh_delivery: 2, deferred: 1, result_route_unverified: 18, runs: 12 });
    expect(studioRouteHoldOf("fal", "still-edit")).toBeNull();
  });

  test("a refused Oxen admission says it is deferred, even with an Oxen host row in the table", async () => {
    const row = { endpointId: "oxen.video", operationClass: "shot-video", policy: "studio.fal", types: ["image/png"] };
    fetchPolicies.routes.push(row);
    try {
      expect(studioFetchPolicy({ provider: "oxen", model: "m", operationClass: "shot-video" }, "oxen.video")).not.toBeNull();
      const runtime = studioMediaRuntimeOf(
        { providerIo: {}, media: {}, vaultMaster: new Uint8Array(32), vendorFetch: async () => { throw new Error("no network"); }, clock: { now: () => 0 } } as never,
        { db: {}, clock: () => 0, maxClockSkewMs: 0 } as never,
        { accountId: "a", productionId: "p" }, "action", "owner",
      );
      const refused = await runtime.transport.prepare({ provider: "oxen", model: "m", operationClass: "shot-video" } as never, undefined).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(StudioAdmissionHeld);
      expect((refused as StudioAdmissionHeld).reason).toBe("route_unavailable");
      expect((refused as StudioAdmissionHeld).detail).toBe("This provider route is deferred by the owner. Nothing was sent or reserved.");
      expect(refused).toMatchObject({ routeHoldKind: "deferred" });
      const unverified = await runtime.transport.prepare({ provider: "kie", model: "m", operationClass: "shot-video" } as never, undefined).catch((error: unknown) => error);
      expect(unverified).toBeInstanceOf(StudioAdmissionHeld);
      expect(unverified).toMatchObject({
        reason: "route_unavailable", routeHoldKind: "result_route_unverified",
        detail: "The provider's result route is not yet verified. Nothing was sent or reserved.",
      });
    } finally {
      fetchPolicies.routes.splice(fetchPolicies.routes.indexOf(row), 1);
    }
  });
});

describe("provider standing", () => {
  test("covers exactly the providers the catalog lists and the studio does not route", () => {
    const unrouted = Object.keys(PROVIDER_RECORDS).filter((id) => !STUDIO_KEY_PROVIDERS.includes(id)).sort();
    expect(Object.keys(PROVIDER_STANDING).sort()).toEqual(unrouted);
    expect(unrouted).toHaveLength(10);
    expect(PROVIDER_STANDING.twelveLabs?.standing).toBe("blocked");
    expect(Object.entries(PROVIDER_STANDING).filter(([, note]) => note.standing === "listed_only")).toHaveLength(9);
  });

  test("every anchor cites lines that state its quote", () => {
    const anchors = Object.values(PROVIDER_STANDING).flatMap((note) => note.anchors);
    expect(anchors.length).toBeGreaterThanOrEqual(10);
    for (const anchor of anchors) if (!stated(anchor)) throw new Error(`${anchor.document}:${anchor.lines} does not say "${anchor.quote}"`);
  });

  test("negative control: lines that do not state the quote are refused", () => {
    expect(stated({ document: "docs/decisions/0019-provider-categories-and-launch-routes.md", lines: "27", quote: "TwelveLabs is not routed" })).toBe(true);
    expect(stated({ document: "docs/decisions/0019-provider-categories-and-launch-routes.md", lines: "1-5", quote: "TwelveLabs is not routed" })).toBe(false);
    expect(stated({ document: "docs/decisions/9999-missing.md", lines: "1", quote: "x" })).toBe(false);
  });

  test("every listed provider's reason is a plain sentence with no dash used as punctuation", () => {
    for (const note of Object.values(PROVIDER_STANDING)) {
      expect(note.reason).not.toMatch(/[\u2013\u2014]| - /);
      expect(note.reason.endsWith(".")).toBe(true);
    }
  });
});
