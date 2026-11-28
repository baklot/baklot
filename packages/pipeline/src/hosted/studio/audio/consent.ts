import type { ProductionPlanAudioV1 } from "../../../../../core/src/production-plan-audio-v1.ts";
import type { ArtifactRef } from "../../../../../core/src/studio/common.ts";
import type { StudioReviewSource } from "../../../../../core/src/studio/review-media.ts";
import { validateStudioPointer, validateStudioRevision, type StudioPointer, type StudioRevision } from "../../../../../core/src/studio/revision.ts";
import type { RightsRecord } from "../../../../../core/src/studio/rights.ts";
import type { StateDatabase, StateTransaction } from "../../production-state.ts";
import { studioArtifactFence } from "../artifact-store.ts";
import { readStudioCommission } from "../commission-store.ts";
import { STUDIO_AUDIO_COMPILED_CONTRACT_TYPES, studioArtifactIndexPath, studioArtifactPointerPath, studioArtifactRevisionPath, type StudioArtifactIndex } from "../contract.ts";
import { loadStudioBindingState } from "../controller.ts";
import { STUDIO_ARTIFACT_INDEX_FORMAT } from "../kind.ts";
import type { StudioAddress } from "../controller-core.ts";
import { ledgerRights } from "../production-rights.ts";
import { studioRightsCover } from "../rights-ledger.ts";
import { studioAudioPlanOf } from "./plan.ts";

export type StudioRecordingConsent = { readonly covered: true } | {
 readonly covered: false; readonly reason: "rights_missing" | "rights_withdrawn"; readonly withdrawnAt: string | null;
};
const MISSING: StudioRecordingConsent = { covered: false, reason: "rights_missing", withdrawnAt: null };

/** Every speaker in the current plan needs the exact use recorded for this file. */
export function studioRecordingConsent(records: readonly RightsRecord[], recordingId: string, file: ArtifactRef, at: string, plan: ProductionPlanAudioV1 | null): StudioRecordingConsent {
 const prefix = `recording/${recordingId}/`;
 const ordinal = file.artifactId.startsWith(prefix) ? file.artifactId.slice(prefix.length) : "";
 const recording = plan?.recordings.find((item) => item.id === recordingId);
 if (!/^[1-9][0-9]*$/.test(ordinal) || !plan || !recording || recording.speakerIds.length === 0) return MISSING;
 const originals: RightsRecord[] = [];
 let missing: StudioRecordingConsent | null = null;
 for (const speakerId of recording.speakerIds) {
  const speaker = plan.cast.find((member) => member.id === speakerId);
  if (!speaker || speaker.role !== "known_person") { missing = MISSING; continue; }
  const id = `consent-${recordingId}-${ordinal}-${speakerId}`;
  const uses = records.filter((record) => record.useId === id && record.kind === "consent" && record.subject === speaker.personId && record.cites !== null && record.scope === "cue" && record.scopeId === recordingId);
  if (uses.length !== 1) { missing = MISSING; continue; }
  originals.push(uses[0]!);
 }
 return studioRecordingUsesConsent(records, recordingId, originals, at, missing);
}

function studioRecordingUsesConsent(records: readonly RightsRecord[], recordingId: string, originals: readonly RightsRecord[], at: string, missing: StudioRecordingConsent | null = null): StudioRecordingConsent {
 if (originals.length === 0) return MISSING;
 for (const original of originals) {
  let use = original;
  const seen = new Set([use.useId]);
  while (true) {
   const replacements = records.filter((entry) => entry.replaces === use.useId);
   if (replacements.length === 0) break;
   if (replacements.length !== 1) return MISSING;
   const next = replacements[0]!;
   if (seen.has(next.useId) || next.kind !== use.kind || next.subject !== use.subject || next.scope !== use.scope || next.scopeId !== use.scopeId || next.cites === null) return MISSING;
   seen.add(next.useId); use = next;
  }
  const coverage = studioRightsCover(records, { kind: "consent", subject: use.subject, at, cites: use.cites, terms: use.terms, scope: "cue", scopeId: recordingId });
  if (!coverage.covered) {
   const grant = records.find((entry) => entry.cites === null && entry.useId === use.cites && entry.kind === "consent" && entry.subject === use.subject);
   const hold: StudioRecordingConsent = { covered: false, reason: coverage.reason, withdrawnAt: grant?.withdrawnAt ?? null };
   if (coverage.reason === "rights_withdrawn") return hold;
   missing ??= hold;
  }
 }
 return missing ?? { covered: true };
}

export type StudioAudioConsentSnapshot = { readonly medium: "picture" } | { readonly medium: "audio"; readonly plan: ProductionPlanAudioV1 | null; readonly fence: string };

/** Hydrate the current plan outside transactions; the consuming transaction checks its complete input fence. */
export async function captureStudioAudioConsent(db: StateDatabase, address: StudioAddress): Promise<StudioAudioConsentSnapshot> {
 if ((await readStudioCommission(db, address))?.medium !== "audio") return { medium: "picture" };
 const fence = await studioArtifactFence(db, address);
 const state = await loadStudioBindingState(db, address);
 return { medium: "audio", plan: studioAudioPlanOf(state), fence };
}

export type StudioAudioConsentScope = { readonly refs: readonly ArtifactRef[]; readonly digests: readonly string[] };

/** A review copy is bound to its original programs and item sources, not other production media. */
export function studioAudioReviewSourceScope(source: StudioReviewSource): StudioAudioConsentScope {
 return {
  refs: source.tracks.flatMap((track) => track.items.flatMap((item) => item.source === null ? [] : [{
   artifactId: item.source.artifactId, revision: item.source.revision, digest: item.source.digest,
  }])),
  digests: source.programs.flatMap((program) => "parts" in program ? program.parts.map((part) => part.digest) : [program.digest]),
 };
}

/** Resolve exactly the immutable recording inputs named by this media and its review source. */
export async function studioAudioConsentHold(reader: Pick<StateTransaction, "get">, address: StudioAddress, at: string, plan: ProductionPlanAudioV1 | null, scope: StudioAudioConsentScope): Promise<StudioRecordingConsent> {
 const index = await reader.get<StudioArtifactIndex>(studioArtifactIndexPath(address.accountId, address.productionId, "recording"));
 if (index !== null && (index.format !== STUDIO_ARTIFACT_INDEX_FORMAT || index.type !== "recording" || !index.entries || typeof index.entries !== "object" || Array.isArray(index.entries))) return MISSING;
 const recordings = new Map<string, ArtifactRef>();
 const visited = new Set<string>();
 const pending = scope.refs.map((ref) => ({ ref, root: true }));
 while (pending.length > 0) {
  const { ref, root } = pending.pop()!;
  const type = ref.artifactId.split("/", 1)[0]!;
  if (!root && (type === "production-plan" || type === "audio-relation" || (STUDIO_AUDIO_COMPILED_CONTRACT_TYPES as readonly string[]).includes(type))) continue;
  const key = JSON.stringify([ref.artifactId, ref.revision, ref.digest]);
  if (visited.has(key)) continue;
  visited.add(key);
  const record = await reader.get<StudioRevision>(studioArtifactRevisionPath(address.accountId, address.productionId, ref.artifactId, ref.revision));
  if (record === null) {
   if (root || ref.artifactId.startsWith("recording/") || ref.artifactId === "recording-set") return MISSING;
   continue;
  }
  if (!validateStudioRevision(record).valid || record.artifactId !== ref.artifactId || record.revision !== ref.revision || record.digest !== ref.digest) return MISSING;
  if (record.type === "recording") recordings.set(key, ref);
  else for (const input of record.inputs ?? []) pending.push({ ref: input, root: false });
 }
 // Programs can include raw recordings independently of the track's revision lineage.
 for (const digest of new Set(scope.digests)) {
  if ([...recordings.values()].some((recording) => recording.digest === digest)) continue;
  for (const [artifactId, entry] of Object.entries(index?.entries ?? {})) {
   if (!entry || typeof entry !== "object") return MISSING;
   if (entry.digest !== digest) continue;
   if (!/^recording\/[A-Za-z0-9][A-Za-z0-9._-]*\/[1-9][0-9]*$/.test(artifactId) || !Number.isSafeInteger(entry.revision) || entry.revision < 1) return MISSING;
   const ref = { artifactId, revision: entry.revision, digest };
   const record = await reader.get<StudioRevision>(studioArtifactRevisionPath(address.accountId, address.productionId, artifactId, ref.revision));
   if (record === null || !validateStudioRevision(record).valid || record.type !== "recording" || record.artifactId !== artifactId || record.revision !== ref.revision || record.digest !== digest) return MISSING;
   recordings.set(JSON.stringify([artifactId, ref.revision, digest]), ref);
  }
 }
 if (recordings.size === 0) return { covered: true };
 const pointer = await reader.get<StudioPointer>(studioArtifactPointerPath(address.accountId, address.productionId, "recording-set"));
 let current: readonly ArtifactRef[] = [];
 if (pointer !== null) {
  if (!validateStudioPointer(pointer).valid || pointer.artifactId !== "recording-set" || pointer.type !== "recording-set") return MISSING;
  const set = await reader.get<StudioRevision>(studioArtifactRevisionPath(address.accountId, address.productionId, "recording-set", pointer.revision));
  if (set === null || !validateStudioRevision(set).valid || set.artifactId !== "recording-set" || set.type !== "recording-set" || set.revision !== pointer.revision || set.digest !== pointer.digest || set.inputs === undefined) return MISSING;
  current = set.inputs;
 }
 const records = await ledgerRights(reader, address);
 for (const file of recordings.values()) {
  const match = /^recording\/([A-Za-z0-9][A-Za-z0-9._-]*)\/([1-9][0-9]*)$/.exec(file.artifactId);
  if (!match) return MISSING;
  const recordingId = match[1]!;
  const isCurrent = current.some((ref) => ref.artifactId === file.artifactId && ref.revision === file.revision && ref.digest === file.digest);
  const prefix = `consent-${recordingId}-${match[2]}-`;
  const originals = records.filter((use) => use.useId.startsWith(prefix) && use.useId.length > prefix.length && use.kind === "consent" && use.cites !== null && use.scope === "cue" && use.scopeId === recordingId && !use.replaces);
  const coverage = isCurrent ? studioRecordingConsent(records, recordingId, file, at, plan) : studioRecordingUsesConsent(records, recordingId, originals, at);
  if (!coverage.covered) return coverage;
 }
 return { covered: true };
}

/** Picture productions do not acquire an audio recording consent gate. */
export async function studioAudioReviewConsent(reader: Pick<StateTransaction, "get">, address: StudioAddress, at: string, snapshot: StudioAudioConsentSnapshot, scope: StudioAudioConsentScope): Promise<StudioRecordingConsent> {
 const commission = await readStudioCommission(reader, address);
 if (commission?.medium !== "audio") return { covered: true };
 if (snapshot.medium !== "audio" || await studioArtifactFence(reader, address) !== snapshot.fence) return MISSING;
 return studioAudioConsentHold(reader, address, at, snapshot.plan, scope);
}
