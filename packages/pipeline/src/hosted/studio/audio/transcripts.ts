import { randomUUID } from "node:crypto";
import { TRANSCRIBE_TIMEOUT_MS } from "../../../../../bridge/src/sandbox-launch.ts";
import type { ArtifactRef } from "../../../../../core/src/studio/common.ts";
import { validateRecordingSet } from "../../../../../core/src/studio/documents/recording-set.ts";
import { validateTranscript, type Transcript } from "../../../../../core/src/studio/documents/transcript.ts";
import type { StudioPointer } from "../../../../../core/src/studio/revision.ts";
import { StateConflict, type StateDatabase, type StateTransaction } from "../../production-state.ts";
import { readStudioArtifact, writeStudioArtifact, StudioArtifactConflict } from "../artifact-store.ts";
import { studioArtifactPointerPath, studioDigest, type StudioRuntime } from "../contract.ts";
import type { StudioAddress } from "../controller-core.ts";
import { ledgerRights } from "../production-rights.ts";
import { studioRightsCover } from "../rights-ledger.ts";
import { assertStudioWorkActive } from "../resume-hold.ts";
import { armStudioSendPermit } from "../send-permit.ts";

function transcriptId(file: ArtifactRef, recordingId: string): string {
 const prefix = `recording/${recordingId}/`;
 const ordinal = file.artifactId.startsWith(prefix) ? file.artifactId.slice(prefix.length) : "";
 if (!/^[1-9][0-9]*$/.test(ordinal)) throw new StateConflict("invalid recording reference");
 return `transcript/${recordingId}/${ordinal}`;
}
async function currentFile(db: StateDatabase, address: StudioAddress, recordingId: string): Promise<{ file: ArtifactRef; pointer: StudioPointer } | null> {
 const set = await readStudioArtifact(db, { ...address, artifactId: "recording-set" });
 if (set === null) return null;
 const parsed = validateRecordingSet(set.content);
 if (!parsed.valid) throw new StateConflict("invalid recording set");
 const file = parsed.value.items.find((item) => item.recordingId === recordingId)?.file ?? null;
 return file === null ? null : { file, pointer: set.pointer };
}
async function transcriptFor(db: StateDatabase, address: StudioAddress, recordingId: string, file: ArtifactRef): Promise<Transcript | null> {
 const read = await readStudioArtifact(db, { ...address, artifactId: transcriptId(file, recordingId) });
 if (!read) return null;
 const checked = validateTranscript(read.content);
 if (!checked.valid || checked.value.recordingId !== recordingId || studioDigest(checked.value.recording) !== studioDigest(file)) throw new StateConflict("transcript does not match its recording");
 return checked.value;
}

/** The current transcript of each recording, in recording-set order. */
export async function readStudioTranscripts(db: StateDatabase, address: StudioAddress): Promise<Transcript[]> {
 const set = await readStudioArtifact(db, { ...address, artifactId: "recording-set" });
 if (!set) return [];
 const parsed = validateRecordingSet(set.content);
 if (!parsed.valid) throw new StateConflict("invalid recording set");
 const values = await Promise.all(parsed.value.items.map((item) => item.file ? transcriptFor(db, address, item.recordingId, item.file) : null));
 return values.filter((item): item is Transcript => item !== null);
}

/** Transcribe the current recording once. A retry returns its existing transcript. */
export async function transcribeStudioRecording(rt: StudioRuntime, address: StudioAddress, recordingId: string): Promise<Transcript | null> {
 const current = await currentFile(rt.db, address, recordingId);
 if (!current) return null;
 const { file, pointer } = current;
 const prior = await transcriptFor(rt.db, address, recordingId, file);
 if (prior) return prior;
 const media = rt.media;
 if (!media?.tool) return null;
 const source = await media.store.stat(address, file.digest);
 if (!source || source.durationSeconds === null) throw new StateConflict("recording duration unavailable");
 const epoch = (await assertStudioWorkActive(rt.db, address)).epoch;
 const ordinal = file.artifactId.slice(file.artifactId.lastIndexOf("/") + 1);
 const assertCurrent = async (tx: StateTransaction) => {
  const [set, actual, records] = await Promise.all([
   tx.get<StudioPointer>(studioArtifactPointerPath(address.accountId, address.productionId, "recording-set")),
   tx.get<StudioPointer>(studioArtifactPointerPath(address.accountId, address.productionId, file.artifactId)),
   ledgerRights(tx, address),
  ]);
  if (!set || set.revision !== pointer.revision || set.digest !== pointer.digest || !actual || actual.digest !== file.digest || actual.revision !== file.revision) throw new StateConflict("recording changed");
  const uses = records.filter((item) => item.kind === "consent" && item.cites !== null && item.scope === "cue" && item.scopeId === recordingId && item.useId.startsWith(`consent-${recordingId}-${ordinal}-`));
  if (!uses.length) throw new StateConflict("recording consent missing");
  const at = new Date((rt.clock ?? Date.now)()).toISOString();
  for (const use of uses) if (!studioRightsCover(records, { kind: "consent", subject: use.subject, cites: use.cites, at, scope: "cue", scopeId: recordingId, terms: use.terms }).covered) throw new StateConflict("recording consent unavailable");
 };
 const permit = await armStudioSendPermit(rt, address, { kind: "decoder", expectedEpoch: epoch, ttlMs: TRANSCRIBE_TIMEOUT_MS + 60_000 + 2 * rt.maxClockSkewMs, subject: { operation: "transcribe-recording", recording: file }, guard: assertCurrent });
 const controller = new AbortController();
 const runner = randomUUID();
 try {
  const result = await media.tool.transcribe({
   source, measuredDurationMs: source.durationSeconds * 1000, send: {
    recordId: file.artifactId, runner, attempt: 1, generation: 1, epoch,
    async authorize() { controller.signal.throwIfAborted(); await permit.authorize(); controller.signal.throwIfAborted(); },
    signal() { return AbortSignal.any([controller.signal, permit.signal()]); },
    complete() { return permit.complete(); }, workSignal: controller.signal,
   }
  });
  if (result.outcome.sourceDigest !== file.digest) throw new StateConflict("transcription source mismatch");
  const value = { schemaVersion: 1 as const, recordingId, recording: file, words: result.transcription.words.map(({ text, startMs, endMs }) => ({ text, startMs, endMs })), text: result.transcription.text };
  const checked = validateTranscript(value);
  if (!checked.valid) throw new StateConflict("invalid transcript from transcription tool");
  try {
   await writeStudioArtifact(rt.db, { ...address, artifactId: transcriptId(file, recordingId), type: "transcript", baseRevision: null, content: value, author: { kind: "system", component: "studio.transcribe" }, origin: "transform", summary: `Transcribed with ${result.outcome.tool.name} ${result.outcome.tool.version}`, inputs: [file], inputDigest: studioDigest([file]) }, { ...(rt.clock === undefined ? {} : { clock: rt.clock }), expectedEpoch: epoch, guard: assertCurrent });
  } catch (error) {
   if (!(error instanceof StudioArtifactConflict)) throw error;
   const existing = await transcriptFor(rt.db, address, recordingId, file);
   if (!existing) throw error;
   return existing;
  }
  return checked.value;
 } finally { controller.abort(); }
}
