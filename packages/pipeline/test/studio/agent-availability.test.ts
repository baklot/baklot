import { describe, expect, test } from "bun:test";
import taskFixture from "../../../../contracts/studio/agent-task/valid-pages.json";
import { studioAgentTaskSchema } from "../../../core/src/studio/agent-task.ts";
import { agentWorkAvailability } from "../../src/hosted/studio/agent-availability.ts";
import type { StudioAgentReadinessPort } from "../../src/hosted/studio/agent-ports.ts";
import { setAgentExecutor } from "../../src/hosted/studio/agent-executor.ts";
import { ADDRESS, OWNER, runtimeOver, startedProduction } from "./fixtures/change-harness.ts";
import { withAgentReadiness } from "./fixtures/readiness-port.ts";

const task = studioAgentTaskSchema.parse(taskFixture);
const taskFor = (stage: string) => stage === "pages" ? task : null;

describe("agent work availability", () => {
  test("missing and disabled tasks are not built; only a current work grant counts", async () => {
    const db = await startedProduction(); const rt = runtimeOver(db, null);
    expect((await agentWorkAvailability(rt, ADDRESS, "audience", "make", { taskFor })).state).toBe("not_built");
    expect((await agentWorkAvailability(rt, ADDRESS, "pages", "make", { taskFor: () => ({ ...task, make: { ...task.make!, enabled: false } }) })).state).toBe("not_built");
    const missing = await agentWorkAvailability(rt, ADDRESS, "pages", "make", { taskFor });
    expect(missing.state).toBe("needs_executor"); expect(missing.line).toContain("Connect an assistant");
    await db.transaction(async (tx) => {
      tx.set(`studioAccountAgentGrants/${ADDRESS.accountId}`, { format: "studio-agent-grant-index-v1", grantIds: ["grant1"] });
      tx.set("studioAgentGrants/grant1", { format: "studio-agent-grant-v1", grantId: "grant1", accountId: ADDRESS.accountId, clientName: "Editor", scope: "studio:assess", revokedAt: null });
    });
    expect((await agentWorkAvailability(rt, ADDRESS, "pages", "make", { taskFor })).state).toBe("needs_executor");
    await db.transaction(async (tx) => { tx.set("studioAgentGrants/grant1", { format: "studio-agent-grant-v1", grantId: "grant1", accountId: ADDRESS.accountId, clientName: "Editor", scope: "studio:work", revokedAt: null }); });
    expect(await agentWorkAvailability(rt, ADDRESS, "pages", "make", { taskFor })).toEqual({ state: "ready", line: "Waiting for Editor to make it.", links: [], reason: null });
  });
  test("studio readiness reports the provider's exact hold without selecting a model", async () => {
    const db = await startedProduction(); const rt = runtimeOver(db, null);
    await setAgentExecutor(rt, ADDRESS, { person: OWNER, executor: "studio", expectedRevision: 0 });
    let observed = "";
    const cap: StudioAgentReadinessPort = async (_rt, _address, input) => { observed = input.operationClass; return { state: "held", reason: "spend_refused", cause: "cap_unset" }; };
    const held = await agentWorkAvailability(withAgentReadiness(rt, cap), ADDRESS, "pages", "make", { taskFor });
    expect(observed).toBe("agent-authoring"); expect(held.reason).toBe("spend_refused"); expect(held.line).toContain("Set the making cap");
    const noKey: StudioAgentReadinessPort = async () => ({ state: "held", reason: "credential_unavailable", cause: "key_missing" });
    expect((await agentWorkAvailability(withAgentReadiness(rt, noKey), ADDRESS, "pages", "make", { taskFor })).reason).toBe("credential_unavailable");
    const noModel: StudioAgentReadinessPort = async () => ({ state: "held", reason: "route_unavailable", cause: "model_unavailable" });
    const videoTask = { ...task, reads: [{ ...task.reads[0]!, medium: "video" as const }] };
    expect((await agentWorkAvailability(withAgentReadiness(rt, noModel), ADDRESS, "pages", "read", { taskFor: () => videoTask })).line).toBe("No model your saved keys reach can watch video.");
  });
});
