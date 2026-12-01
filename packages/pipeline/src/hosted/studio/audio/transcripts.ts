import { randomUUID } from "node:crypto";
import { STUDIO_RECORDING_DERIVED_TYPES } from "./lineage.ts";
import { TRANSCRIBE_TIMEOUT_MS } from "../../../../../bridge/src/sandbox-launch.ts";
import type { ArtifactRef } from "../../../../../core/src/studio/common.ts";
import { validateRecordingSet } from "../../../../../core/src/studio/documents/recording-set.ts";
import { validateTranscript, type Transcript } from "../../../../../core/src/studio/documents/transcript.ts";
import type { StudioPointer } from "../../../../../core/src/studio/revision.ts";
import { StateConflict, type StateDatabase, type StateTransaction } from "../../production-state.ts";
import { readStudioArtifact, studioArtifactFence, writeStudioArtifact, StudioArtifactConflict } from "../artifact-store.ts";
import { studioArtifactPointerPath, studioDigest, type StudioRuntime } from "../contract.ts";
import type { StudioAddress } from "../controller-core.ts";
import { assertStudioWorkActive } from "../resume-hold.ts";
import { armStudioSendPermit } from "../send-permit.ts";
import { captureStudioAudioConsent, studioAudioReviewConsent } from "./consent.ts";
import { loadStudioBindingState } from "../controller.ts";
import { studioArtifactInputDigest } from "../graph.ts";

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

export type StudioTranscriptRead = Transcript | { readonly recordingId: string; readonly withheld: "rights_missing" | "rights_withdrawn" | "recordings_closed" };

/** Current transcripts, with words withheld whenever a recording's cited consent no longer covers it. */
export async function readStudioTranscripts(db: StateDatabase, address: StudioAddress, clock: () => number = Date.now): Promise<StudioTranscriptRead[]> {
 for (let attempt = 0; attempt < 3; attempt++) {
  const snapshot = await captureStudioAudioConsent(db, address);
  const set = await readStudioArtifact(db, { ...address, artifactId: "recording-set" });
  if (!set) return [];
  const parsed = validateRecordingSet(set.content);
  if (!parsed.valid) throw new StateConflict("invalid recording set");
  const values = await Promise.all(parsed.value.items.map((item) => item.file ? transcriptFor(db, address, item.recordingId, item.file) : null));
  const current = await db.transaction(async (tx) => {
   const pointer = await tx.get<StudioPointer>(studioArtifactPointerPath(address.accountId, address.productionId, "recording-set"));
   if (!pointer || pointer.revision !== set.pointer.revision || pointer.digest !== set.pointer.digest) return null;
   if (snapshot.medium === "audio" && await studioArtifactFence(tx, address, STUDIO_RECORDING_DERIVED_TYPES) !== snapshot.consentFence) return null;
   const at = new Date(clock()).toISOString();
   const result: StudioTranscriptRead[] = [];
   for (const [index, item] of parsed.value.items.entries()) {
    if (item.file === null) continue;
    const consent = await studioAudioReviewConsent(tx, address, at, snapshot, { refs: [item.file], digests: [item.file.digest] });
    if (!consent.covered) result.push({ recordingId: item.recordingId, withheld: consent.reason });
    else if (values[index] !== null) result.push(values[index]!);
   }
   return result;
  });
  if (current !== null) return current;
 }
 throw new StateConflict("recording set changed while reading transcripts");
}

/** Transcribe the current recording once. A retry returns its existing transcript. */
export async function transcribeStudioRecording(rt: StudioRuntime, address: StudioAddress, recordingId: string, options: { readonly expectedFile?: ArtifactRef; readonly expectedEpoch?: string | null } = {}): Promise<Transcript | null> {
 const current = await currentFile(rt.db, address, recordingId);
 if (!current) return null;
 const { file, pointer } = current;
 if (options.expectedFile !== undefined && studioDigest(file) !== studioDigest(options.expectedFile)) throw new StateConflict("recording changed");
 const epoch = (await assertStudioWorkActive(rt.db, address, options.expectedEpoch)).epoch;
 const prior = await transcriptFor(rt.db, address, recordingId, file);
 if (prior) {
  const visible = (await readStudioTranscripts(rt.db, address, rt.clock)).find((item) => item.recordingId === recordingId);
  if (visible === undefined || "withheld" in visible || studioDigest(visible.recording) !== studioDigest(file)) throw new StateConflict("recording consent unavailable");
  return visible;
 }
 const media = rt.media;
 if (!media?.tool) return null;
 const source = await media.store.stat(address, file.digest);
 if (!source || source.durationSeconds === null) throw new StateConflict("recording duration unavailable");
 const snapshot = await captureStudioAudioConsent(rt.db, address);
 if (snapshot.medium !== "audio") throw new StateConflict("recording plan unavailable");
 const assertCurrent = async (tx: StateTransaction) => {
  const [set, actual] = await Promise.all([
   tx.get<StudioPointer>(studioArtifactPointerPath(address.accountId, address.productionId, "recording-set")),
   tx.get<StudioPointer>(studioArtifactPointerPath(address.accountId, address.productionId, file.artifactId)),
  ]);
  if (!set || set.revision !== pointer.revision || set.digest !== pointer.digest || !actual || actual.digest !== file.digest || actual.revision !== file.revision) throw new StateConflict("recording changed");
  if (!(await studioAudioReviewConsent(tx, address, new Date((rt.clock ?? Date.now)()).toISOString(), snapshot, { refs: [file], digests: [file.digest] })).covered) throw new StateConflict("recording consent unavailable");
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
  // The graph's own digest of the transcript's inputs, so the transcript reads as current while its recording is.
  const input = studioArtifactInputDigest(await loadStudioBindingState(rt.db, address), transcriptId(file, recordingId));
  if (!input.ok) throw new StateConflict(`transcript inputs unavailable: ${input.reasons.join("; ")}`);
  try {
   await writeStudioArtifact(rt.db, { ...address, artifactId: transcriptId(file, recordingId), type: "transcript", baseRevision: null, content: value, author: { kind: "system", component: "studio.transcribe" }, origin: "transform", summary: `Transcribed with ${result.outcome.tool.name} ${result.outcome.tool.version}`, lineage: { from: "sources", refs: [file] }, inputs: [file], inputDigest: input.digest }, { ...(rt.clock === undefined ? {} : { clock: rt.clock }), expectedEpoch: epoch, guard: assertCurrent });
  } catch (error) {
   if (!(error instanceof StudioArtifactConflict)) throw error;
   const visible = (await readStudioTranscripts(rt.db, address, rt.clock)).find((item) => item.recordingId === recordingId);
   if (visible === undefined || "withheld" in visible || studioDigest(visible.recording) !== studioDigest(file)) throw new StateConflict("recording consent unavailable");
   return visible;
  }
  return checked.value;
 } finally { controller.abort(); }
}
