import { describe, expect, test } from "bun:test";
import queued from "../../../../contracts/studio/agent-work/valid-queued.json";
import { studioAgentWorkIndexSchema, studioAgentWorkOpenSchema, studioAgentWorkRecordSchema } from "../../../core/src/studio/agent-work.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { agentWorkIndexPath, agentWorkOpenPath, agentWorkPath, emptyAgentWorkIndex, emptyAgentWorkOpen, readAgentWork, readStageAgentState } from "../../src/hosted/studio/agent-records.ts";

const address = { accountId: "account_example", productionId: "production-example" };

describe("agent work records", () => {
  test("work paths are account and production scoped and all records validate", async () => {
    const db = new MemoryStateDatabase();
    const work = studioAgentWorkRecordSchema.parse(queued);
    const index = studioAgentWorkIndexSchema.parse({ ...emptyAgentWorkIndex(), open: [{ workId: work.workId, stageId: work.stageId, kind: work.kind, executor: work.executor, state: work.state }] });
    const open = studioAgentWorkOpenSchema.parse({ ...emptyAgentWorkOpen(), items: [{ productionId: address.productionId, workId: work.workId }] });
    await db.transaction(async (tx) => { tx.set(agentWorkPath(address, work.workId), work); tx.set(agentWorkIndexPath(address), index); tx.set(agentWorkOpenPath(address.accountId), open); });
    expect(await readAgentWork(db, address, work.workId)).toEqual(work);
    expect((await readStageAgentState(db, address, "pages")).work).toEqual([work]);
    expect(await readAgentWork(db, { ...address, accountId: "other" }, work.workId)).toBeNull();
  });
  test("a dangling or mismatched work index is refused", async () => {
    const db = new MemoryStateDatabase(); const work = studioAgentWorkRecordSchema.parse(queued);
    await db.transaction(async (tx) => { tx.set(agentWorkIndexPath(address), { ...emptyAgentWorkIndex(), open: [{ workId: work.workId, stageId: work.stageId, kind: work.kind, executor: work.executor, state: work.state }] }); });
    await expect(readStageAgentState(db, address, "pages")).rejects.toThrow("index disagrees");
  });
});
