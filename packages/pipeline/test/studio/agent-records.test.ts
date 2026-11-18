import { describe, expect, test } from "bun:test";
import queued from "../../../../contracts/studio/agent-work/valid-queued.json";
import revisionRead from "../../../../contracts/studio/agent-read/valid-revision.json";
import gateRead from "../../../../contracts/studio/agent-read/valid-gate.json";
import { STUDIO_AGENT_READ_HEAD_FORMAT, studioAgentReadSchema, studioAgentWorkIndexSchema, studioAgentWorkOpenSchema, studioAgentWorkRecordSchema, type StudioAgentRead } from "../../../core/src/studio/agent-work.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { agentReadHeadPath, agentReadPath, agentWorkIndexPath, agentWorkOpenPath, agentWorkPath, emptyAgentWorkIndex, emptyAgentWorkOpen, readAgentWork, readStageAgentReadHead, readStageAgentState } from "../../src/hosted/studio/agent-records.ts";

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

function readFixture(id: string, subject: StudioAgentRead["subject"]): StudioAgentRead {
  return studioAgentReadSchema.parse({
    ...revisionRead, readId: `read_${id.repeat(32)}`, subject,
    gate: subject.kind === "gate" ? { actionId: subject.actionId, result: "pass" } : null,
  });
}

async function seedReads(db: MemoryStateDatabase, reads: readonly StudioAgentRead[]): Promise<void> {
  await db.transaction(async (tx) => {
    for (const read of reads) tx.set(agentReadPath(address, read.readId), read);
    tx.set(agentReadHeadPath(address, "pages"), {
      schemaVersion: 1, format: STUDIO_AGENT_READ_HEAD_FORMAT,
      current: reads.map((read) => ({ role: read.role, readId: read.readId })),
    });
  });
}

describe("stage read head subjects", () => {
  test("one role retains different items in pointer order, including a stale revision", async () => {
    const db = new MemoryStateDatabase();
    const first = studioAgentReadSchema.parse(revisionRead);
    const second = readFixture("4", { kind: "revision", artifactId: "dialogue", revision: 2, digest: `sha256:${"b".repeat(64)}` });
    await seedReads(db, [first]);
    expect((await readStageAgentState(db, address, "pages")).reads).toEqual([first]);
    await seedReads(db, [second, first]);
    const loaded = await readStageAgentReadHead(db, address, "pages");
    expect(loaded.head?.current).toEqual([{ role: second.role, readId: second.readId }, { role: first.role, readId: first.readId }]);
    expect(loaded.reads).toEqual([second, first]);
    expect((await readStageAgentState(db, address, "pages")).reads).toEqual([second, first]);
    expect(await db.get(agentReadPath(address, first.readId))).toEqual(first);
  });

  test.each(["readId", "role", "productionId", "stageId", "missing"] as const)("a pointer refuses a %s mismatch", async (mismatch) => {
    const db = new MemoryStateDatabase();
    const read = studioAgentReadSchema.parse(revisionRead);
    await seedReads(db, [read]);
    await db.transaction(async (tx) => {
      if (mismatch === "missing") tx.delete(agentReadPath(address, read.readId));
      else {
        const replacement = { readId: `read_${"4".repeat(32)}`, role: "producer", productionId: "another-production", stageId: "audience" };
        tx.set(agentReadPath(address, read.readId), studioAgentReadSchema.parse({ ...read, [mismatch]: replacement[mismatch] }));
      }
    });
    await expect(readStageAgentState(db, address, "pages")).rejects.toThrow("agent read is missing or invalid");
  });

  test("a duplicate read id is refused rather than displayed twice", async () => {
    const db = new MemoryStateDatabase();
    const read = studioAgentReadSchema.parse(revisionRead);
    await seedReads(db, [read, read]);
    await expect(readStageAgentState(db, address, "pages")).rejects.toThrow("invalid agent read head");
  });

  test.each(["revision", "gate", "candidate"] as const)("two %s records cannot occupy the same logical slot", async (kind) => {
    const db = new MemoryStateDatabase();
    const subject: StudioAgentRead["subject"] = kind === "revision"
      ? { kind, artifactId: "script", revision: 1, digest: `sha256:${"a".repeat(64)}` }
      : kind === "gate" ? studioAgentReadSchema.parse(gateRead).subject
        : { kind, candidateId: `cand_${"a".repeat(32)}` };
    const first = readFixture("3", subject);
    const newer = readFixture("4", subject.kind === "revision" ? { ...subject, revision: 2, digest: `sha256:${"b".repeat(64)}` }
      : subject.kind === "gate" ? { ...subject, actionId: "action-2" } : subject);
    await seedReads(db, [first, newer]);
    await expect(readStageAgentState(db, address, "pages")).rejects.toThrow("repeats a logical subject");
    expect(await db.get(agentReadPath(address, first.readId))).toEqual(first);
    expect(await db.get(agentReadPath(address, newer.readId))).toEqual(newer);
  });

  test("separate gate units, gates, candidates and roles keep separate slots", async () => {
    const db = new MemoryStateDatabase();
    const reads = [
      readFixture("1", { kind: "gate", actionId: "action-1", unitId: "intent", gate: "plan" }),
      readFixture("2", { kind: "gate", actionId: "action-2", unitId: "other-unit", gate: "plan" }),
      readFixture("3", { kind: "gate", actionId: "action-3", unitId: "intent", gate: "board" }),
      readFixture("4", { kind: "candidate", candidateId: `cand_${"a".repeat(32)}` }),
      readFixture("5", { kind: "candidate", candidateId: `cand_${"b".repeat(32)}` }),
    ];
    reads.push(studioAgentReadSchema.parse({ ...reads[4], readId: `read_${"6".repeat(32)}`, role: "producer" }));
    await seedReads(db, reads);
    expect((await readStageAgentState(db, address, "pages")).reads).toEqual(reads);
  });
});
