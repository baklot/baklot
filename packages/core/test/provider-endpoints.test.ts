import { describe, expect, test } from "bun:test";
import { OPERATION_CLASSES, OPERATION_CLASS_IDS } from "../src/operation-classes.ts";
import { PAID_ENDPOINTS } from "../src/spend-authority.ts";
import { STUDIO_KEY_PROVIDERS, STUDIO_QUOTE_READS, STUDIO_ROUTES, studioRouteFor, type StudioRoute } from "../src/provider-endpoints.ts";

/** Phase E P0a: the studio route table, checked against PAID_ENDPOINTS and the operation class mirror. */

const PAID_IDS = new Set(PAID_ENDPOINTS.map((endpoint) => endpoint.id));

/** The one wire each change-interpretation provider uses (decision L76): OpenAI Responses and Gemini generateContent. */
const INTERPRETATION_WIRE: Readonly<Record<string, string>> = { openai: "openai.responses", gemini: "gemini.generate-content" };

function endpointProblems(routes: readonly StudioRoute[]): string[] {
  const problems: string[] = [];
  for (const row of routes) {
    const ids = row.pollEndpointId === null ? [row.endpointId] : [row.endpointId, row.pollEndpointId];
    for (const id of ids) if (!PAID_IDS.has(id)) problems.push(`${row.provider} ${row.operationClass}: ${id} is not a PAID_ENDPOINTS id`);
    const launch = OPERATION_CLASSES[row.operationClass].launchProviders;
    if (!launch.includes(row.provider)) problems.push(`${row.provider} is not a launch provider of ${row.operationClass}`);
  }
  return problems;
}

function quoteProblems(routes: readonly StudioRoute[]): string[] {
  const problems: string[] = [];
  for (const row of routes) {
    if (row.quote === "provider_quote" && !Object.hasOwn(STUDIO_QUOTE_READS, row.provider)) problems.push(`${row.provider}: no quote read`);
    if (row.quote === "attested" && row.provider !== "oxen") problems.push(`${row.provider}: attested quotes are restricted to oxen`);
  }
  return problems;
}

/** A change-interpretation route must name its provider's Responses or generateContent endpoint, with no poll endpoint. */
function wireProblems(routes: readonly StudioRoute[]): string[] {
  const problems: string[] = [];
  for (const row of routes.filter((item) => item.operationClass === "change-interpretation")) {
    const expected = INTERPRETATION_WIRE[row.provider];
    if (expected === undefined) problems.push(`${row.provider} has no interpretation wire`);
    else if (row.endpointId !== expected) problems.push(`${row.provider} change-interpretation: ${row.endpointId} is not ${expected}`);
    if (row.pollEndpointId !== null) problems.push(`${row.provider} change-interpretation: a poll endpoint is named`);
  }
  return problems;
}

describe("studio route table", () => {
  test("every route row's endpoint and poll endpoint is a PAID_ENDPOINTS id, and its provider is a launch provider of its class", () => {
    expect(endpointProblems(STUDIO_ROUTES)).toEqual([]);
  });

  test("every launch provider of every class has a row", () => {
    const missing: string[] = [];
    for (const operationClass of OPERATION_CLASS_IDS) {
      for (const provider of OPERATION_CLASSES[operationClass].launchProviders) {
        if (studioRouteFor(provider, operationClass) === null) missing.push(`${provider} ${operationClass}`);
      }
    }
    expect(missing).toEqual([]);
  });

  test("a route is synchronous exactly when it has no poll endpoint", () => {
    for (const row of STUDIO_ROUTES) {
      expect(row.mode === "synchronous").toBe(row.pollEndpointId === null);
    }
    expect(studioRouteFor("fal", "shot-still")).toMatchObject({ endpointId: "fal.flux", pollEndpointId: null, mode: "synchronous" });
    expect(studioRouteFor("atlasCloud", "shot-still")).toMatchObject({ endpointId: "atlas.image", pollEndpointId: "atlas.image", mode: "asynchronous" });
  });

  test("the Oxen shot-video route submits to oxen.video and polls oxen.video.poll", () => {
    expect(studioRouteFor("oxen", "shot-video")).toEqual({
      provider: "oxen",
      operationClass: "shot-video",
      endpointId: "oxen.video",
      pollEndpointId: "oxen.video.poll",
      mode: "asynchronous",
      transport: "video",
      quote: "attested",
      settles: "owner-write-off",
    });
  });

  test("Sand video submits and polls separate endpoints and holds settlement for owner write-off", () => {
    expect(studioRouteFor("sand", "shot-video")).toEqual({
      provider: "sand", operationClass: "shot-video", endpointId: "sand.video", pollEndpointId: "sand.video.poll",
      mode: "asynchronous", transport: "video", quote: "provider_facts", settles: "owner-write-off",
    });
  });

  test("studioRouteFor returns null for a provider or class with no route", () => {
    expect(studioRouteFor("kie", "shot-still")).toBeNull();
    expect(studioRouteFor("kie", "poc-study")).toBeNull();
  });

  test("routes expose the configured key providers and the sourced edit and 3D launch routes", () => {
    expect(STUDIO_KEY_PROVIDERS).toEqual(["atlasCloud", "elevenLabs", "fal", "gemini", "kie", "openai", "oxen", "sand"]);
    expect([
      studioRouteFor("fal", "still-edit"),
      studioRouteFor("atlasCloud", "still-edit"),
      studioRouteFor("kie", "shot-edit"),
      studioRouteFor("atlasCloud", "shot-edit"),
      studioRouteFor("fal", "model-3d"),
      studioRouteFor("atlasCloud", "model-3d"),
    ]).toEqual([
      { provider: "fal", operationClass: "still-edit", endpointId: "fal.queue", pollEndpointId: "fal.queue", mode: "asynchronous", transport: "edit", quote: "provider_facts", settles: "fal-billing-event-v1" },
      { provider: "atlasCloud", operationClass: "still-edit", endpointId: "atlas.image", pollEndpointId: "atlas.image", mode: "asynchronous", transport: "edit", quote: "provider_quote", settles: "atlas-prediction-price-v1" },
      { provider: "kie", operationClass: "shot-edit", endpointId: "kie.video", pollEndpointId: "kie.video", mode: "asynchronous", transport: "edit", quote: "provider_facts", settles: "kie-credits-v1" },
      { provider: "atlasCloud", operationClass: "shot-edit", endpointId: "atlas.video", pollEndpointId: "atlas.video", mode: "asynchronous", transport: "edit", quote: "provider_quote", settles: "atlas-prediction-price-v1" },
      { provider: "fal", operationClass: "model-3d", endpointId: "fal.queue", pollEndpointId: "fal.queue", mode: "asynchronous", transport: "mesh", quote: "provider_facts", settles: "fal-billing-event-v1" },
      { provider: "atlasCloud", operationClass: "model-3d", endpointId: "atlas.3d", pollEndpointId: "atlas.3d", mode: "asynchronous", transport: "mesh", quote: "provider_quote", settles: "atlas-prediction-price-v1" },
    ]);
  });

  test("provider quotes have a quote read and only oxen uses attested quotes", () => {
    expect(quoteProblems(STUDIO_ROUTES)).toEqual([]);
    const row = STUDIO_ROUTES.find((candidate) => candidate.provider === "fal");
    if (row === undefined) throw new Error("missing fal route");
    expect(quoteProblems([{ ...row, quote: "provider_quote" }])).toEqual(["fal: no quote read"]);
    expect(quoteProblems([{ ...row, quote: "attested" }])).toEqual(["fal: attested quotes are restricted to oxen"]);
  });

  test("the Atlas quote read is one POST to the calculate URL and no other provider has a quote read", () => {
    expect(STUDIO_QUOTE_READS).toEqual({ atlasCloud: { method: "POST", endpointId: "atlas.image", url: "https://api.atlascloud.ai/api/v1/model/calculate" } });
  });

  test("negative control: a route row naming kie.videos, which is not a PAID_ENDPOINTS id, fails the endpoint check", () => {
    const mutated: StudioRoute[] = [{ provider: "kie", operationClass: "shot-video", endpointId: "kie.videos", pollEndpointId: "kie.videos", mode: "asynchronous", transport: "video", quote: "provider_facts", settles: "kie-credits-v1" }];
    expect(endpointProblems(mutated)).toEqual([
      "kie shot-video: kie.videos is not a PAID_ENDPOINTS id",
      "kie shot-video: kie.videos is not a PAID_ENDPOINTS id",
    ]);
  });
});

describe("change-interpretation routes (decision L76)", () => {
  test("openai routes to openai.responses and gemini to gemini.generate-content, both synchronous, both PAID_ENDPOINTS ids", () => {
    expect(studioRouteFor("openai", "change-interpretation")).toEqual({
      provider: "openai",
      operationClass: "change-interpretation",
      endpointId: "openai.responses",
      pollEndpointId: null,
      mode: "synchronous",
      transport: "model",
      quote: "provider_facts",
      settles: "usage-receipt",
    });
    expect(studioRouteFor("gemini", "change-interpretation")).toEqual({
      provider: "gemini",
      operationClass: "change-interpretation",
      endpointId: "gemini.generate-content",
      pollEndpointId: null,
      mode: "synchronous",
      transport: "model",
      quote: "provider_facts",
      settles: "usage-receipt",
    });
    expect(PAID_IDS.has("openai.responses")).toBe(true);
    expect(PAID_IDS.has("gemini.generate-content")).toBe(true);
    expect(endpointProblems(STUDIO_ROUTES)).toEqual([]);
  });

  test("every change-interpretation route names its provider's wire", () => {
    expect(wireProblems(STUDIO_ROUTES)).toEqual([]);
  });

  test("negative control: a change-interpretation route naming openai.chat, a paid endpoint that is not the Responses wire, fails the wire check", () => {
    const mutated: StudioRoute[] = [{ provider: "openai", operationClass: "change-interpretation", endpointId: "openai.chat", pollEndpointId: null, mode: "synchronous", transport: "model", quote: "provider_facts", settles: "usage-receipt" }];
    expect(PAID_IDS.has("openai.chat")).toBe(true);
    expect(wireProblems(mutated)).toEqual(["openai change-interpretation: openai.chat is not openai.responses"]);
  });
});
