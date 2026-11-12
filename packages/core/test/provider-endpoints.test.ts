import { describe, expect, test } from "bun:test";
import { OPERATION_CLASSES, type OperationClass } from "../src/operation-classes.ts";
import { PAID_ENDPOINTS } from "../src/spend-authority.ts";
import { STUDIO_QUOTE_READS, STUDIO_ROUTES, studioRouteFor, type StudioRoute } from "../src/provider-endpoints.ts";

/** Phase E P0a: the studio route table, checked against PAID_ENDPOINTS and the operation class mirror. */

const PAID_IDS = new Set(PAID_ENDPOINTS.map((endpoint) => endpoint.id));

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

describe("studio route table", () => {
  test("every route row's endpoint and poll endpoint is a PAID_ENDPOINTS id, and its provider is a launch provider of its class", () => {
    expect(endpointProblems(STUDIO_ROUTES)).toEqual([]);
  });

  test("every launch provider of a routed class has a row", () => {
    const routedClasses = new Set<OperationClass>(STUDIO_ROUTES.map((row) => row.operationClass));
    const missing: string[] = [];
    for (const operationClass of routedClasses) {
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
    });
  });

  test("studioRouteFor returns null for a provider or class with no route", () => {
    expect(studioRouteFor("kie", "shot-still")).toBeNull();
    expect(studioRouteFor("kie", "poc-study")).toBeNull();
  });

  test("the Atlas quote read is one POST to the calculate URL and no other provider has a quote read", () => {
    expect(STUDIO_QUOTE_READS).toEqual({ atlasCloud: { method: "POST", endpointId: "atlas.image", url: "https://api.atlascloud.ai/api/v1/model/calculate" } });
  });

  test("negative control: a route row naming kie.videos, which is not a PAID_ENDPOINTS id, fails the endpoint check", () => {
    const mutated: StudioRoute[] = [{ provider: "kie", operationClass: "shot-video", endpointId: "kie.videos", pollEndpointId: "kie.videos", mode: "asynchronous" }];
    expect(endpointProblems(mutated)).toEqual([
      "kie shot-video: kie.videos is not a PAID_ENDPOINTS id",
      "kie shot-video: kie.videos is not a PAID_ENDPOINTS id",
    ]);
  });
});
