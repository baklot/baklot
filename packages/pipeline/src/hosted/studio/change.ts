/**
 * The change pipeline (Phase D, slice B7; 06 sections 2 to 5 and 9; decisions L57 to L59 and L82).
 *
 * A request assembles one bounded context from the production's own documents, asks the injected interpreter for a typed
 * proposal and validates it on the server. A proposal that fails is recorded with its refusal and never a revision. A
 * held interpretation writes nothing. Preview is computed on read and writes nothing. Accept commits the next revision,
 * the person's decision marker and the original continuation together. The backed continuation recompiles the plan.
 * Reject writes only the marker.
 */
import { CHANGE_REFUSALS } from "../../../../core/src/studio/change-refusals-data.ts";
import { validateChangeRequest, validateChangeProposal, type ChangeOperation, type ChangeProposal, type ChangeRefusal, type ChangeRequest } from "../../../../core/src/studio/change-proposal.ts";
import { creativeStationSchema, prohibitionSchema, type ArtifactRef, type ArtifactType, type RefusalCode, type StudioMedium } from "../../../../core/src/studio/common.ts";
import type { SpendHoldReason } from "../../../../core/src/provider-vocabulary.ts";
import type { StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import type { StudioRevision } from "../../../../core/src/studio/revision.ts";
import type { StudioReviewDecision } from "../../../../core/src/studio/review.ts";
import type { Deliverables } from "../../../../core/src/studio/documents/deliverables.ts";
import { studioDocumentValidator } from "../../../../core/src/studio/documents/index.ts";
import { sharedAssetDefinitionOf, STUDIO_SHARED_ASSETS } from "../../../../core/src/studio/shared-assets.ts";
import { hostedOperationPath, type ProviderOperation } from "../operation-state.ts";
import type { Json, StateDatabase, StateTransaction } from "../production-state.ts";
import { assertStateMutationBudget, canonicalStateJson, StateValueIntegrityError } from "../state-values.ts";
import { loadStudioArtifacts, prepareStudioArtifactRevision, prepareStudioArtifactWrite, readStudioArtifact, studioArtifactFence, StudioArtifactConflict, writePreparedStudioArtifactRevisions } from "./artifact-store.ts";
import { buildStudioBindingState } from "./binding-state.ts";
import { changeScopeOf, isEditablePath, touchesProhibition, type StudioChangeScope } from "./change-scope.ts";
import { productionMedium, readStudioCommission, studioCommissionPath } from "./commission-store.ts";
import { studioChangeRules, type StudioChangeReads, type StudioChangeRuleInput } from "./change-rules/index.ts";
import { PLAN_ARTIFACT, asJson, iso, loadStudioRun, nowOf, readStudioHead, studioProduction, type StudioAddress, type StudioClockOptions } from "./controller-core.ts";
import { loadStudioBindingState } from "./controller.ts";
import { effectiveStudioArtifacts, loadStudioLayers, readStudioEffectiveDocument } from "./effective.ts";
import { compileStudioPlan } from "./plan-compile.ts";
import { readStudioPlacement } from "./projects.ts";
import { studioInstrumentCost } from "./control-standing.ts";
import { checkShotDesign, studioShotElementContext, studioShotElementOffer } from "./shot-elements.ts";
import { loadStudioShotElementRegistry } from "./shot-element-registry.ts";
import { validateShotContract, type ShotContract } from "../../../../core/src/studio/documents/shot-contract.ts";
import { validateConstraints } from "../../../../core/src/studio/documents/constraints.ts";
import { STUDIO_INSTRUMENTS } from "./instruments/index.ts";
import { studioArtifactCurrency, studioArtifactInputDigest, studioDecisionBinding, studioEvidenceNodes, studioGateBinding } from "./graph.ts";
import { STUDIO_PROPOSAL_DECISION_FORMAT, STUDIO_PROPOSAL_FORMAT } from "./kind.ts";
import { loadStudioPack } from "./pack/load.ts";
import { isStudioProductionArchived } from "./production-listing.ts";
import { deliverStudioJournalAct } from "./act-journal.ts";
import { prepareStudioActJournal, type StudioJournalAct } from "./act-journal-store.ts";
import { assertStudioWorkActive } from "./resume-hold.ts";
import { assertStudioLayerRefusalsCurrent, prepareStudioLayerRefusals } from "./scope-store.ts";
import type { StudioArtifactLineage } from "./audio/lineage-classes.ts";
import { studioContentLineage } from "./audio/lineage.ts";
import {
 INTENT_UNIT,
 STUDIO_COMPILED_CONTRACT_TYPES,
 studioArtifactRevisionPath,
 studioDigest,
 studioProposalDecisionPath,
 studioProposalPath,
 studioReviewDecisionPath,
 studioReviewHeadPath,
 studioSubjectKey,
 type StudioArtifactSnapshot,
 type StudioBindingState,
 type StudioChangeContext,
 type StudioChangeContextItem,
 type StudioInstrumentResult,
 type StudioInterpretation,
 type StudioChangeInterpreter,
 type StudioPerson,
 type StudioProposalDecision,
 type StudioProposalRecord,
 type StudioRuntime,
} from "./contract.ts";
import { HUMAN_CURRENCY_KEYS } from "./human-currency.ts";
import { readStudioReviewVersion, type StudioReviewHead } from "./review-records.ts";

const NO_INTERPRETER = "No interpreter is available for this account yet.";
const NOT_PERMITTED = "A change is requested, accepted or rejected by a person of this production's account.";

/** Why a change call refused. `not_permitted` and `no_interpreter` are not refusals of a change; they say who may act. */
export type StudioChangeCode = RefusalCode | "not_permitted" | "no_interpreter" | "submission_unknown";

/** A change call refused before it writes a proposal, or an accept or reject refused with nothing written. */
export class StudioChangeRefused extends Error {
 constructor(
  readonly code: StudioChangeCode,
  message: string,
  readonly operationId?: string,
 ) {
  super(message);
  this.name = "StudioChangeRefused";
 }
}

export type RequestStudioChangeInput = {
 readonly person: StudioPerson;
 readonly artifactId: string;
 /** The revision the person was looking at. The proposal is bound to it (06 section 5). */
 readonly baseRevision: number;
 readonly text: string;
};

/** A proposal is recorded even when validation refuses it. A hold creates no proposal but may follow a paid attempt whose operation ids it carries. */
export type RequestStudioChangeResult = { readonly kind: "proposal"; readonly proposalId: string } | { readonly kind: "held"; readonly reason: SpendHoldReason | "catalog_changed"; readonly detail: string; readonly operationIds?: readonly string[] };

export type DecideStudioProposalInput = {
 readonly person: StudioPerson;
 readonly proposalId: string;
 /** Required for a `needs_clarification` proposal: the reading the person picked. It is never interpreted again (L58). */
 readonly readingId?: string;
};

export type StudioStaleItem = { readonly kind: "gate" | "decision" | "artifact"; readonly name: string };

/** A preview, computed on read from the record, the current revisions and the operations. Nothing is stored. */
export type StudioProposalPreview = {
 readonly proposalId: string;
 readonly status: ChangeProposal["status"];
 readonly expired: boolean;
 readonly validation: { readonly ok: true } | { readonly ok: false; readonly refusal: ChangeRefusal };
 readonly refusal: ChangeRefusal | null;
 readonly inherited?: { readonly title: string; readonly href: string; readonly line: string };
 readonly clarification: { readonly question: string; readonly readings: readonly { readonly id: string; readonly summary: string }[] } | null;
 /** The reading the preview applies, or null when none applies. */
 readonly readingId: string | null;
 readonly diff: readonly { readonly op: ChangeOperation["op"]; readonly path: string; readonly before: Json | null; readonly after: Json | null }[];
 readonly stale: readonly StudioStaleItem[];
 readonly paidRegeneration: "none";
 /** The four plan checks on the proposed plan (L48), or null when the proposed plan does not compile. */
 readonly preflight: StudioInstrumentResult | null;
 readonly compileFailures: readonly { readonly artifactId?: string; readonly field: string; readonly reason: string }[];
 readonly interpreter: {
  readonly provider: string | null;
  readonly model: string | null;
  readonly reservedMaximumMicros: number;
  /** The settled amount, or null while any operation is unsettled. */
  readonly settledMicros: number | null;
  /** True when any operation uses metered list-price accounting, including when another operation remains pending. */
  readonly provisional: boolean;
  /** How many candidate models were quoted for the request, when the operations record it. Absent for an unpriced request. */
  readonly quotedCandidates?: number;
  readonly operationCount: number;
 };
 readonly decision: StudioProposalDecision | null;
 /**
  * The revision this proposal already wrote while its decision was never recorded (an acceptance cut short between the
  * two), or null. `readingId` is the reading that finishing it sends: the first, in the proposal's order, whose result
  * that revision holds (the clarification keeps every reading that gives the same content); null for a proposal without
  * readings. `completes` is false when nothing in the proposal gives that content, so nothing can finish it.
  */
 readonly applied: { readonly revision: number; readonly readingId: string | null; readonly completes: boolean } | null;
};

type Validation = { readonly ok: true } | { readonly ok: false; readonly refusal: ChangeRefusal };

type Target = {
 readonly artifactId: string;
 readonly type: ArtifactType;
 readonly scope: StudioChangeScope;
 readonly baseRevision: number;
 readonly baseDigest: string;
 readonly content: Json;
 readonly currentRevision: number;
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const hex32 = (value: unknown): string => studioDigest(value).slice("sha256:".length, "sha256:".length + 32);
const clockOf = (rt: StudioRuntime): StudioClockOptions => (rt.clock === undefined ? {} : { clock: rt.clock });

function refusal(code: RefusalCode, detail: string, pointer?: string): ChangeRefusal {
 return pointer === undefined ? { code, detail } : { code, detail, pointer };
}

export function assertPerson(address: StudioAddress, person: StudioPerson): void {
 if (person.kind !== "person" || person.accountId !== address.accountId) throw new StudioChangeRefused("not_permitted", NOT_PERMITTED);
}

/* JSON pointers and operations */

function segmentsOf(pointer: string): string[] {
 if (pointer === "") return [];
 if (!pointer.startsWith("/")) throw new Error(`not a JSON pointer: ${pointer}`);
 return pointer
  .slice(1)
  .split("/")
  .map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"));
}

function childOf(node: Json, key: string): Json | undefined {
 if (Array.isArray(node)) {
  const index = Number(key);
  return Number.isInteger(index) && index >= 0 && index < node.length ? node[index] : undefined;
 }
 if (node !== null && typeof node === "object") return Object.hasOwn(node, key) ? node[key] : undefined;
 return undefined;
}

/** The value a pointer names, or found false. */
function valueAt(doc: Json, pointer: string): { readonly found: true; readonly value: Json } | { readonly found: false } {
 let node: Json = doc;
 for (const key of segmentsOf(pointer)) {
  const next = childOf(node, key);
  if (next === undefined) return { found: false };
  node = next;
 }
 return { found: true, value: node };
}

function lastKey(pointer: string): string {
 const segments = segmentsOf(pointer);
 const key = segments[segments.length - 1];
 if (key === undefined) throw new Error("the root cannot be edited");
 return key;
}

/** The container that holds the pointer's last segment. */
function holderOf(doc: Json, pointer: string): Json {
 let node: Json = doc;
 for (const key of segmentsOf(pointer).slice(0, -1)) {
  const next = childOf(node, key);
  if (next === undefined) throw new Error(`no container at ${pointer}`);
  node = next;
 }
 return node;
}

function assignAt(parent: Json, key: string, value: Json, insert: boolean): void {
 if (Array.isArray(parent)) {
  const index = key === "-" ? parent.length : Number(key);
  const limit = insert ? parent.length : parent.length - 1;
  if (!Number.isInteger(index) || index < 0 || index > limit) throw new Error(`index ${key} is out of range`);
  if (insert) parent.splice(index, 0, value);
  else parent[index] = value;
  return;
 }
 if (insert) throw new Error("insert needs an array");
 if (parent !== null && typeof parent === "object") {
  Object.defineProperty(parent, key, { value, enumerable: true, writable: true, configurable: true });
  return;
 }
 throw new Error("the parent is not a container");
}

function unassignAt(parent: Json, key: string): void {
 if (Array.isArray(parent)) {
  const index = Number(key);
  if (!Number.isInteger(index) || index < 0 || index >= parent.length) throw new Error(`nothing to remove at index ${key}`);
  parent.splice(index, 1);
  return;
 }
 if (parent !== null && typeof parent === "object" && Object.hasOwn(parent, key)) {
  delete parent[key];
  return;
 }
 throw new Error(`nothing to remove at ${key}`);
}

function valueOf(op: ChangeOperation): Json {
 if (op.value === undefined) throw new Error(`${op.op} needs a value`);
 return op.value as Json;
}

function applyOne(doc: Json, op: ChangeOperation): void {
 switch (op.op) {
  case "set":
   assignAt(holderOf(doc, op.path), lastKey(op.path), valueOf(op), false);
   return;
  case "replace_text":
   if (typeof op.value !== "string") throw new Error("replace_text needs a string value");
   assignAt(holderOf(doc, op.path), lastKey(op.path), op.value, false);
   return;
  case "insert":
   assignAt(holderOf(doc, op.path), lastKey(op.path), valueOf(op), true);
   return;
  case "remove":
   unassignAt(holderOf(doc, op.path), lastKey(op.path));
   return;
  case "move": {
   if (op.from === undefined) throw new Error("move needs from");
   const moved = valueAt(doc, op.from);
   if (!moved.found) throw new Error(`nothing at ${op.from}`);
   unassignAt(holderOf(doc, op.from), lastKey(op.from));
   assignAt(holderOf(doc, op.path), lastKey(op.path), moved.value, false);
   return;
  }
 }
}

/** The document after the operations, on a copy. Throws when an operation does not apply. */
export function applyOperations(content: Json, operations: readonly ChangeOperation[]): Json {
 const next = structuredClone(content) as Json;
 for (const op of operations) applyOne(next, op);
 return next;
}

const pathsOf = (op: ChangeOperation): string[] => (op.from === undefined ? [op.path] : [op.path, op.from]);

/** Bytes an operation changes: a string's UTF-8 length, or the canonical JSON of any other value. */
function bytesOf(value: unknown): number {
 if (value === undefined) return 0;
 if (typeof value === "string") return Buffer.byteLength(value, "utf8");
 return Buffer.byteLength(canonicalStateJson(value as Json), "utf8");
}

function idsOf(content: Json | null, array: string, field: string): ReadonlySet<string> {
 const ids = new Set<string>();
 if (isRecord(content) && Array.isArray(content[array])) {
  for (const item of content[array]) if (isRecord(item) && typeof item[field] === "string") ids.add(item[field]);
 }
 return ids;
}

function beatIdsOf(content: Json | null): ReadonlySet<string> {
 return idsOf(content, "beats", "id");
}

function emptyReads(beatIds: ReadonlySet<string>): StudioChangeReads {
 return { commission: null, brief: null, medium: null, beatIds, scriptLineIds: new Set(), referenceIds: new Set(), shotCanonKeys: new Set(), shotOrder: null };
}

/** Reads effective production documents for the rules, including inherited sources. */
export async function loadStudioChangeReads(db: StateDatabase, address: StudioAddress): Promise<StudioChangeReads> {
 const [own, layers, commission] = await Promise.all([
  loadStudioArtifacts(db, address),
  loadStudioLayers(db, address),
  readStudioCommission(db, address),
 ]);
 const { artifacts } = effectiveStudioArtifacts(own, layers);
 const document = (type: ArtifactType): Json | null => artifacts.find((artifact) => artifact.type === type)?.content ?? null;
 const shotCanonKeys = new Set<string>();
 for (const artifact of artifacts) {
  if (artifact.type !== "shot-contract" || !isRecord(artifact.content) || !Array.isArray(artifact.content.canonKeys)) continue;
  for (const key of artifact.content.canonKeys) if (typeof key === "string") shotCanonKeys.add(key);
 }
 const brief = document("brief");
 const deliverables = document("deliverables");
 // The binding module imports this pipeline through the registry; defer it to avoid an initialization cycle.
 const { readStageBinding, readStageCalls, stageCallState } = await import("./stage-calls.ts");
 const { loadStudioStageRegistry } = await import("./stage-registry.ts");
 const binding = await readStageBinding(db, address, loadStudioStageRegistry().byId["deliverable-intent"]);
 const accepted = stageCallState(await readStageCalls(db, address, "deliverable-intent"), binding.binding.digest);
 const constraints = document("constraints");
 const timebase = isRecord(constraints) && isRecord(constraints.timebase) ? constraints.timebase : null;
 const compiledInputs = artifacts.filter((artifact) => (STUDIO_COMPILED_CONTRACT_TYPES as readonly string[]).includes(artifact.type));
 const compiled = compiledInputs.every((artifact) => artifact.content !== null)
  ? compileStudioPlan(compiledInputs.map((artifact) => ({ ...artifact, content: artifact.content as Json }))) : null;
 const script = document("script");
 const scenes = isRecord(script) && Array.isArray(script.scenes)
  ? script.scenes.flatMap((scene) => isRecord(scene) && typeof scene.id === "string" ? [scene.id] : []) : [];
 const sceneIndex = new Map(scenes.map((id, index) => [id, index] as const));
 const shots = artifacts.filter((artifact) => artifact.type === "shot-contract").map((artifact) => artifact.content);
 const validShots = shots.every((shot) => isRecord(shot) && typeof shot.id === "string" && typeof shot.sceneId === "string" && typeof shot.ordinal === "number");
 const orderedShots = validShots ? shots as unknown as { id: string; sceneId: string; ordinal: number }[] : [];
 orderedShots.sort((a, b) => {
  const ai = sceneIndex.get(a.sceneId), bi = sceneIndex.get(b.sceneId);
  if (ai === undefined && bi !== undefined) return -1;
  if (ai !== undefined && bi === undefined) return 1;
  if (ai === undefined && bi === undefined && a.sceneId !== b.sceneId) return a.sceneId < b.sceneId ? -1 : 1;
  if (ai !== bi) return (ai ?? 0) - (bi ?? 0);
  return a.ordinal - b.ordinal || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
 });
 return {
  commission,
  deliverables: accepted?.call === "accept" && accepted.actor.kind === "person" && isRecord(deliverables) && isRecord(deliverables.outputs) ? deliverables as unknown as Deliverables : null,
  brief: isRecord(brief) && typeof brief.form === "string" && typeof brief.story === "string" && typeof brief.container === "string"
   ? { form: brief.form, story: brief.story, container: brief.container } : null,
  medium: commission?.medium ?? (timebase?.kind === "picture" || timebase?.kind === "audio" ? timebase.kind : null),
  shotOrder: compiled?.ok ? compiled.plan.shots.map((shot) => shot.id) : orderedShots.length > 0 ? orderedShots.map((shot) => shot.id) : null,
  beatIds: beatIdsOf(document("beats")),
  scriptLineIds: idsOf(document("script"), "lines", "id"),
  referenceIds: idsOf(document("references"), "entries", "id"),
  recordingPlan: document("recording-plan"),
  shotCanonKeys,
 };
}

function neverEditable(type: ArtifactType, path: string): boolean {
 const parts = segmentsOf(path);
 if (type === "routing") return true;
 for (const identity of studioChangeRules(type)?.identities ?? []) {
  const array = segmentsOf(identity.array);
  if (array.every((part, index) => parts[index] === part) && /^(0|[1-9][0-9]*)$/.test(parts[array.length] ?? "") && parts[array.length + 1] === identity.key) return true;
 }
 if (parts[0] === "schemaVersion") return true;
 if (type === "brief" && ["form", "story", "container"].includes(parts[0] ?? "")) return true;
 if (type === "constraints" && parts[0] === "timebase" && parts[1] === "kind") return true;
 if (type === "episode-arc" && parts[0] === "episodeNumber") return true;
 if (type === "shot-contract" && ["id", "ordinal", "sceneId", "canonKeys", "permittedSubstitutions", "requirements"].includes(parts[0] ?? "")) return true;
 const field = parts[2];
 if (parts.length < 3) return false;
 if (type === "beats" && parts[0] === "beats") return field === "id" || field === "order";
 if (type === "canon" && parts[0] === "entries") return field === "key";
 if (type === "cast" && parts[0] === "members") return field === "id" || field === "personId";
 if (type === "references" && parts[0] === "entries") return ["id", "revisionOrDigest", "sourceAccess", "classification"].includes(field ?? "");
 if (type === "claims" && parts[0] === "claims") return ["id", "sourceIds", "lineIds"].includes(field ?? "");
 if (type === "voice-direction" && parts[0] === "lines") return field === "lineId" || field === "speakerId";
 return type === "script" && (parts[0] === "lines" || parts[0] === "scenes") && (field === "id" || (field === "hold" && parts[3] === "id"));
}

/** Refuse replacing a keyed member with a different identity, even when its whole object is editable. */
function changedIdentity(type: ArtifactType, before: Json, after: Json, op: ChangeOperation): ChangeRefusal | null {
 for (const identity of studioChangeRules(type)?.identities ?? []) {
  const prefix = `${identity.array}/`;
  if (!op.path.startsWith(prefix) || op.op === "insert" || op.op === "remove") continue;
  const suffix = op.path.slice(prefix.length).split("/");
  const index = suffix[0];
  if (index === undefined || !/^(0|[1-9][0-9]*)$/.test(index)) continue;
  if (suffix.length > 1 && suffix[1] !== identity.key) continue;
  const pointer = `${prefix}${index}/${identity.key}`;
  const oldValue = valueAt(before, pointer);
  const newValue = valueAt(after, pointer);
  if (oldValue.found && (!newValue.found || canonicalStateJson(oldValue.value) !== canonicalStateJson(newValue.value))) {
   return refusal(type === "cast" ? "likeness_or_identity" : "out_of_scope", `${pointer} is an identity and cannot be changed`, pointer);
  }
 }
 return null;
}

/** Validates the mirror and semantic rules for a proposed document. */
export function validateStudioChangeDocument(type: ArtifactType, input: StudioChangeRuleInput): ChangeRefusal | null {
 const validator = studioDocumentValidator(type);
 if (validator === undefined) return refusal("unsupported", `no document validator for ${type}`);
 const checked = validator(input.after);
 if (!checked.valid) {
  const first = checked.failures[0];
  return refusal("unsupported", `the result does not validate: ${first === undefined ? "value" : `${first.field} ${first.reason}`}`);
 }
 const rules = studioChangeRules(type);
 if (input.before !== null) {
  if (isRecord(input.before) && Array.isArray(input.before.prohibitions)) {
   const after = isRecord(input.after) && Array.isArray(input.after.prohibitions) ? input.after.prohibitions : [];
   if (input.before.prohibitions.some((item, index) => index >= after.length || canonicalStateJson(item) !== canonicalStateJson(after[index]))) {
    return refusal("prohibited_content", "existing prohibitions must remain unchanged and in order", "/prohibitions");
   }
  }

  const removals = new Map<string, Set<string>>();
  let replay: Json = structuredClone(input.before);
  let identity: ChangeRefusal | null = null;
  let replayed = true;
  try {
   for (const operation of input.operations) {
    for (const entry of rules?.identities ?? []) {
     const prefix = `${entry.array}/`;
     const index = operation.path.startsWith(prefix) ? operation.path.slice(prefix.length) : "";
     if (operation.op !== "remove" || !/^(0|[1-9][0-9]*)$/.test(index)) continue;
     const value = valueAt(replay, `${operation.path}/${entry.key}`);
     if (value.found && typeof value.value === "string") {
      const keys = removals.get(entry.array) ?? new Set<string>();
      keys.add(value.value);
      removals.set(entry.array, keys);
     }
    }
    if (operation.path === "" && operation.op === "set" && operation.value !== undefined) {
     replay = structuredClone(operation.value as Json);
    } else {
     const beforeOperation = structuredClone(replay);
     applyOne(replay, operation);
     identity ??= changedIdentity(type, beforeOperation, replay, operation);
    }
   }
   replayed = canonicalStateJson(replay) === canonicalStateJson(input.after);
  } catch {
   replayed = false;
  }
  if (identity !== null) return identity;

  for (const entry of rules?.identities ?? []) {
   const previous = valueAt(input.before, entry.array);
   const next = valueAt(input.after, entry.array);
   if (!previous.found || !next.found || !Array.isArray(previous.value) || !Array.isArray(next.value)) continue;
   const keys = (values: Json[]): Set<string> => new Set(values.flatMap((item) => isRecord(item) && typeof item[entry.key] === "string" ? [item[entry.key] as string] : []));
   const oldKeys = keys(previous.value);
   const newKeys = keys(next.value);
   const added = [...newKeys].some((key) => !oldKeys.has(key));
   const deleted = [...oldKeys].filter((key) => !newKeys.has(key));
   if (added && deleted.some((key) => !replayed || !removals.get(entry.array)?.has(key))) {
    return refusal(type === "cast" ? "likeness_or_identity" : "out_of_scope", `${entry.array} contains a changed identity`, entry.array);
   }
  }
 }
 return rules?.check?.(input) ?? null;
}

/** Applies the ordered change checks to one document. */
export function refuseOperations(scope: StudioChangeScope, operations: readonly ChangeOperation[], current: Json, facts: StudioChangeReads | ReadonlySet<string>, origin: "change_request" | "agent_proposal" = "change_request"): ChangeRefusal | null {
 const reads = facts instanceof Set ? emptyReads(facts) : facts as StudioChangeReads;
 for (const op of operations) {
  for (const path of pathsOf(op)) {
   const append = path === op.path && op.op === "insert" && path === "/prohibitions/-"
    && isRecord(current) && Array.isArray(current.prohibitions) && isEditablePath(scope, path, op.op)
    && prohibitionSchema.safeParse(op.value).success;
   if (touchesProhibition(path) && !append) return refusal("prohibited_content", `${op.op} ${path} would change a typed prohibition`, path);
  }
 }
 for (const op of operations) {
  for (const path of pathsOf(op)) {
   if (neverEditable(scope.artifactType, path) || !isEditablePath(scope, path, op.op)) return refusal("out_of_scope", `${path} is not editable at ${scope.stageId}`, path);
  }
 }
 for (const op of operations) {
  if (op.before === undefined) continue;
  const found = valueAt(current, op.path);
  if (!found.found || canonicalStateJson(found.value) !== canonicalStateJson(op.before as Json)) {
   return refusal("unsupported", `the before of ${op.path} does not match the current bytes`, op.path);
  }
 }
 if (operations.length > scope.maxOperations) return refusal("too_large", `${operations.length} operations; a proposal holds at most ${scope.maxOperations}`);
 const changed = operations.reduce((sum, op) => sum + bytesOf(op.before) + bytesOf(op.value), 0);
 if (changed > scope.maxChangedBytes) return refusal("too_large", `${changed} changed bytes; a proposal holds at most ${scope.maxChangedBytes}`);
 let next: Json;
 try {
  next = applyOperations(current, operations);
 } catch (error) {
  return refusal("unsupported", `the operations do not apply: ${error instanceof Error ? error.message : String(error)}`);
 }
 return validateStudioChangeDocument(scope.artifactType, { before: current, after: next, operations, origin, reads });
}


/** Validations 1 to 8 on a proposal, from its status: refusals the interpreter gave are the proposal's own, not a refusal of the change. */
export function validateProposal(proposal: ChangeProposal, scope: StudioChangeScope, current: Json, reads: StudioChangeReads): Validation {
 if (proposal.status === "refused") return { ok: true };
 if (proposal.status === "expired") return { ok: false, refusal: refusal("unsupported", "an interpreter cannot return an expired proposal") };
 if (proposal.generation !== undefined) {
  return { ok: false, refusal: refusal("unsupported", "a generation request is not part of the change pipeline in this phase") };
 }
 if (proposal.status === "needs_clarification") {
  for (const reading of proposal.clarification?.readings ?? []) {
   const found = refuseOperations(scope, reading.operations, current, reads);
   if (found !== null) return { ok: false, refusal: found };
  }
  return { ok: true };
 }
 if (proposal.operations.length === 0) return { ok: false, refusal: refusal("unsupported", "the proposal names no operation") };
 const found = refuseOperations(scope, proposal.operations, current, reads);
 return found === null ? { ok: true } : { ok: false, refusal: found };
}

/** Validate Change's offered elements before presenting a proposal, and again at acceptance. */
export async function validateShotDesignProposal(rt: StudioRuntime, address: StudioAddress, scope: StudioChangeScope, current: Json, proposal: ChangeProposal, context: readonly { readonly kind: string; readonly id: string; readonly digest: string }[], validation: Validation): Promise<Validation> {
 if (!validation.ok || scope.artifactType !== "shot-contract" || proposal.status === "refused" || proposal.status === "expired") return validation;
 const variants = proposal.status === "needs_clarification" ? proposal.clarification?.readings.map((reading) => reading.operations) ?? [] : [proposal.operations];
 const material = context.find((item) => item.kind === "elements" && item.id === "shot-design");
 if (material === undefined) {
  const touched = variants.some((operations) => operations.some((op) => op.path === "/design" || op.path.startsWith("/design/") || op.from === "/design" || op.from?.startsWith("/design/")));
  return touched ? { ok: false, refusal: refusal("expired", "the shot design offer was not shown") } : validation;
 }
 const [offer, constraintsArtifact] = await Promise.all([studioShotElementOffer(rt, address), readStudioArtifact(rt.db, { ...address, artifactId: "constraints" })]);
 if (offer.digest !== material.digest) return { ok: false, refusal: refusal("expired", "the shot design offer changed") };
 const constraints = validateConstraints(constraintsArtifact?.content);
 if (!constraints.valid) return { ok: false, refusal: refusal("missing_requirements", "the shot constraints are unavailable") };
 const registry = loadStudioShotElementRegistry();
 for (const operations of variants) {
  const shot = validateShotContract(applyOperations(current, operations));
  if (!shot.valid) return { ok: false, refusal: refusal("unsupported", "the shot contract is invalid") };
  const failure = checkShotDesign(shot.value, registry, offer, constraints.value.prohibitions)[0];
  if (failure) return { ok: false, refusal: refusal("missing_requirements", failure.line) };
 }
 return validation;
}

/** The operations a proposal would apply, given the reading the person picked. Null when none applies. */
function chosenOperations(proposal: ChangeProposal, readingId: string | undefined): readonly ChangeOperation[] | null {
 if (proposal.status === "needs_clarification") {
  const reading = proposal.clarification?.readings.find((item) => item.id === readingId);
  return reading === undefined ? null : reading.operations;
 }
 if (proposal.status === "proposed") return proposal.operations;
 return null;
}

/* Reads */

export async function targetAt(db: StateDatabase, address: StudioAddress, artifactId: string, revision: number): Promise<Target> {
 const at = await readStudioArtifact(db, { accountId: address.accountId, productionId: address.productionId, artifactId, revision });
 if (at === null) throw new StudioChangeRefused("missing_requirements", `artifact ${artifactId} at revision ${revision} is not in this production`);
 const scope = changeScopeOf(at.revision.type, await productionMedium(db, address));
 if (scope === null) throw new StudioChangeRefused("out_of_scope", `${artifactId} is a ${at.revision.type}, which no change request may edit in this phase`);
 if (at.content === null) throw new StudioChangeRefused("missing_requirements", `${artifactId} at revision ${revision} has no content`);
 const current = await readStudioArtifact(db, { accountId: address.accountId, productionId: address.productionId, artifactId });
 if (current === null) throw new StudioChangeRefused("missing_requirements", `${artifactId} has no current revision`);
 return {
  artifactId,
  type: at.revision.type,
  scope,
  baseRevision: revision,
  baseDigest: at.revision.digest,
  content: at.content,
  currentRevision: current.pointer.revision,
 };
}

export async function currentOf(db: StateDatabase, address: StudioAddress, artifactId: string): Promise<{ readonly type: ArtifactType; readonly revision: number; readonly content: Json } | null> {
 const read = await readStudioArtifact(db, { accountId: address.accountId, productionId: address.productionId, artifactId });
 if (read === null || read.content === null) return null;
 return { type: read.revision.type, revision: read.pointer.revision, content: read.content };
}


export async function loadStudioProposal(db: StateDatabase, address: StudioAddress, proposalId: string): Promise<StudioProposalRecord | null> {
 return db.get<StudioProposalRecord>(studioProposalPath(address.accountId, address.productionId, proposalId));
}

async function requireProposal(db: StateDatabase, address: StudioAddress, proposalId: string): Promise<StudioProposalRecord> {
 const record = await loadStudioProposal(db, address, proposalId);
 if (record === null) throw new StudioChangeRefused("missing_requirements", `no proposal ${proposalId} in this production`);
 return record;
}

async function readDecision(db: StateDatabase, address: StudioAddress, proposalId: string): Promise<StudioProposalDecision | null> {
 return db.get<StudioProposalDecision>(studioProposalDecisionPath(address.accountId, address.productionId, proposalId));
}

/* The context (L59, 06 section 2.2) */

/** The string leaves of a document whose JSON pointer the station may edit, in document order (L59: the editable context). */
function editableLeavesOf(scope: StudioChangeScope, content: unknown): { readonly pointer: string; readonly value: string }[] {
 const found: { readonly pointer: string; readonly value: string }[] = [];
 const walk = (node: unknown, pointer: string): void => {
  if (typeof node === "string") {
   if (isEditablePath(scope, pointer)) found.push({ pointer, value: node });
   return;
  }
  if (Array.isArray(node)) {
   node.forEach((child: unknown, index: number) => walk(child, `${pointer}/${index}`));
   return;
  }
  if (isRecord(node)) {
   for (const [key, child] of Object.entries(node)) walk(child, `${pointer}/${key.replace(/~/g, "~0").replace(/\//g, "~1")}`);
  }
 };
 walk(content, "");
 return found;
}
type InheritedItem = { readonly key: string; readonly name: string; readonly from: string; readonly href: string };

/** Resolve ownership from the effective binding, never from a store refusal's prose. */
async function inheritedItems(db: StateDatabase, address: StudioAddress, artifactId: string, type: ArtifactType): Promise<InheritedItem[]> {
 const definition = sharedAssetDefinitionOf(type);
 if (definition === undefined) return [];
 const document = await readStudioEffectiveDocument(db, address, artifactId);
 const placement = await readStudioPlacement(db, address);
 if (document === null || placement === null) return [];
 const content = isRecord(document.content) ? document.content : {};
 const entries = definition.collection === undefined ? [] : content[definition.collection.slice(1)];
 const result: InheritedItem[] = [];
 for (const source of document.sources) {
  const sourceLayer = source.layer;
  if (sourceLayer.kind === "production") continue;
  const project = placement.chain.find((item) => item.projectId === sourceLayer.projectId);
  if (project === undefined) throw new StateValueIntegrityError("shared source is outside the production's project chain");
  const from = project.projectId === "own" ? "your own work" : project.title;
  const keys = source.keys === "whole" ? [artifactId] : source.keys;
  for (const key of keys) {
   const entry = Array.isArray(entries) && definition.key !== undefined
    ? entries.find((item: unknown) => isRecord(item) && item[definition.key!] === key) : undefined;
   const domain = type === "canon" && isRecord(entry) && typeof entry.domain === "string" ? entry.domain : null;
   const assetKey = domain ?? (type === "references" ? "references" : key);
   const name = domain === null ? (isRecord(entry) && typeof entry.name === "string" ? entry.name : definition.name ?? key)
    : STUDIO_SHARED_ASSETS.types.canon.domains[domain as keyof typeof STUDIO_SHARED_ASSETS.types.canon.domains]?.name ?? domain;
   result.push({ key, name, from, href: `/projects/${encodeURIComponent(project.projectId)}/shared/${type}/${encodeURIComponent(assetKey)}` });
  }
 }
 return result;
}

function inheritedTouched(type: ArtifactType, current: Json, operations: readonly ChangeOperation[], items: readonly InheritedItem[]): InheritedItem | undefined {
 const definition = sharedAssetDefinitionOf(type);
 if (definition === undefined || items.length === 0) return undefined;
 if (definition.merge === "one_layer") return operations.length === 0 ? undefined : items[0];
 if (!isRecord(current) || definition.collection === undefined || definition.key === undefined) return undefined;
 const collection = current[definition.collection.slice(1)];
 const keyed = (value: unknown, key: string): boolean => {
  if (Array.isArray(value)) return value.some((child) => keyed(child, key));
  if (!isRecord(value)) return false;
  return value[definition.key!] === key || Object.values(value).some((child) => keyed(child, key));
 };
 for (const op of operations) {
  for (const item of items) {
   if (keyed(op.value, item.key) || keyed(op.before, item.key)) return item;
   for (const path of pathsOf(op)) {
    const parts = segmentsOf(path);
    if (parts[0] !== definition.collection.slice(1) || parts[1] === undefined) continue;
    if (parts[1] === item.key) return item;
    const entry = Array.isArray(collection) && /^[0-9]+$/.test(parts[1]) ? collection[Number(parts[1])] : undefined;
    if (isRecord(entry) && entry[definition.key] === item.key) return item;
   }
  }
 }
 return undefined;
}

function inheritedRefusal(item: InheritedItem): ChangeRefusal {
 return refusal("inherited", `This comes from ${item.from}. Changing it changes every production that uses it.`);
}

export async function withInheritedRefusal(db: StateDatabase, address: StudioAddress, target: { readonly artifactId: string; readonly type: ArtifactType },
 proposal: ChangeProposal, current: Json, validation: Validation): Promise<Validation> {
 const inherited = await inheritedItems(db, address, target.artifactId, target.type);
 const alternatives = proposal.status === "needs_clarification" ? proposal.clarification?.readings.map((reading) => reading.operations) ?? [] : [proposal.operations];
 const touched = alternatives.map((operations) => inheritedTouched(target.type, current, operations, inherited)).find((item) => item !== undefined);
 return touched === undefined ? validation : { ok: false, refusal: inheritedRefusal(touched) };
}


export async function assembleContext(db: StateDatabase, address: StudioAddress, target: Target, limit: number, rt?: StudioRuntime): Promise<StudioChangeContext> {
 const artifacts = await loadStudioArtifacts(db, address);
 const series = target.scope.context.some((id) => id.startsWith("series:"))
  ? (await loadStudioBindingState(db, address)).series : null;
 const items: StudioChangeContextItem[] = [];
 items.push({
  kind: "target",
  id: target.artifactId,
  digest: target.baseDigest,
  value: { type: target.type, revision: target.baseRevision, content: target.content },
 });
 for (const leaf of editableLeavesOf(target.scope, target.content)) {
  items.push({ kind: "editable", id: leaf.pointer, digest: studioDigest(leaf.value), value: leaf.value });
 }
 const scopeValue: Json = {
  station: target.scope.stageId,
  artifactType: target.scope.artifactType,
  editablePaths: [...target.scope.editablePaths],
  ...(target.scope.operationRestrictions === undefined ? {} : { operationRestrictions: Object.fromEntries(Object.entries(target.scope.operationRestrictions).map(([path, operations]) => [path, [...operations]])) }),
  maxOperations: target.scope.maxOperations,
  maxChangedBytes: target.scope.maxChangedBytes,
 };
 const inherited = await inheritedItems(db, address, target.artifactId, target.type);
 if (inherited.length > 0) {
  const value: Json = inherited.map(({ key, name, from }) => ({ key, name, from }));
  items.push({ kind: "inherited", id: target.type, digest: studioDigest(value), value });
 }
 items.push({ kind: "station-scope", id: target.scope.stageId, digest: studioDigest(scopeValue), value: scopeValue });
 if (target.scope.context.includes("constraints")) {
  const constraints = artifacts.find((artifact) => artifact.artifactId === "constraints" && artifact.content !== null);
  if (constraints !== undefined) {
   const fields = isRecord(constraints.content) ? constraints.content : {};
   const governing: Json = { timebase: (fields.timebase ?? null) as Json, prohibitions: (fields.prohibitions ?? []) as Json };
   items.push({ kind: "constraints", id: constraints.artifactId, digest: constraints.digest, value: governing });
  }
 }
 if (target.scope.context.includes("beats")) {
  const beats = artifacts.find((artifact) => artifact.artifactId === "beats");
  const beatIds: Json = [...beatIdsOf(beats?.content ?? null)].sort();
  items.push({ kind: "beats", id: beats?.artifactId ?? "beats", digest: studioDigest(beatIds), value: beatIds });
 }
 if (target.scope.context.includes("shot-elements")) {
  if (rt === undefined || rt.db !== db) throw new StateValueIntegrityError("shot design context requires its runtime");
  const offer = await studioShotElementContext(rt, address);
  items.push({ kind: "elements", id: "shot-design", digest: offer.digest, value: offer.value });
 }
 for (const id of target.scope.context) {
  if (id === "constraints" || id === "beats" || id === "shot-elements") continue;
  if (id.startsWith("series:")) {
   const artifactId = id.slice("series:".length);
   const artifact = series?.artifacts.get(artifactId);
   if (series != null && artifact !== undefined && artifact.content !== null) {
    items.push({ kind: "document", id: `series:${series.seriesId}:${artifactId}`, digest: artifact.digest, value: artifact.content });
   }
   continue;
  }
  const artifact = artifacts.find((item) => item.artifactId === id && item.content !== null);
  if (artifact !== undefined && artifact.content !== null) {
   items.push({ kind: "document", id, digest: artifact.digest, value: artifact.content });
  }
 }
 const refusals: Json = Object.fromEntries(Object.entries(CHANGE_REFUSALS).map(([code, row]) => [code, { message: row.message, pointer: row.pointer }])) as Json;
 items.push({ kind: "refusals", id: "change-refusals", digest: studioDigest(refusals), value: refusals });
 const size = Buffer.byteLength(canonicalStateJson(items as unknown as Json), "utf8");
 if (size > limit) throw new StudioChangeRefused("too_large", `the context is ${size} bytes; the interpreter holds ${limit}`);
 return { items, digest: studioDigest(items.map(({ kind, id, digest }) => ({ kind, id, digest }))) };
}

/* Proposal construction (L78, L82): the server fills ids, target and the interpreter's record */

export function fillProposal(raw: unknown, ids: { readonly requestId: string; readonly target: ChangeRequest["target"]; readonly contextDigest: string }): ChangeProposal | null {
 if (!isRecord(raw) || !isRecord(raw.interpreter)) return null;
 const block = raw.interpreter;
 const interpreter = {
  kind: "hosted" as const,
  provider: block.provider,
  model: block.model,
  parametersDigest: block.parametersDigest,
  promptDigest: block.promptDigest,
  contextDigest: ids.contextDigest,
 };
 let proposalId: string;
 try {
  proposalId = `prop_${hex32({ requestId: ids.requestId, interpreter, body: raw.status === "needs_clarification" ? raw.clarification : raw.operations })}`;
 } catch {
  return null;
 }
 const candidate: Record<string, unknown> = {
  schemaVersion: 1,
  proposalId,
  requestId: ids.requestId,
  target: ids.target,
  status: raw.status,
  operations: raw.operations,
  expectedEffects: raw.expectedEffects ?? [],
  confidence: raw.confidence,
  interpreter,
 };
 if (raw.generation !== undefined) candidate.generation = raw.generation;
 if (raw.clarification !== undefined) candidate.clarification = raw.clarification;
 if (raw.refusal !== undefined) candidate.refusal = raw.refusal;
 const checked = validateChangeProposal(candidate);
 return checked.valid ? checked.value : null;
}

/** A proposal the server writes itself when no typed proposal can be read, or when the base moved before any call. */
export function unanswered(request: ChangeRequest, status: "refused" | "expired", contextDigest: string, cause: ChangeRefusal): ChangeProposal {
 const interpreter = {
  kind: "hosted" as const,
  provider: "unknown",
  model: "unknown",
  parametersDigest: studioDigest({ unanswered: cause.code }),
  promptDigest: studioDigest({ text: request.text }),
  contextDigest,
 };
 const proposalId = `prop_${hex32({ requestId: request.requestId, interpreter })}`;
 return { schemaVersion: 1, proposalId, requestId: request.requestId, target: request.target, status, operations: [], expectedEffects: [], refusal: cause, confidence: "low", interpreter };
}

export async function writeProposal(
 db: StateDatabase,
 address: StudioAddress,
 body: Omit<StudioProposalRecord, "format" | "proposal"> & { readonly proposal: ChangeProposal },
 expectedEpoch?: string | null,
): Promise<string> {
 const proposalId = body.proposal.proposalId;
 const path = studioProposalPath(address.accountId, address.productionId, proposalId);
 const record: StudioProposalRecord = { format: STUDIO_PROPOSAL_FORMAT, ...body };
 await db.transaction(async (tx: StateTransaction) => {
  const existing = await tx.get<StudioProposalRecord>(path);
  await assertStudioWorkActive(tx, address, expectedEpoch);
  if (existing !== null) return;
  tx.create(path, record as unknown as Json);
 });
 return proposalId;
}

/* Request */

/**
 * Requests a change to a target at a revision the person saw. Refusals before any call (no editable scope, a missing
 * artifact, a context over the interpreter's limit) throw and write nothing. A held interpretation returns its hold.
 * Otherwise the proposal is validated and recorded, whatever the validation finds. An unreadable answer is retried once (06
 * section 9); a second unreadable answer is recorded as unsupported.
 */
export async function requestStudioChange(rt: StudioRuntime, address: StudioAddress, input: RequestStudioChangeInput): Promise<RequestStudioChangeResult> {
 const interpreter = rt.interpreter;
 if (interpreter === null) throw new StudioChangeRefused("no_interpreter", NO_INTERPRETER);
 assertPerson(address, input.person);
 await studioProduction(rt.db, address);
 const workFence = await assertStudioWorkActive(rt.db, address);
 const target = await targetAt(rt.db, address, input.artifactId, input.baseRevision);
 const createdAt = iso(nowOf(clockOf(rt)));
 const requestTarget = { artifactId: target.artifactId, baseRevision: target.baseRevision, baseDigest: target.baseDigest };
 const author = { kind: "person" as const, accountId: address.accountId };
 const requestId = `req_${hex32({ productionId: address.productionId, target: requestTarget, text: input.text, author, createdAt })}`;
 const candidate = { schemaVersion: 1, requestId, productionId: address.productionId, target: requestTarget, text: input.text, author, createdAt };
 const checkedRequest = validateChangeRequest(candidate);
 if (!checkedRequest.valid) throw new StudioChangeRefused("unsupported", `the request does not validate: ${checkedRequest.failures[0]?.reason ?? "invalid"}`);
 const request = checkedRequest.value;

 if (target.currentRevision !== target.baseRevision) {
  const contextDigest = studioDigest({ requestId, expired: true });
  const cause = refusal("expired", `the target is at revision ${target.currentRevision}; this request names ${target.baseRevision}`);
  const proposal = unanswered(request, "expired", contextDigest, cause);
  const proposalId = await writeProposal(rt.db, address, {
   request,
   proposal,
   context: { items: [], digest: contextDigest },
   validation: { ok: false, refusal: cause },
   createdAt,
   operationIds: [],
  }, workFence.epoch);
  return { kind: "proposal", proposalId };
 }

 const context = await assembleContext(rt.db, address, target, interpreter.contextLimitBytes, rt);
 const ask = (): Promise<StudioInterpretation> => interpretOnce(interpreter, { address, stationId: target.scope.stageId, person: input.person, request, context, workEpoch: workFence.epoch });
 const operationIds: string[] = [];

 const first = await ask();
 if (first.kind === "held") return { kind: "held", reason: first.reason, detail: first.detail, ...(first.operationIds === undefined ? {} : { operationIds: first.operationIds }) };
 if (first.kind === "over_quote") throw new StudioChangeRefused("over_budget", "the legacy change request has no quote ceiling");
 operationIds.push(...first.operationIds);
 let proposal = fillProposal(first.proposal, { requestId, target: requestTarget, contextDigest: context.digest });
 if (proposal === null) {
  const second = await ask();
  if (second.kind === "held") return { kind: "held", reason: second.reason, detail: second.detail, ...((operationIds.length === 0 && second.operationIds === undefined) ? {} : { operationIds: [...operationIds, ...(second.operationIds ?? [])] }) };
  if (second.kind === "over_quote") throw new StudioChangeRefused("over_budget", "the legacy change request has no quote ceiling");
  operationIds.push(...second.operationIds);
  proposal = fillProposal(second.proposal, { requestId, target: requestTarget, contextDigest: context.digest });
 }
 const reads = await loadStudioChangeReads(rt.db, address);
 const current = await currentOf(rt.db, address, target.artifactId);
 if (proposal === null) {
  const cause = refusal("unsupported", "the interpreter's answer is not a typed proposal, after one retry");
  const unreadable = unanswered(request, "refused", context.digest, cause);
  const proposalId = await writeProposal(rt.db, address, {
   request,
   proposal: unreadable,
   context: { items: manifestOf(context), digest: context.digest },
   validation: { ok: false, refusal: cause },
   createdAt,
   operationIds,
  }, workFence.epoch);
  return { kind: "proposal", proposalId };
 }
 const scoped = await withInheritedRefusal(rt.db, address, target, proposal, current?.content ?? target.content,
  validateProposal(proposal, target.scope, current?.content ?? target.content, reads));
 const validation = await validateShotDesignProposal(rt, address, target.scope, current?.content ?? target.content, proposal, context.items, scoped);
 const proposalId = await writeProposal(rt.db, address, {
  request,
  proposal,
  context: { items: manifestOf(context), digest: context.digest },
  validation,
  createdAt,
  operationIds,
 }, workFence.epoch);
 return { kind: "proposal", proposalId };
}

/**
 * Interprets once. A send the interpreter could not resolve arrives as its `submission_unknown` error, which names the
 * operation; it is refused by name here. The interpreter has already recorded that operation, so this writes nothing and
 * never resends (L78, L79).
 */
export async function interpretOnce(interpreter: StudioChangeInterpreter, input: Parameters<StudioChangeInterpreter["interpret"]>[0]): Promise<StudioInterpretation> {
 try {
  return await interpreter.interpret(input);
 } catch (error) {
  if (isSubmissionUnknown(error)) throw new StudioChangeRefused("submission_unknown", error.message, error.operationId);
  throw error;
 }
}

/** The structural test for the interpreter's refusal. The class lives in interpretation.ts, which admission imports, so this module cannot import it. */
function isSubmissionUnknown(error: unknown): error is Error & { readonly code: "submission_unknown"; readonly operationId: string } {
 return error instanceof Error && "code" in error && error.code === "submission_unknown" && "operationId" in error && typeof error.operationId === "string";
}

export function manifestOf(context: StudioChangeContext): { readonly kind: string; readonly id: string; readonly digest: string }[] {
 return context.items.map(({ kind, id, digest }) => ({ kind, id, digest }));
}

/* Stale list and preview (L59, 06 section 2.5) */

const sameBinding = (a: unknown, b: unknown): boolean => canonicalStateJson(a as Json) === canonicalStateJson(b as Json);

/** Whether an intent gate's evidence is bound to the plan (the gate's graph node binds the production plan). */
function readsPlan(state: StudioBindingState, gate: string): boolean {
 return studioEvidenceNodes(state).some((node) => node.unitKind === "intent" && node.gate === gate && node.inputs.some((input) => input.selector.startsWith(PLAN_ARTIFACT)));
}

/**
 * The state after the target's content changes: the plan recompiled from it, as recompileStudioPlan would write it. The
 * before state is never changed.
 */
export function studioAfterChange(before: StudioBindingState, replacements: readonly StudioArtifactSnapshot[]): StudioBindingState {
 const changed = new Map(replacements.map((artifact) => [artifact.artifactId, artifact]));
 // A sound-only production's plan is the audio plan, which a change to its documents does not recompile here: it stays as it was.
 const audio = before.medium === "audio";
 const artifacts = [...before.artifacts.values()].filter((artifact) => audio || artifact.artifactId !== PLAN_ARTIFACT).map((artifact) => {
  const replacement = changed.get(artifact.artifactId);
  if (replacement !== undefined) changed.delete(artifact.artifactId);
  return replacement ?? artifact;
 });
 artifacts.push(...changed.values());
 const binding = {
  productionId: before.productionId, policy: before.policy, release: before.release,
  scratchGenerators: before.scratchGenerators,
  // The medium decides which graph inputs apply: a state without it reads as a picture production and drops the sound-only ones.
  ...(before.medium === undefined ? {} : { medium: before.medium }),
  ...(before.series === undefined ? {} : { series: before.series === null ? null : { seriesId: before.series.seriesId, artifacts: [...before.series.artifacts.values()] } }),
  ...(before.layers === undefined ? {} : { layers: before.layers }),
 };
 const provisional = buildStudioBindingState({ ...binding, artifacts });
 if (!provisional.plan.ok) return { ...provisional, ...(before.qualified === undefined ? {} : { qualified: before.qualified }) };
 const inputs = studioArtifactInputDigest(provisional, PLAN_ARTIFACT);
 const previous = before.artifacts.get(PLAN_ARTIFACT);
 const plan: StudioArtifactSnapshot = previous !== undefined && previous.digest === provisional.plan.digest ? previous : {
  artifactId: PLAN_ARTIFACT, type: "production-plan", revision: (previous?.revision ?? 0) + 1,
  digest: provisional.plan.digest, content: asJson(provisional.plan.plan), inputDigest: inputs.ok ? inputs.digest : null,
 };
 return { ...buildStudioBindingState({ ...binding, artifacts: [...artifacts, plan] }), ...(before.qualified === undefined ? {} : { qualified: before.qualified }) };
}

export async function readStudioCurrentGreenlight(db: StateDatabase, address: StudioAddress): Promise<StudioReviewDecision | null> {
 const head = await db.get<StudioReviewHead>(studioReviewHeadPath(address.accountId, address.productionId));
 const key = studioSubjectKey("board", { kind: "production" });
 const number: number | undefined = head?.current[key];
 if (number === undefined) return null;
 const version = await readStudioReviewVersion(db, address, number);
 if (version === null) return null;
 let found: StudioReviewDecision | null = null;
 for (const id of version.state.decisionIds) {
  const decision = await db.get<StudioReviewDecision>(studioReviewDecisionPath(address.accountId, address.productionId, id));
  if (decision !== null && decision.decision !== undefined && (found === null || decision.committedSequence > found.committedSequence)) found = decision;
 }
 return found?.decision === "approve" ? found : null;
}

/** What goes stale when the target changes, by name: gate bindings, the current greenlight and artifact currency. */
export async function studioStaleOf(db: StateDatabase, address: StudioAddress, before: StudioBindingState, after: StudioBindingState): Promise<StudioStaleItem[]> {
 const stale: StudioStaleItem[] = [];
 const planRevision = before.artifacts.get(PLAN_ARTIFACT)?.revision ?? null;
 const head = await readStudioHead(db, address);
 const evidence = head === null ? [] : (await loadStudioRun(db, address, head)).evidence;
 const gates = before.policy.gates.filter((record) => record.station === "intent" && record.unitKind === "intent");
 gates.sort((a, b) => Number(b.gate === "plan") - Number(a.gate === "plan"));
 for (const record of gates) {
  const moved = evidence.some((item) => {
   if (item.unitId !== INTENT_UNIT.id || item.station !== record.station || item.gate !== record.gate || item.authority === "human") return false;
   const legacyInstrument = item.authority === "instrument" && item.cost === undefined;
   if (legacyInstrument && studioEvidenceNodes(before).some((node) =>
    node.unitKind === INTENT_UNIT.kind && node.gate === record.gate && node.authority === "instrument"
    && studioInstrumentCost({ node, state: before, unit: INTENT_UNIT, release: before.release, registry: STUDIO_INSTRUMENTS() }) === "judged")) return false;
   const aggregate = legacyInstrument ? studioGateBinding(before, INTENT_UNIT, record.gate) : null;
   const useAggregate = aggregate !== null && aggregate.ok && sameBinding(item.binding, aggregate.binding);
   const groupOf = (state: StudioBindingState) => item.authority === "instrument" && item.cost !== undefined
    ? {
     cost: item.cost, instruments: studioEvidenceNodes(state)
      .filter((node) => node.unitKind === INTENT_UNIT.kind && node.gate === record.gate && node.authority === "instrument"
       && studioInstrumentCost({ node, state, unit: INTENT_UNIT, release: state.release, registry: STUDIO_INSTRUMENTS() }) === item.cost).map((node) => node.instrument)
    } : undefined;
   const was = studioGateBinding(before, INTENT_UNIT, record.gate, useAggregate ? undefined : item.authority, groupOf(before));
   const now = studioGateBinding(after, INTENT_UNIT, record.gate, useAggregate ? undefined : item.authority, groupOf(after));
   return was.ok && sameBinding(item.binding, was.binding) && (!now.ok || !sameBinding(was.binding, now.binding));
  });
  if (!moved) continue;
  const name = readsPlan(before, record.gate) && planRevision !== null ? `${record.gate} gate evidence on plan revision ${planRevision}` : `${record.gate} gate evidence`;
  stale.push({ kind: "gate", name });
 }
 const greenlight = await readStudioCurrentGreenlight(db, address);
 const previousDecision = studioDecisionBinding(before, "board", { kind: "production" });
 if (greenlight !== null && previousDecision.ok && HUMAN_CURRENCY_KEYS.every((key) => greenlight.digests[key] === previousDecision.binding[key])) {
  const now = studioDecisionBinding(after, "board", { kind: "production" });
  const moved = !now.ok || HUMAN_CURRENCY_KEYS.some((key) => greenlight.digests[key] !== now.binding[key]);
  if (moved) stale.push({ kind: "decision", name: `the greenlight by ${greenlight.actor.accountId}` });
 }
 for (const artifact of before.artifacts.values()) {
  const was = studioArtifactCurrency(before, artifact.artifactId);
  const now = studioArtifactCurrency(after, artifact.artifactId);
  if (was.current && !now.current) stale.push({ kind: "artifact", name: `${artifact.artifactId} is no longer current` });
 }
 return stale;
}

/** The micro-USD a settled operation charges: its actual amount, or for metered list price its provisional amount (actualMicros stays null). */
function chargedMicrosOf(operation: ProviderOperation): number | null {
 if (operation.state !== "settled") return null;
 if (operation.actualMicros !== null) return operation.actualMicros;
 return operation.accounting?.basis === "metered_list_price" ? operation.accounting.provisionalMicros : null;
}

async function costOf(db: StateDatabase, address: StudioAddress, operationIds: readonly string[]): Promise<StudioProposalPreview["interpreter"]> {
 const operations = await Promise.all(operationIds.map((id) => db.get<ProviderOperation>(hostedOperationPath(address.accountId, id))));
 const found = operations.filter((operation): operation is ProviderOperation => operation !== null);
 const charged = found.map(chargedMicrosOf);
 const settled = charged.every((amount) => amount !== null);
 const quoted = quotedCandidatesOf(found[0]);
 return {
  provider: found[0]?.provider ?? null,
  model: found[0]?.model ?? null,
  reservedMaximumMicros: found.reduce((sum, operation) => sum + operation.maximumMicros, 0),
  settledMicros: settled ? charged.reduce<number>((sum, amount) => sum + (amount ?? 0), 0) : null,
  provisional: found.some((operation) => operation.accounting?.basis === "metered_list_price"),
  operationCount: found.length,
  ...(quoted === undefined ? {} : { quotedCandidates: quoted }),
 };
}

/** The candidate count an interpretation operation records, read from its studio extras. Absent when it records none. */
function quotedCandidatesOf(operation: ProviderOperation | undefined): number | undefined {
 if (operation === undefined) return undefined;
 const count = (operation as ProviderOperation & { readonly quotedCandidates?: unknown }).quotedCandidates;
 return typeof count === "number" && Number.isSafeInteger(count) && count >= 0 ? count : undefined;
}

/** A revision can commit before its decision; preview and retry must agree when it belongs to this proposal. */
async function appliedProposalRevision(db: StateDatabase, address: StudioAddress, record: StudioProposalRecord) {
 const target = record.request.target;
 const revision = await readStudioArtifact(db, { ...address, artifactId: target.artifactId, revision: target.baseRevision + 1 });
 return revision?.revision.proposalId === record.proposal.proposalId ? revision : null;
}

/** Whether the operations, applied to the base content, give exactly the content with this digest. Operations that no longer apply give nothing. */
function resultsIn(baseContent: Json | null | undefined, operations: readonly ChangeOperation[], digest: string): boolean {
 if (baseContent === null || baseContent === undefined) return false;
 try {
  return studioDigest(applyOperations(baseContent, operations)) === digest;
 } catch {
  return false;
 }
}

/**
 * The readings whose result a revision this proposal wrote holds, in the proposal's order, by the test accept's retry
 * applies (several when they give the same content), and whether anything in the proposal can finish it.
 */
function appliedReadings(record: StudioProposalRecord, baseContent: Json | null, digest: string): { readonly readingIds: readonly string[]; readonly completes: boolean } {
 const proposal = record.proposal;
 if (!record.validation.ok) return { readingIds: [], completes: false };
 if (proposal.status === "needs_clarification") {
  const readingIds = (proposal.clarification?.readings ?? []).filter((item) => resultsIn(baseContent, item.operations, digest)).map((item) => item.id);
  return { readingIds, completes: readingIds.length > 0 };
 }
 return { readingIds: [], completes: proposal.status === "proposed" && resultsIn(baseContent, proposal.operations, digest) };
}

/**
 * The preview of a proposal (06 section 2.5). It reads the record, the current revisions and the operations, and writes
 * nothing. The release is the gate release the process runs; without one no gate binding is available and no gate is listed.
 * A proposal whose revision was written without its decision previews what that revision holds: only the readings that
 * give its content, the one asked for or else the first, and no reading or diff when nothing in the proposal gives it.
 */
export async function studioProposalPreview(
 rt: StudioRuntime,
 address: StudioAddress,
 input: { readonly person: StudioPerson; readonly proposalId: string; readonly readingId?: string; readonly release?: StudioGateRelease | null },
): Promise<StudioProposalPreview> {
 assertPerson(address, input.person);
 await studioProduction(rt.db, address);
 const record = await requireProposal(rt.db, address, input.proposalId);
 const decision = await readDecision(rt.db, address, input.proposalId);
 const target = record.request.target;
 const current = await currentOf(rt.db, address, target.artifactId);
 const written = decision === null && current !== null && current.revision !== target.baseRevision
  ? await appliedProposalRevision(rt.db, address, record) : null;
 const expired = current !== null && current.revision !== target.baseRevision && written === null;
 const base = await readStudioArtifact(rt.db, { accountId: address.accountId, productionId: address.productionId, artifactId: target.artifactId, revision: target.baseRevision });
 const baseContent = base?.content ?? null;
 const match = written === null ? null : appliedReadings(record, baseContent, written.revision.digest);
 const applied = written === null || match === null ? null : { revision: written.revision.revision, readingId: match.readingIds[0] ?? null, completes: match.completes };
 const shown = match === null || (input.readingId !== undefined && match.readingIds.includes(input.readingId)) ? input.readingId : match.readingIds[0];
 const operations = !record.validation.ok || applied?.completes === false ? null : chosenOperations(record.proposal, shown);
 const recorded = record.proposal.status === "needs_clarification" && record.proposal.clarification !== undefined ? record.proposal.clarification : null;
 const clarification = recorded === null || match === null ? recorded
  : { question: recorded.question, readings: recorded.readings.filter((reading) => match.readingIds.includes(reading.id)) };
 const diff =
  operations === null || baseContent === null
   ? []
   : operations.map((op) => ({
    op: op.op,
    path: op.path,
    before: valueAt(baseContent, op.path).found ? (valueAt(baseContent, op.path) as { found: true; value: Json }).value : null,
    after: op.op === "remove" ? null : ((op.value ?? null) as Json | null),
   }));

 let stale: StudioStaleItem[] = [];
 let preflight: StudioInstrumentResult | null = null;
 let compileFailures: StudioProposalPreview["compileFailures"] = [];
 if (operations !== null && baseContent !== null && !expired && applied === null) {
  const scope = base === null ? null : changeScopeOf(base.revision.type, await productionMedium(rt.db, address));
  const reads = await loadStudioChangeReads(rt.db, address);
  const check = scope === null ? null : refuseOperations(scope, operations, baseContent, reads);
  if (check === null) {
   const before = await loadStudioBindingState(rt.db, address, input.release ?? rt.release ?? null);
   const old = before.artifacts.get(target.artifactId);
   const content = applyOperations(baseContent, operations);
   const replacements = old === undefined ? [] : [{ ...old, revision: old.revision + 1, digest: studioDigest(content), content }];
   const after = studioAfterChange(before, replacements);
   stale = await studioStaleOf(rt.db, address, before, after);
   if (after.plan.ok) preflight = loadStudioPack().code.hooks.planPreflight(after.plan.plan, { isProven: rt.isProven });
   else compileFailures = after.plan.failures.map((failure) => ({ ...failure }));
  }
 }
 if (applied !== null) {
  const currentState = await loadStudioBindingState(rt.db, address, input.release ?? rt.release ?? null);
  if (currentState.plan.ok) preflight = loadStudioPack().code.hooks.planPreflight(currentState.plan.plan, { isProven: rt.isProven });
  else compileFailures = currentState.plan.failures.map((failure) => ({ ...failure }));
 }
 const inheritedItemsForTarget = base === null ? [] : await inheritedItems(rt.db, address, target.artifactId, base.revision.type);
 const inheritedOperations = record.proposal.status === "needs_clarification"
  ? record.proposal.clarification?.readings.flatMap((reading) => reading.operations) ?? [] : record.proposal.operations;
 const inherited = baseContent === null ? undefined : inheritedTouched(base!.revision.type, baseContent, inheritedOperations, inheritedItemsForTarget);

 return {
  proposalId: record.proposal.proposalId,
  status: record.proposal.status,
  expired,
  validation: record.validation.ok ? { ok: true } : { ok: false, refusal: record.validation.refusal },
  ...(inherited === undefined ? {} : { inherited: { title: inherited.name, href: inherited.href, line: inheritedRefusal(inherited).detail } }),
  refusal: record.proposal.refusal ?? null,
  clarification:
   clarification === null
    ? null
    : { question: clarification.question, readings: clarification.readings.map((reading) => ({ id: reading.id, summary: reading.summary })) },
  readingId: operations === null || record.proposal.status !== "needs_clarification" ? null : (shown ?? null),
  diff,
  stale,
  paidRegeneration: "none",
  preflight,
  compileFailures,
  interpreter: await costOf(rt.db, address, record.operationIds),
  decision,
  applied,
 };
}

/* Accept and reject (06 section 2.6, L59) */

function proposalAcceptedAct(record: StudioProposalRecord, type: ArtifactType, revision: number, medium: StudioMedium): StudioJournalAct {
 const recorded = creativeStationSchema.safeParse(record.context.items.find((item) => item.kind === "station-scope")?.id);
 const stageId = recorded.success ? recorded.data : changeScopeOf(type, medium)?.stageId ?? null;
 return stageId === null
  ? { kind: "proposal_accepted", proposalId: record.proposal.proposalId }
  : { kind: "version", stageId, artifactId: record.request.target.artifactId, revision };
}

type ShotChangeFence = { readonly offerDigest: string; readonly shot: ShotContract; readonly prohibitions: readonly { readonly kind: string }[] };
async function assertShotChangeFence(rt: StudioRuntime, address: StudioAddress, reader: Pick<StateTransaction, "get">, fence: ShotChangeFence): Promise<void> {
 const offer = await studioShotElementOffer(rt, address, reader);
 if (offer.digest !== fence.offerDigest) throw new StudioChangeRefused("expired", "the shot design offer changed");
 const failure = checkShotDesign(fence.shot, loadStudioShotElementRegistry(), offer, fence.prohibitions)[0];
 if (failure) throw new StudioChangeRefused("missing_requirements", failure.line);
}

/** Accept the revision, decision marker and original continuation in one transaction. */
export async function acceptStudioProposal(rt: StudioRuntime, address: StudioAddress, input: DecideStudioProposalInput): Promise<{ readonly revision: number }> {
 assertPerson(address, input.person);
 await studioProduction(rt.db, address);
 if (await isStudioProductionArchived(rt.db, address)) throw new StudioChangeRefused("not_permitted", "production archived");
 const workFence = await assertStudioWorkActive(rt.db, address);
 const record = await requireProposal(rt.db, address, input.proposalId);
 const decided = await readDecision(rt.db, address, input.proposalId);
 if (decided !== null) {
  if (decided.outcome === "accepted") return { revision: decided.revision.revision };
  throw new StudioChangeRefused("not_permitted", "the proposal was rejected");
 }
 if (!record.validation.ok) throw new StudioChangeRefused(record.validation.refusal.code, record.validation.refusal.detail);
 const operations = chosenOperations(record.proposal, input.readingId);
 if (operations === null) {
  const detail = record.proposal.status === "needs_clarification" ? "choose one reading to accept" : `the proposal is ${record.proposal.status}; nothing to accept`;
  throw new StudioChangeRefused("unsupported", detail);
 }
 const target = record.request.target;
 const clock = clockOf(rt);
 const decisionPath = studioProposalDecisionPath(address.accountId, address.productionId, input.proposalId);
 const proposalPath = studioProposalPath(address.accountId, address.productionId, input.proposalId);
 const retried = await appliedProposalRevision(rt.db, address, record);
 if (retried !== null) {
  const base = await readStudioArtifact(rt.db, { ...address, artifactId: target.artifactId, revision: target.baseRevision });
  if (base?.revision.digest !== target.baseDigest || retried.revision.parentRevision !== target.baseRevision
   || retried.revision.baseDigest !== target.baseDigest || retried.revision.origin !== "change_request"
   || !resultsIn(base.content, operations, retried.revision.digest)) {
   throw new StudioChangeRefused("not_permitted", "this reading does not match the change already applied");
  }
  const medium = await productionMedium(rt.db, address);
  const revision: ArtifactRef = { artifactId: target.artifactId, revision: retried.revision.revision, digest: retried.revision.digest };
  const result = await rt.db.transaction(async (tx) => {
   const existing = await tx.get<StudioProposalDecision>(decisionPath);
   await assertStudioWorkActive(tx, address, workFence.epoch);
   if (existing !== null) {
    if (existing.outcome !== "accepted") throw new StudioChangeRefused("not_permitted", "the proposal was rejected");
    return { revision: existing.revision.revision };
   }
   const currentRecord = await tx.get<StudioProposalRecord>(proposalPath);
   const applied = await tx.get<StudioRevision>(studioArtifactRevisionPath(address.accountId, address.productionId, target.artifactId, revision.revision));
   if (canonicalStateJson(currentRecord) !== canonicalStateJson(record) || canonicalStateJson(applied) !== canonicalStateJson(retried.revision)) {
    throw new StudioChangeRefused("expired", "the applied proposal changed before reconciliation");
   }
   const now = nowOf(clock);
   const journal = await prepareStudioActJournal(tx, address, now, workFence.epoch);
   const token = journal.append(proposalAcceptedAct(record, retried.revision.type, revision.revision, medium));
   const decision: StudioProposalDecision = { format: STUDIO_PROPOSAL_DECISION_FORMAT, outcome: "accepted", actor: input.person, at: iso(now), revision };
   assertStateMutationBudget([decision, ...journal.mutationDocuments()]);
   tx.create(decisionPath, decision as unknown as Json);
   journal.write();
   return { revision: revision.revision, token };
  });
  if (result.token !== undefined) {
   try { await deliverStudioJournalAct(rt, address, result.token, workFence.epoch); }
   catch (error) { console.error("Studio continuation delivery failed", error instanceof Error ? error.name : typeof error); }
  }
  return { revision: result.revision };
 }
 const [factsFence, commission] = await Promise.all([
  studioArtifactFence(rt.db, address),
  rt.db.get<Json>(studioCommissionPath(address)),
 ]);
 const current = await currentOf(rt.db, address, target.artifactId);
 if (current === null) throw new StudioChangeRefused("missing_requirements", `${target.artifactId} has no current revision`);
 if (current.revision !== target.baseRevision) throw new StudioChangeRefused("expired", `the target is at revision ${current.revision}; this proposal names ${target.baseRevision}`);
 const medium = await productionMedium(rt.db, address);
 const scope = changeScopeOf(current.type, medium);
 if (scope === null) throw new StudioChangeRefused("out_of_scope", `${target.artifactId} is a ${current.type}, which no change request may edit in this phase`);
 const inherited = inheritedTouched(current.type, current.content, operations, await inheritedItems(rt.db, address, target.artifactId, current.type));
 if (inherited !== undefined) throw new StudioChangeRefused("inherited", inheritedRefusal(inherited).detail);
 const refused = refuseOperations(scope, operations, current.content, await loadStudioChangeReads(rt.db, address));
 if (refused !== null) throw new StudioChangeRefused(refused.code, refused.detail);
 const content = applyOperations(current.content, operations);
 let shotFence: ShotChangeFence | null = null;
 if (current.type === "shot-contract") {
  const material = record.context.items.find((item) => item.kind === "elements" && item.id === "shot-design");
  const touchesDesign = operations.some((op) => op.path === "/design" || op.path.startsWith("/design/") || op.from === "/design" || op.from?.startsWith("/design/"));
  if (material === undefined && touchesDesign) throw new StudioChangeRefused("expired", "the shot design offer was not shown");
  if (material !== undefined) {
   const shot = validateShotContract(content);
   const constraintsArtifact = await readStudioArtifact(rt.db, { ...address, artifactId: "constraints" });
   const constraints = validateConstraints(constraintsArtifact?.content);
   if (!shot.valid || !constraints.valid) throw new StudioChangeRefused("missing_requirements", "the shot or its constraints are unavailable");
   shotFence = { offerDigest: material.digest, shot: shot.value, prohibitions: constraints.value.prohibitions };
   await assertShotChangeFence(rt, address, rt.db, shotFence);
  }
 }
 const fencedDb: StateDatabase = {
  get: rt.db.get.bind(rt.db), listActions: rt.db.listActions.bind(rt.db),
  transaction: (body) => rt.db.transaction(async (tx) => {
   await assertStudioWorkActive(tx, address, workFence.epoch);
   return body(tx);
  }),
 };
 const recorded = await studioContentLineage(rt.db, address, current.type, content);
 const declared: StudioArtifactLineage = recorded.length > 0 ? { from: "sources", refs: recorded } : { from: "no_recording_content" };
 const write = {
  accountId: address.accountId, productionId: address.productionId, artifactId: target.artifactId,
  type: current.type, baseRevision: target.baseRevision, content, author: input.person,
  origin: "change_request" as const, proposalId: input.proposalId,
  summary: `Change accepted: ${record.proposal.expectedEffects[0] ?? input.proposalId}`,
  lineage: declared,
 };
 const prepared = await prepareStudioArtifactWrite(fencedDb, write);
 const layerFences = await prepareStudioLayerRefusals(fencedDb, address.accountId, [{
  layer: { kind: "production", productionId: address.productionId }, artifactId: write.artifactId, type: write.type,
  baseRevision: write.baseRevision, content, author: write.author, origin: write.origin, summary: write.summary,
  lineage: declared,
 }]);
 try {
  const result = await rt.db.transaction(async (tx) => {
   const [currentDecision, currentRecord, currentFence, currentCommission] = await Promise.all([
    tx.get<StudioProposalDecision>(decisionPath), tx.get<StudioProposalRecord>(proposalPath),
    studioArtifactFence(tx, address), tx.get<Json>(studioCommissionPath(address)),
   ]);
   await assertStudioWorkActive(tx, address, workFence.epoch);
   if (currentDecision !== null) {
    if (currentDecision.outcome !== "accepted") throw new StudioChangeRefused("not_permitted", "the proposal was rejected");
    return { revision: currentDecision.revision.revision };
   }
   if (canonicalStateJson(currentRecord) !== canonicalStateJson(record) || currentFence !== factsFence
    || canonicalStateJson(currentCommission) !== canonicalStateJson(commission)) {
    throw new StudioChangeRefused("expired", "the documents used to check this change have changed");
   }
   if (shotFence !== null) await assertShotChangeFence(rt, address, tx, shotFence);
   const now = nowOf(clock);
   const revision = await prepareStudioArtifactRevision(tx, prepared, iso(now), workFence.epoch);
   await assertStudioLayerRefusalsCurrent(tx, layerFences);
   const journal = await prepareStudioActJournal(tx, address, now, workFence.epoch);
   const token = journal.append(proposalAcceptedAct(record, revision.record.type, revision.record.revision, medium));
   const ref: ArtifactRef = { artifactId: target.artifactId, revision: revision.record.revision, digest: revision.record.digest };
   const decision: StudioProposalDecision = { format: STUDIO_PROPOSAL_DECISION_FORMAT, outcome: "accepted", actor: input.person, at: iso(now), revision: ref };
   writePreparedStudioArtifactRevisions(tx, [revision], [{ path: decisionPath, value: decision, create: true }], journal.mutationDocuments());
   journal.write();
   return { revision: revision.record.revision, token };
  });
  if (result.token !== undefined) {
   try { await deliverStudioJournalAct(rt, address, result.token, workFence.epoch); }
   catch (error) { console.error("Studio continuation delivery failed", error instanceof Error ? error.name : typeof error); }
  }
  return { revision: result.revision };
 } catch (error) {
  if (error instanceof StudioArtifactConflict) throw new StudioChangeRefused("expired", error.message);
  throw error;
 }
}

/** Rejects a proposal. It writes only the decision marker. Replays are idempotent; an accepted proposal cannot be rejected. */
export async function rejectStudioProposal(rt: StudioRuntime, address: StudioAddress, input: DecideStudioProposalInput & { readonly reason?: string }): Promise<void> {
 assertPerson(address, input.person);
 await studioProduction(rt.db, address);
 if (await isStudioProductionArchived(rt.db, address)) throw new StudioChangeRefused("not_permitted", "production archived");
 const workFence = await assertStudioWorkActive(rt.db, address);
 const record = await requireProposal(rt.db, address, input.proposalId);
 const path = studioProposalDecisionPath(address.accountId, address.productionId, input.proposalId);
 const decision: StudioProposalDecision = {
  format: STUDIO_PROPOSAL_DECISION_FORMAT,
  outcome: "rejected",
  actor: input.person,
  at: iso(nowOf(clockOf(rt))),
  ...(input.reason === undefined ? {} : { reason: input.reason }),
 };
 await rt.db.transaction(async (tx: StateTransaction) => {
  const existing = await tx.get<StudioProposalDecision>(path);
  await assertStudioWorkActive(tx, address, workFence.epoch);
  if (existing !== null) {
   if (existing.outcome === "accepted") throw new StudioChangeRefused("not_permitted", "the proposal was accepted");
   return;
  }
  if (await isStudioProductionArchived(tx, address)) throw new StudioChangeRefused("not_permitted", "production archived");
  const target = record.request.target;
  const applied = await tx.get<StudioRevision>(studioArtifactRevisionPath(address.accountId, address.productionId, target.artifactId, target.baseRevision + 1));
  if (applied?.proposalId === input.proposalId) throw new StudioChangeRefused("not_permitted", "the proposal was already applied");
  tx.create(path, decision as unknown as Json);
 });
}

