import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { artifactTypeSchema, engineGateSchema, type ArtifactRef, type ArtifactType, type CreativeStation } from "../../../../core/src/studio/common.ts";
import { omitHeldBridgeRequests } from "./joins/reader-scope.ts";
import { validateBrief } from "../../../../core/src/studio/documents/brief.ts";
import { validateConstraints } from "../../../../core/src/studio/documents/constraints.ts";
import type { StudioCommission } from "../../../../core/src/studio/commission.ts";
import { sharedAssetDefinitionOf } from "../../../../core/src/studio/shared-assets.ts";
import { studioAgentCandidateHeadSchema, studioAgentCandidateSchema, studioAgentWorkRecordSchema, type StudioAgentCandidate, type StudioAgentContext, type StudioAgentHoldMedia, type StudioAgentWorkRecord } from "../../../../core/src/studio/agent-work.ts";
import { isStudioReviewPermanentCode, REVIEW_WHOLE_AUDIO_MAX_BYTES, studioReviewRenditionFile, type StudioReviewItems } from "../../../../core/src/studio/review-media.ts";
import { hostedActionPath, StateConflict, type Action, type Json } from "../production-state.ts";
import { canonicalStateJson, loadJsonValue, StateValueIntegrityError } from "../state-values.ts";
import { readAgentWork, readAgentWorkIndex, agentCandidateHeadPath, agentCandidatePath } from "./agent-records.ts";
import { loadStudioAgentTasks } from "./agent-instructions.ts";
import { studioAgentTaskForMedium } from "../../../../core/src/studio/agent-task.ts";
import type { StudioAgentRunnerLease } from "./agent-ports.ts";
import type { StudioAgentWorkPorts } from "./agent-work.ts";
import type { StudioStageDefinition } from "../../../../core/src/studio/stage.ts";
import type { StageCall } from "../../../../core/src/studio/stage-call.ts";
import type { StudioProductionView } from "./controller.ts";
import { studioAudioReviewSourceScope, type StudioAudioConsentScope, type StudioAudioConsentSnapshot } from "./audio/consent.ts";
import { assertStudioConsentFence, prepareStudioConsentFence, studioConsentCovered, studioConsentWorkHeldDetail, StudioConsentHeld } from "./audio/consent-fence.ts";
import { studioContentLineage, studioRecordingRefsIn } from "./audio/lineage.ts";
import { assertStudioWorkActive } from "./resume-hold.ts";
import { readStudioCommission } from "./commission-store.ts";
import { shotUnit, studioArtifactRevisionPath, studioDigest, studioProductionScope, studioSubjectKey, studioUnitOf, type StudioArtifactSnapshot, type StudioBindingState, type StudioEffectiveSource, type StudioGateActionPayload, type StudioRuntime } from "./contract.ts";
import { STUDIO_AUDIO_STAGES, studioAudioUnitsOf } from "./production-audio-read.ts";
import { readStudioEffectiveDocument } from "./effective.ts";
import { studioProduction, type StudioAddress } from "./controller-core.ts";
import { parseStudioSelector, resolveStudioSelector, studioDecisionBinding, studioBoundInputs, studioEntrySnapshot, studioEvidenceNodes, studioGateBinding } from "./graph.ts";
import { STUDIO_DEPENDENCY_GRAPH } from "./dependency-graph.ts";
import { STUDIO_GATE_ACTION_FORMAT, STUDIO_GATE_ACTION_KIND } from "./kind.ts";
import type { StudioMediaStore } from "./media-ports.ts";
import type { StudioModelPart, StudioReviewRenditionRef } from "./model-call.ts";
import { HUMAN_CURRENCY_KEYS } from "./human-currency.ts";
import { loadStudioReviewItems, readStudioReviewSound, readStudioReviewSource, studioReviewMediaFor } from "./review-media.ts";
import { loadStageBindingSource, readStageCalls, stageBindingFrom, stageCallState, readStageNotes, readStageSourceFence, type StudioStageBinding, type StudioStageBindingSource, type StudioStageSourceFence } from "./stage-calls.ts";
import { effectiveStageDefinition, loadStudioStageRegistry, studioEvidenceStation, studioStageNotApplicable, type StudioStageRegistry, type StudioStageScope } from "./stage-registry.ts";
import { studioStageModuleFor } from "./stages/modules.ts";
import { studioStageInputsFor, studioTransitionsRole } from "./joins/applicability.ts";
import { loadStudioShotElementRegistry, studioShotElementOffer } from "./shot-elements.ts";

export type StudioAgentContextPart = StudioModelPart;
export type StudioAgentContextResult =
  | { readonly kind: "ready"; readonly context: StudioAgentContext; readonly parts: readonly StudioAgentContextPart[]; readonly evidence: readonly StudioReviewRenditionRef[]; readonly items: ReadonlyMap<string, StudioReviewItems>; readonly sourceFence: StudioStageSourceFence; readonly consent: StudioAgentConsentFence }
  | { readonly kind: "held"; readonly reason: "context_too_large" | "binding_unavailable"; readonly detail: string; readonly media?: StudioAgentHoldMedia; readonly consentScope?: StudioAudioConsentScope; readonly context?: StudioAgentContext; readonly sourceFence?: StudioStageSourceFence; readonly refusal?: StudioConsentHeld };
export type StudioAgentConsentFence = { readonly snapshot: StudioAudioConsentSnapshot; readonly scope: StudioAudioConsentScope };

type Item = StudioAgentContext["items"][number] & { readonly value: Json };
export type StudioAgentBaseDocument = { readonly artifactId: string; readonly revision: number | null; readonly digest: string; readonly type: ArtifactType; readonly content: Json };
const MAX_TEXT = 196_608;
const MAX_IMAGE = 2 * 1024 * 1024;
const MAX_VIDEO = 48 * 1024 * 1024;
const MAX_AUDIO = 24 * 1024 * 1024;
const IMAGE_TYPES: Readonly<Record<string, true>> = { "image/png": true, "image/jpeg": true, "image/webp": true };
export const STUDIO_AGENT_REVIEW_NOT_READY = "The review copy this reads is not ready.";
export const STUDIO_AGENT_REVIEW_UNUSABLE = "The review copy cannot be made from this source.";
export const STUDIO_AGENT_SPEECH_TOO_LONG = "This is too long for the studio to write down its words, so a connected assistant cannot read it.";
export const STUDIO_AGENT_SPEECH_UNAVAILABLE = "The studio could not write down the words in this, so a connected assistant cannot read it.";
export const STUDIO_AGENT_SPEECH_UNUSABLE = "The studio cannot write down the words in this, so a connected assistant cannot read it.";
export function isStudioAgentReadMaterialKind(kind: string): boolean {
  return kind === "subject" || kind === "media" || kind === "media-audio" || kind === "words" || kind === "no-speech" || kind === "no-sound" || /^strip-(?:[1-9]|1[0-9]|2[0-4])$/.test(kind);
}
const CONTRACTS = fileURLToPath(new URL("../../../../../contracts/", import.meta.url));
const schemas = new Map<string, Json>();

function fail(message: string): never { throw new StateValueIntegrityError(message); }
function matches(id: string, pattern: string): boolean {
  const parts = id.split("/"), expected = pattern.split("/");
  return parts.length === expected.length && expected.every((part, index) => part === "*" || part === parts[index]);
}

/** Resolve a gate input to its applicable media owner, preferring the evidence node's station. */
export function studioAgentMediaOwner(registry: StudioStageRegistry, scope: StudioStageScope, station: string, artifactId: string): CreativeStation | null {
  const stationId = studioEvidenceStation(registry, station, scope);
  // The proxy is derived media, not a stage pattern: adding it to patterns would invalidate calls on every render.
  if (scope.medium === "picture" && stationId === "continuity" && artifactId === "cut-proxy") return stationId;
  let owner: CreativeStation | null = null;
  let ambiguous = false;
  for (const entry of registry.inPhaseOrder) {
    if (studioStageNotApplicable(registry, entry.id, scope) !== null
      || !effectiveStageDefinition(registry, entry.id, scope).definition.artifacts.patterns.some((pattern) => matches(artifactId, pattern))) continue;
    if (entry.id === stationId) return entry.id;
    if (owner !== null) ambiguous = true;
    else owner = entry.id;
  }
  return ambiguous ? null : owner;
}
function privateKey(key: string, reviewer: boolean): boolean {
  const normalized = key.replace(/[^a-z0-9]/gi, "").toLowerCase();
  return /^(?:(?:provider)?credentials?|providerkeys?|apikeys?|apisecrets?|clientsecrets?|privatekeys?|encryptedkeys?|sealedkeys?|authorization|bearertokens?|accesstokens?|refreshtokens?|secrets?|passwords?|(?:account|production|stage)?budget(?:limit|amount)?(?:micros|cents)?|spent(?:micros|cents)?|reserved(?:micros|cents)?|leftmicros|revieweremail|revieweraddress|screeneremail|screeneraddress|email|rightsevidence|licenceevidence)$/.test(normalized)
    || (reviewer && /^(?:address|contact|contactaddress|mail)$/.test(normalized));
}
/** These projections never read a credential or rights ledger; omit sensitive fields in a selected document too. */
function materialValue(value: Json, reviewer = false): Json {
  if (Array.isArray(value)) return value.map((child) => materialValue(child, reviewer));
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !privateKey(key, reviewer))
    .map(([key, child]) => [key, materialValue(child, reviewer || /^(?:reviewers?|screeners?)$/i.test(key))]));
  return value;
}
/** A document as a read of it sees it: the ordinary projection with no held bridge request in it. */
export function studioReaderMaterial(value: Json): Json { return omitHeldBridgeRequests(materialValue(value)); }
function typeOfId(id: string): ArtifactType {
  const parsed = artifactTypeSchema.safeParse(id.split("/", 1)[0]);
  if (!parsed.success) fail(`unknown document type for ${id}`);
  return parsed.data;
}
function schemaOf(path: string): Json {
  const segments = path.split("/");
  if (!segments.every((segment) => /^[A-Za-z0-9._-]+$/.test(segment) && segment !== "." && segment !== "..") || !path.endsWith(".schema.json")) fail("invalid schema reference");
  const cached = schemas.get(path);
  if (cached !== undefined) return cached;
  try {
    const schema = JSON.parse(readFileSync(join(CONTRACTS, path), "utf8")) as Json;
    schemas.set(path, schema);
    return schema;
  } catch { return fail(`document schema unavailable: contracts/${path}`); }
}
function schemaReferences(value: Json): string[] {
  const found: string[] = [];
  const visit = (node: Json): void => {
    if (Array.isArray(node)) { for (const child of node) visit(child); return; }
    if (node === null || typeof node !== "object") return;
    for (const [key, child] of Object.entries(node)) {
      if (key === "$ref" && typeof child === "string" && !child.startsWith("#")) {
        const prefix = "https://backlot.local/contracts/";
        if (!child.startsWith(prefix)) fail("schema has an external reference");
        found.push(child.slice(prefix.length).split("#", 1)[0]!);
      } else visit(child);
    }
  };
  visit(value);
  return found;
}
function stableWork(work: StudioAgentWorkRecord): unknown {
  const { workId, productionId, stageId, role, kind, startedBy, attempt, bases, from, subject, noteIds, notesStageId, inputBindingDigest } = work;
  return { workId, productionId, stageId, role, kind, startedBy, attempt, bases, from, subject, noteIds, notesStageId, inputBindingDigest };
}
async function assertWork(rt: StudioRuntime, address: StudioAddress, work: StudioAgentWorkRecord): Promise<void> {
  if (!studioAgentWorkRecordSchema.safeParse(work).success || work.productionId !== address.productionId) fail("work does not belong to this production");
  await studioProduction(rt.db, address);
  const stored = await readAgentWork(rt.db, address, work.workId);
  if (stored === null || canonicalStateJson(stableWork(stored)) !== canonicalStateJson(stableWork(work))) fail("work does not belong to this account and production");
}

async function currentReview(rt: StudioRuntime, address: StudioAddress, stageId: CreativeStation, version: number) {
  try { return await studioReviewMediaFor(rt.db, address, stageId, version); }
  catch (error) { if (error instanceof StateConflict) return null; throw error; }
}

async function candidateOf(rt: StudioRuntime, address: StudioAddress, work: StudioAgentWorkRecord, id: string, state: "sent_back" | "current"): Promise<StudioAgentCandidate> {
  const [raw, rawHead] = await Promise.all([
    rt.db.get<unknown>(agentCandidatePath(address, id)),
    rt.db.get<unknown>(agentCandidateHeadPath(address, work.stageId)),
  ]);
  const candidate = studioAgentCandidateSchema.safeParse(raw);
  const head = studioAgentCandidateHeadSchema.safeParse(rawHead);
  if (!candidate.success || !head.success || candidate.data.candidateId !== id || candidate.data.productionId !== address.productionId || candidate.data.stageId !== work.stageId || candidate.data.state !== state || head.data.candidateId !== id) fail("candidate is not current for this production and stage");
  const registry = loadStudioStageRegistry();
  const commission = await readStudioCommission(rt.db, address);
  const stage = commission?.medium === "audio"
    ? effectiveStageDefinition(registry, work.stageId, { medium: "audio", form: commission.form, story: commission.story }).definition
    : registry.byId[work.stageId];
  const patterns = stage.artifacts.patterns;
  const ids = candidate.data.documents.map((document) => document.artifactId);
  if (new Set(ids).size !== ids.length || ids.some((artifactId) => !patterns.some((pattern) => matches(artifactId, pattern)))) fail("candidate contains an artifact outside its stage");
  return candidate.data;
}

/** Provenance is taken from the same layered binding that supplied the effective document. */
export async function effectiveSources(rt: StudioRuntime, address: StudioAddress, source: StudioStageBindingSource, artifact: StudioArtifactSnapshot): Promise<readonly StudioEffectiveSource[]> {
  if (!sharedAssetDefinitionOf(artifact.type)) return [];
  if (artifact.content === null || studioDigest(artifact.content) !== artifact.digest) fail(`effective document ${artifact.artifactId} has an invalid digest`);
  const state = (await source.productionView()).state;
  const layers = state.layers;
  if (layers === undefined) {
    const effective = await readStudioEffectiveDocument(rt.db, address, artifact.artifactId);
    if (!effective || effective.revision !== artifact.revision || effective.digest !== artifact.digest || effective.sources.length === 0) fail(`effective document ${artifact.artifactId} has no bound source`);
    if (effective.sources.some((item) => item.layer.kind !== "production" || item.layer.productionId !== address.productionId || item.artifactId !== artifact.artifactId || item.revision !== artifact.revision || item.digest !== artifact.digest)) fail(`effective document ${artifact.artifactId} has an unbound source`);
    return effective.sources;
  }
  if (layers.placement.productionId !== address.productionId || !layers.sourceSnapshots) fail("shared layer provenance is unavailable");
  const rows = layers.sources.get(artifact.artifactId);
  if (!rows || rows.length === 0) fail(`effective document ${artifact.artifactId} has no bound source`);
  for (const row of rows) {
    const layer = row.layer;
    if ((layer.kind === "production" && layer.productionId !== address.productionId)
      || (layer.kind === "project" && !layers.placement.chain.some((project) => project.projectId === layer.projectId))) {
      fail(`effective document ${artifact.artifactId} names a foreign layer`);
    }
    if (!layers.sourceSnapshots.some((item) => canonicalStateJson(item.layer) === canonicalStateJson(layer) && item.artifactId === row.artifactId && item.revision === row.revision && item.digest === row.digest)) fail(`effective document ${artifact.artifactId} has an unbound source`);
  }
  return rows;
}

export function studioAgentGateNodes(
  state: StudioBindingState, medium: StudioStageScope["medium"], stage: StudioStageRegistry["byId"][CreativeStation],
  gate: StudioGateActionPayload["gate"], unitKind: StudioGateActionPayload["unitKind"],
) {
  return studioEvidenceNodes(state, medium).filter((node) => node.authority === "agent"
    && node.gate === gate && node.unitKind === unitKind
    && (node.station === stage.id || stage.evidence.selectors.some((selector) => selector.authority === "agent" && selector.gate === node.gate)));
}

/** The same production-scoped content is used for the prompt and for the authoring checks. */
export async function loadAgentBaseDocuments(rt: StudioRuntime, address: StudioAddress, work: StudioAgentWorkRecord, binding?: StudioStageBindingSource): Promise<readonly StudioAgentBaseDocument[]> {
  const source = binding ?? await loadStageBindingSource(rt.db, address, rt.release);
  if (binding !== undefined && work.bases.length > 0) {
    const registry = loadStudioStageRegistry();
    const commission = await readStudioCommission(rt.db, address);
    const scope = commission?.medium === "audio" ? { medium: "audio" as const, form: commission.form, story: commission.story } : undefined;
    const stage = scope === undefined ? registry.byId[work.stageId] : effectiveStageDefinition(registry, work.stageId, scope).definition;
    await stageBindingFrom(rt.db, address, source, stage, scope);
  }
  const documents: StudioAgentBaseDocument[] = [];
  const seen = new Set<string>();
  for (const base of work.bases) {
    if (seen.has(base.artifactId)) fail("duplicate work base");
    seen.add(base.artifactId);
    const item = source.snapshots.find((entry) => entry.artifactId === base.artifactId && entry.revision === base.revision && entry.digest === base.digest);
    if (!item) fail(`work base ${base.artifactId} is not current in this production`);
    if (item.content !== null) {
      await effectiveSources(rt, address, source, item);
      documents.push({ artifactId: base.artifactId, revision: base.revision, digest: base.digest, type: item.type, content: item.content });
    }
  }
  if (work.from !== null) {
    const candidate = await candidateOf(rt, address, work, work.from.candidateId, "sent_back");
    for (const document of candidate.documents) {
      if (document.base !== null && !work.bases.some((base) => base.artifactId === document.artifactId && base.revision === document.base?.revision && base.digest === document.base?.digest)) fail("candidate base does not match the work base");
      const content = await loadJsonValue(rt.db, studioProductionScope(address.accountId, address.productionId), document.content);
      const index = documents.findIndex((item) => item.artifactId === document.artifactId);
      const next: StudioAgentBaseDocument = { artifactId: document.artifactId, revision: document.base?.revision ?? null, digest: document.content.digest, type: typeOfId(document.artifactId), content };
      if (index < 0) documents.push(next); else documents[index] = next;
    }
  }
  return documents;
}

/** Stage words and inputs are resolved from the same validated production facts as the context. */
export function studioAgentStageScope(source: StudioStageBindingSource, state: StudioBindingState, commission: StudioCommission | null): StudioStageScope {
  const briefContent = source.snapshots.find((item) => item.artifactId === "brief")?.content;
  const brief = briefContent === null || briefContent === undefined ? null : validateBrief(briefContent);
  if (brief !== null && !brief.valid) fail("invalid production brief");
  const constraints = source.snapshots.find((item) => item.artifactId === "constraints");
  const checkedConstraints = constraints?.content == null ? null : validateConstraints(constraints.content);
  if (checkedConstraints !== null && !checkedConstraints.valid) fail("invalid production constraints");
  const constraintMedium = checkedConstraints?.valid ? checkedConstraints.value.timebase.kind : undefined;
  if (commission && (constraintMedium === "picture" || constraintMedium === "audio") && commission.medium !== constraintMedium) fail("the commissioned medium conflicts with the constraints");
  if (commission && brief?.valid && (commission.form !== brief.value.form || commission.story !== brief.value.story || commission.container !== brief.value.container)) fail("the commissioned form conflicts with the brief");
  const medium = commission?.medium ?? constraintMedium;
  const form = commission?.form ?? (brief?.valid ? brief.value.form : null);
  const story = commission?.story ?? (brief?.valid ? brief.value.story : null);
  if ((medium !== "picture" && medium !== "audio") || form === null || story === null) fail("the production medium or form is unavailable");
  const seriesId = state.layers === undefined ? source.source.series?.id ?? null : state.layers.placement.seriesId;
  return { medium, form, story, seriesId };
}

/**
 * The input stages a read must wait for. A wildcard names none: context assembly skips its unaccepted stages, so the
 * claim never refuses them either.
 */
export function studioAgentRequiredInputs(stage: StudioStageDefinition): readonly CreativeStation[] {
  return stage.inputs[0] === "*" ? [] : stage.inputs.filter((id): id is CreativeStation => id !== "*");
}


/** Whether one input stage is accepted under its current binding. Context assembly and the read claim both apply it. */
export function studioAgentInputAccepted(input: StudioStageDefinition, binding: StudioStageBinding, calls: readonly StageCall[], view: StudioProductionView): boolean {
  if (input.decision === null) return stageCallState(calls, binding.digest)?.call === "accept";
  const latest = new Map<string, (typeof view.review.versions)[number]["decisions"][number]>();
  for (const decision of view.review.versions.flatMap((entry) => entry.decisions)) {
    if (decision.stage !== input.decision?.humanStage || decision.actor.kind !== "person") continue;
    const key = studioSubjectKey(decision.stage, decision.subject);
    if (view.review.head?.current[key] !== decision.version) continue;
    const live = studioDecisionBinding(view.state, decision.stage, decision.subject);
    if (!live.ok || !HUMAN_CURRENCY_KEYS.every((slot) => live.binding[slot] === decision.digests[slot])) continue;
    const prior = latest.get(key);
    if (!prior || prior.committedSequence < decision.committedSequence) latest.set(key, decision);
  }
  return latest.size > 0 && [...latest.values()].every((decision) => decision.decision === "approve");
}

/** Material is assembled separately from the immutable rules, charter and task. */
export async function assembleAgentContext(rt: StudioRuntime, address: StudioAddress, work: StudioAgentWorkRecord, ports: StudioAgentWorkPorts = {}, fence?: {
  readonly expectedEpoch: string | null;
  readonly runner?: StudioAgentRunnerLease;
}): Promise<StudioAgentContextResult> {
  const lease = work.lease;
  if (ports.readMediaMetadata !== undefined && (lease !== null || fence !== undefined)) throw new StateConflict("metadata-only context cannot serve a claimed work item");
  const guardMedia = async (): Promise<void> => {
    // Candidate/view-only reads have no execution fence and remain available while paused.
    if (lease === null && fence === undefined) return;
    const expectedEpoch = fence === undefined ? lease?.workEpoch ?? null : fence.expectedEpoch;
    await rt.db.transaction(async (tx) => {
      await assertStudioWorkActive(tx, address, expectedEpoch);
      if (lease === null) return;
      const [current, index] = await Promise.all([
        readAgentWork(tx, address, work.workId),
        work.executor === "studio" ? readAgentWorkIndex(tx, address) : null,
      ]);
      const now = (rt.clock ?? Date.now)();
      if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(rt.maxClockSkewMs) || rt.maxClockSkewMs < 0
        || current?.state !== "running" || current.lease === null || current.lease.owner !== lease.owner
        || current.lease.claimId !== lease.claimId || current.lease.epoch !== lease.epoch
        || (lease.workEpoch ?? null) !== expectedEpoch
        || (current.lease.workEpoch ?? null) !== expectedEpoch
        || current.lease.expiresAtMs <= now + rt.maxClockSkewMs) {
        throw new StateConflict("stale or expired work lease");
      }
      if (work.executor === "studio") {
        const runner = fence?.runner;
        if (!runner || !index?.runner || runner.executionNonce !== index.runner.executionNonce
          || runner.expiresAtMs !== index.runner.expiresAtMs || (runner.workEpoch ?? null) !== expectedEpoch
          || (index.runner.workEpoch ?? null) !== expectedEpoch || runner.expiresAtMs <= now + rt.maxClockSkewMs) {
          throw new StateConflict("stale or expired runner lease");
        }
      }
    });
  };
  await assertWork(rt, address, work);
  const [source, commission] = await Promise.all([
    loadStageBindingSource(rt.db, address, rt.release), readStudioCommission(rt.db, address),
  ]);
  const bases = await loadAgentBaseDocuments(rt, address, work, source);
  const view = await source.productionView();
  const registry = loadStudioStageRegistry();
  const constraints = source.snapshots.find((item) => item.artifactId === "constraints");
  const scope = studioAgentStageScope(source, view.state, commission);
  let visibleBases = bases;
  let visibleWorkBases = work.bases;
  if (scope.medium === "audio" && work.kind === "make" && bases.length > 0) {
    const held = new Set((await Promise.all(bases.map(async (base) => {
      const refs = [...work.bases.filter((ref) => ref.artifactId === base.artifactId),
      ...await studioContentLineage(rt.db, address, base.type, base.content)];
      return await studioConsentCovered(rt, address, { refs, digests: [] }) ? null : base.artifactId;
    }))).filter((id): id is string => id !== null));
    // A cut's two documents form one base; do not send half of a held cut.
    if (work.stageId === "cut" && (held.has("timeline") || held.has("sound-edit"))) {
      held.add("timeline"); held.add("sound-edit");
    }
    visibleBases = bases.filter((base) => !held.has(base.artifactId));
    visibleWorkBases = work.bases.filter((base) => !held.has(base.artifactId));
  }
  const definition = (id: CreativeStation) => effectiveStageDefinition(registry, id, scope).definition;
  const stage = definition(work.stageId);
  const tasks = loadStudioAgentTasks();
  const task = studioAgentTaskForMedium(tasks[work.stageId], scope.medium);
  const revisionTask = studioAgentTaskForMedium(tasks[work.notesStageId ?? work.stageId], scope.medium);
  const isRead = work.kind === "read" || (work.kind === "make" && task.make?.returns === "read");
  if (isRead && work.subject === null) fail("read has no bound subject");
  const readTask = task.reads.find((read) => read.role === work.role);
  const mediaKind = work.kind === "read" ? readTask?.medium : undefined;
  const targets = task.make?.targets ?? stage.artifacts.patterns;
  const items: Item[] = [];
  const reviewConsent: { refs: ArtifactRef[]; digests: string[] } = { refs: [], digests: [] };
  const itemLineages: StudioAudioConsentScope[] = [];
  const emptyLineage: StudioAudioConsentScope = { refs: [], digests: [] };
  const digestLineage = (digest: string) => ({ ...emptyLineage, digest });
  const revisionLineage = ({ artifactId, revision, digest }: ArtifactRef) => ({ refs: [{ artifactId, revision, digest }], digests: [], digest });
  const add = (kind: string, id: string, value: Json, lineage: StudioAudioConsentScope & { readonly digest?: string }) => {
    itemLineages.push(lineage);
    const projected = omitHeldBridgeRequests(value);
    items.push({ kind, id, digest: lineage.digest ?? studioDigest(projected), value: projected });
  };
  const sourceDigests = new Map<string, string>();
  const addSource = (row: StudioEffectiveSource): void => {
    const label = row.layer.kind === "production" ? "production" : `project/${row.layer.projectId}`;
    const id = `${label}:${row.artifactId}@${row.revision}`;
    const previous = sourceDigests.get(id);
    if (previous !== undefined && previous !== row.digest) fail(`source ${id} has conflicting digests`);
    if (previous === undefined) {
      sourceDigests.set(id, row.digest);
      add("source", id, { keys: row.keys === "whole" ? "whole" : [...row.keys] }, digestLineage(row.digest));
    }
  };
  add("stage", stage.id, { label: stage.label, purpose: stage.purpose, question: stage.question, targets: [...targets] }, emptyLineage);
  // An already-served legacy candidate keeps its original manifest; new shot work carries the current offer.
  if (work.stageId === "shot-plan" && scope.medium === "picture" && work.kind !== "read"
    && (work.context === null || work.context.items.some((item) => item.kind === "elements" && item.id === "shot-design"))) {
    const offer = await studioShotElementOffer(rt, address);
    const elements = loadStudioShotElementRegistry();
    const value = {
      digest: offer.digest,
      elements: elements.elements.map((element) => ({
        id: element.id, name: element.name, sentence: element.sentence, fixed: element.fixed, pick: element.pick,
        parameters: elements.params[element.id]?.schema ?? null,
        offer: offer.elements.find((item) => item.id === element.id),
      })),
    };
    add("elements", "shot-design", value as Json, digestLineage(offer.digest));
  }

  if (constraints?.content !== null && constraints?.content !== undefined) {
    const binding = await stageBindingFrom(rt.db, address, source, definition("constraints"), scope);
    const call = stageCallState(await readStageCalls(rt.db, address, "constraints"), binding.digest);
    if (call?.call === "accept") {
      const value = constraints.content;
      if (typeof value !== "object" || Array.isArray(value) || !Array.isArray(value.prohibitions)) fail("invalid constraints prohibitions");
      add("prohibitions", constraints.artifactId, value.prohibitions, { refs: [constraints], digests: [] });
    }
  }
  const types = new Set<ArtifactType>();
  const schemaFiles = new Set<string>();
  const pendingSchemas: string[] = [];
  for (const target of targets) {
    // Media reads use bound renditions, not schemas from an unbuilt authoring task.
    if (isRead && mediaKind !== undefined && mediaKind !== "text") continue;
    if (task.make?.returns !== "document" && (work.kind !== "revise" || revisionTask.revise?.returns !== "document")) continue;
    const type = typeOfId(target);
    if (types.has(type)) continue;
    types.add(type);
    const path = `studio/documents/${type}.schema.json`;
    const schema = schemaOf(path);
    schemaFiles.add(path);
    pendingSchemas.push(...schemaReferences(schema));
    add("schema", type, { schema, editablePaths: work.kind === "revise" && stage.change?.artifactType === type ? [...stage.change.editablePaths] : [] }, emptyLineage);
  }
  for (let index = 0; index < pendingSchemas.length; index++) {
    const path = pendingSchemas[index]!;
    if (schemaFiles.has(path)) continue;
    schemaFiles.add(path);
    const schema = schemaOf(path);
    pendingSchemas.push(...schemaReferences(schema));
    add("schema-reference", path, schema, emptyLineage);
  }
  for (const base of bases) {
    if (!visibleBases.includes(base)) {
      const pointer = work.bases.find((ref) => ref.artifactId === base.artifactId);
      if (!pointer) fail(`withheld base ${base.artifactId} has no revision`);
      add("base", base.artifactId, { artifactId: pointer.artifactId, revision: pointer.revision, digest: pointer.digest, withheld: true }, digestLineage(base.digest));
      continue;
    }
    const refs = [...visibleWorkBases.filter((ref) => ref.artifactId === base.artifactId),
    ...(scope.medium === "audio" ? await studioContentLineage(rt.db, address, base.type, base.content) : [])];
    add("base", base.artifactId, { revision: base.revision, content: materialValue(base.content) }, { refs, digests: [], digest: base.digest });
  }

  if (work.noteIds.length > 0) {
    if (work.notesStageId === null || new Set(work.noteIds).size !== work.noteIds.length) fail("invalid work notes");
    const records = await readStageNotes(rt.db, address, work.notesStageId);
    for (const id of work.noteIds) {
      const record = records.find((item) => item.note.id === id);
      if (!record || record.withdrawal !== null || record.answer !== null) fail(`work note ${id} is unavailable`);
      add("note", id, { noteId: id, body: record.note.body, anchor: record.note.anchor as Json, author: "you" }, emptyLineage);
    }
  }

  const selected: typeof source.snapshots[number][] = [];
  let needsMediaFacts = false;
  const inputMedia: { readonly stageId: CreativeStation; readonly ref: StudioAgentWorkRecord["bases"][number] }[] = [];
  const inputIds = work.subject?.kind === "gate" ? [] : stage.inputs[0] === "*" ? registry.inPhaseOrder.filter((entry) => entry.id !== stage.id).map((entry) => entry.id)
    : studioStageInputsFor(stage.id, stage.inputs.filter((id): id is CreativeStation => id !== "*"), view.state);
  const required = new Set<string>(studioStageInputsFor(stage.id, studioAgentRequiredInputs(stage), view.state));
  for (const inputId of inputIds) {
    if (inputId === "bridges" && studioTransitionsRole(view.state) === "not_applicable") continue;
    const input = definition(inputId);
    const binding = await stageBindingFrom(rt.db, address, source, input, scope);
    if (!studioAgentInputAccepted(input, binding, await readStageCalls(rt.db, address, inputId), view)) {
      if (required.has(inputId)) {
        if (scope.medium === "audio") return { kind: "held", reason: "binding_unavailable", detail: STUDIO_AGENT_REVIEW_NOT_READY };
        fail(`required input stage ${inputId} is not accepted`);
      }
      continue;
    }
    if (input.artifacts.primary !== null) {
      const primary = source.snapshots.find((item) => item.artifactId === input.artifacts.primary);
      if (!primary) fail(`accepted input ${input.artifacts.primary} is unavailable as material`);
    }
    for (const artifact of source.snapshots) {
      const primary = input.artifacts.primary;
      const matchesInput = primary === null ? input.artifacts.patterns.some((pattern) => matches(artifact.artifactId, pattern)) : artifact.artifactId === primary;
      if (!matchesInput) continue;
      if (artifact.content === null) {
        if (!binding.artifacts.some((item) => item.artifactId === artifact.artifactId && item.revision === artifact.revision && item.digest === artifact.digest)) return { kind: "held", reason: "binding_unavailable", detail: STUDIO_AGENT_REVIEW_NOT_READY };
        if (isRead && mediaKind !== undefined && mediaKind !== "text" && studioStageModuleFor(work.stageId, scope.medium).reviewSourceDeferred === true) {
          add("input", artifact.artifactId, { revision: artifact.revision, content: null }, revisionLineage(artifact));
          continue;
        }
        if (!isRead) {
          const module = studioStageModuleFor(work.stageId, scope.medium);
          if (module.makesFromMediaFacts !== true || module.agentContext === undefined) return { kind: "held", reason: "binding_unavailable", detail: STUDIO_AGENT_REVIEW_NOT_READY };
          needsMediaFacts = true;
          add("input", artifact.artifactId, { revision: artifact.revision, content: null }, revisionLineage(artifact));
          continue;
        }
        inputMedia.push({ stageId: inputId, ref: { artifactId: artifact.artifactId, revision: artifact.revision, digest: artifact.digest } });
        continue;
      }
      if (!selected.some((item) => item.artifactId === artifact.artifactId)) {
        selected.push(artifact);
        add("input", artifact.artifactId, { revision: artifact.revision, content: materialValue(artifact.content) }, revisionLineage(artifact));
      }
    }
  }

  const gateSeriesSelectors = new Set<string>();
  const gateMedia: { readonly stageId: CreativeStation; readonly ref: StudioAgentWorkRecord["bases"][number] }[] = [];
  let gateNeedsMedia = false;
  if (work.subject?.kind === "gate") {
    const action = await rt.db.get<Action>(hostedActionPath(address.accountId, work.subject.actionId));
    if (!action || action.id !== work.subject.actionId || action.productionId !== address.productionId || action.kind !== STUDIO_GATE_ACTION_KIND || (action.status !== "pending" && action.status !== "running")) fail("gate action is not current in this production");
    const payload = action.payload as unknown as StudioGateActionPayload;
    if (!payload || payload.format !== STUDIO_GATE_ACTION_FORMAT || payload.authority !== "agent" || !engineGateSchema.safeParse(payload.gate).success) fail("invalid agent gate action");
    const unit = view.evaluation?.units.find((entry) => entry.unit.id === payload.unitId && entry.unit.kind === payload.unitKind)?.unit;
    if (!unit) fail("gate action has no current unit");
    const live = studioGateBinding(view.state, unit, payload.gate, "agent");
    if (!live.ok || canonicalStateJson(live.binding) !== canonicalStateJson(payload.binding)) fail("gate binding has moved");
    const nodes = studioAgentGateNodes(view.state, scope.medium, stage, payload.gate, unit.kind);
    if (nodes.length === 0) fail("gate action has no registered read for this stage");
    gateNeedsMedia = nodes.some((node) => node.media.some((kind) => kind !== "document"));
    for (const node of nodes) for (const input of studioBoundInputs(view.state, node)) {
      const parsed = parseStudioSelector(input.selector);
      if (parsed.series) { gateSeriesSelectors.add(input.selector); continue; }
      if (!Object.hasOwn(STUDIO_DEPENDENCY_GRAPH().artifactTypes, parsed.type)) continue;
      const resolved = resolveStudioSelector(view.state, input.selector, unit.params);
      if ("unavailable" in resolved) fail(`gate input is unavailable: ${resolved.unavailable}`);
      for (const entry of resolved.entries) {
        const bound = studioEntrySnapshot(view.state, entry);
        const artifact = bound === undefined ? undefined : source.snapshots.find((item) => item.artifactId === bound.artifactId && item.revision === bound.revision && item.digest === bound.digest);
        if (!artifact) fail(`gate input ${entry.id} has no bound artifact`);
        if (artifact.content === null) {
          gateNeedsMedia = true;
          const owner = studioAgentMediaOwner(registry, scope, node.station, artifact.artifactId);
          if (owner === null) return { kind: "held", reason: "binding_unavailable", detail: STUDIO_AGENT_REVIEW_NOT_READY };
          gateMedia.push({ stageId: owner, ref: { artifactId: artifact.artifactId, revision: artifact.revision, digest: artifact.digest } });
          continue;
        }
        if (!selected.some((item) => item.artifactId === artifact.artifactId)) {
          selected.push(artifact);
          add("input", artifact.artifactId, { revision: artifact.revision, content: materialValue(artifact.content) }, revisionLineage(artifact));
        }
        if (!items.some((item) => item.kind === "subject")) add("subject", `${artifact.artifactId}@${artifact.revision}`, materialValue(artifact.content), revisionLineage(artifact));
      }
    }
  }

  const seriesSelectors = new Set(gateSeriesSelectors);
  for (const artifact of selected) {
    const entry = Object.entries(STUDIO_DEPENDENCY_GRAPH().artifactTypes).find(([id]) => id === artifact.type)?.[1];
    for (const input of entry?.inputs ?? []) if (input.selector.startsWith("series:")) seriesSelectors.add(input.selector);
  }
  for (const node of STUDIO_DEPENDENCY_GRAPH().evidence) {
    if (node.station === work.stageId) for (const input of node.inputs) if (input.selector.startsWith("series:")) seriesSelectors.add(input.selector);
  }
  const series = view.state.series;
  if (seriesSelectors.size > 0 && !series && scope.form === "episodic") fail("the referenced series is unavailable");
  if (series && seriesSelectors.size > 0) {
    const allowedId = view.state.layers === undefined ? source.source.series?.id ?? null : view.state.layers.placement.seriesId;
    if (series.seriesId !== allowedId) fail("the series source is outside this production's binding");
    if (view.state.layers !== undefined && !view.state.layers.placement.chain.some((project) => project.projectId === series.seriesId && project.kind === "series")) {
      fail("the series source is outside this production's project chain");
    }
    for (const selector of seriesSelectors) {
      const resolved = resolveStudioSelector(view.state, selector, {});
      if ("unavailable" in resolved) fail(`series input is unavailable: ${resolved.unavailable}`);
      for (const entry of resolved.entries) {
        const artifact = series.artifacts.get(entry.id);
        if (!artifact || artifact.digest !== entry.digest || artifact.content === null || studioDigest(artifact.content) !== artifact.digest) fail(`series source ${entry.id} is unavailable`);
        const id = `project/${series.seriesId}:${artifact.artifactId}@${artifact.revision}`;
        if (!items.some((item) => item.kind === "input" && item.id === id)) add("input", id, materialValue(artifact.content), {
          refs: scope.medium === "audio" ? await studioContentLineage(rt.db, address, artifact.type, artifact.content) : [], digests: [], digest: artifact.digest,
        });
        addSource({ layer: { kind: "project", projectId: series.seriesId }, artifactId: artifact.artifactId, revision: artifact.revision, digest: artifact.digest, keys: "whole" });
      }
    }
  }

  // A unit is eligible only when it was actually listed by the stored run or an input shot record.
  const units = new Map<string, string>();
  for (const artifact of selected) {
    if (artifact.type === "shot-contract" && artifact.content !== null && typeof artifact.content === "object" && !Array.isArray(artifact.content) && typeof artifact.content.id === "string") {
      if (artifact.artifactId !== `shot-contract/${artifact.content.id}`) fail("shot record identity does not match its artifact");
      units.set(shotUnit(artifact.content.id).id, artifact.digest);
    }
  }
  const allowedKinds = new Set(studioEvidenceNodes(view.state, scope.medium).filter((node) => node.station === work.stageId).map((node) => node.unitKind));
  for (const station of view.run?.run.stations ?? []) for (const unit of station.units) {
    const identity = studioUnitOf(unit.id);
    if (identity !== null && allowedKinds.has(identity.kind)) units.set(unit.id, studioDigest(unit));
  }
  if (work.kind === "revise" && revisionTask.revise?.returns === "generation_request") {
    // Narration, Music and Sound effects remake one line, cue or scene: the request names it, so the material lists each.
    const audio = STUDIO_AUDIO_STAGES.find((stage) => stage === work.stageId);
    const listed = audio === undefined ? null : studioAudioUnitsOf(view.state, audio);
    if (listed !== null && listed.kind === "ready") for (const unit of listed.units) units.set(unit.key, studioDigest({ key: unit.key, take: unit.take?.digest ?? null }));
    for (const [id, digest] of units) add("unit", id, { id }, digestLineage(digest));
  }

  const referenced = new Map<string, string | null>();
  const rememberCanon = (key: string, digest: string | null): void => {
    const prior = referenced.get(key);
    if (prior !== undefined && prior !== null && digest !== null && prior !== digest) fail(`canon ${key} has conflicting referenced digests`);
    referenced.set(key, digest ?? prior ?? null);
  };
  const collectCanon = (value: Json): void => {
    if (Array.isArray(value)) { for (const child of value) collectCanon(child); return; }
    if (value === null || typeof value !== "object") return;
    if (Array.isArray(value.canonKeys)) for (const key of value.canonKeys) if (typeof key === "string") rememberCanon(key, null);
    if (typeof value.canonKey === "string") rememberCanon(value.canonKey, null);
    if (Array.isArray(value.canonRefs)) for (const ref of value.canonRefs) {
      if (ref !== null && typeof ref === "object" && !Array.isArray(ref) && typeof ref.key === "string" && typeof ref.digest === "string") rememberCanon(ref.key, ref.digest);
    }
    for (const child of Object.values(value)) collectCanon(child);
  };
  for (const artifact of selected) if (artifact.content !== null) collectCanon(artifact.content);
  if (referenced.size) {
    const canon = source.snapshots.find((item) => item.type === "canon" && item.content !== null);
    const content = canon?.content;
    if (!content || typeof content !== "object" || Array.isArray(content) || !Array.isArray(content.entries)) fail("referenced canon is unavailable");
    for (const [key, expected] of referenced) {
      const entry = content.entries.find((item) => item !== null && typeof item === "object" && !Array.isArray(item) && item.key === key);
      if (entry === undefined) fail(`referenced canon ${key} is unavailable`);
      const digest = studioDigest(entry);
      if (expected !== null && digest !== expected) fail(`referenced canon ${key} has changed`);
      add("canon", key, materialValue(entry), { refs: canon ? [canon] : [], digests: [], digest });
    }
  }
  if (work.stageId === "brief" && work.kind === "make") {
    if (commission === null) fail("production commission is unavailable");
    add("production", work.productionId, { title: commission.title, form: commission.form, medium: commission.medium, story: commission.story, container: commission.container, ask: commission.ask }, emptyLineage);
  }

  let subjectInputStage: CreativeStation | undefined;
  if (work.subject?.kind === "candidate") {
    const candidate = await candidateOf(rt, address, work, work.subject.candidateId, "current");
    for (const document of candidate.documents) {
      const content = await loadJsonValue(rt.db, studioProductionScope(address.accountId, address.productionId), document.content);
      const refs = scope.medium === "audio" ? await studioContentLineage(rt.db, address, typeOfId(document.artifactId), content) : [];
      if (scope.medium === "audio" && (document.artifactId === "mix" || document.artifactId === "titles")) {
        const locked = resolveStudioSelector(view.state, "edit-decision@locked", {});
        const entry = "unavailable" in locked ? undefined : locked.entries[0];
        const edit = entry === undefined ? undefined : studioEntrySnapshot(view.state, entry);
        if (!edit) fail("the candidate's locked edit is unavailable");
        refs.push({ artifactId: edit.artifactId, revision: edit.revision, digest: edit.digest });
      }
      add("subject", `${document.artifactId}@${document.base === null ? 1 : document.base.revision + 1}`, materialValue(content), { refs, digests: [], digest: document.content.digest });
    }
  } else if (work.subject?.kind === "revision") {
    const subject = work.subject;
    subjectInputStage = inputMedia.find((item) => item.ref.artifactId === subject.artifactId && item.ref.revision === subject.revision && item.ref.digest === subject.digest)?.stageId;
    if (subject.artifactId !== stage.artifacts.primary && !stage.artifacts.patterns.some((pattern) => matches(subject.artifactId, pattern)) && subjectInputStage === undefined) fail("read subject is not a stage artifact or accepted input");
    const found = source.snapshots.find((item) => item.artifactId === subject.artifactId && item.revision === subject.revision && item.digest === subject.digest);
    if (!found) fail("read subject is not current in this production");
    if (found.content !== null) add("subject", `${subject.artifactId}@${subject.revision}`, materialValue(found.content), revisionLineage(subject));
  }

  const usedDocuments = new Map<string, StudioArtifactSnapshot>();
  for (const ref of visibleWorkBases) {
    const artifact = source.snapshots.find((item) => item.artifactId === ref.artifactId && item.revision === ref.revision && item.digest === ref.digest);
    if (artifact?.content !== null && artifact?.content !== undefined) usedDocuments.set(artifact.artifactId, artifact);
  }
  for (const artifact of selected) usedDocuments.set(artifact.artifactId, artifact);
  if (referenced.size > 0) {
    const canon = source.snapshots.find((item) => item.type === "canon" && item.content !== null);
    if (canon) usedDocuments.set(canon.artifactId, canon);
  }
  if (work.subject?.kind === "revision") {
    const subject = work.subject;
    const artifact = source.snapshots.find((item) => item.artifactId === subject.artifactId && item.revision === subject.revision && item.digest === subject.digest);
    if (artifact?.content !== null && artifact?.content !== undefined) usedDocuments.set(artifact.artifactId, artifact);
  }
  for (const artifact of usedDocuments.values()) for (const row of await effectiveSources(rt, address, source, artifact)) addSource(row);

  const mediaParts: StudioAgentContextPart[] = [];
  const evidence: StudioReviewRenditionRef[] = [];
  const reviewItems = new Map<string, StudioReviewItems>();
  type ReadSubject = Extract<NonNullable<StudioAgentWorkRecord["subject"]>, { readonly kind: "candidate" | "revision" }>;
  type MediaNeed = { readonly stageId: CreativeStation; readonly subject: ReadSubject; readonly kind: "image" | "video" | "audio" | null };
  const needs: MediaNeed[] = [];
  if (mediaKind && mediaKind !== "text" && work.subject?.kind !== "gate") {
    if (work.subject === null) return { kind: "held", reason: "binding_unavailable", detail: STUDIO_AGENT_REVIEW_NOT_READY };
    needs.push({ stageId: subjectInputStage ?? work.stageId, subject: work.subject, kind: mediaKind });
    if (work.subject.kind === "revision") {
      const binding = await stageBindingFrom(rt.db, address, source, stage, scope);
      for (const ref of work.bases) {
        const artifact = source.snapshots.find((item) => item.artifactId === ref.artifactId && item.revision === ref.revision && item.digest === ref.digest);
        if (artifact?.content === null && binding.artifacts.some((item) => item.artifactId === ref.artifactId && item.revision === ref.revision && item.digest === ref.digest)) needs.push({ stageId: studioAgentMediaOwner(registry, scope, work.stageId, ref.artifactId) ?? work.stageId, subject: { kind: "revision", ...ref }, kind: mediaKind });
      }
    }
  }
  for (const entry of [...inputMedia, ...gateMedia]) needs.push({ stageId: entry.stageId, subject: { kind: "revision", ...entry.ref }, kind: null });
  if (gateNeedsMedia && gateMedia.length === 0) return { kind: "held", reason: "binding_unavailable", detail: STUDIO_AGENT_REVIEW_NOT_READY };
  if (needs.length > 0) {
    const rawStore = (rt as StudioRuntime & { readonly media?: { readonly store: StudioMediaStore } }).media?.store;
    const store = rawStore === undefined || (lease === null && fence === undefined) ? rawStore : new Proxy(rawStore, {
      get(target, property, receiver) {
        if (property === "stat") return async (...args: Parameters<StudioMediaStore["stat"]>) => { await guardMedia(); return target.stat(...args); };
        if (property === "readRange") return async (...args: Parameters<StudioMediaStore["readRange"]>) => { await guardMedia(); return target.readRange(...args); };
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const stat = ports.readMediaMetadata ?? (store === undefined ? undefined : store.stat.bind(store));
    if (!ports.reviewSource || !stat) return { kind: "held", reason: "binding_unavailable", detail: STUDIO_AGENT_REVIEW_NOT_READY };
    const seen = new Set<string>();
    const records: { readonly stageId: CreativeStation; readonly version: number; readonly digest: string }[] = [];
    let images = 0, videoBytes = 0, audioBytes = 0;
    for (const need of needs) {
      let kind = need.kind;
      if (kind === null) {
        if (need.subject.kind !== "revision") return { kind: "held", reason: "binding_unavailable", detail: STUDIO_AGENT_REVIEW_NOT_READY };
        const original = await stat(address, need.subject.digest);
        if (!original) return { kind: "held", reason: "binding_unavailable", detail: STUDIO_AGENT_REVIEW_NOT_READY };
        kind = original.mediaType.startsWith("image/") ? "image" : original.mediaType.startsWith("video/") ? "video" : original.mediaType.startsWith("audio/") ? "audio" : null;
        if (kind === null) return { kind: "held", reason: "binding_unavailable", detail: STUDIO_AGENT_REVIEW_NOT_READY };
      }
      const identity = need.subject.kind === "revision" ? `${need.subject.artifactId}@${need.subject.revision}` : need.subject.candidateId;
      const key = `${need.stageId}:${identity}:${kind}`;
      if (seen.has(key)) continue;
      seen.add(key);
      await guardMedia();
      const reviewRuntime = rt.media && store !== undefined && store !== rawStore ? { ...rt, media: { ...rt.media, store } } : rt;
      const review = await ports.reviewSource(reviewRuntime, address, { stageId: need.stageId, subject: need.subject, version: null });
      const held = (detail: string, version: number | null, failure: StudioAgentHoldMedia["failure"] = null): StudioAgentContextResult => ({ kind: "held", reason: "binding_unavailable", detail, media: { stageId: need.stageId, version, failure } });
      if (review.kind === "waiting") return held(STUDIO_AGENT_REVIEW_NOT_READY, null);
      if (review.kind === "failed") return held(STUDIO_AGENT_REVIEW_UNUSABLE, review.version, { scope: "copy", code: review.code });
      if (review.kind === "no_source") {
        if (kind !== "image" || need.subject.kind !== "revision") return { kind: "held", reason: "binding_unavailable", detail: STUDIO_AGENT_REVIEW_NOT_READY };
        const ref = need.subject;
        const binding = await stageBindingFrom(rt.db, address, source, definition(need.stageId), scope);
        if (!binding.artifacts.some((item) => item.artifactId === ref.artifactId && item.revision === ref.revision && item.digest === ref.digest)) return { kind: "held", reason: "binding_unavailable", detail: STUDIO_AGENT_REVIEW_NOT_READY };
        const stored = await stat(address, ref.digest);
        if (!stored || stored.digest !== ref.digest || !Object.hasOwn(IMAGE_TYPES, stored.mediaType) || stored.durationSeconds !== null || !Number.isSafeInteger(stored.bytes) || stored.bytes <= 0) return { kind: "held", reason: "binding_unavailable", detail: STUDIO_AGENT_REVIEW_NOT_READY };
        if (stored.bytes > MAX_IMAGE || ++images > 8) return { kind: "held", reason: "context_too_large", detail: "The required images exceed the review limit." };
        add("media", identity, { kind: "image", mediaType: stored.mediaType, durationSeconds: null }, revisionLineage(ref));
        mediaParts.push({ kind: "image", input: { artifactId: ref.artifactId, revision: ref.revision, digest: ref.digest, mediaType: stored.mediaType, durationSeconds: null } });
        continue;
      }
      if (!Number.isSafeInteger(review.version) || review.version < 1 || !/^rm_[a-f0-9]{40}$/.test(review.reviewMediaId) || !/^sha256:[a-f0-9]{64}$/.test(review.sourceDigest)) return { kind: "held", reason: "binding_unavailable", detail: STUDIO_AGENT_REVIEW_NOT_READY };
      const record = await currentReview(rt, address, need.stageId, review.version);
      if (!record || record.record.id !== review.reviewMediaId || record.record.sourceDigest !== review.sourceDigest || record.state.state !== "finished" || !record.state.outputs) return { kind: "held", reason: "binding_unavailable", detail: STUDIO_AGENT_REVIEW_NOT_READY };
      if (scope.medium === "audio") {
        if (!store) return held(STUDIO_AGENT_REVIEW_NOT_READY, review.version);
        try {
          const currentScope = studioAudioReviewSourceScope(await readStudioReviewSource(store, address, record.record));
          reviewConsent.refs.push(...currentScope.refs);
          reviewConsent.digests.push(...currentScope.digests);
        } catch { return held(STUDIO_AGENT_REVIEW_NOT_READY, review.version); }
      }
      const outputs = record.state.outputs;
      const loadedItems = await loadStudioReviewItems(rt.db, address, outputs);
      if (loadedItems) reviewItems.set(loadedItems.ref.digest, loadedItems);
      const isCutProgram = need.subject.kind === "revision" && (
        (work.subject?.kind === "gate" && need.stageId === "continuity" && need.subject.artifactId === "cut-proxy")
        || (need.stageId === "sound-edit" && need.subject.artifactId === "sound-edit")
      );
      const isItem = !isCutProgram && (kind === "video" || kind === "audio") && need.subject.kind === "revision" && need.subject.artifactId !== definition(need.stageId).artifacts.primary;
      const subjectRef = need.subject.kind === "revision" ? need.subject : null;
      const itemMatches = isItem && subjectRef ? loadedItems?.entries.filter((entry) => entry.source.artifactId === subjectRef.artifactId && entry.source.revision === subjectRef.revision && entry.source.digest === subjectRef.digest) ?? [] : [];
      if (isItem && (itemMatches.length !== 1 || !loadedItems)) return held(STUDIO_AGENT_REVIEW_NOT_READY, review.version);
      const item = isItem ? itemMatches[0]! : null;
      if (work.executor === "assistant" && (kind === "video" || kind === "audio")) {
        const copySelection = item ? { role: "item" as const, track: item.track, id: item.id, index: loadedItems!.ref.digest } : {
          role: "proxy" as const, key: kind === "audio" && outputs.proxies.some((p) => p.key === "AUDIO") ? "AUDIO" as const
            : outputs.proxies.some((p) => p.key === "GRADED") ? "GRADED" as const : "DEFAULT_MEDIA" as const,
        };
        const copy = studioReviewRenditionFile(outputs, copySelection, loadedItems);
        if (!copy || copy.mediaType !== `${kind}/mp4`) return held(STUDIO_AGENT_REVIEW_NOT_READY, review.version);
        if (kind === "audio" && copy.bytes <= REVIEW_WHOLE_AUDIO_MAX_BYTES) {
          const stored = await stat(address, copy.digest);
          if (!stored || stored.digest !== copy.digest || stored.bytes !== copy.bytes || stored.mediaType !== copy.mediaType) return held(STUDIO_AGENT_REVIEW_NOT_READY, review.version);
          const rendition: StudioReviewRenditionRef = { reviewMediaId: record.record.id, stageId: need.stageId, version: review.version, rendition: copySelection, ...copy };
          add("media-audio", identity, { kind: "audio", mediaType: copy.mediaType, reviewMediaId: record.record.id, version: review.version, rendition: copySelection as unknown as Json }, { refs: subjectRef ? [subjectRef] : [], digests: [], digest: copy.digest });
          mediaParts.push({ kind: "audio", rendition });
        } else {
          if (!store) return held(STUDIO_AGENT_SPEECH_UNAVAILABLE, review.version);
          const sound = await readStudioReviewSound(store, address, record, loadedItems);
          const soundEntry = item ? sound?.entries.find((entry) => entry.target.kind === "item" && entry.target.track === item.track && entry.target.id === item.id) : sound?.entries[0];
          if (!sound || !soundEntry || !outputs.sound) return held(STUDIO_AGENT_SPEECH_UNAVAILABLE, review.version);
          let soundKind: "words" | "no-speech" | "no-sound";
          let words: { text: string; startMs: number; endMs: number; voiced: boolean }[] = [];
          if (!soundEntry.audio) soundKind = "no-sound";
          else if (soundEntry.speech.state !== "measured") {
            const code = soundEntry.speech.state === "unavailable" ? soundEntry.speech.code : null;
            const failure = code !== null && isStudioReviewPermanentCode(code) ? { scope: "speech" as const, code } : null;
            return held(code === "too_long" ? STUDIO_AGENT_SPEECH_TOO_LONG : failure ? STUDIO_AGENT_SPEECH_UNUSABLE : STUDIO_AGENT_SPEECH_UNAVAILABLE, review.version, failure);
          } else {
            words = soundEntry.speech.words.filter((word) => word.voiced).map(({ text, startMs, endMs, voiced }) => ({ text, startMs, endMs, voiced }));
            if (soundEntry.speech.words.length > 0 && words.length === 0) return held(STUDIO_AGENT_SPEECH_UNAVAILABLE, review.version);
            soundKind = words.length > 0 ? "words" : "no-speech";
          }
          const speechRef: StudioReviewRenditionRef = { reviewMediaId: record.record.id, stageId: need.stageId, version: review.version, rendition: { role: "speech" }, digest: outputs.sound.digest, bytes: outputs.sound.bytes, mediaType: "application/json" };
          evidence.push(speechRef);
          add(soundKind, identity, { reviewMediaId: record.record.id, stageId: need.stageId, version: review.version, rendition: { role: "speech" }, sound: outputs.sound, target: soundEntry.target, source: soundEntry.source, audio: soundEntry.audio, ...(soundEntry.audio ? { lengthMs: soundEntry.durationUs / 1000, loudness: soundEntry.loudness } : {}), words: { columns: ["startMs", "endMs", "text", "voiced"], rows: words.map((word) => [word.startMs, word.endMs, word.text, word.voiced]) } }, { refs: subjectRef ? [subjectRef] : [], digests: [] });
          if (kind === "video") {
            const strip = item ? item.strip : outputs.strip;
            const stripSelection = item ? { role: "item-strip" as const, track: item.track, id: item.id, index: loadedItems!.ref.digest } : { role: "strip" as const };
            if (!strip) return held(STUDIO_AGENT_REVIEW_NOT_READY, review.version);
            const stored = await stat(address, strip.digest);
            if (!stored || stored.digest !== strip.digest || stored.bytes !== strip.bytes || stored.mediaType !== strip.mediaType) return held(STUDIO_AGENT_REVIEW_NOT_READY, review.version);
            if (strip.bytes > MAX_IMAGE || ++images > 8) return { kind: "held", reason: "context_too_large", detail: "The required images exceed the review limit." };
            const rendition: StudioReviewRenditionRef = { reviewMediaId: record.record.id, stageId: need.stageId, version: review.version, rendition: stripSelection, digest: strip.digest, bytes: strip.bytes, mediaType: strip.mediaType };
            add(`strip-${strip.frames.length}`, identity, { kind: "image", mediaType: strip.mediaType, reviewMediaId: record.record.id, version: review.version, rendition: stripSelection as unknown as Json, sampled: { rate: item?.rate ?? outputs.rate, frames: strip.frames } }, { refs: subjectRef ? [subjectRef] : [], digests: [], digest: strip.digest });
            mediaParts.push({ kind: "image", rendition });
          }
        }
        records.push({ stageId: need.stageId, version: review.version, digest: studioDigest(record) });
        continue;
      }
      let selection: StudioReviewRenditionRef["rendition"];
      let file: { readonly digest: string; readonly bytes: number; readonly mediaType: string } | null;
      if (kind === "image") {
        selection = { role: "preview" };
        file = outputs.preview;
      } else if (item) {
        selection = { role: "item", track: item.track, id: item.id, index: loadedItems!.ref.digest };
        file = studioReviewRenditionFile(outputs, selection, loadedItems);
      } else {
        const key = kind === "audio" && outputs.proxies.some((item) => item.key === "AUDIO") ? "AUDIO"
          : outputs.proxies.some((item) => item.key === "GRADED") ? "GRADED" : "DEFAULT_MEDIA";
        selection = { role: "proxy", key };
        const found = outputs.proxies.filter((item) => item.key === key && item.mediaType === `${kind}/mp4`);
        file = found.length === 1 ? found[0]! : null;
      }
      if (!file || (kind === "image" && file.mediaType !== "image/jpeg")) return { kind: "held", reason: "binding_unavailable", detail: STUDIO_AGENT_REVIEW_NOT_READY };
      const stored = await stat(address, file.digest);
      if (!stored || stored.digest !== file.digest || stored.mediaType !== file.mediaType || stored.bytes !== file.bytes || !Number.isSafeInteger(file.bytes) || file.bytes <= 0) return { kind: "held", reason: "binding_unavailable", detail: STUDIO_AGENT_REVIEW_NOT_READY };
      if (kind === "image" && (file.bytes > MAX_IMAGE || ++images > 8)) return { kind: "held", reason: "context_too_large", detail: "The required images exceed the review limit." };
      if (kind === "video") videoBytes += file.bytes;
      if (kind === "audio") audioBytes += file.bytes;
      if (videoBytes > MAX_VIDEO || audioBytes > MAX_AUDIO) return { kind: "held", reason: "context_too_large", detail: "The required review media exceeds the limit." };
      const rendition: StudioReviewRenditionRef = { reviewMediaId: record.record.id, stageId: need.stageId, version: review.version, rendition: selection, digest: file.digest, mediaType: file.mediaType, bytes: file.bytes };
      add("media", identity, { kind, mediaType: file.mediaType, reviewMediaId: record.record.id, version: review.version, rendition: selection as unknown as Json }, { refs: subjectRef ? [subjectRef] : [], digests: [], digest: file.digest });
      mediaParts.push({ kind, rendition });
      records.push({ stageId: need.stageId, version: review.version, digest: studioDigest(record) });
    }
    for (const check of records) {
      const current = await currentReview(rt, address, check.stageId, check.version);
      if (!current || studioDigest(current) !== check.digest) return { kind: "held", reason: "binding_unavailable", detail: STUDIO_AGENT_REVIEW_NOT_READY };
    }
    if (mediaParts.length === 0 && evidence.length === 0) return { kind: "held", reason: "binding_unavailable", detail: STUDIO_AGENT_REVIEW_NOT_READY };
  }

  await guardMedia();
  const extra = await studioStageModuleFor(work.stageId, scope.medium).agentContext?.(rt, address, work);
  if (needsMediaFacts && (extra === null || extra === undefined)) return { kind: "held", reason: "binding_unavailable", detail: STUDIO_AGENT_REVIEW_NOT_READY };
  if (extra !== null && extra !== undefined) add("input", extra.kind, materialValue(extra.value), extra.lineage);
  if (isRead && !items.some((item) => isStudioAgentReadMaterialKind(item.kind))) fail("read subject material is unavailable");
  const manifest = items.map(({ kind, id, digest }) => ({ kind, id, digest }));
  const context = { items: manifest, digest: studioDigest(manifest) };
  const text = canonicalStateJson({ work: { kind: work.kind, stageId: work.stageId }, material: { items, digest: context.digest } });
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > MAX_TEXT) return { kind: "held", reason: "context_too_large", detail: `The required context is ${bytes} bytes; the limit is ${MAX_TEXT}.` };
  const currentFence = await readStageSourceFence(rt.db, address, source.source.series?.id ?? null);
  const candidates: ArtifactRef[] = [
    ...itemLineages.flatMap((lineage) => lineage.refs),
    ...[...usedDocuments.values()].map((artifact) => ({ artifactId: artifact.artifactId, revision: artifact.revision, digest: artifact.digest })),
    ...inputMedia.map((entry) => entry.ref), ...gateMedia.map((entry) => entry.ref),
    ...reviewConsent.refs, ...studioRecordingRefsIn(JSON.parse(text)),
  ];
  // Effective layered documents can be virtual; their production revision, when present, is the immutable lineage root.
  const effective = new Set(source.snapshots.map((artifact) => `${artifact.artifactId}@${artifact.revision}`));
  const resolved = await Promise.all(candidates.map(async (ref) => {
    if (!effective.has(`${ref.artifactId}@${ref.revision}`) || ref.artifactId.startsWith("recording/") || ref.artifactId.startsWith("transcript/")) return ref;
    const record = await rt.db.get<{ readonly digest: string }>(studioArtifactRevisionPath(address.accountId, address.productionId, ref.artifactId, ref.revision));
    return record === null ? null : { artifactId: ref.artifactId, revision: ref.revision, digest: record.digest };
  }));
  const refs = new Map<string, ArtifactRef>();
  for (const ref of resolved) if (ref !== null) refs.set(`${ref.artifactId}@${ref.revision}:${ref.digest}`, { artifactId: ref.artifactId, revision: ref.revision, digest: ref.digest });
  const consentScope: StudioAudioConsentScope = {
    refs: [...refs.values()], digests: [...new Set([...itemLineages.flatMap((lineage) => lineage.digests), ...reviewConsent.digests])],
  };
  const consentFence = await prepareStudioConsentFence(rt, address, consentScope);
  const consent: StudioAgentConsentFence = { snapshot: consentFence.medium === "audio" ? consentFence.snapshot : consentFence, scope: consentScope };
  if (studioDigest(currentFence) !== studioDigest(source.source)) throw new StateConflict("binding_moved");
  try {
    await rt.db.transaction((tx) => assertStudioConsentFence(tx, address, new Date((rt.clock ?? Date.now)()).toISOString(), consentFence));
  } catch (error) {
    // The typed refusal travels with the held result, so a replay rethrows it rather than reporting a moved binding.
    if (error instanceof StudioConsentHeld) return { kind: "held", reason: "binding_unavailable", detail: studioConsentWorkHeldDetail(error.reason, false), consentScope, context, sourceFence: source.source, refusal: error };
    throw error;
  }
  return { kind: "ready", context, parts: [{ kind: "text", text }, ...mediaParts], evidence, items: reviewItems, sourceFence: source.source, consent };
}

function itemWords(item: StudioAgentContext["items"][number]): string {
  const match = /^(.*)@([1-9][0-9]*)$/.exec(item.id);
  const id = match?.[1] ?? item.id;
  const shot = /^(take|shot-still)\/([^/]+)\/[1-9][0-9]*$/.exec(id);
  const sketch = /^board-study\/([^/]+)$/.exec(id);
  const stage = loadStudioStageRegistry().inPhaseOrder.find((entry) => entry.artifacts.patterns.some((pattern) => matches(id, pattern)));
  const name = shot ? `The ${shot[2]} ${shot[1] === "take" ? "take" : "still"}` : sketch ? `The ${sketch[1]} sketch` : stage?.label ?? id;
  return match ? `${name}, version ${match[2]}` : name;
}
export function studioAgentReadWords(context: StudioAgentContext, evidence: readonly { readonly id: string; readonly digest: string }[]): { readonly watched: string; readonly source: string | null } {
  if (context.digest !== studioDigest(context.items)) fail("invalid agent context manifest");
  const subject = context.items.find((item) => /^strip-(?:[1-9]|1[0-9]|2[0-4])$/.test(item.kind)) ?? context.items.find((item) => item.kind === "media" || item.kind === "media-audio") ?? context.items.find((item) => ["words", "no-speech", "no-sound"].includes(item.kind)) ?? context.items.find((item) => item.kind === "subject");
  if (!subject) fail("read context has no subject");
  const cited = evidence.map((entry) => {
    const found = context.items.find((item) => item.id === entry.id && item.digest === entry.digest);
    if (!found) fail("read evidence is not in the context manifest");
    return found;
  });
  const label = (item: StudioAgentContext["items"][number]): string => {
    const name = itemWords(item);
    const lower = name.charAt(0).toLowerCase() + name.slice(1);
    if (item.kind.startsWith("strip-")) return `A strip of ${item.kind.slice(6)} frames of ${lower}`;
    if (item.kind === "words") return `The words of ${lower}`;
    if (item.kind === "media-audio") return `The sound of ${lower}`;
    return name;
  };
  const speech = context.items.find((item) => item.id === subject.id && ["words", "no-speech", "no-sound"].includes(item.kind));
  let watched = label(subject);
  if (subject.kind.startsWith("strip-") && speech) watched += speech.kind === "words" ? ", with its words" : speech.kind === "no-speech" ? ", in which no speech was heard" : ", which has no sound";
  else if (subject.kind === "words") watched = `The words, length and loudness of ${itemWords(subject).replace(/^The /, "the ")}`;
  else if (subject.kind === "no-speech") watched = `The length and loudness of ${itemWords(subject).replace(/^The /, "the ")}, in which no speech was heard`;
  return { watched, source: cited[0] === undefined ? null : label(cited[0]) };
}
