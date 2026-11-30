import { expect, test } from "bun:test";
import candidateFixture from "../../../../contracts/studio/agent-candidate/valid-made.json";
import workFixture from "../../../../contracts/studio/agent-work/valid-queued.json";
import { studioAgentCandidateSchema, studioAgentWorkRecordSchema } from "../../../core/src/studio/agent-work.ts";
import type { Json, StateDatabase, StateTransaction } from "../../src/hosted/production-state.ts";
import { publishJsonValue } from "../../src/hosted/state-values.ts";
import { agentCandidateHeadPath, agentCandidatePath, agentWorkPath } from "../../src/hosted/studio/agent-records.ts";
import { prepareStudioActJournal, readStudioActJournal } from "../../src/hosted/studio/act-journal-store.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { addStudioRecording } from "../../src/hosted/studio/audio/recordings.ts";
import { STUDIO_RECORDING_HELD_LINE } from "../../src/hosted/studio/audio/consent-fence.ts";
import { studioHeadPath, studioProductionScope } from "../../src/hosted/studio/contract.ts";
import { rederiveStudioEditDecision } from "../../src/hosted/studio/edit-decision.ts";
import { studioAudioFirstCut } from "../../src/hosted/studio/editorial/audio-cut.ts";
import { recordAcceptedEditorialCalls } from "../../src/hosted/studio/editorial/candidate-acceptance.ts";
import { readStageCalls, readStageCallsHead } from "../../src/hosted/studio/stage-calls.ts";
import { AUDIO_CLOCK, AUDIO_ID, audioRecordingFixture } from "./fixtures/audio-recording.ts";

/**
 * Top-level transactions `recordAcceptedEditorialCalls` opens before its commit. Measured on this tree: six run the consent
 * snapshot and its re-reads, the seventh is the commit that runs the consent check before its first write. A withdrawal
 * placed before the seventh sits between the read and the commit, after the snapshot has been taken.
 */
const COMMIT_TRANSACTION = 7;

/** An accepted cut candidate whose two documents are staged, its journal act written, and the edit decision current. */
async function acceptedCut() {
  const w = await audioRecordingFixture();
  await w.grant();
  const added = await addStudioRecording(w.rt, w.address, w.input);
  const take = { artifactId: added.artifactId, revision: added.revision, digest: `sha256:${w.input.hex}` };
  const candidateId = candidateFixture.candidateId;
  const first = studioAudioFirstCut([{ recordingId: AUDIO_ID, order: 1, file: take, frames: 60 }], new Map(), 30);
  if (!first) throw new Error("missing first cut");
  for (const [artifactId, value] of [["timeline", first.timeline], ["sound-edit", first.soundEdit]] as const) {
    await writeStudioArtifact(w.db, {
      ...w.address, artifactId, type: artifactId, baseRevision: null, content: value as unknown as Json,
      author: w.person, origin: "human_edit", summary: "First cut", lineage: { from: "sources", refs: [take] },
    }, { clock: AUDIO_CLOCK });
  }
  const proposed = studioAudioFirstCut([{ recordingId: AUDIO_ID, order: 1, file: take, frames: 90 }], new Map(), 30);
  if (!proposed) throw new Error("missing proposed cut");
  const docs: { artifactId: "timeline" | "sound-edit"; base: { revision: number; digest: string }; content: Awaited<ReturnType<typeof publishJsonValue>> }[] = [];
  for (const [artifactId, value] of [["timeline", proposed.timeline], ["sound-edit", proposed.soundEdit]] as const) {
    const previous = await readStudioArtifact(w.db, { ...w.address, artifactId });
    if (!previous) throw new Error(`missing ${artifactId}`);
    const content = value as unknown as Json;
    docs.push({
      artifactId,
      base: { revision: previous.revision.revision, digest: previous.revision.digest },
      content: await publishJsonValue(w.db, studioProductionScope(w.address.accountId, w.address.productionId), "studio-document", content),
    });
    await writeStudioArtifact(w.db, {
      ...w.address, artifactId, type: artifactId, baseRevision: previous.revision.revision, content, author: w.person,
      origin: "agent_proposal", proposalId: candidateId, summary: "Accepted audio cut", lineage: { from: "sources", refs: [take] },
    }, { clock: AUDIO_CLOCK });
  }
  await rederiveStudioEditDecision(w.db, w.address, { clock: AUDIO_CLOCK });
  const work = studioAgentWorkRecordSchema.parse({
    ...workFixture, productionId: w.address.productionId, stageId: "cut", role: "editor",
    state: "done", resultId: candidateId, startedBy: { ...workFixture.startedBy, person: w.person },
  });
  const candidate = studioAgentCandidateSchema.parse({
    ...candidateFixture, productionId: w.address.productionId, stageId: "cut", role: "editor",
    workId: work.workId, documents: docs, state: "accepted",
  });
  await w.db.transaction(async (tx) => {
    const journal = await prepareStudioActJournal(tx, w.address, AUDIO_CLOCK(), null);
    tx.set(agentWorkPath(w.address, work.workId), work);
    tx.set(agentCandidatePath(w.address, candidateId), candidate);
    tx.set(agentCandidateHeadPath(w.address, "cut"), { schemaVersion: 1, format: "studio-agent-candidate-head-v1", candidateId });
    journal.append({ kind: "version", stageId: "cut", artifactId: "timeline", revision: docs[0]!.base.revision + 1 });
    journal.write();
    tx.delete(studioHeadPath(w.address.accountId, w.address.productionId));
  });
  return w;
}

test("the editorial commit refuses a withdrawal between its read and its commit, writing no call, head or journal entry", async () => {
  const w = await acceptedCut();
  try {
    const beforeJournal = await readStudioActJournal(w.db, w.address);
    let transactions = 0, withdrawn = false;
    const db: StateDatabase = {
      get: w.db.get.bind(w.db), listActions: w.db.listActions.bind(w.db),
      async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
        if (++transactions === COMMIT_TRANSACTION) { withdrawn = true; await w.withdraw(); }
        return w.db.transaction(body);
      },
    };
    await expect(recordAcceptedEditorialCalls({ ...w.rt, db }, w.address, null)).rejects.toMatchObject({
      code: "not_ready", line: STUDIO_RECORDING_HELD_LINE,
    });
    expect(withdrawn).toBe(true);
    expect(transactions).toBeGreaterThanOrEqual(COMMIT_TRANSACTION);
    expect(await readStageCalls(w.db, w.address, "cut")).toEqual([]);
    expect(await readStageCallsHead(w.db, w.address, "cut")).toBeNull();
    expect(await readStudioActJournal(w.db, w.address)).toEqual(beforeJournal);
  } finally { await w.close(); }
}, 120_000);

test("the editorial commit records the accepted cut's call while consent stands", async () => {
  const w = await acceptedCut();
  try {
    await recordAcceptedEditorialCalls(w.rt, w.address, null);
    const calls = await readStageCalls(w.db, w.address, "cut");
    expect(calls).toHaveLength(1);
    expect((await readStageCallsHead(w.db, w.address, "cut"))?.callIds).toEqual([calls[0]!.id]);
  } finally { await w.close(); }
}, 120_000);
