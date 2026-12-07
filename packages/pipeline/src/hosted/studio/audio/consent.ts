import type { ProductionPlanAudioV1 } from "../../../../../core/src/production-plan-audio-v1.ts";
import { artifactTypeSchema, type ArtifactRef, type ArtifactType } from "../../../../../core/src/studio/common.ts";
import type { StudioReviewSource } from "../../../../../core/src/studio/review-media.ts";
import { validateStudioPointer, validateStudioRevision, type StudioPointer, type StudioRevision, type StudioRevisionCopySource } from "../../../../../core/src/studio/revision.ts";
import type { RightsRecord } from "../../../../../core/src/studio/rights.ts";
import { hostedProductionPath, type Production, type StateDatabase, type StateTransaction } from "../../production-state.ts";
import { studioArtifactFence } from "../artifact-store.ts";
import { STUDIO_RECORDING_DERIVED_TYPES } from "./lineage.ts";
import { productionMedium, readStudioCommission } from "../commission-store.ts";
import { studioArtifactIndexPath, studioArtifactPointerPath, studioArtifactRevisionPath, studioDigest, type StudioArtifactIndex, type StudioBindingState } from "../contract.ts";
import { loadStudioBindingState } from "../controller.ts";
import { STUDIO_ARTIFACT_INDEX_FORMAT } from "../kind.ts";
import type { StudioAddress } from "../controller-core.ts";
import { STUDIO_DEPENDENCY_GRAPH, type StudioArtifactTypeNode } from "../dependency-graph.ts";
import { ledgerRights } from "../production-rights.ts";
import { studioLayerArtifactRevisionPath } from "../scope-store.ts";
import { studioRightsCover } from "../rights-ledger.ts";
import { studioAudioPlanOf } from "./plan.ts";
import { STUDIO_RECORDINGS_CLOSED_LIBRARY, STUDIO_RECORDINGS_CLOSED_WORDS, studioRecordingsOpen } from "./recording-gate.ts";
import { readStudioAudioPlanProvenance, studioAudioPlanProvenancePath, type StudioAudioPlanProvenance, type StudioAudioPlanSource } from "./plan-provenance.ts";

export type StudioRecordingConsent = { readonly covered: true } | {
 readonly covered: false; readonly reason: "rights_missing" | "rights_withdrawn" | "recordings_closed"; readonly withdrawnAt: string | null;
};
const MISSING: StudioRecordingConsent = { covered: false, reason: "rights_missing", withdrawnAt: null };
const CLOSED: StudioRecordingConsent = { covered: false, reason: "recordings_closed", withdrawnAt: null };

export type StudioConsentHeldReason = Exclude<StudioRecordingConsent, { readonly covered: true }>["reason"];

/** The one place a hold reason becomes words: the line a held stage, the Recording page and Pages show in place of a take's words. */
export function studioConsentHeldLine(reason: StudioConsentHeldReason): string {
 return reason === "recordings_closed" ? STUDIO_RECORDINGS_CLOSED_WORDS : "Words withheld because consent is not on record.";
}

/** The Library's detail for a held take. */
export function studioConsentLibraryDetail(reason: StudioConsentHeldReason): string {
 return reason === "recordings_closed" ? STUDIO_RECORDINGS_CLOSED_LIBRARY : reason === "rights_withdrawn" ? "Consent withdrawn" : "Consent required";
}

type ProvenanceSource = StudioAudioPlanProvenance["inputs"][number]["sources"][number];
type ProvenanceReader = (reader: Pick<StateTransaction, "get">, address: StudioAddress, ref: ArtifactRef, record: StudioRevision) => Promise<readonly ProvenanceSource[] | null>;

/** Kinds here resolve their captured holders rather than the effective input references on the revision. */
const artifactProvenanceReaders: Readonly<Partial<Record<ArtifactType, ProvenanceReader>>> = {
 "production-plan": async (reader, address, ref, record) => {
  const provenance = readStudioAudioPlanProvenance(
   await reader.get(studioAudioPlanProvenancePath(address, ref.revision, ref.digest)), ref, record.inputs,
  );
  return provenance === null ? null : provenance.inputs.flatMap((input) => input.sources);
 },
};

function audioLineageTypeMatches(ref: ArtifactRef, type: ArtifactType): boolean {
 const namespace = ref.artifactId.split("/", 1)[0];
 switch (namespace) {
  case "production-plan": case "recording": case "transcript": case "scratch-narration": case "temp-score": case "voice-take": case "score-take": case "sound":
   return namespace === type;
  default:
   return true;
 }
}

const GENERATED_AUDIO_TYPES: Readonly<Partial<Record<ArtifactType, true>>> = {
 "scratch-narration": true, "temp-score": true, "voice-take": true, "score-take": true, sound: true,
};
const PLAN_BOUND_TRANSFORMS: Readonly<Partial<Record<ArtifactType, true>>> = {
 "scratch-narration": true, "temp-score": true,
};

/** An edit may name only the immediately replaced revision of the same layer. */
export function studioSameLayerBase(record: StudioRevision, input: ArtifactRef): boolean {
 return record.parentRevision !== null && record.baseDigest !== null && input.artifactId === record.artifactId
  && input.revision === record.parentRevision && input.digest === record.baseDigest && input.revision < record.revision;
}

/** Remove one cross-production copy; any other input must be the single same-layer base. */
function projectBaseRefs(record: StudioRevision): ArtifactRef[] | null {
 const copy = record.copiedFrom;
 const inputs = record.inputs ?? [];
 const copyIndex = copy === undefined ? -1 : inputs.findIndex((input) => input.artifactId === copy.artifactId && input.revision === copy.revision && input.digest === copy.digest);
 const remaining = inputs.filter((_, index) => index !== copyIndex);
 if (remaining.length === 0) return [];
 if (remaining.length !== 1 || !studioSameLayerBase(record, remaining[0]!)) return null;
 return remaining;
}

/**
 * A take needs both its recorded intake uses and every speaker in the current plan. While recording is closed a take is held
 * even when its consent covers it; a withdrawn or missing consent is reported as such first.
 */
export function studioRecordingConsent(records: readonly RightsRecord[], recordingId: string, file: ArtifactRef, at: string, plan: ProductionPlanAudioV1 | null, recordingsOpen: boolean): StudioRecordingConsent {
 const coverage = studioRecordingRightsConsent(records, recordingId, file, at, plan);
 return coverage.covered && !recordingsOpen ? CLOSED : coverage;
}

function studioRecordingRightsConsent(records: readonly RightsRecord[], recordingId: string, file: ArtifactRef, at: string, plan: ProductionPlanAudioV1 | null): StudioRecordingConsent {
 const prefix = `recording/${recordingId}/`;
 const ordinal = file.artifactId.startsWith(prefix) ? file.artifactId.slice(prefix.length) : "";
 const recording = plan?.recordings.find((item) => item.id === recordingId);
 if (!/^[1-9][0-9]*$/.test(ordinal) || !plan || !recording || recording.speakerIds.length === 0) return MISSING;
 const usePrefix = `consent-${recordingId}-${ordinal}-`;
 const originals = records.filter((use) => use.useId.startsWith(usePrefix) && use.useId.length > usePrefix.length && use.kind === "consent" && use.cites !== null && use.scope === "cue" && use.scopeId === recordingId && !use.replaces);
 if (originals.length === 0) return MISSING;
 let missing: StudioRecordingConsent | null = null;
 for (const speakerId of recording.speakerIds) {
  const speaker = plan.cast.find((member) => member.id === speakerId);
  if (!speaker || speaker.role !== "known_person") { missing = MISSING; continue; }
  const id = `consent-${recordingId}-${ordinal}-${speakerId}`;
  const uses = records.filter((record) => record.useId === id && record.kind === "consent" && record.subject === speaker.personId && record.cites !== null && record.scope === "cue" && record.scopeId === recordingId);
  if (uses.length !== 1) { missing = MISSING; continue; }
  if (!originals.includes(uses[0]!)) originals.push(uses[0]!);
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

type LinkedConsentPlan = { readonly productionId: string; readonly plan: ProductionPlanAudioV1 | null; readonly fence: string };
export type StudioAudioConsentSnapshot = { readonly medium: "picture" } | {
 /**
  * `fence` is the production's whole artifact fence, for a view that must match what it was read against. `consentFence` leaves out the types made from
  * recordings, which cannot change the plan the snapshot holds: a transcript or a render written while a copy is made must not fail the copy.
  */
 readonly medium: "audio"; readonly plan: ProductionPlanAudioV1 | null; readonly fence: string; readonly consentFence: string;
 readonly linked: readonly LinkedConsentPlan[];
 /** Whether recording was open when the snapshot was taken. Only `captureStudioAudioConsent` sets it. */
 readonly recordingsOpen: boolean;
};

/** Hydrate source-production plans outside the transaction; each source fence is checked before its lineage is used. */
export async function captureStudioAudioConsent(db: StateDatabase, address: StudioAddress, scope?: StudioAudioConsentScope): Promise<StudioAudioConsentSnapshot> {
 if ((await readStudioCommission(db, address))?.medium !== "audio") return { medium: "picture" };
 const linked: LinkedConsentPlan[] = [];
 const pending = [address.productionId];
 const productions = new Set<string>();
 let primary: LinkedConsentPlan | null = null;
 let primaryConsentFence = "";
 while (pending.length > 0 && productions.size < 64) {
  const productionId = pending.pop()!;
  if (productions.has(productionId)) continue;
  productions.add(productionId);
  const current = { accountId: address.accountId, productionId };
  const fence = await studioArtifactFence(db, current);
  if (productionId === address.productionId) primaryConsentFence = await studioArtifactFence(db, current, STUDIO_RECORDING_DERIVED_TYPES);
  let state: StudioBindingState;
  try { state = await loadStudioBindingState(db, current); }
  catch (error) {
   if (productionId === address.productionId) throw error;
   continue;
  }
  const captured = { productionId, fence, plan: studioAudioPlanOf(state) };
  if (productionId === address.productionId) primary = captured; else linked.push(captured);
  const sources: StudioAudioPlanSource[] = [];
  if (productionId === address.productionId && scope !== undefined) {
   const indexed = await indexedMediaRefs(db, address, scope.digests);
   for (const ref of [...scope.refs, ...(indexed ?? [])]) sources.push({ layer: { kind: "production", productionId }, ...ref });
   for (const source of scope.sources ?? []) sources.push(source);
  }
  for (const rows of state.layers?.sources.values() ?? []) {
   for (const { layer, artifactId, revision, digest } of rows) sources.push({ layer, artifactId, revision, digest });
  }
  for (const { artifactId, revision, digest } of state.artifacts.values()) {
   sources.push({ layer: { kind: "production", productionId }, artifactId, revision, digest });
  }
  for (const artifact of state.artifacts.values()) {
   const readProvenance = artifactProvenanceReaders[artifact.type];
   if (readProvenance === undefined) continue;
   for (let revision = 1; revision <= artifact.revision; revision++) {
    const record = await db.get<StudioRevision>(studioArtifactRevisionPath(address.accountId, productionId, artifact.artifactId, revision));
    if (!record || !validateStudioRevision(record).valid || record.type !== artifact.type || record.artifactId !== artifact.artifactId || record.revision !== revision) continue;
    const ref = { artifactId: record.artifactId, revision, digest: record.digest };
    const recorded = await readProvenance(db, current, ref, record);
    if (recorded !== null) sources.push(...recorded);
   }
  }
  const seen = new Set<string>();
  while (sources.length > 0 && seen.size < 4096) {
   const source = sources.pop()!;
   if (source.layer.kind === "production" && source.layer.productionId !== productionId) pending.push(source.layer.productionId);
   const key = JSON.stringify([source.layer, source.artifactId, source.revision, source.digest]);
   if (seen.has(key)) continue;
   seen.add(key);
   const path = source.layer.kind === "project"
    ? studioLayerArtifactRevisionPath(address.accountId, source.layer, source.artifactId, source.revision)
    : studioArtifactRevisionPath(address.accountId, source.layer.productionId, source.artifactId, source.revision);
   const record = await db.get<StudioRevision>(path);
   if (!record || !validateStudioRevision(record).valid || record.artifactId !== source.artifactId || record.revision !== source.revision || record.digest !== source.digest) continue;
   if (record.copiedFrom !== undefined) {
    const copy = record.copiedFrom;
    if (copy.productionId !== productionId) pending.push(copy.productionId);
    sources.push({ layer: { kind: "production", productionId: copy.productionId }, artifactId: copy.artifactId, revision: copy.revision, digest: copy.digest });
   }
   if (source.layer.kind === "production") {
    const readProvenance = artifactProvenanceReaders[record.type];
    if (readProvenance === undefined) {
     for (const input of record.inputs ?? []) sources.push({ layer: source.layer, ...input });
    } else {
     const recorded = await readProvenance(db, { accountId: address.accountId, productionId: source.layer.productionId }, source, record);
     if (recorded !== null) sources.push(...recorded);
    }
   } else {
    for (const base of projectBaseRefs(record) ?? []) sources.push({ layer: source.layer, ...base });
   }
  }
 }
 if (primary === null) throw new Error("audio consent binding unavailable");
 return { medium: "audio", plan: primary.plan, fence: primary.fence, consentFence: primaryConsentFence, linked, recordingsOpen: studioRecordingsOpen(db) };
}

/** Production refs and digests, plus validated layer holders and their immutable copy chains. */
export type StudioAudioConsentScope = { readonly refs: readonly ArtifactRef[]; readonly digests: readonly string[]; readonly sources?: readonly ProvenanceSource[] | undefined };
type StudioCopiedConsentLink = {
 readonly address: StudioAddress; readonly snapshot: StudioAudioConsentSnapshot;
 readonly scope: StudioAudioConsentScope; readonly recordDigest: string;
};
export type StudioCopiedConsent = { readonly links: readonly StudioCopiedConsentLink[]; readonly complete: boolean };

/** Follow each immutable copy, checking the medium and recording lineage of its own production. */
export async function captureStudioCopiedConsent(db: StateDatabase, accountId: string, revision: StudioRevision): Promise<StudioCopiedConsent | null> {
 let copy = revision.copiedFrom;
 if (copy === undefined) return null;
 const links: StudioCopiedConsentLink[] = [];
 const seen = new Set<string>();
 while (copy !== undefined) {
  const key = JSON.stringify([copy.productionId, copy.artifactId, copy.revision, copy.digest]);
  if (seen.has(key) || seen.size >= 64) return { links, complete: false };
  seen.add(key);
  const address: StudioAddress = { accountId, productionId: copy.productionId };
  const ref = { artifactId: copy.artifactId, revision: copy.revision, digest: copy.digest };
  const path = studioArtifactRevisionPath(accountId, address.productionId, ref.artifactId, ref.revision);
  const [record, production]: [StudioRevision | null, Production | null] = await Promise.all([db.get<StudioRevision>(path), db.get<Production>(hostedProductionPath(accountId, address.productionId))]);
  if (!production || production.id !== address.productionId || !record || !validateStudioRevision(record).valid
   || !audioLineageTypeMatches(ref, record.type) || record.artifactId !== ref.artifactId || record.revision !== ref.revision || record.digest !== ref.digest) {
   return { links, complete: false };
  }
  const scope = { refs: [ref], digests: [] };
  links.push({ address, scope, snapshot: await captureStudioAudioConsent(db, address, scope), recordDigest: studioDigest(record) });
  copy = record.copiedFrom;
 }
 return { links, complete: true };
}

export async function studioCopiedConsent(reader: Pick<StateTransaction, "get">, fence: StudioCopiedConsent | null, at: string): Promise<StudioRecordingConsent> {
 if (fence === null) return { covered: true };
 if (!fence.complete) return MISSING;
 for (const link of fence.links) {
  const ref = link.scope.refs[0]!;
  const [record, production] = await Promise.all([
   reader.get<StudioRevision>(studioArtifactRevisionPath(link.address.accountId, link.address.productionId, ref.artifactId, ref.revision)),
   reader.get<Production>(hostedProductionPath(link.address.accountId, link.address.productionId)),
  ]);
  if (!production || production.id !== link.address.productionId || !record || studioDigest(record) !== link.recordDigest) return MISSING;
  const consent = await studioAudioReviewConsent(reader, link.address, at, link.snapshot, link.scope);
  if (!consent.covered) return consent;
 }
 return { covered: true };
}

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
export async function studioAudioConsentHold(reader: Pick<StateTransaction, "get">, address: StudioAddress, at: string, plan: ProductionPlanAudioV1 | null, scope: StudioAudioConsentScope, linked: readonly LinkedConsentPlan[], recordingsOpen: boolean): Promise<StudioRecordingConsent> {
 if (await productionMedium(reader, address) !== "audio") return { covered: true };
 const index = await reader.get<StudioArtifactIndex>(studioArtifactIndexPath(address.accountId, address.productionId, "recording"));
 if (index !== null && (index.format !== STUDIO_ARTIFACT_INDEX_FORMAT || index.type !== "recording" || !index.entries || typeof index.entries !== "object" || Array.isArray(index.entries))) return MISSING;
 const recordings = new Map<string, { readonly productionId: string; readonly ref: ArtifactRef }>();
 const checkedSources = new Set<string>();
 const sourceMedia = new Map<string, boolean>([[address.productionId, true]]);
 const ledgers = new Map<string, RightsRecord[]>();
 let closed: StudioRecordingConsent | null = null;
 if (scope.sources?.some((source) => !source.complete)) return MISSING;

 async function recordingCoverage(productionId: string, file: ArtifactRef): Promise<StudioRecordingConsent> {
  let records = ledgers.get(productionId);
  if (records === undefined) {
   const pointer = await reader.get<StudioPointer>(studioArtifactPointerPath(address.accountId, productionId, "recording-set"));
   if (pointer !== null) {
    if (!validateStudioPointer(pointer).valid || pointer.artifactId !== "recording-set" || pointer.type !== "recording-set") return MISSING;
    const set = await reader.get<StudioRevision>(studioArtifactRevisionPath(address.accountId, productionId, "recording-set", pointer.revision));
    if (set === null || !validateStudioRevision(set).valid || set.artifactId !== "recording-set" || set.type !== "recording-set" || set.revision !== pointer.revision || set.digest !== pointer.digest || set.inputs === undefined) return MISSING;
   }
   records = await ledgerRights(reader, { accountId: address.accountId, productionId });
   ledgers.set(productionId, records);
  }
  const match = /^recording\/([A-Za-z0-9][A-Za-z0-9._-]*)\/([1-9][0-9]*)$/.exec(file.artifactId);
  if (!match) return MISSING;
  const sourcePlan = productionId === address.productionId ? plan : linked.find((item) => item.productionId === productionId)?.plan ?? null;
  const coverage = studioRecordingConsent(records, match[1]!, file, at, sourcePlan, recordingsOpen);
  // A closed gate does not end the walk: a later take whose consent is withdrawn or missing is the more specific answer.
  if (!coverage.covered && coverage.reason === "recordings_closed") { closed ??= coverage; return { covered: true }; }
  return coverage;
 }

 type Visit = { ref: ArtifactRef; productionId: string; source?: StudioAudioPlanSource; copies?: readonly StudioRevisionCopySource[]; depth: number };
 type Result = { consent: StudioRecordingConsent; height: number; copies: readonly StudioRevisionCopySource[] };
 const missing: Result = { consent: MISSING, height: 0, copies: [] };
 const active = new Set<string>();
 const counted = new Set<string>();
 const completed = new Map<string, Result>();
 const sameCopies = (expected: readonly StudioRevisionCopySource[] | undefined, actual: readonly StudioRevisionCopySource[]) =>
  expected === undefined || (expected.length === actual.length && expected.every((copy, index) => {
   const other = actual[index]!;
   return copy.productionId === other.productionId && copy.artifactId === other.artifactId && copy.revision === other.revision && copy.digest === other.digest;
  }));

 async function visit({ ref, productionId, source, copies, depth }: Visit): Promise<Result> {
  const layer = source?.layer ?? { kind: "production" as const, productionId };
  if (layer.kind === "production" && layer.productionId !== productionId) return missing;
  const key = JSON.stringify([layer, ref.artifactId, ref.revision, ref.digest]);
  // A project holder can be reached under different productions, whose media and plans differ.
  const contextKey = layer.kind === "project" ? JSON.stringify([key, productionId]) : key;
  if (depth >= 64 || active.has(key)) return missing;
  const previous = completed.get(contextKey);
  if (previous !== undefined) return depth + previous.height >= 64 || !sameCopies(copies, previous.copies) ? missing : previous;
  if (!counted.has(key)) {
   counted.add(key);
   if (counted.size > 4096) return missing;
  }
  active.add(key);
  try {
   if (productionId !== address.productionId && !checkedSources.has(productionId)) {
    const snapshot = linked.find((item) => item.productionId === productionId);
    const production = await reader.get<Production>(hostedProductionPath(address.accountId, productionId));
    if (!production || production.id !== productionId) return missing;
    if (!snapshot || await studioArtifactFence(reader, { accountId: address.accountId, productionId }) !== snapshot.fence) return missing;
    checkedSources.add(productionId);
   }
   const path = layer.kind === "project"
    ? studioLayerArtifactRevisionPath(address.accountId, layer, ref.artifactId, ref.revision)
    : studioArtifactRevisionPath(address.accountId, productionId, ref.artifactId, ref.revision);
   const record = await reader.get<StudioRevision>(path);
   if (record === null || !validateStudioRevision(record).valid || !audioLineageTypeMatches(ref, record.type) || record.artifactId !== ref.artifactId || record.revision !== ref.revision || record.digest !== ref.digest) return missing;
   if ((record.origin === "generation" && GENERATED_AUDIO_TYPES[record.type] === true) ||
    (record.origin === "transform" && PLAN_BOUND_TRANSFORMS[record.type] === true)) {
    let audio = sourceMedia.get(productionId);
    if (audio === undefined) {
     audio = await productionMedium(reader, { accountId: address.accountId, productionId }) === "audio";
     sourceMedia.set(productionId, audio);
    }
    if (audio && !record.inputs?.some((input) => input.artifactId === "production-plan")) return missing;
   }
   const copy = record.copiedFrom;
   if (copies !== undefined) {
    const expected = copies[0];
    if (copy === undefined ? expected !== undefined : expected === undefined || copy.productionId !== expected.productionId || copy.artifactId !== expected.artifactId || copy.revision !== expected.revision || copy.digest !== expected.digest) return missing;
   }
   let height = 0;
   let copyChain: readonly StudioRevisionCopySource[] = [];
   if (copy !== undefined) {
    const result = await visit({
     ref: { artifactId: copy.artifactId, revision: copy.revision, digest: copy.digest },
     productionId: copy.productionId, depth: depth + 1, ...(copies === undefined ? {} : { copies: copies.slice(1) }),
    });
    if (!result.consent.covered) return result;
    height = 1 + result.height;
    copyChain = [copy, ...result.copies];
   }
   const readProvenance = artifactProvenanceReaders[record.type];
   if (readProvenance !== undefined) {
    if (layer.kind !== "production") return missing;
    const recorded = await readProvenance(reader, { accountId: address.accountId, productionId }, ref, record);
    if (recorded === null) return missing;
    for (const row of recorded) {
     if (!row.complete) return missing;
     const result = await visit({ ref: { artifactId: row.artifactId, revision: row.revision, digest: row.digest }, productionId: row.layer.kind === "production" ? row.layer.productionId : productionId, source: row, copies: row.copies, depth: depth + 1 });
     if (!result.consent.covered) return result;
     height = Math.max(height, 1 + result.height);
    }
   } else if (layer.kind === "project") {
    if ((record.type === "recording" || record.type === "transcript") && copy !== undefined && !copy.artifactId.startsWith(`${record.type}/`)) return missing;
    const bases = projectBaseRefs(record);
    if (bases === null || ((record.type === "recording" || record.type === "transcript") && copy === undefined)) return missing;
    for (const base of bases) {
     const result = await visit({ ref: base, productionId, source: { layer, ...base }, depth });
     if (!result.consent.covered) return result;
     height = Math.max(height, result.height);
    }
   } else {
    if (record.type === "transcript") {
     const match = /^transcript\/([A-Za-z0-9][A-Za-z0-9._-]*)\/([1-9][0-9]*)$/.exec(record.artifactId);
     if (!match || !record.inputs?.some((input) => input.artifactId === `recording/${match[1]}/${match[2]}`)) return missing;
    }
    if (record.type === "recording") {
     const consent = await recordingCoverage(productionId, ref);
     if (!consent.covered) return { consent, height, copies: copyChain };
     recordings.set(key, { productionId, ref });
    } else {
     const remaining = (record.inputs ?? []).filter((input) => copy === undefined || input.artifactId !== copy.artifactId || input.revision !== copy.revision || input.digest !== copy.digest);
     for (const input of remaining) {
      const result = await visit({ ref: input, productionId, depth: depth + 1 });
      if (!result.consent.covered) return result;
      height = Math.max(height, 1 + result.height);
     }
    }
   }
   const result: Result = { consent: { covered: true }, height, copies: copyChain };
   completed.set(contextKey, result);
   return result;
  } finally {
   active.delete(key);
  }
 }
 const roots: Visit[] = [
  ...scope.refs.map((ref) => ({ ref, productionId: address.productionId, depth: 0 })),
  ...(scope.sources ?? []).map((source) => ({ ref: { artifactId: source.artifactId, revision: source.revision, digest: source.digest }, productionId: source.layer.kind === "production" ? source.layer.productionId : address.productionId, source, copies: source.copies, depth: 0 })),
 ];
 for (const root of roots) {
  const result = await visit(root);
  if (!result.consent.covered) return result.consent;
 }
 // Programs can include raw recordings independently of the track's revision lineage.
 for (const digest of new Set(scope.digests)) {
  if ([...recordings.values()].some((recording) => recording.productionId === address.productionId && recording.ref.digest === digest)) continue;
  for (const [artifactId, entry] of Object.entries(index?.entries ?? {})) {
   if (!entry || typeof entry !== "object") return MISSING;
   if (entry.digest !== digest) continue;
   if (!/^recording\/[A-Za-z0-9][A-Za-z0-9._-]*\/[1-9][0-9]*$/.test(artifactId) || !Number.isSafeInteger(entry.revision) || entry.revision < 1) return MISSING;
   const ref = { artifactId, revision: entry.revision, digest };
   const record = await reader.get<StudioRevision>(studioArtifactRevisionPath(address.accountId, address.productionId, artifactId, ref.revision));
   if (record === null || !validateStudioRevision(record).valid || record.type !== "recording" || record.artifactId !== artifactId || record.revision !== ref.revision || record.digest !== digest) return MISSING;
   const coverage = await recordingCoverage(address.productionId, ref);
   if (!coverage.covered) return coverage;
   recordings.set(JSON.stringify([address.productionId, artifactId, ref.revision, digest]), { productionId: address.productionId, ref });
  }
 }
 // A later take whose consent is withdrawn or missing is the more specific answer than a closed gate: the walk above returns it first.
 return closed ?? { covered: true };
}

/** Picture productions do not acquire an audio recording consent gate. */
export async function studioAudioReviewConsent(reader: Pick<StateTransaction, "get">, address: StudioAddress, at: string, snapshot: StudioAudioConsentSnapshot, scope: StudioAudioConsentScope): Promise<StudioRecordingConsent> {
 const commission = await readStudioCommission(reader, address);
 if (commission?.medium !== "audio") return { covered: true };
 if (snapshot.medium !== "audio" || await studioArtifactFence(reader, address, STUDIO_RECORDING_DERIVED_TYPES) !== snapshot.consentFence) return MISSING;
 const indexed = await indexedMediaRefs(reader, address, scope.digests);
 if (indexed === null) return MISSING;
 return studioAudioConsentHold(reader, address, at, snapshot.plan, { refs: [...scope.refs, ...indexed], digests: scope.digests, ...(scope.sources === undefined ? {} : { sources: scope.sources }) }, snapshot.linked, snapshot.recordingsOpen);
}


/** Resolve all indexed historical media revisions carrying any of these bytes. */
async function indexedMediaRefs(reader: Pick<StateTransaction, "get">, address: StudioAddress, digests: readonly string[]): Promise<ArtifactRef[] | null> {
 const wanted = new Set(digests);
 if (wanted.size === 0) return [];
 const mediaTypes = artifactTypeSchema.options.filter((type) =>
  (STUDIO_DEPENDENCY_GRAPH().artifactTypes as Readonly<Record<string, StudioArtifactTypeNode>>)[type]?.form === "media");
 const indexes = await Promise.all(mediaTypes.map((type) => reader.get<StudioArtifactIndex>(studioArtifactIndexPath(address.accountId, address.productionId, type))));
 const candidates: { readonly artifactId: string; readonly type: typeof mediaTypes[number]; readonly revision: number; readonly latest: number; readonly digest: string }[] = [];
 for (const [position, type] of mediaTypes.entries()) {
  const index = indexes[position];
  if (index === null) continue;
  if (!index || index.format !== STUDIO_ARTIFACT_INDEX_FORMAT || index.type !== type || !index.entries || typeof index.entries !== "object" || Array.isArray(index.entries)) return null;
  for (const [artifactId, entry] of Object.entries(index.entries)) {
   if (!entry || typeof entry !== "object" || !Number.isSafeInteger(entry.revision) || entry.revision < 1 || typeof entry.digest !== "string") return null;
   for (let revision = 1; revision <= entry.revision; revision++) {
    if (revision === entry.revision && !wanted.has(entry.digest)) continue;
    candidates.push({ artifactId, type, revision, latest: entry.revision, digest: entry.digest });
   }
  }
 }
 const records = await Promise.all(candidates.map((entry) => reader.get<StudioRevision>(studioArtifactRevisionPath(address.accountId, address.productionId, entry.artifactId, entry.revision))));
 const refs: ArtifactRef[] = [];
 for (const [position, entry] of candidates.entries()) {
  const record = records[position];
  if (!record || !validateStudioRevision(record).valid || record.artifactId !== entry.artifactId || record.type !== entry.type || record.revision !== entry.revision || (entry.revision === entry.latest && record.digest !== entry.digest)) return null;
  if (wanted.has(record.digest)) refs.push({ artifactId: entry.artifactId, revision: entry.revision, digest: record.digest });
 }
 return refs;
}

/** Providers cannot be given recording or transcript material, even while its consent is active. */
export async function studioProviderInputHasRecording(reader: Pick<StateTransaction, "get">, address: StudioAddress, scope: StudioAudioConsentScope): Promise<boolean> {
 const indexed = await indexedMediaRefs(reader, address, scope.digests);
 if (indexed === null) return true;
 if (await productionMedium(reader, address) !== "audio") {
  const pending = [...scope.refs, ...indexed], visited = new Set<string>();
  while (pending.length > 0) {
   const ref = pending.pop()!;
   if (ref.artifactId.startsWith("recording/") || ref.artifactId.startsWith("transcript/")) return true;
   const key = JSON.stringify([ref.artifactId, ref.revision, ref.digest]);
   if (visited.has(key)) continue;
   visited.add(key);
   const record = await reader.get<StudioRevision>(studioArtifactRevisionPath(address.accountId, address.productionId, ref.artifactId, ref.revision));
   if (record === null || !validateStudioRevision(record).valid || record.artifactId !== ref.artifactId || record.revision !== ref.revision || record.digest !== ref.digest) return true;
   if (record.type === "recording" || record.type === "transcript") return true;
   pending.push(...record.inputs ?? []);
  }
  return false;
 }
 if (scope.sources?.some((source) => !source.complete)) return true;
 const pending: { ref: ArtifactRef; productionId: string; source?: StudioAudioPlanSource; copies?: readonly StudioRevisionCopySource[]; ancestors: readonly string[]; depth: number }[] = [
  ...[...scope.refs, ...indexed].map((ref) => ({ ref, productionId: address.productionId, ancestors: [], depth: 0 })),
  ...(scope.sources ?? []).map((source) => ({ ref: { artifactId: source.artifactId, revision: source.revision, digest: source.digest }, productionId: source.layer.kind === "production" ? source.layer.productionId : address.productionId, source, copies: source.copies, ancestors: [], depth: 0 })),
 ];
 const media = new Map<string, boolean>();
 let traversed = 0;
 while (pending.length > 0) {
  const { ref, productionId, source, copies, ancestors, depth } = pending.pop()!;
  const type = ref.artifactId.split("/", 1)[0]!;
  if (type === "recording" || type === "transcript") return true;
  const layer = source?.layer ?? { kind: "production" as const, productionId };
  if (layer.kind === "production" && layer.productionId !== productionId) return true;
  const key = JSON.stringify([layer, ref.artifactId, ref.revision, ref.digest]);
  if (depth >= 64 || ancestors.includes(key) || ++traversed > 4096) return true;
  const path = layer.kind === "project"
   ? studioLayerArtifactRevisionPath(address.accountId, layer, ref.artifactId, ref.revision)
   : studioArtifactRevisionPath(address.accountId, productionId, ref.artifactId, ref.revision);
  const record = await reader.get<StudioRevision>(path);
  if (record === null || !validateStudioRevision(record).valid || !audioLineageTypeMatches(ref, record.type) || record.artifactId !== ref.artifactId || record.revision !== ref.revision || record.digest !== ref.digest) return true;
  if (record.type === "recording" || record.type === "transcript") return true;
  const nextAncestors = [...ancestors, key];
  const copy = record.copiedFrom;
  if (copies !== undefined) {
   const expected = copies[0];
   if (copy === undefined ? expected !== undefined : expected === undefined || copy.productionId !== expected.productionId || copy.artifactId !== expected.artifactId || copy.revision !== expected.revision || copy.digest !== expected.digest) return true;
  }
  if (copy !== undefined) pending.push({
   ref: { artifactId: copy.artifactId, revision: copy.revision, digest: copy.digest }, productionId: copy.productionId, ancestors: nextAncestors, depth: depth + 1,
   ...(copies === undefined ? {} : { copies: copies.slice(1) }),
  });
  let audio = media.get(productionId);
  if (audio === undefined) {
   audio = await productionMedium(reader, { accountId: address.accountId, productionId }) === "audio";
   media.set(productionId, audio);
  }
  if (audio && ((record.origin === "generation" && GENERATED_AUDIO_TYPES[record.type] === true) ||
   (record.origin === "transform" && PLAN_BOUND_TRANSFORMS[record.type] === true)) && !record.inputs?.some((input) => input.artifactId === "production-plan")) return true;
  const readProvenance = audio ? artifactProvenanceReaders[record.type] : undefined;
  if (readProvenance !== undefined) {
   if (layer.kind !== "production") return true;
   const recorded = await readProvenance(reader, { accountId: address.accountId, productionId }, ref, record);
   if (recorded === null) return true;
   for (const row of recorded) {
    if (!row.complete) return true;
    pending.push({ ref: { artifactId: row.artifactId, revision: row.revision, digest: row.digest }, productionId: row.layer.kind === "production" ? row.layer.productionId : productionId, source: row, copies: row.copies, ancestors: nextAncestors, depth: depth + 1 });
   }
   continue;
  }
  if (layer.kind === "project") {
   const bases = projectBaseRefs(record);
   if (bases === null) return true;
   for (const base of bases) pending.push({ ref: base, productionId, source: { layer, ...base }, ancestors: nextAncestors, depth });
   continue;
  }
  const remaining = (record.inputs ?? []).filter((input) => copy === undefined || input.artifactId !== copy.artifactId || input.revision !== copy.revision || input.digest !== copy.digest);
  for (const input of remaining) pending.push({ ref: input, productionId, ancestors: nextAncestors, depth: depth + 1 });
 }
 return false;
}

/** Digest-only store reads use the same decision as artifact-scoped response fences. */
export async function studioAudioDigestConsent(db: StateDatabase, address: StudioAddress, digest: string, clock: () => number = Date.now): Promise<StudioRecordingConsent> {
 const snapshot = await captureStudioAudioConsent(db, address);
 if (snapshot.medium !== "audio") return { covered: true };
 return db.transaction((tx) => studioAudioReviewConsent(tx, address, new Date(clock()).toISOString(), snapshot, { refs: [], digests: [digest] }));
}
