import { creativeStationSchema, type CreativeStation } from "../../../../core/src/studio/common.ts";
import { studioAgentRoleIdSchema } from "../../../../core/src/studio/agent-charter.ts";
import type { StudioAgentWorkRecord } from "../../../../core/src/studio/agent-work.ts";
import { hostedProductionPath, StateConflict, type StateTransaction } from "../production-state.ts";
import type { StudioPerson } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { readStudioArchived } from "./production-listing.ts";
import { studioAgentWorkId } from "./agent-work-id.ts";

export const STUDIO_RESUME_HOLD_FORMAT = "studio-resume-hold-v1";
/** Conservative limits keep one immutable release act below the Firestore document ceiling. */
export const STUDIO_RESUME_MANIFEST_MAX_ENTRIES = 1024;
export const STUDIO_RESUME_MANIFEST_MAX_BYTES = 900_000;
export const STUDIO_RESUME_APPROVAL_READ_LIMIT = 28;
/** Study requests one release may name: one per stage and trigger, and bounded like the other manifest lists. */
export const STUDIO_RESUME_STUDY_LIMIT = 32;

export type StudioResumeHold = {
  readonly format: typeof STUDIO_RESUME_HOLD_FORMAT;
  readonly holdId: string;
  readonly archivedAt: string;
  readonly archivedBy: StudioPerson;
  readonly source: { readonly kind: "archive_act" | "pause_act"; readonly id: string } | { readonly kind: "legacy_archive_entry" };
} & (
    | { readonly state: "held" }
    | { readonly state: "released"; readonly release: { readonly previewDigest: string; readonly at: string; readonly by: StudioPerson }; readonly wake: "pending" | "done" }
  );

export interface StudioWorkFence {
  readonly state: "active" | "archived" | "paused";
  /** Null identifies a production with no hold history. */
  readonly epoch: string | null;
}

export interface StudioResumeGate { readonly actionId: string; readonly fingerprint: string }
export interface StudioResumeJournal { readonly key: string; readonly tokenId: string }
export interface StudioResumeAfterWork { readonly actionId: string; readonly tokenId: string; readonly fingerprint: string }
export interface StudioResumeRenderer { readonly logicalStepId: string; readonly actionId: string; readonly inputDigest: string }
export interface StudioResumeAgent { readonly workId: string; readonly inputBindingDigest: string; readonly executor: "assistant" | "studio" }
export interface StudioResumeApprovalRead {
  readonly workId: string;
  readonly actionId: string;
  readonly fingerprint: string;
  readonly inputBindingDigest: string;
  readonly executor: "assistant" | "studio";
  readonly stageId: CreativeStation;
  readonly role: StudioAgentWorkRecord["role"];
}
export interface StudioResumePlanRef { readonly revision: number; readonly digest: string }
export interface StudioResumeIntent {
  readonly compile: null | { readonly base: StudioResumePlanRef | null; readonly inputDigest: string; readonly compiledDigest: string };
  readonly start: null | { readonly plan: StudioResumePlanRef };
  readonly replan: null | { readonly from: { readonly planRevision: number; readonly planDigest: string }; readonly to: StudioResumePlanRef };
}
interface StudioResumeActBase {
  readonly act: "resume";
  readonly holdId: string;
  readonly previewDigest: string;
  readonly at: string;
  readonly by: StudioPerson;
  readonly instrumentGates: readonly StudioResumeGate[];
}
/** v1 is retained for audit, but is not authority for a new recovery. */
export interface StudioLegacyResumeAct extends StudioResumeActBase {
  readonly format: "studio-resume-act-v1";
}
export interface StudioResumeStudyJob { readonly logicalStepId: string; readonly inputDigest: string }
/** A study request this release starts. Its jobs are the only identities the sweep may enqueue for it. */
export interface StudioResumeStudy { readonly stageId: "storyboard" | "proof-of-concept"; readonly trigger: string; readonly jobs: readonly StudioResumeStudyJob[] }
export interface StudioResumeShotAcceptance {
  readonly candidateId: string;
  readonly callId: string;
  readonly acceptanceDigest: string;
  readonly journal: StudioResumeJournal;
}
export interface StudioReviewedResumeAct extends StudioResumeActBase {
  readonly format: "studio-resume-act-v2";
  readonly approvedHeadroomMicros: number;
  readonly journal: readonly StudioResumeJournal[];
  readonly afterWork: readonly StudioResumeAfterWork[];
  readonly rendererWaits: readonly StudioResumeRenderer[];
  readonly agentWork: readonly StudioResumeAgent[];
  /** Exact free intent effects reviewed at Resume; absent on earlier v2 acts. */
  readonly intent?: StudioResumeIntent;
  /** Reads created by this owner's Resume; absent on earlier v2 acts. */
  readonly approvalReads?: readonly StudioResumeApprovalRead[];
  /** Study requests this owner's Resume released; absent on earlier v2 acts. */
  readonly studies?: readonly StudioResumeStudy[];
  /** A pending one-click acceptance released with its exact original journal token. */
  readonly shotAcceptances?: readonly StudioResumeShotAcceptance[];
  /**
   * Present only when the owner resumed without updating a plan that does not compile (#285). It records the findings the owner
   * read. A deferral names nothing: every list is empty, no headroom is approved and no intent effect is reviewed.
   */
  readonly deferral?: StudioResumeDeferral;
}
export type StudioResumeAct = StudioLegacyResumeAct | StudioReviewedResumeAct;
/** One shared authority balance for all metered descendants of a reviewed release. */
export interface StudioResumeBalance {
  readonly format: "studio-resume-balance-v1";
  readonly holdId: string;
  readonly approvedHeadroomMicros: number;
  readonly spentMicros: number;
  readonly reservedMicros: number;
}


export interface StudioResumeItem {
  readonly id: string;
  readonly kind: "agent" | "renderer" | "continuation" | "gate" | "study";
  readonly label: string;
  readonly availability: "ready" | "waiting" | "blocked";
  readonly cost: "no_studio_charge" | "external" | "priced_at_start";
}

export type StudioResumeRefusalCode = "archived" | "not_paused" | "hold_changed" | "preview_changed" | "budget_unavailable" | "unresolved_work";
/** One finding of the plan compiler: the document it names (null when it is about no one document), the field and the reason. */
export interface StudioResumePlanFailure { readonly artifactId: string | null; readonly field: string; readonly reason: string }
/** The most findings a deferral names; the rest are counted. */
export const STUDIO_RESUME_DEFERRAL_FAILURE_LIMIT = 8;
/**
 * What an owner can do when the production's plan does not compile and nothing else about it is in doubt: resume without the plan
 * update. The hold is released with nothing named, so the owner can correct the documents, and a later Pause and Resume applies the
 * corrected plan. Offered only when the saved plan's staleness is not in question and no earlier work is unresolved.
 */
export interface StudioResumeDeferral {
  /** The first findings of the compiler, in its order. */
  readonly failures: readonly StudioResumePlanFailure[];
  /** How many more findings the compiler returned. */
  readonly omitted: number;
  /** Whether the documents the production shares with its projects can still be changed while it is paused. */
  readonly sharedEditable: boolean;
}
export interface StudioResumeView {
  readonly productionId: string;
  readonly title: string;
  readonly holdId: string;
  readonly previewDigest: string;
  readonly items: readonly StudioResumeItem[];
  readonly budget: { readonly spentMicros: number; readonly reservedMicros: number; readonly remainingMicros: number };
  readonly refusal: { readonly code: StudioResumeRefusalCode; readonly message: string } | null;
  /** Set when the refusal is a plan that does not compile and the owner may resume without updating it. */
  readonly deferral: StudioResumeDeferral | null;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const digest = /^sha256:[0-9a-f]{64}$/;
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const timestamp = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
function person(value: unknown, accountId: string): value is StudioPerson {
  return object(value) && Object.keys(value).sort().join(",") === "accountId,kind" && value.kind === "person" && value.accountId === accountId;
}
const boundedText = (value: unknown): value is string => typeof value === "string" && value.length > 0 && Buffer.byteLength(value, "utf8") <= 500;

export function isStudioResumeShotAcceptance(value: unknown): value is StudioResumeShotAcceptance {
  return object(value) && Object.keys(value).sort().join(",") === "acceptanceDigest,callId,candidateId,journal"
    && typeof value.candidateId === "string" && /^cand_[a-f0-9]{32}$/.test(value.candidateId)
    && typeof value.callId === "string" && /^call_[a-f0-9]{32}$/.test(value.callId)
    && typeof value.acceptanceDigest === "string" && digest.test(value.acceptanceDigest)
    && object(value.journal) && Object.keys(value.journal).sort().join(",") === "key,tokenId"
    && typeof value.journal.key === "string" && digest.test(value.journal.key)
    && typeof value.journal.tokenId === "string" && uuid.test(value.journal.tokenId);
}
function orderedEntries(value: unknown, limit: number, key: string, valid: (entry: Record<string, unknown>) => boolean): boolean {
  if (!Array.isArray(value) || value.length > limit) return false;
  let previous = "";
  for (const entry of value) {
    if (!object(entry) || !boundedText(entry[key]) || (entry[key] as string) <= previous || !valid(entry)) return false;
    previous = entry[key] as string;
  }
  return true;
}
function planRef(value: unknown): value is StudioResumePlanRef {
  return object(value) && Object.keys(value).sort().join(",") === "digest,revision"
    && typeof value.revision === "number" && Number.isSafeInteger(value.revision) && value.revision > 0
    && typeof value.digest === "string" && digest.test(value.digest);
}
function validIntent(value: unknown): value is StudioResumeIntent {
  if (!object(value) || Object.keys(value).sort().join(",") !== "compile,replan,start") return false;
  let compiledTarget: StudioResumePlanRef | null = null;
  const compile = value.compile;
  if (compile !== null) {
    if (!object(compile) || Object.keys(compile).sort().join(",") !== "base,compiledDigest,inputDigest"
      || (compile.base !== null && !planRef(compile.base)) || typeof compile.inputDigest !== "string" || !digest.test(compile.inputDigest)
      || typeof compile.compiledDigest !== "string" || !digest.test(compile.compiledDigest)) return false;
    const base = compile.base;
    if (base !== null && !planRef(base)) return false;
    if (base?.digest === compile.compiledDigest) return false;
    const revision = (base?.revision ?? 0) + 1;
    if (!Number.isSafeInteger(revision)) return false;
    compiledTarget = { revision, digest: compile.compiledDigest };
  }
  const start = value.start, replan = value.replan;
  if (start !== null && replan !== null) return false;
  if (start !== null) {
    if (!object(start) || Object.keys(start).join(",") !== "plan" || !planRef(start.plan)) return false;
    if (compiledTarget !== null && (start.plan.revision !== compiledTarget.revision || start.plan.digest !== compiledTarget.digest)) return false;
  }
  if (replan !== null) {
    if (!object(replan) || Object.keys(replan).sort().join(",") !== "from,to" || !planRef(replan.to)
      || !object(replan.from) || Object.keys(replan.from).sort().join(",") !== "planDigest,planRevision"
      || typeof replan.from.planRevision !== "number" || !Number.isSafeInteger(replan.from.planRevision) || replan.from.planRevision < 1
      || typeof replan.from.planDigest !== "string" || !digest.test(replan.from.planDigest)) return false;
    if (replan.from.planRevision === replan.to.revision && replan.from.planDigest === replan.to.digest) return false;
    if (compiledTarget !== null && (replan.to.revision !== compiledTarget.revision || replan.to.digest !== compiledTarget.digest)) return false;
  }
  return true;
}

function validStudies(value: unknown): value is readonly StudioResumeStudy[] {
  if (!Array.isArray(value) || value.length > STUDIO_RESUME_STUDY_LIMIT) return false;
  let previous = "";
  for (const entry of value) {
    if (!object(entry) || Object.keys(entry).sort().join(",") !== "jobs,stageId,trigger" || (entry.stageId !== "storyboard" && entry.stageId !== "proof-of-concept")
      || !boundedText(entry.trigger) || !/^(call|decision):\S+$/.test(entry.trigger) || !Array.isArray(entry.jobs) || entry.jobs.length === 0
      || entry.jobs.length > STUDIO_RESUME_MANIFEST_MAX_ENTRIES) return false;
    const key = `${entry.stageId}\n${entry.trigger}`;
    if (key <= previous) return false;
    previous = key;
    let previousJob = "";
    for (const job of entry.jobs) {
      if (!object(job) || Object.keys(job).sort().join(",") !== "inputDigest,logicalStepId" || !boundedText(job.logicalStepId)
        || typeof job.inputDigest !== "string" || !digest.test(job.inputDigest) || (job.logicalStepId as string) <= previousJob) return false;
      previousJob = job.logicalStepId as string;
    }
  }
  return true;
}

function validDeferral(value: unknown): value is StudioResumeDeferral {
  if (!object(value) || Object.keys(value).sort().join(",") !== "failures,omitted,sharedEditable"
    || typeof value.sharedEditable !== "boolean" || typeof value.omitted !== "number" || !Number.isSafeInteger(value.omitted) || value.omitted < 0
    || !Array.isArray(value.failures) || value.failures.length === 0 || value.failures.length > STUDIO_RESUME_DEFERRAL_FAILURE_LIMIT) return false;
  return value.failures.every((failure) => object(failure) && Object.keys(failure).sort().join(",") === "artifactId,field,reason"
    && (failure.artifactId === null || boundedText(failure.artifactId)) && boundedText(failure.field) && boundedText(failure.reason));
}


export function studioResumeHoldPath(address: StudioAddress): string {
  return `${hostedProductionPath(address.accountId, address.productionId)}/studioWork/resumeHold`;
}

export function studioResumeActPath(address: StudioAddress, holdId: string): string {
  if (!uuid.test(holdId)) throw new StateConflict("invalid resume hold id");
  return `${hostedProductionPath(address.accountId, address.productionId)}/archiveActs/resume-${holdId}`;
}
export function studioResumeBalancePath(address: StudioAddress, holdId: string): string {
  if (!uuid.test(holdId)) throw new StateConflict("invalid resume hold id");
  return `${hostedProductionPath(address.accountId, address.productionId)}/accounting/resume-${holdId}`;
}

export async function readStudioResumeBalance(reader: Pick<StateTransaction, "get">, address: StudioAddress, holdId: string): Promise<StudioResumeBalance | null> {
  const value = await reader.get<unknown>(studioResumeBalancePath(address, holdId));
  if (value === null) return null;
  if (!object(value) || Object.keys(value).sort().join(",") !== "approvedHeadroomMicros,format,holdId,reservedMicros,spentMicros"
    || value.format !== "studio-resume-balance-v1" || value.holdId !== holdId
    || ![value.approvedHeadroomMicros, value.spentMicros, value.reservedMicros].every((item) => typeof item === "number" && Number.isSafeInteger(item) && item >= 0)
    || !Number.isSafeInteger((value.spentMicros as number) + (value.reservedMicros as number))) throw new StateConflict("invalid resume release balance");
  return value as unknown as StudioResumeBalance;
}


/** Legacy acts remain readable for audit; only a validated v2 act can authorize recovery. */
export async function readStudioResumeAct(reader: Pick<StateTransaction, "get">, address: StudioAddress, holdId: string): Promise<StudioResumeAct | null> {
  const value = await reader.get<unknown>(studioResumeActPath(address, holdId));
  if (value === null) return null;
  if (!object(value) || (value.format !== "studio-resume-act-v1" && value.format !== "studio-resume-act-v2")
    || value.act !== "resume" || value.holdId !== holdId || typeof value.previewDigest !== "string" || !digest.test(value.previewDigest)
    || !timestamp(value.at) || !person(value.by, address.accountId)
    || !orderedEntries(value.instrumentGates, 32, "actionId", (gate) =>
      Object.keys(gate).sort().join(",") === "actionId,fingerprint" && boundedText(gate.fingerprint))) {
    throw new StateConflict("invalid resume wake manifest");
  }
  if (value.format === "studio-resume-act-v1") {
    if (Object.keys(value).sort().join(",") !== "act,at,by,format,holdId,instrumentGates,previewDigest") throw new StateConflict("invalid resume wake manifest");
    return value as unknown as StudioLegacyResumeAct;
  }
  const expectedKeys = ["act", "afterWork", "agentWork", "approvedHeadroomMicros", "at", "by", "format", "holdId", "instrumentGates", "journal", "previewDigest", "rendererWaits"];
  if (Object.hasOwn(value, "intent")) expectedKeys.push("intent");
  if (Object.hasOwn(value, "approvalReads")) expectedKeys.push("approvalReads");
  if (Object.hasOwn(value, "studies")) expectedKeys.push("studies");
  if (Object.hasOwn(value, "shotAcceptances")) expectedKeys.push("shotAcceptances");
  if (Object.hasOwn(value, "deferral")) expectedKeys.push("deferral");
  if (Object.keys(value).sort().join(",") !== expectedKeys.sort().join(",")
    || (Object.hasOwn(value, "intent") && !validIntent(value.intent))
    || !Number.isSafeInteger(value.approvedHeadroomMicros) || (value.approvedHeadroomMicros as number) < 0
    || !orderedEntries(value.journal, 32, "key", (entry) => Object.keys(entry).sort().join(",") === "key,tokenId"
      && typeof entry.key === "string" && digest.test(entry.key) && typeof entry.tokenId === "string" && uuid.test(entry.tokenId))
    || !orderedEntries(value.afterWork, 32, "actionId", (entry) => Object.keys(entry).sort().join(",") === "actionId,fingerprint,tokenId"
      && boundedText(entry.fingerprint) && typeof entry.tokenId === "string" && uuid.test(entry.tokenId))
    || !orderedEntries(value.rendererWaits, STUDIO_RESUME_MANIFEST_MAX_ENTRIES, "logicalStepId", (entry) => Object.keys(entry).sort().join(",") === "actionId,inputDigest,logicalStepId"
      && boundedText(entry.actionId) && typeof entry.inputDigest === "string" && digest.test(entry.inputDigest))
    || !orderedEntries(value.agentWork, STUDIO_RESUME_MANIFEST_MAX_ENTRIES, "workId", (entry) => Object.keys(entry).sort().join(",") === "executor,inputBindingDigest,workId"
      && typeof entry.workId === "string" && /^work_[a-f0-9]{64}$/.test(entry.workId)
      && typeof entry.inputBindingDigest === "string" && digest.test(entry.inputBindingDigest)
      && (entry.executor === "assistant" || entry.executor === "studio"))
    || (Object.hasOwn(value, "approvalReads") && !orderedEntries(value.approvalReads, STUDIO_RESUME_APPROVAL_READ_LIMIT, "workId", (entry) =>
      Object.keys(entry).sort().join(",") === "actionId,executor,fingerprint,inputBindingDigest,role,stageId,workId"
      && typeof entry.workId === "string" && /^work_[a-f0-9]{64}$/.test(entry.workId)
      && boundedText(entry.actionId) && boundedText(entry.fingerprint)
      && typeof entry.inputBindingDigest === "string" && digest.test(entry.inputBindingDigest)
      && (entry.executor === "assistant" || entry.executor === "studio")
      && creativeStationSchema.safeParse(entry.stageId).success && studioAgentRoleIdSchema.safeParse(entry.role).success))
    || (Object.hasOwn(value, "shotAcceptances") && !orderedEntries(value.shotAcceptances, 32, "candidateId", (entry) =>
      Object.keys(entry).sort().join(",") === "acceptanceDigest,callId,candidateId,journal"
      && typeof entry.candidateId === "string" && /^cand_[a-f0-9]{32}$/.test(entry.candidateId)
      && typeof entry.callId === "string" && /^call_[a-f0-9]{32}$/.test(entry.callId)
      && typeof entry.acceptanceDigest === "string" && digest.test(entry.acceptanceDigest)
      && object(entry.journal) && Object.keys(entry.journal).sort().join(",") === "key,tokenId"
      && typeof entry.journal.key === "string" && digest.test(entry.journal.key)
      && typeof entry.journal.tokenId === "string" && uuid.test(entry.journal.tokenId)
      && Array.isArray(value.journal) && value.journal.some((item) => object(item) && item.key === (entry.journal as Record<string, unknown>).key && item.tokenId === (entry.journal as Record<string, unknown>).tokenId)))
    || (Object.hasOwn(value, "studies") && !validStudies(value.studies))
    || (Object.hasOwn(value, "deferral") && !validDeferral(value.deferral))
    || Buffer.byteLength(JSON.stringify(value), "utf8") > STUDIO_RESUME_MANIFEST_MAX_BYTES) throw new StateConflict("invalid resume wake manifest");
  if (Array.isArray(value.approvalReads)) {
    const actionIds = new Set<string>();
    for (const entry of value.approvalReads) {
      if (!object(entry) || typeof entry.actionId !== "string" || actionIds.has(entry.actionId)) throw new StateConflict("invalid resume wake manifest");
      const stage = creativeStationSchema.safeParse(entry.stageId), role = studioAgentRoleIdSchema.safeParse(entry.role);
      if (!stage.success || !role.success || typeof entry.inputBindingDigest !== "string" || typeof entry.workId !== "string"
        || studioAgentWorkId(address.productionId, stage.data, "read", role.data, entry.inputBindingDigest, 1) !== entry.workId
        || !Array.isArray(value.agentWork) || !value.agentWork.some((work) => object(work) && work.workId === entry.workId
          && work.inputBindingDigest === entry.inputBindingDigest && work.executor === entry.executor)) throw new StateConflict("invalid resume wake manifest");
      actionIds.add(entry.actionId);
    }
  }
  if (Array.isArray(value.shotAcceptances)) {
    const calls = new Set<string>(), roots = new Set<string>();
    for (const entry of value.shotAcceptances as unknown as StudioResumeShotAcceptance[]) {
      if (calls.has(entry.callId) || roots.has(entry.journal.key)) throw new StateConflict("invalid resume wake manifest");
      calls.add(entry.callId); roots.add(entry.journal.key);
    }
  }
  if (Object.hasOwn(value, "deferral")) {
    // A deferral names nothing, so a release carrying one can never authorize any work, whatever else it was written to say.
    const none = (list: unknown): boolean => Array.isArray(list) && list.length === 0;
    const intent = value.intent;
    if (value.approvedHeadroomMicros !== 0 || !none(value.instrumentGates) || !none(value.journal) || !none(value.afterWork) || !none(value.rendererWaits)
      || !none(value.agentWork) || !none(value.approvalReads) || Object.hasOwn(value, "studies") || Object.hasOwn(value, "shotAcceptances")
      || !object(intent) || intent.compile !== null || intent.start !== null || intent.replan !== null) throw new StateConflict("invalid resume wake manifest");
  }
  return value as unknown as StudioReviewedResumeAct;
}

/** Invalid persisted pause metadata is never treated as permission to work. */
export async function readStudioResumeHold(reader: Pick<StateTransaction, "get">, address: StudioAddress): Promise<StudioResumeHold | null> {
  const value = await reader.get<unknown>(studioResumeHoldPath(address));
  if (value === null) return null;
  if (!object(value) || value.format !== STUDIO_RESUME_HOLD_FORMAT || typeof value.holdId !== "string" || !uuid.test(value.holdId)
    || !timestamp(value.archivedAt) || !person(value.archivedBy, address.accountId) || !object(value.source)
    || (value.source.kind === "legacy_archive_entry"
      ? Object.keys(value.source).join(",") !== "kind"
      : (value.source.kind !== "archive_act" && value.source.kind !== "pause_act") || Object.keys(value.source).sort().join(",") !== "id,kind"
      || typeof value.source.id !== "string" || value.source.id.length === 0 || Buffer.byteLength(value.source.id, "utf8") > 500)
    || (value.state === "held"
      ? Object.keys(value).sort().join(",") !== "archivedAt,archivedBy,format,holdId,source,state"
      : value.state !== "released" || Object.keys(value).sort().join(",") !== "archivedAt,archivedBy,format,holdId,release,source,state,wake"
      || !object(value.release) || Object.keys(value.release).sort().join(",") !== "at,by,previewDigest"
      || typeof value.release.previewDigest !== "string" || !digest.test(value.release.previewDigest)
      || !timestamp(value.release.at) || !person(value.release.by, address.accountId) || (value.wake !== "pending" && value.wake !== "done"))) {
    throw new StateConflict("invalid studio resume hold");
  }
  return value as StudioResumeHold;
}

/** Call within the committing transaction, before any writes, to authorize work. */
export async function readStudioWorkFence(reader: Pick<StateTransaction, "get">, address: StudioAddress): Promise<StudioWorkFence> {
  const [archived, hold] = await Promise.all([readStudioArchived(reader, address.accountId), readStudioResumeHold(reader, address)]);
  const entry = archived.get(address.productionId);
  if (entry !== undefined) {
    if (entry.holdId !== undefined && (hold === null || hold.state !== "held" || hold.holdId !== entry.holdId
      || hold.source.kind !== "archive_act" || hold.archivedAt !== entry.archivedAt || hold.archivedBy.accountId !== entry.archivedBy.accountId)) {
      throw new StateConflict("studio archive hold mismatch");
    }
    return { state: "archived", epoch: hold?.holdId ?? null };
  }
  return { state: hold?.state === "held" ? "paused" : "active", epoch: hold?.holdId ?? null };
}

export class StudioWorkStopped extends StateConflict {
  constructor(readonly fence: StudioWorkFence) {
    super(fence.state === "paused" ? "production_paused" : fence.state === "archived" ? "production_archived" : "work_epoch_changed");
    this.name = "StudioWorkStopped";
  }
}

/** When expectedEpoch is supplied, including null, stale asynchronous work cannot cross a later hold. */
export async function assertStudioWorkActive(tx: Pick<StateTransaction, "get">, address: StudioAddress, expectedEpoch?: string | null): Promise<StudioWorkFence> {
  const fence = await readStudioWorkFence(tx, address);
  if (fence.state !== "active" || (expectedEpoch !== undefined && fence.epoch !== expectedEpoch)) throw new StudioWorkStopped(fence);
  return fence;
}

/** A release is authority only when its immutable manifest matches the current active hold. */
export async function readStudioReviewedRelease(reader: Pick<StateTransaction, "get">, address: StudioAddress, expectedEpoch: string | null): Promise<StudioReviewedResumeAct | null> {
  await assertStudioWorkActive(reader, address, expectedEpoch);
  if (expectedEpoch === null) return null;
  const [hold, act] = await Promise.all([readStudioResumeHold(reader, address), readStudioResumeAct(reader, address, expectedEpoch)]);
  if (hold?.state !== "released" || hold.holdId !== expectedEpoch || act?.format !== "studio-resume-act-v2"
    || act.previewDigest !== hold.release.previewDigest || act.at !== hold.release.at
    || act.by.kind !== hold.release.by.kind || act.by.accountId !== hold.release.by.accountId) {
    throw new StateConflict("reviewed resume release unavailable");
  }
  return act;
}

/** The resumed continuation is named by its original token and immutable accepted work, never by an inferred future action. */
export function studioResumeShotAcceptanceMatches(release: StudioReviewedResumeAct, epoch: string | null, expected: StudioResumeShotAcceptance): boolean {
  return epoch !== null && release.holdId === epoch
    && release.journal.some((item) => item.key === expected.journal.key && item.tokenId === expected.journal.tokenId)
    && (release.shotAcceptances?.some((item) => item.candidateId === expected.candidateId && item.callId === expected.callId
      && item.acceptanceDigest === expected.acceptanceDigest && item.journal.key === expected.journal.key
      && item.journal.tokenId === expected.journal.tokenId) ?? false);
}

/**
 * Classify immutable creation provenance against the current active epoch.
 * A later explicit release supersedes an earlier one, but only its manifest
 * may authorize a retained record.
 */
export function studioReleaseScope(record: { readonly authorizedEpoch?: string | null | undefined; readonly releaseHoldId?: string | undefined }, epoch: string | null): string | null {
  if (record.authorizedEpoch !== undefined && record.authorizedEpoch !== null && !uuid.test(record.authorizedEpoch)) throw new StateConflict("invalid work authorization epoch");
  if (record.releaseHoldId !== undefined && (!uuid.test(record.releaseHoldId) || record.releaseHoldId !== record.authorizedEpoch)) throw new StateConflict("invalid work release provenance");
  if (epoch === null) {
    if (record.authorizedEpoch != null || record.releaseHoldId !== undefined) throw new StateConflict("invalid pre-hold work provenance");
    return null;
  }
  if (!uuid.test(epoch)) throw new StateConflict("invalid work authorization epoch");
  return record.authorizedEpoch === epoch && record.releaseHoldId === undefined ? null : epoch;
}
