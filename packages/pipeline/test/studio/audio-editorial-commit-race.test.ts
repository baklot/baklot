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
import { studioRecordingsThrough } from "../../src/hosted/studio/audio/recording-gate.ts";
import { STUDIO_RECORDING_HELD_LINE } from "../../src/hosted/studio/audio/consent-fence.ts";
import { studioHeadPath, studioProductionScope } from "../../src/hosted/studio/contract.ts";
import { rederiveStudioEditDecision } from "../../src/hosted/studio/edit-decision.ts";
import { studioAudioFirstCut } from "../../src/hosted/studio/editorial/audio-cut.ts";
import { recordAcceptedEditorialCalls } from "../../src/hosted/studio/editorial/candidate-acceptance.ts";
import { readStageCalls, readStageCallsHead, studioStageCallsHeadPath } from "../../src/hosted/studio/stage-calls.ts";
import { AUDIO_CLOCK, AUDIO_ID, audioRecordingFixture } from "./fixtures/audio-recording.ts";

/**
 * Writes a transaction body would make. The body runs to its end inside a transaction that then throws, so the memory store
 * keeps none of it. Returns null when the body throws its own error, in which case the caller treats the body as not a commit.
 */
async function plannedWrites(db: StateDatabase, body: (tx: StateTransaction) => Promise<unknown>): Promise<string[] | null> {
  const paths: string[] = [];
  const rollback = new Error("planned writes only");
  try {
    await db.transaction(async (tx) => {
      await body({
        get: tx.get.bind(tx),
        create: (path) => { paths.push(path); },
        set: (path) => { paths.push(path); },
        delete: (path) => { paths.push(path); },
      });
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) return null;
  }
  return paths;
}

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

for (const withdraw of [true, false]) {
  test(`the editorial commit ${withdraw ? "refuses a withdrawal made after its read and before its commit, writing no call, head or journal entry" : "records the accepted cut's call while consent stands"}`, async () => {
    const w = await acceptedCut();
    try {
      const beforeJournal = await readStudioActJournal(w.db, w.address);
      const beforeHead = await readStageCallsHead(w.db, w.address, "cut");
      // Trigger: the first transaction whose planned writes include a stage-call record of this production's cut stage. That is the
      // commit: the consent check runs before its first write, so the withdrawal lands between the read and the commit. Nothing else
      // is matched, so the snapshot transactions that read consent before the commit do not trigger it.
      const recordsPrefix = `${studioStageCallsHeadPath(w.address, "cut")}/records/`;
      let withdrawn = false;
      const commitWrites: string[] = [];
      const db: StateDatabase = {
        get: w.db.get.bind(w.db), listActions: w.db.listActions.bind(w.db),
        async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
          if (withdraw && !withdrawn) {
            const writes = await plannedWrites(w.db, body);
            if (writes?.some((path) => path.startsWith(recordsPrefix))) {
              withdrawn = true;
              commitWrites.push(...writes);
              await w.withdraw();
            }
          }
          return w.db.transaction(body);
        },
      };
      studioRecordingsThrough(db, w.db);
      if (withdraw) {
        await expect(recordAcceptedEditorialCalls({ ...w.rt, db }, w.address, null)).rejects.toMatchObject({
          code: "not_ready", line: STUDIO_RECORDING_HELD_LINE,
        });
        expect(withdrawn).toBe(true);
        expect(commitWrites.some((path) => path.startsWith(recordsPrefix))).toBe(true);
        expect(await readStageCalls(w.db, w.address, "cut")).toEqual([]);
        expect(await readStageCallsHead(w.db, w.address, "cut")).toEqual(beforeHead);
        expect(await readStudioActJournal(w.db, w.address)).toEqual(beforeJournal);
      } else {
        await recordAcceptedEditorialCalls({ ...w.rt, db }, w.address, null);
        expect(withdrawn).toBe(false);
        expect(await readStageCalls(w.db, w.address, "cut")).toHaveLength(1);
        expect((await readStageCallsHead(w.db, w.address, "cut"))?.callIds).toHaveLength(1);
      }
    } finally { await w.close(); }
  }, 120_000);
}
