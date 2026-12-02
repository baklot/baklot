import { createHash } from "node:crypto";
import { localIdSchema, recordIdSchema, type ArtifactRef } from "../../../../../core/src/studio/common.ts";
import { validateRecordingSet, type RecordingSet } from "../../../../../core/src/studio/documents/recording-set.ts";
import type { RightsRecord } from "../../../../../core/src/studio/rights.ts";
import { hostedProductionPath, StateConflict, type Production, type StateDatabase, type StateTransaction } from "../../production-state.ts";
import { canonicalStateJson } from "../../state-values.ts";
import { loadStudioArtifacts, prepareStudioArtifactRevision, prepareStudioArtifactWrite, readStudioArtifact, studioArtifactFence, writePreparedStudioArtifactRevisions } from "../artifact-store.ts";
import { productionMedium } from "../commission-store.ts";
import { studioDigest, type StudioPerson, type StudioRuntime } from "../contract.ts";
import { loadStudioBindingState } from "../controller.ts";
import { fenceStudioWorkDatabase, loadStudioRun, readStudioHead, type StudioAddress } from "../controller-core.ts";
import { isStudioState } from "../kind.ts";
import { studioConsentUseTerms } from "../production-rights.ts";
import { readStudioPlacement } from "../projects.ts";
import { prepareStudioRightsInTransaction, readStudioRightsByLayer, studioLiveRightsUses, studioRightsCover, studioRightsGrantCovers, studioRightsIndexPath } from "../rights-ledger.ts";
import { assertStudioWorkActive, StudioWorkStopped } from "../resume-hold.ts";
import { prepareStudioOpenWork } from "../open-work-index.ts";
import { studioRecordingConsent, type StudioRecordingConsent } from "./consent.ts";
import { prepareStudioTranscription } from "./transcription-work.ts";
import { STUDIO_RECORDINGS_CLOSED_LINE, studioRecordingsOpen } from "./recording-gate.ts";
import { recordingOf, studioAudioPlanOf, studioAudioSpeakersOf } from "./plan.ts";

export const STUDIO_RECORDING_MAX_BYTES = 256 * 1024 * 1024;
export const STUDIO_RECORDING_MEDIA_TYPES = ["audio/wav", "audio/x-wav", "audio/mpeg", "audio/mp4", "audio/flac", "audio/x-flac"] as const;
export type StudioRecordingRefusalCode = "not_found" | "not_audio" | "recordings_closed" | "not_started" | "digest_mismatch" | "too_large" | "not_audio_file" | "consent_missing" | "consent_withdrawn";
export class StudioRecordingRefused extends StateConflict {
 constructor(readonly code: StudioRecordingRefusalCode, readonly line?: string) { super(line ?? code); this.name = "StudioRecordingRefused"; }
}
export interface StudioRecordingInput { readonly person: StudioPerson; readonly recordingId: string; readonly bytes: Uint8Array; readonly mediaType: string; readonly hex: string }
export interface StudioRecordingAdded { readonly artifactId: string; readonly revision: number; readonly setRevision: number }

function consentLine(name: string, records: readonly RightsRecord[], subject: string, withdrawn: boolean, cited?: string): string {
 if (withdrawn) {
  const grants = records.filter((item) => item.kind === "consent" && item.subject === subject && item.status === "withdrawn" && item.cites === null);
  const live = studioLiveRightsUses(records).filter((item) => item.kind === "consent" && item.subject === subject);
  const grant = grants.find((item) => item.useId === cited) ?? grants.find((item) => live.some((use) => use.cites === item.useId)) ?? grants[0];
  const day = grant?.withdrawnAt ? new Date(grant.withdrawnAt).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" }) : "an unknown date";
  return `${name}'s consent was withdrawn on ${day}.`;
 }
 return `${name} has no consent on record for this recording. Add their consent in the shared library first.`;
}

async function consentRecords(reader: Pick<StateTransaction, "get">, address: StudioAddress): Promise<RightsRecord[]> {
 const placement = await readStudioPlacement(reader, address);
 const layers = [
  ...(placement?.chain ?? []).map((project) => ({ kind: "project" as const, projectId: project.projectId })),
  { kind: "production" as const, productionId: address.productionId },
 ];
 const records = await readStudioRightsByLayer(reader, address.accountId, layers);
 return records.filter(({ layer, record }) => layer.kind === "project" || record.cites !== null).map(({ record }) => record);
}

function covers(records: readonly RightsRecord[], speakers: readonly { readonly id: string; readonly name: string; readonly role: string; readonly personId?: string }[], recordingId: string, at: string, terms: RightsRecord["terms"], cited?: readonly string[]): RightsRecord[] {
 return speakers.map((speaker, index) => {
  if (speaker.role !== "known_person" || !speaker.personId) throw new StudioRecordingRefused("consent_missing", consentLine(speaker.name, records, speaker.personId ?? "", false));
  // A new take is covered by the grant that is active for it. An earlier take that cites a withdrawn grant stays held on its own, and must not close intake.
  const use = { kind: "consent" as const, subject: speaker.personId, at, scope: "cue" as const, scopeId: recordingId, terms };
  const result = cited === undefined ? studioRightsGrantCovers(records, use) : studioRightsCover(records, { ...use, cites: cited[index]! });
  if (!result.covered) throw new StudioRecordingRefused(result.reason === "rights_withdrawn" ? "consent_withdrawn" : "consent_missing", consentLine(speaker.name, records, speaker.personId, result.reason === "rights_withdrawn", cited?.[index]));
  return result.grant;
 });
}

/** Buffer ledger writes until every transaction read has completed, including the shared rights index. */
function buffered(tx: StateTransaction): { tx: StateTransaction; flush(): void } {
 const pending = new Map<string, { kind: "create" | "set" | "delete"; value?: unknown }>();
 const view: StateTransaction = {
  async get<T>(path: string): Promise<T | null> {
   const item = pending.get(path);
   return item === undefined ? tx.get<T>(path) : item.kind === "delete" ? null : item.value as T;
  },
  create(path, value) { if (pending.has(path)) throw new StateConflict("duplicate buffered create"); pending.set(path, { kind: "create", value }); },
  set(path, value) { const prior = pending.get(path); pending.set(path, { kind: prior?.kind === "create" ? "create" : "set", value }); },
  delete(path) { pending.set(path, { kind: "delete" }); },
 };
 return { tx: view, flush() { for (const [path, item] of pending) { if (item.kind === "create") tx.create(path, item.value); else if (item.kind === "set") tx.set(path, item.value); else tx.delete(path); } } };
}

async function previousSetRevision(db: StateDatabase, address: StudioAddress, file: ArtifactRef, latest: number): Promise<number> {
 for (let revision = 1; revision <= latest; revision++) {
  const value = await readStudioArtifact(db, { ...address, artifactId: "recording-set", revision });
  const checked = validateRecordingSet(value?.content);
  if (checked.valid && checked.value.items.some((item) => item.file?.artifactId === file.artifactId && item.file.digest === file.digest)) return revision;
 }
 throw new StateConflict("recording is absent from its recording set history");
}

/** A take whose cited grant was withdrawn is never answered as the replacement; the person is told, in plain words, to record again. */
function refuseHeldDuplicate(held: Extract<StudioRecordingConsent, { readonly covered: false }>): never {
 const day = held.withdrawnAt === null ? null : new Date(held.withdrawnAt).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" });
 throw new StudioRecordingRefused(held.reason === "rights_withdrawn" ? "consent_withdrawn" : "consent_missing",
  held.reason === "rights_withdrawn"
   ? `This is the file whose consent was withdrawn${day === null ? "" : ` on ${day}`}. It stays held. Record it again and add the new file.`
   : "This file has no consent on record. Add the consent in the shared library first.");
}

export async function addStudioRecording(rt: StudioRuntime, address: StudioAddress, input: StudioRecordingInput): Promise<StudioRecordingAdded> {
 if (input.person.kind !== "person" || input.person.accountId !== address.accountId) throw new StudioRecordingRefused("not_found");
 const production = await rt.db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
 if (!production || production.id !== address.productionId || !isStudioState(production.state)) throw new StudioRecordingRefused("not_found");
 if (await productionMedium(rt.db, address) !== "audio") throw new StudioRecordingRefused("not_audio");
 if (!studioRecordingsOpen(rt.db)) throw new StudioRecordingRefused("recordings_closed", STUDIO_RECORDINGS_CLOSED_LINE);
 const head = await readStudioHead(rt.db, address);
 const run = head === null ? null : await loadStudioRun(rt.db, address, head);
 if (!run || run.run.stations.find((station) => station.slug === "intent")?.status !== "locked") throw new StudioRecordingRefused("not_started");
 const state = await loadStudioBindingState(rt.db, address, rt.release ?? null);
 const plan = studioAudioPlanOf(state);
 const recording = plan && localIdSchema.safeParse(input.recordingId).success ? recordingOf(plan, input.recordingId) : null;
 if (!plan || !recording) throw new StudioRecordingRefused("not_found");
 if (!/^[a-f0-9]{64}$/.test(input.hex) || createHash("sha256").update(input.bytes).digest("hex") !== input.hex) throw new StudioRecordingRefused("digest_mismatch");
 if (input.bytes.byteLength > STUDIO_RECORDING_MAX_BYTES) throw new StudioRecordingRefused("too_large");
 if (!STUDIO_RECORDING_MEDIA_TYPES.some((type) => type === input.mediaType)) throw new StudioRecordingRefused("not_audio_file");
 const speakers = studioAudioSpeakersOf(plan, recording);
 const at = new Date((rt.clock ?? Date.now)()).toISOString();
 const grants = covers(await consentRecords(rt.db, address), speakers, recording.id, at, await studioConsentUseTerms(rt.db, address));
 const epoch = (await assertStudioWorkActive(rt.db, address)).epoch;
 if (!rt.media) throw new StateConflict("recording media store unavailable");
 const digest = `sha256:${input.hex}`;
 for (let attempt = 0; attempt < 5; attempt++) {
  const fence = await studioArtifactFence(rt.db, address);
  const currentPlan = studioAudioPlanOf(await loadStudioBindingState(rt.db, address, rt.release ?? null));
  if (!currentPlan || studioDigest(currentPlan) !== studioDigest(plan)) throw new StateConflict("recording plan changed");
  const guard = async (tx: StateTransaction) => {
   await assertStudioWorkActive(tx, address, epoch);
   if (canonicalStateJson(await readStudioHead(tx, address)) !== canonicalStateJson(head)) throw new StateConflict("recording intent changed");
   if (await studioArtifactFence(tx, address) !== fence) throw new StateConflict("recording artifacts changed");
   const [records, terms] = await Promise.all([consentRecords(tx, address), studioConsentUseTerms(tx, address)]);
   const checkedAt = new Date((rt.clock ?? Date.now)()).toISOString();
   covers(records, speakers, recording.id, checkedAt, terms);
   covers(records, speakers, recording.id, checkedAt, terms, grants.map((grant) => grant.useId));
  };
  const artifacts = await loadStudioArtifacts(rt.db, address, ["recording", "recording-set"]);
  const recordings = artifacts.filter((item) => item.type === "recording" && item.artifactId.startsWith(`recording/${recording.id}/`));
  const duplicate = recordings.find((item) => item.digest === digest);
  const set = artifacts.find((item) => item.artifactId === "recording-set");
  if (duplicate && set) {
   // The same bytes are the same recording: answering with that take is only right while the take still has consent. Each use cites exactly one grant
   // (L-IJ-spec.md:333), a withdrawn grant holds the uses that cite it, and media is held by its digest, so the same bytes under a fresh grant would be held
   // as well. A held take is never answered as the replacement; the person is told, in plain words, to record again.
   const file: ArtifactRef = { artifactId: duplicate.artifactId, revision: duplicate.revision, digest: duplicate.digest };
   // Intake is refused above while recording is closed, so these two reads ask only about the take's own grant.
   const held = studioRecordingConsent(await consentRecords(rt.db, address), recording.id, file, at, plan, true);
   if (!held.covered) refuseHeldDuplicate(held);
   const setRevision = await previousSetRevision(rt.db, address, duplicate, set.revision);
   // The cited grant is read again in the transaction that answers with this take, so a withdrawal after the read above holds the answer.
   await rt.db.transaction(async (tx) => {
    await guard(tx);
    const checkedAt = new Date((rt.clock ?? Date.now)()).toISOString();
    const inside = studioRecordingConsent(await consentRecords(tx, address), recording.id, file, checkedAt, plan, true);
    if (!inside.covered) refuseHeldDuplicate(inside);
   });
   return { artifactId: duplicate.artifactId, revision: duplicate.revision, setRevision };
  }
  const ordinal = Math.max(0, ...recordings.map((item) => Number(item.artifactId.slice(`recording/${recording.id}/`.length)) || 0)) + 1;
  const artifactId = `recording/${recording.id}/${ordinal}`;
  const existing = set ? validateRecordingSet(set.content) : null;
  if (existing && !existing.valid) throw new StateConflict("invalid recording set");
  const priorItems = existing?.valid ? existing.value.items : [];
  const file: ArtifactRef = { artifactId, revision: 1, digest };
  const content: RecordingSet = { schemaVersion: 1, items: [...plan.recordings].sort((a, b) => a.order - b.order).map((item) => ({ recordingId: item.id, file: item.id === recording.id ? file : priorItems.find((entry) => entry.recordingId === item.id)?.file ?? null })) };
  const uses: RightsRecord[] = speakers.map((speaker, index) => {
   const grant = grants[index]!;
   const useId = `consent-${recording.id}-${ordinal}-${speaker.id}`;
   if (!recordIdSchema.safeParse(useId).success || speaker.role !== "known_person" || !speaker.personId) throw new StateConflict("recording consent identifier is invalid");
   return { schemaVersion: 1, useId, kind: "consent", subject: speaker.personId, scope: "cue", scopeId: recording.id, evidenceDigest: grant.evidenceDigest, terms: grant.terms, recordedBy: input.person, recordedAt: at, status: "active", withdrawnAt: null, withdrawnBy: null, cites: grant.useId };
  });
  try {
   const stored = await rt.media.store.put({ ...address, unitId: "audio", operation: `upload:${input.hex}`, workEpoch: epoch }, input.bytes, input.mediaType, guard, undefined, epoch);
   if (stored.digest !== digest) throw new StateConflict("stored recording digest changed");
   const fenced = await fenceStudioWorkDatabase(rt.db, address, epoch);
   const recordWrite = await prepareStudioArtifactWrite(fenced.db, { ...address, artifactId, type: "recording", baseRevision: null, content: null, digest, author: input.person, origin: "human_edit", summary: `Added recording ${recording.id}`, inputs: [], lineage: { from: "recording_intake" } });
   const setRefs = content.items.flatMap((item) => item.file ? [item.file] : []);
   const setWrite = await prepareStudioArtifactWrite(fenced.db, { ...address, artifactId: "recording-set", type: "recording-set", baseRevision: set?.revision ?? null, content, author: input.person, origin: "human_edit", summary: "Updated the recording set", inputs: setRefs, lineage: { from: "sources", refs: setRefs } });
   return await rt.db.transaction(async (tx) => {
    await guard(tx);
    const pending = buffered(tx);
    for (const use of uses) (await prepareStudioRightsInTransaction(pending.tx, address.accountId, { kind: "production", productionId: address.productionId }, use))();
    const recordingRevision = await prepareStudioArtifactRevision(pending.tx, recordWrite, at, epoch);
    const setRevision = await prepareStudioArtifactRevision(pending.tx, setWrite, at, epoch);
    const rightsIndex = await pending.tx.get(studioRightsIndexPath(address.accountId, { kind: "production", productionId: address.productionId }));
    const job = await prepareStudioTranscription(pending.tx, address, recording.id, file, epoch, plan.recordings.map((item) => item.id), rt.media?.tool != null);
    const discovery = await prepareStudioOpenWork(pending.tx, address, (rt.clock ?? Date.now)());
    job(); discovery();
    writePreparedStudioArtifactRevisions(pending.tx, [recordingRevision, setRevision], [], [...uses, rightsIndex, ...job.documents, ...discovery.documents]);
    pending.flush();
    return { artifactId, revision: recordingRevision.record.revision, setRevision: setRevision.record.revision };
   });
  } catch (error) {
   if (error instanceof StudioRecordingRefused || error instanceof StudioWorkStopped) throw error;
   if (!(error instanceof StateConflict) || attempt === 4) throw error;
  }
 }
 throw new StateConflict("recording could not be committed");
}
