import { studioAgentCandidateHeadSchema, studioAgentCandidateSchema } from "../../../../core/src/studio/agent-work.ts";
import type { CreativeStation } from "../../../../core/src/studio/common.ts";
import { isStudioReviewPermanentCode, studioReviewMediaId, validateReviewSource, type StudioReviewSource } from "../../../../core/src/studio/review-media.ts";
import { REVIEW_PROFILE_ID } from "../../../../bridge/src/review-profile.ts";
import { StateConflict } from "../production-state.ts";
import { studioDigest, type StudioRuntime } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import type { StudioAgentReviewSourceInput, StudioAgentReviewSourceResult } from "./agent-ports.ts";
import { studioAgentStageScope } from "./agent-context.ts";
import { readStudioCommission } from "./commission-store.ts";
import { agentCandidateHeadPath, agentCandidatePath } from "./agent-records.ts";
import { readStudioArtifact } from "./artifact-store.ts";
import { studioGrantedMediaFrom } from "./media-store.ts";
import type { StudioMediaStore } from "./media-ports.ts";
import { studioArtifactCurrency } from "./graph.ts";
import { editorialRenderFor } from "./editorial/renders.ts";
import { studioReviewMediaFor } from "./review-media.ts";
import { loadStageBindingSource, readStagePinsFence, stageBindingFrom } from "./stage-calls.ts";
import { effectiveStageDefinition, loadStudioStageRegistry } from "./stage-registry.ts";
import { genericStage, genericStudioReviewSource } from "./stages/generic.ts";
import { studioStageModuleFor } from "./stages/modules.ts";

interface SubjectRef { readonly artifactId: string; readonly revision: number; readonly digest: string }

/** The stage hook must identify the actual subject, not merely another item at the same version. */
function sourceNamesSubject(source: StudioReviewSource, primary: string | null, refs: readonly SubjectRef[]): boolean {
  return refs.some((ref) => source.tracks.some((track) => track.items.some((item) => item.source !== null && item.source.artifactId === ref.artifactId && item.source.revision === ref.revision && item.source.digest === ref.digest))
    || (primary === ref.artifactId && source.version === ref.revision && source.programs.some((program) => "digest" in program && program.digest === ref.digest)));
}

/** Editorial programs are derived from document subjects rather than sharing their digests. */
export async function editorialSourceNamesSubject(
  rt: StudioRuntime, address: StudioAddress, stageId: CreativeStation,
  subject: StudioAgentReviewSourceInput["subject"], source: StudioReviewSource, refs: readonly SubjectRef[], version: number,
): Promise<boolean> {
  const kinds: Partial<Record<CreativeStation, string>> = {
    cut: "cut", continuity: "cut", "sound-edit": "cut", "cut-review": "cut",
    picture: "graded", mix: "mix", "titles-captions": "titled", qc: "finished",
  };
  const kind = kinds[stageId];
  if (kind === undefined) return false;
  const candidate = subject.kind === "candidate" ? subject.candidateId : null;
  const owner = candidate === null && kind === "cut" ? "cut" : stageId;
  const render = await editorialRenderFor(rt.db, address, owner, candidate ?? version);
  if (!render || render.kind !== kind || render.state !== "finished" || render.outcome?.status !== "ok") return false;
  if (candidate === null ? render.subject.candidateId !== null || render.subject.version !== version
    : render.subject.stageId !== stageId || render.subject.candidateId !== candidate) return false;
  if (!source.programs.some((program) => "digest" in program && render.outcome!.outputs.some((output) =>
    (output.name === "program" || output.name === "preview") && output.digest === program.digest && output.mediaType === program.mediaType))) return false;
  if (source.programs.some((program) => program.key === "AUDIO" && !render.outcome!.outputs.some((output) =>
    output.name === "audio" && output.digest === program.digest && output.mediaType === program.mediaType))) return false;
  if (stageId === "continuity" && subject.kind === "revision" && subject.artifactId === "cut-proxy"
    && render.writes?.artifactId === subject.artifactId && refs.length === 1) {
    const ref = refs[0]!;
    return ref.artifactId === subject.artifactId && ref.revision === subject.revision && ref.digest === subject.digest
      && render.outcome.outputs.some((output) => output.name === "program" && output.digest === ref.digest);
  }
  return refs.length > 0 && refs.every((ref) => render.inputs.some((input) =>
    input.artifactId === ref.artifactId && input.revision === ref.revision && input.digest === ref.digest));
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
  const view = await before.productionView();
  const scope = studioAgentStageScope(before, view.state, commission);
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
    const cutOutput = input.stageId === "continuity" && subject.artifactId === "cut-proxy"
      && found !== undefined && studioArtifactCurrency(view.state, "cut-proxy").current;
    if (!found || (!cutOutput && !binding.artifacts.some((item) => item.artifactId === subject.artifactId && item.revision === subject.revision && item.digest === subject.digest))) return { kind: "waiting" };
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
  const module = studioStageModuleFor(input.stageId, scope.medium);
  const hook = module.reviewSource;
  if (!hook) return { kind: "waiting" };
  const primaryRef = refs.find((ref) => ref.artifactId === stage.artifacts.primary);
  const editorialCandidate = subject.kind === "candidate" && (input.stageId === "cut" || input.stageId === "sound-edit");
  const candidateVersion = editorialCandidate ? (primary?.revision ?? 0) + 1 : primaryRef?.revision;
  if (editorialCandidate && input.version !== null && input.version !== candidateVersion) return { kind: "waiting" };
  const version = subject.kind === "revision" ? primary?.revision : input.version ?? candidateVersion;
  if (version === undefined || !Number.isSafeInteger(version) || version < 1 || (subject.kind === "revision" && input.version !== null && input.version !== version)) return { kind: "waiting" };
  if (mode === "state" && hook !== genericStage.reviewSource && module.reviewSourceStateOnly !== true) throw new StateConflict("preview_source_unclassified");
  const stateStat = (target: StudioAddress, digest: string) => studioGrantedMediaFrom(rt.db, target, digest, true);
  const hookSource = mode === "state"
    ? hook === genericStage.reviewSource
      ? await genericStudioReviewSource(rt, address, version, input.stageId, stateStat)
      : await hook(rt, address, version, input.stageId, stateStat)
    : await hook(rt, address, version, input.stageId);
  if (hookSource === null) return { kind: "waiting" };
  const checked = validateReviewSource(hookSource);
  if (!checked.valid || checked.value.productionId !== address.productionId || checked.value.stageId !== input.stageId || checked.value.version !== version) return { kind: "waiting" };
  const editorialSubject = await editorialSourceNamesSubject(rt, address, input.stageId, subject, checked.value, refs, version);
  if (!editorialSubject && subject.kind === "revision" && subject.artifactId !== stage.artifacts.primary) {
    if (!primary || checked.value.itemClips !== true || !sourceNamesSubject(checked.value, stage.artifacts.primary, [primary])) return { kind: "waiting" };
    let matches = 0;
    for (const track of checked.value.tracks) for (const item of track.items) {
      if (item.source !== null && item.source.artifactId === subject.artifactId && item.source.revision === subject.revision && item.source.digest === subject.digest) matches++;
    }
    if (matches !== 1) return { kind: "waiting" };
    const revision = await readStudioArtifact(rt.db, { ...address, artifactId: primary.artifactId, revision: version });
    if (!revision || revision.revision.digest !== primary.digest || revision.revision.inputs?.some((ref) => ref.artifactId === subject.artifactId && ref.revision === subject.revision && ref.digest === subject.digest) !== true) return { kind: "waiting" };
  } else if (!editorialSubject && !sourceNamesSubject(checked.value, stage.artifacts.primary, refs)) return { kind: "waiting" };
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
