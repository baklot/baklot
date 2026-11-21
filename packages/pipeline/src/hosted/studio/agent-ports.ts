import { studioAgentCandidateHeadSchema, studioAgentCandidateSchema, type StudioAgentWorkIndex, type StudioAgentWorkRecord } from "../../../../core/src/studio/agent-work.ts";
import type { OperationClass } from "../../../../core/src/operation-classes.ts";
import type { CreativeStation, StatusReasonCode } from "../../../../core/src/studio/common.ts";
export type { StudioAgentWorkRecord } from "../../../../core/src/studio/agent-work.ts";
import type { ChangeOperation } from "../../../../core/src/studio/change-proposal.ts";
import { isStudioReviewPermanentCode, studioReviewMediaId, validateReviewSource, type StudioReviewPermanentCode, type StudioReviewSource } from "../../../../core/src/studio/review-media.ts";
import { REVIEW_PROFILE_ID } from "../../../../bridge/src/review-profile.ts";
import { StateConflict, type Json } from "../production-state.ts";
import { studioDigest, type StudioRuntime } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { studioAgentStageScope } from "./agent-context.ts";
import { readStudioCommission } from "./commission-store.ts";
import { agentCandidateHeadPath, agentCandidatePath } from "./agent-records.ts";
import { readStudioArtifact } from "./artifact-store.ts";
import { studioGrantedMediaFrom } from "./media-store.ts";
import type { StudioMediaStore } from "./media-ports.ts";
import { studioReviewMediaFor } from "./review-media.ts";
import { loadStageBindingSource, readStagePinsFence, stageBindingFrom } from "./stage-calls.ts";
import { effectiveStageDefinition, loadStudioStageRegistry } from "./stage-registry.ts";
import { genericStage, genericStudioReviewSource } from "./stages/generic.ts";
import { STUDIO_STAGE_MODULES } from "./stages/index.ts";
export interface StudioAgentReviewSourceInput {
  readonly stageId: StudioAgentWorkRecord["stageId"];
  readonly subject: Extract<NonNullable<StudioAgentWorkRecord["subject"]>, { readonly kind: "candidate" | "revision" }>;
  readonly version: number | null;
}
export type StudioAgentReviewSourceResult =
  | { readonly kind: "no_source" }
  | { readonly kind: "waiting" }
  | { readonly kind: "failed"; readonly version: number; readonly reviewMediaId: string; readonly code: StudioReviewPermanentCode }
  | { readonly kind: "ready"; readonly version: number; readonly reviewMediaId: string; readonly sourceDigest: string };
/** Reads the stored review copy for this exact subject and, when given, version. */
export type StudioAgentReviewSourcePort = (rt: StudioRuntime, address: StudioAddress, input: StudioAgentReviewSourceInput) => Promise<StudioAgentReviewSourceResult>;
interface SubjectRef { readonly artifactId: string; readonly revision: number; readonly digest: string }

/** The stage hook must identify the actual subject, not merely another item at the same version. */
function sourceNamesSubject(source: StudioReviewSource, primary: string | null, refs: readonly SubjectRef[]): boolean {
  return refs.some((ref) => source.tracks.some((track) => track.items.some((item) => item.source !== null && item.source.artifactId === ref.artifactId && item.source.revision === ref.revision && item.source.digest === ref.digest))
    || (primary === ref.artifactId && source.version === ref.revision && source.programs.some((program) => program.digest === ref.digest)));
}

async function indexedReview(rt: StudioRuntime, address: StudioAddress, stageId: CreativeStation, version: number, mode: "state" | "execution") {
  try { return await studioReviewMediaFor(rt.db, address, stageId, version); }
  catch (error) { if (mode === "execution" && error instanceof StateConflict) return null; throw error; }
}

/** R3 binds this to the queue and executor; it never creates a review copy or changes a subject. */
export async function readStudioAgentReviewSource(
  rt: StudioRuntime, address: StudioAddress, input: StudioAgentReviewSourceInput, mode: "state" | "execution",
): Promise<StudioAgentReviewSourceResult> {
  const registry = loadStudioStageRegistry();
  const [before, commission, pins] = await Promise.all([loadStageBindingSource(rt.db, address, rt.release), readStudioCommission(rt.db, address), readStagePinsFence(rt.db, address, input.stageId)]);
  const scope = studioAgentStageScope(before, (await before.productionView()).state, commission);
  const stage = effectiveStageDefinition(registry, input.stageId, scope).definition;
  const binding = await stageBindingFrom(rt.db, address, before, stage, scope);
  const stillCurrent = async (): Promise<boolean> => {
    const [after, latestCommission, latestPins] = await Promise.all([loadStageBindingSource(rt.db, address, rt.release), readStudioCommission(rt.db, address), readStagePinsFence(rt.db, address, input.stageId)]);
    const afterBinding = await stageBindingFrom(rt.db, address, after, stage, scope);
    return studioDigest(before.source) === studioDigest(after.source) && binding.digest === afterBinding.digest && studioDigest(commission) === studioDigest(latestCommission) && studioDigest(pins) === studioDigest(latestPins);
  };
  const subject = input.subject;
  let refs: SubjectRef[];
  let candidateRaw: unknown = null;
  let candidateHeadRaw: unknown = null;
  if (subject.kind === "revision") {
    const found = before.snapshots.find((item) => item.artifactId === subject.artifactId && item.revision === subject.revision && item.digest === subject.digest);
    if (!found || !binding.artifacts.some((item) => item.artifactId === subject.artifactId && item.revision === subject.revision && item.digest === subject.digest)) return { kind: "waiting" };
    refs = [subject];
  } else {
    [candidateRaw, candidateHeadRaw] = await Promise.all([
      rt.db.get<unknown>(agentCandidatePath(address, subject.candidateId)),
      rt.db.get<unknown>(agentCandidateHeadPath(address, input.stageId)),
    ]);
    const candidate = studioAgentCandidateSchema.safeParse(candidateRaw);
    const head = studioAgentCandidateHeadSchema.safeParse(candidateHeadRaw);
    if (!candidate.success || !head.success || candidate.data.candidateId !== subject.candidateId || candidate.data.productionId !== address.productionId || candidate.data.stageId !== input.stageId || candidate.data.state !== "current" || head.data.candidateId !== subject.candidateId) return { kind: "waiting" };
    refs = [];
    for (const document of candidate.data.documents) {
      if (!stage.artifacts.patterns.some((pattern) => {
        const actual = document.artifactId.split("/"), expected = pattern.split("/");
        return actual.length === expected.length && expected.every((part, index) => part === "*" || part === actual[index]);
      })) return { kind: "waiting" };
      const current = before.snapshots.find((item) => item.artifactId === document.artifactId);
      if (document.base === null ? current !== undefined : !current || current.revision !== document.base.revision || current.digest !== document.base.digest) return { kind: "waiting" };
      refs.push({ artifactId: document.artifactId, revision: document.base === null ? 1 : document.base.revision + 1, digest: document.content.digest });
    }
    if (refs.length === 0) return { kind: "waiting" };
  }
  const store = (rt as StudioRuntime & { readonly media?: { readonly store: StudioMediaStore } }).media?.store;
  const currentMedia = subject.kind !== "revision" ? null : mode === "state"
    ? await studioGrantedMediaFrom(rt.db, address, subject.digest, true)
    : store ? await store.stat(address, subject.digest) : null;
  const still = currentMedia !== null && ["image/png", "image/jpeg", "image/webp"].includes(currentMedia.mediaType);
  const primary = binding.artifacts.find((item) => item.artifactId === stage.artifacts.primary);
  if (subject.kind === "revision" && primary && input.version !== null && input.version !== primary.revision) return { kind: "waiting" };
  if (still) return await stillCurrent() ? { kind: "no_source" } : { kind: "waiting" };
  const hook = STUDIO_STAGE_MODULES[input.stageId].reviewSource;
  if (!hook) return { kind: "waiting" };
  const primaryRef = refs.find((ref) => ref.artifactId === stage.artifacts.primary);
  const version = subject.kind === "revision" ? primary?.revision : input.version ?? primaryRef?.revision;
  if (version === undefined || !Number.isSafeInteger(version) || version < 1 || (subject.kind === "revision" && input.version !== null && input.version !== version)) return { kind: "waiting" };
  if (mode === "state" && hook !== genericStage.reviewSource) throw new StateConflict("preview_source_unclassified");
  const hookSource = mode === "state"
    ? await genericStudioReviewSource(rt, address, version, input.stageId, (target, digest) => studioGrantedMediaFrom(rt.db, target, digest, true))
    : await hook(rt, address, version, input.stageId);
  if (hookSource === null) return { kind: "waiting" };
  const checked = validateReviewSource(hookSource);
  if (!checked.valid || checked.value.productionId !== address.productionId || checked.value.stageId !== input.stageId || checked.value.version !== version) return { kind: "waiting" };
  if (subject.kind === "revision" && subject.artifactId !== stage.artifacts.primary) {
    if (!primary || checked.value.itemClips !== true || !checked.value.programs.some((program) => program.digest === primary.digest)) return { kind: "waiting" };
    let matches = 0;
    for (const track of checked.value.tracks) for (const item of track.items) {
      if (item.source !== null && item.source.artifactId === subject.artifactId && item.source.revision === subject.revision && item.source.digest === subject.digest) matches++;
    }
    if (matches !== 1) return { kind: "waiting" };
    const revision = await readStudioArtifact(rt.db, { ...address, artifactId: primary.artifactId, revision: version });
    if (!revision || revision.revision.digest !== primary.digest || revision.revision.inputs?.some((ref) => ref.artifactId === subject.artifactId && ref.revision === subject.revision && ref.digest === subject.digest) !== true) return { kind: "waiting" };
  } else if (!sourceNamesSubject(checked.value, stage.artifacts.primary, refs)) return { kind: "waiting" };
  const sourceDigest = studioDigest(hookSource);
  const record = await indexedReview(rt, address, input.stageId, version, mode);
  if (!record || record.record.id !== studioReviewMediaId(REVIEW_PROFILE_ID, sourceDigest) || record.record.sourceDigest !== sourceDigest) return { kind: "waiting" };
  const permanent = record.state.state === "failed" && record.state.failure && isStudioReviewPermanentCode(record.state.failure.code) ? record.state.failure.code : null;
  if (permanent === null && (record.state.state !== "finished" || !record.state.outputs)) return { kind: "waiting" };
  if (!await stillCurrent()) return { kind: "waiting" };
  if (subject.kind === "candidate") {
    const [candidateAfter, headAfter] = await Promise.all([
      rt.db.get<unknown>(agentCandidatePath(address, subject.candidateId)), rt.db.get<unknown>(agentCandidateHeadPath(address, input.stageId)),
    ]);
    if (studioDigest(candidateAfter) !== studioDigest(candidateRaw) || studioDigest(headAfter) !== studioDigest(candidateHeadRaw)) return { kind: "waiting" };
  }
  const afterRecord = await indexedReview(rt, address, input.stageId, version, mode);
  if (!afterRecord || studioDigest(afterRecord) !== studioDigest(record)) return { kind: "waiting" };
  if (permanent !== null) return { kind: "failed", version, reviewMediaId: record.record.id, code: permanent };
  return { kind: "ready", version, reviewMediaId: record.record.id, sourceDigest };
}

/** The read-only readiness of one agent step: ready, or held with the reason and cause the providers lane reports. */
export type StudioAgentReadiness = { readonly state: "ready" } | {
  readonly state: "held";
  readonly reason: StatusReasonCode;
  readonly cause?: "cap_unset" | "key_missing" | "model_unavailable";
};
/** The providers lane supplies this read-only assessment, without selecting or sending a model request here. */
export type StudioAgentReadinessPort = (rt: StudioRuntime, address: StudioAddress, input: {
  readonly stageId: CreativeStation;
  readonly operationClass: OperationClass;
  readonly medium: "text" | "image" | "video" | "audio";
  readonly maxOutputTokens: number;
}) => Promise<StudioAgentReadiness>;


export interface StudioAgentOutput {
  readonly workId: string;
  /** Canonical digest of the received answer payload, before validation normalization. */
  readonly answerDigest: string;
  readonly kind: "made" | "generation_request" | "read";
  readonly made?: { readonly documents: readonly { readonly artifactId: string; readonly operations: readonly ChangeOperation[] }[]; readonly expectedEffects: readonly string[] };
  readonly generation?: { readonly unit: string; readonly steeringNote: string; readonly requirements: readonly { readonly guarantee: string; readonly reason: string }[] };
  readonly read?: { readonly outcome: "no_concerns" | "concern" | "inconclusive"; readonly text: string; readonly evidence: readonly { readonly id: string; readonly digest: string }[] };
  readonly answers: readonly { readonly noteId: string; readonly body: string }[];
  readonly executor: { readonly kind: "hosted" | "connected"; readonly provider: string | null; readonly model: string | null; readonly clientId: string | null; readonly promptDigest: string };
}

export type StudioAgentRunnerLease = NonNullable<StudioAgentWorkIndex["runner"]>;
export type StudioAgentWorkLease = NonNullable<StudioAgentWorkRecord["lease"]>;

/** Admission, dispatch and completion fence their writes with both current leases. */
export interface StudioAgentRunContext {
  readonly runner: StudioAgentRunnerLease;
  currentWorkLease(): StudioAgentWorkLease;
  withWorkLease<T>(operation: (lease: StudioAgentWorkLease) => Promise<T>): Promise<T>;
  complete(output: StudioAgentOutput): Promise<void>;
}

export interface StudioHostedExecutor {
  run(rt: StudioRuntime, address: StudioAddress, work: StudioAgentWorkRecord, context: StudioAgentRunContext): Promise<void>;
}


/** A launch permit is checked at the network send edge, after credentials are obtained. */
export interface StudioAgentLaunchPermit {
  readonly attemptId: string;
  readonly epoch: string | null;
  readonly deadlineMs: number;
  readonly authorize: () => Promise<void>;
  readonly now: () => number;
}

export interface StudioWorkDispatcher {
  dispatch(address: StudioAddress, permit: StudioAgentLaunchPermit): Promise<void>;
}

export interface StudioRenderJob {
  readonly schemaVersion: 1;
  readonly jobId: string;
  readonly command: string;
  readonly params: Readonly<Record<string, Json>>;
  readonly inputs: readonly { readonly name: string; readonly digest: string; readonly bytes: number; readonly mediaType: "model/gltf-binary" | "image/png" | "image/jpeg" | "image/webp" | "image/svg+xml" | "video/mp4" | "audio/mp4" }[];
  readonly deadlineMs: number;
}

export interface StudioRenderOutcome {
  readonly schemaVersion: 1;
  readonly jobId: string;
  readonly status: "ok" | "refused" | "failed";
  readonly reason: string | null;
  readonly outputs: readonly { readonly name: string; readonly digest: string; readonly bytes: number; readonly mediaType: string }[];
  readonly values: Readonly<Record<string, Json>>;
  readonly tool: { readonly id: string; readonly version: string };
  readonly argv: readonly string[];
  readonly wallMs: number;
}

export interface StudioToolOutputOwner {
  readonly unitId: string;
  readonly operation: string;
}
export interface StudioToolPort {
  run(address: StudioAddress, job: StudioRenderJob, owner: StudioToolOutputOwner): Promise<StudioRenderOutcome>;
}
