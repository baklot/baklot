import { describe, expect, test } from "bun:test";
import { StateConflict } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { StudioWorkStopped } from "../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import { PRODUCTION_PAUSED_MESSAGE, workStoppedAnswer } from "../server/http.ts";

const EPOCH = "0f8c6a52-6f3e-4d55-9c1b-3e7a2b4c5d6e";

describe("the answer a studio route gives when the work fence stops it", () => {
  test("a paused production's workflow is refused with the way to its Resume view, from the route's own production id", () => {
    const paused = new StudioWorkStopped({ state: "paused", epoch: EPOCH });
    const link = { links: [{ text: "Review waiting work", path: "/studio/prod_1/resume" }] };
    expect(workStoppedAnswer(paused, "/api/studio/productions/prod_1/stages/brief/calls", { id: "prod_1", stageId: "brief" }))
      .toEqual({ status: 409, body: { error: "production_paused", message: PRODUCTION_PAUSED_MESSAGE, ...link } });
    expect(workStoppedAnswer(paused, "/api/studio/agents/prod_1/work", { productionId: "prod_1" }))
      .toEqual({ status: 409, body: { error: "production_paused", message: PRODUCTION_PAUSED_MESSAGE, ...link } });
  });

  test("an id that fails the production pattern, or a route with none, gets no link", () => {
    const paused = new StudioWorkStopped({ state: "paused", epoch: EPOCH });
    for (const params of [{ id: "../account" }, { id: "a".repeat(101) }, { stageId: "brief" }, { productionId: "prod/1" }]) {
      expect(workStoppedAnswer(paused, "/api/studio/whatever", params)).toEqual({ status: 409, body: { error: "production_paused", message: PRODUCTION_PAUSED_MESSAGE } });
    }
  });

  test("an archived production is not found, and a hold that came and went asks for a reload", () => {
    expect(workStoppedAnswer(new StudioWorkStopped({ state: "archived", epoch: EPOCH }), "/api/studio/productions/prod_1/notes", { id: "prod_1" }))
      .toEqual({ status: 404, body: { error: "not_found" } });
    expect(workStoppedAnswer(new StudioWorkStopped({ state: "active", epoch: EPOCH }), "/api/studio/productions/prod_1/notes", { id: "prod_1" }))
      .toEqual({ status: 409, body: { error: "production_changed", message: "This production changed while the request was made. Reload and try again." } });
  });

  test("the agent endpoints and every other error keep their own handling", () => {
    const paused = new StudioWorkStopped({ state: "paused", epoch: EPOCH });
    expect(workStoppedAnswer(paused, "/mcp", {})).toBeNull();
    expect(workStoppedAnswer(paused, "/oauth/token", {})).toBeNull();
    expect(workStoppedAnswer(new StateConflict("production revision conflict"), "/api/studio/productions/prod_1/notes", { id: "prod_1" })).toBeNull();
    expect(workStoppedAnswer(new Error("production_paused"), "/api/studio/productions/prod_1/notes", { id: "prod_1" })).toBeNull();
  });
});
