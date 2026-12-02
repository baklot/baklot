import { describe, expect, test } from "bun:test";
import workFixture from "../../../../contracts/studio/agent-work/valid-queued.json";
import { studioAgentWorkRecordSchema } from "../../../core/src/studio/agent-work.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { assembleAgentContext } from "../../src/hosted/studio/agent-context.ts";
import { agentWorkIndexPath, agentWorkPath, emptyAgentWorkIndex } from "../../src/hosted/studio/agent-records.ts";
import { prepareAgentInputEnvironment } from "../../src/hosted/studio/agent-work.ts";
import { writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { ensureStudioTitle } from "../../src/hosted/studio/commission.ts";
import { readStudioStageCallView, readStudioStageView } from "../../src/hosted/studio/stage-view.ts";
import { runtimeOver } from "./fixtures/change-harness.ts";
import { clock } from "./fixtures/produce-flow.ts";
import { f3Documents, seedF3 } from "./fixtures/produce-production.ts";

async function world(shots: number) {
  const db = new MemoryStateDatabase();
  const address = { accountId: `inputs-${shots}`, productionId: `inputs-${shots}` };
  const shotIds = ["SH01", "SH02"].slice(0, shots);
  const documents = f3Documents().filter((doc) => !doc.artifactId.startsWith("shot-contract/") || shotIds.includes(doc.artifactId.slice("shot-contract/".length))).map(({ artifactId, type, content }) => {
    if (content === null) throw new Error(`missing fixture document ${artifactId}`);
    return { artifactId, type, content };
  });
  const seeded = await seedF3(db, { clock, ownerAccountId: address.accountId, custom: { address, documents, shotIds, cueIds: ["l1"], mediaDigest: async () => null } });
  await ensureStudioTitle(db, address, "Input applicability");
  const rt = { ...runtimeOver(db, null), release: seeded.release };
  const person = { kind: "person" as const, accountId: address.accountId };
  const options = { reads: { release: seeded.release, agentGrants: [] }, hasPasskey: false, timeZone: "UTC" };
  return { db, address, rt, person, options };
}

describe("First cut input views", () => {
  test("one shot shows Transitions not needed and First cut has four inputs", async () => {
    const { db, address, rt, person, options } = await world(1);
    const transitions = await readStudioStageView(rt, address, person, "bridges", options);
    expect(transitions.status.word).toBe("Not needed");
    expect(transitions.call).toMatchObject({ kind: "not_applicable", text: "Not needed. This film has one shot, so there is nothing to join." });
    expect(transitions.made.kind).toBe("not_applicable");
    expect(transitions.tools).toEqual([]);
    expect(transitions.agents).toEqual([]);
    const call = await readStudioStageCallView(rt, address, person, "bridges", options);
    expect(call.waiting).toBe(false);
    expect(call.binding.artifacts).toEqual([]);
    expect(call.binding.evidence).toEqual([]);
    await db.transaction(async (tx) => tx.set(agentWorkIndexPath(address), { ...emptyAgentWorkIndex(), open: [
      { workId: workFixture.workId, stageId: "bridges", kind: "read", executor: null, state: "queued" },
    ] }));
    const environment = await prepareAgentInputEnvironment(rt, address);
    expect(environment?.notApplicable.has("bridges")).toBe(true);
    expect(environment?.bindings.get("bridges")?.evidence).toEqual([]);
    const cut = await readStudioStageView(rt, address, person, "cut", options);
    if (cut.inputs === "every") throw new Error("expected named First cut inputs");
    expect(cut.inputs.map((input) => input.id)).toEqual(["takes", "voice", "score", "sound"]);
  });
  test("two shots with an intent still require Transitions", async () => {
    const { db, address, rt, person, options } = await world(2);
    await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...address, artifactId: "transition-intent/SH01~SH02", type: "transition-intent", baseRevision: null,
      content: { schemaVersion: 1, id: "SH01~SH02", from: "SH01", to: "SH02", intent: "Join the shots.", method: "cut", frames: 0, audioRelation: "none" },
      author: person, origin: "human_edit", summary: "Set the join." }, { clock });
    const cut = await readStudioStageView(rt, address, person, "cut", options);
    if (cut.inputs === "every") throw new Error("expected named First cut inputs");
    expect(cut.inputs.map((input) => input.id)).toEqual(["bridges", "takes", "voice", "score", "sound"]);
    expect(cut.inputs.find((input) => input.id === "bridges")?.stamp).not.toBe("passed");
    expect(cut.call.kind).toBe("waiting");
    if (cut.call.kind === "waiting") expect(cut.call.line).toBe("First cut waits for Transitions to be accepted.");
    const work = studioAgentWorkRecordSchema.parse({ ...workFixture, productionId: address.productionId, stageId: "cut", role: "editor",
      startedBy: { ...workFixture.startedBy, stageId: "takes", person } });
    await db.transaction(async (tx) => { tx.set(agentWorkPath(address, work.workId), work); });
    await expect(assembleAgentContext(rt, address, work)).rejects.toThrow("required input stage bridges is not accepted");
  });
});
