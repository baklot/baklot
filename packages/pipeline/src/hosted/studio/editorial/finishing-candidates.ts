import { validateBrief } from "../../../../../core/src/studio/documents/brief.ts";
import { validateCast } from "../../../../../core/src/studio/documents/cast.ts";
import { validateDirectionBook } from "../../../../../core/src/studio/documents/direction-book.ts";
import { validateCaptions } from "../../../../../core/src/studio/documents/captions.ts";
import { validateEpisodeArc } from "../../../../../core/src/studio/documents/episode-arc.ts";
import { validateScript } from "../../../../../core/src/studio/documents/script.ts";
import { validateMix } from "../../../../../core/src/studio/documents/mix.ts";
import { validatePictureTreatment } from "../../../../../core/src/studio/documents/picture-treatment.ts";
import { validateTitles, type Titles } from "../../../../../core/src/studio/documents/titles.ts";
import type { StudioAgentWorkRecord } from "../../../../../core/src/studio/agent-work.ts";
import type { StudioEditorialRender } from "../../../../../core/src/studio/editorial-render.ts";
import type { StudioPolicySnapshot } from "../../../../../core/src/studio/policy.ts";
import { hostedProductionPath, type Json } from "../../production-state.ts";
import { loadJsonValue } from "../../state-values.ts";
import { readStageAgentState } from "../agent-records.ts";
import type { StudioAudioConsentScope } from "../audio/consent.ts";
import { studioConsentCovered } from "../audio/consent-fence.ts";
import { studioRecordingLineage } from "../audio/lineage.ts";
import { studioDigest, studioProductionScope, type StudioBindingState, type StudioRuntime } from "../contract.ts";
import { productionMedium, readStudioCommission } from "../commission-store.ts";
import type { StudioAddress } from "../controller-core.ts";
import { readStudioProductionView } from "../controller.ts";
import { readStudioPlacement } from "../projects.ts";
import { UNKNOWN_MAKER } from "../production-stage-support.ts";
import { studioPlayerMade, type StudioReviewRuntime } from "../review-media.ts";
import { STUDIO_GATE_RELEASE } from "../release-data.ts";
import { readStageBinding, readStageCalls, readStageCallsHead, readStageNotes, readStageSourceFence, stageCallState } from "../stage-calls.ts";
import { effectiveStageDefinition, loadStudioStageRegistry, studioStageNotApplicable, type StudioStageScope } from "../stage-registry.ts";
import { studioNothingMade, type StudioBlock, type StudioStageMade } from "../stage-view.ts";
import type { StudioStageContext, StudioStageModule } from "../stages/generic.ts";
import { editorialPin } from "./candidate-check.ts";
import { cutModelOf, cutModelOfVersion } from "./cut-model.ts";
import { mixMatchesPolicy } from "./loudness.ts";
import { editorialRenderFor } from "./renders.ts";
import { studioMeasurementFailureLine, studioRenderFailureLine, withEditorialRender } from "./render-state.ts";
import { readMediaFacts } from "./facts.ts";
import { acceptedEditorialMedia, mediaFrames, takesAccepted } from "./timing.ts";

type CandidateInput = Parameters<NonNullable<StudioStageModule["checkCandidate"]>>[2];

export function finishingStatusPath(address: StudioAddress): string {
  return `${hostedProductionPath(address.accountId, address.productionId)}/editorialStatus/current`;
}
type MakeResult = { readonly ok: true } | { readonly ok: false; readonly line: string; readonly links: readonly []; readonly renderRetry?: true };
const waitingLock = { ok: false, line: "This stage waits for the picture lock: the picture has to stop changing first.", links: [] } as const;

/** A lock is current only when its resolved digest still names the edit decision. */
export async function finishingLock(rt: StudioRuntime, address: StudioAddress) {
  const view = await readStudioProductionView(rt.db, address, rt.release ?? STUDIO_GATE_RELEASE());
  const decision = view.state.artifacts.get("edit-decision");
  const lock = view.state.qualified?.get("locked")?.get("cut");
  return { view, decision: decision && lock && !("unavailable" in lock) && lock.artifactId === decision.artifactId && lock.digest === decision.digest ? decision : null };
}

function renderInputsCurrent(record: StudioEditorialRender, state: StudioBindingState): boolean {
  return record.inputs.every((input) => {
    const current = state.artifacts.get(input.artifactId);
    return current?.revision === input.revision && current.digest === input.digest;
  });
}

async function failedPauses(rt: StudioRuntime, address: StudioAddress, state: StudioBindingState, version: number): Promise<StudioEditorialRender | null> {
  const record = await editorialRenderFor(rt.db, address, "titles-captions", `pauses_${version}`);
  if (record?.kind !== "pauses" || record.state !== "failed" || !renderInputsCurrent(record, state)) return null;
  const voices = record.inputs.filter((input) => input.artifactId.startsWith("voice-take/"));
  const facts = await readMediaFacts(rt.db, address, voices.map((item) => item.digest));
  return voices.length > 0 && voices.every((item) => facts.get(item.digest)?.silences != null) ? null : record;
}

async function failedTakeProbe(rt: StudioRuntime, address: StudioAddress, state: StudioBindingState): Promise<StudioEditorialRender | null> {
  if (state.artifacts.has("edit-decision")) return null;
  const probe = await editorialRenderFor(rt.db, address, "picture", "take-probe");
  if (probe?.kind !== "probe" || probe.state !== "failed") return null;
  const takes = [...acceptedEditorialMedia(state).takes.values()];
  if (!probe.inputs.every((input) => takes.some((take) => take.artifactId === input.artifactId && take.revision === input.revision && take.digest === input.digest))) return null;
  const facts = await readMediaFacts(rt.db, address, takes.map((item) => item.digest));
  return probe.inputs.some((input) => !facts.has(input.digest)) ? probe : null;
}

async function missingTakeSource(rt: StudioRuntime, address: StudioAddress, state: StudioBindingState): Promise<boolean> {
  if (!rt.media || state.artifacts.has("edit-decision") || !takesAccepted(state)) return false;
  const takes = [...acceptedEditorialMedia(state).takes.values()];
  return (await Promise.all(takes.map((take) => rt.media!.store.stat(address, take.digest)))).some((item) => item === null);
}

export async function canMakePicture(rt: StudioRuntime, address: StudioAddress): Promise<MakeResult> {
  const { state } = await readStudioProductionView(rt.db, address, rt.release ?? STUDIO_GATE_RELEASE());
  const failed = await failedTakeProbe(rt, address, state);
  if (!failed && await missingTakeSource(rt, address, state)) {
    return { ok: false, line: studioMeasurementFailureLine("source_missing"), links: [], renderRetry: true };
  }
  return failed ? { ok: false, line: studioMeasurementFailureLine(failed.failure?.code ?? "render_failed"), links: [], renderRetry: true } : { ok: true };
}

/** Before a cut exists, Color compares every accepted take from its first frame. */
export async function colorReelModel(rt: StudioRuntime, address: StudioAddress, state: StudioBindingState) {
  if (!state.plan.ok) return null;
  const plan = state.plan.plan;
  const media = acceptedEditorialMedia(state);
  const refs = plan.shots.map((shot) => media.takes.get(shot.id));
  if (!refs.length || refs.some((item) => item === undefined)) return null;
  const facts = await readMediaFacts(rt.db, address, refs.map((item) => item!.digest));
  const items = plan.shots.map((shot, index) => {
    const take = refs[index]!;
    const available = mediaFrames(facts.get(take.digest), plan.fps);
    if (available === null) return null;
    return { kind: "take" as const, shotId: shot.id, take, inFrame: 0, outFrame: Math.min(shot.targetFrames, available) };
  });
  if (items.some((item) => item === null)) return null;
  const clips = items.filter((item): item is NonNullable<typeof item> => item !== null);
  const timeline = {
    schemaVersion: 1 as const, fps: plan.fps, items: clips, transitions: clips.slice(1).map((item, index) => ({
    from: clips[index]!.shotId, to: item.shotId, method: "cut" as const, frames: 0, audioRelation: "none" as const,
    }))
  };
  const sound = { schemaVersion: 2 as const, placements: {}, intentionalSilences: [], duckRampFrames: 1 };
  return cutModelOf(timeline, sound, facts, null);
}

export async function canMakeMix(rt: StudioRuntime, address: StudioAddress): Promise<MakeResult> {
  const { view, decision } = await finishingLock(rt, address);
  if (!decision) return waitingLock;
  if (!view.state.policy.programLoudness) return { ok: false, line: "Choose how loud the film plays first.", links: [] };
  const model = await cutModelOfVersion(rt.db, address, decision.revision);
  if (!model) return waitingLock;
  const score = model.items.filter((item) => item.track === "A2");
  if (score.length && Math.max(...score.map((item) => item.start + item.duration)) < model.frames - 0.05 * model.fps) {
    return { ok: false, line: "Nothing the studio can use can do this yet: The music ends with the picture, and the picture is untouched.", links: [] };
  }
  return { ok: true };
}
export async function canMakeTitles(rt: StudioRuntime, address: StudioAddress): Promise<MakeResult> {
  const { view, decision } = await finishingLock(rt, address);
  if (!decision) return waitingLock;
  const failed = await failedPauses(rt, address, view.state, decision.revision);
  return failed ? { ok: false, line: studioMeasurementFailureLine(failed.failure?.code ?? "render_failed"), links: [], renderRetry: true } : { ok: true };
}
/** The same production scope used when presenting stage definitions and calls. */
export async function editorialStageScope(rt: StudioRuntime, address: StudioAddress, state: StudioBindingState): Promise<StudioStageScope> {
  const [commission, placement] = await Promise.all([readStudioCommission(rt.db, address), readStudioPlacement(rt.db, address)]);
  const brief = validateBrief(state.artifacts.get("brief")?.content);
  return {
    medium: state.medium ?? commission?.medium ?? await productionMedium(rt.db, address),
    form: commission?.form ?? (brief.valid ? brief.value.form : null),
    story: commission?.story ?? (brief.valid ? brief.value.story : null),
    seriesId: placement?.seriesId ?? null,
  };
}

/** The stages Final checks reads that apply to this production, as their effective definitions. */
export async function finishingInputStages(rt: StudioRuntime, address: StudioAddress, state: StudioBindingState) {
  const registry = loadStudioStageRegistry();
  const scope = await editorialStageScope(rt, address, state);
  const qc = effectiveStageDefinition(registry, "qc", scope).definition;
  const ids = qc.inputs[0] === "*"
    ? registry.inPhaseOrder.filter((stage) => stage.id !== "qc").map((stage) => stage.id)
    : qc.inputs.filter((id) => id !== "*");
  return ids.filter((id) => studioStageNotApplicable(registry, id, scope) === null)
    .map((id) => effectiveStageDefinition(registry, id, scope).definition);
}

/** Require current calls on the effective Final checks inputs, excluding stages that do not apply. */
export async function finishingStageAcceptances(rt: StudioRuntime, address: StudioAddress, state: StudioBindingState): Promise<MakeResult> {
  const stages = await finishingInputStages(rt, address, state);
  const labels = stages.map((stage) => stage.label);
  const names = labels.length > 1 ? `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}` : labels[0] ?? "";
  for (const stage of stages) {
    const binding = await readStageBinding(rt.db, address, stage, rt.release ?? STUDIO_GATE_RELEASE());
    if (stageCallState(await readStageCalls(rt.db, address, stage.id), binding.binding.digest)?.call !== "accept") {
      return { ok: false, line: `Accept ${names} first.`, links: [] };
    }
  }
  return { ok: true };
}

/**
 * Whether the final check can be made: the picture is locked, every stage it reads that applies to this production has been accepted, and
 * the last attempt at this final render did not fail on inputs that are still current. A caller about to retry that render passes
 * `ignoreRenderFailure`, because the failure is the reason it is retrying.
 */
export async function canMakeFinal(rt: StudioRuntime, address: StudioAddress, options: { readonly ignoreRenderFailure?: boolean } = {}): Promise<MakeResult> {
  const { view, decision } = await finishingLock(rt, address);
  if (!decision) return waitingLock;
  const accepted = await finishingStageAcceptances(rt, address, view.state);
  if (!accepted.ok) return accepted;
  // A sound-only production has no finished render whose failure could be waiting here.
  if (!options.ignoreRenderFailure && view.state.medium !== "audio") {
    const next = (view.state.artifacts.get("finished-cut")?.revision ?? 0) + 1;
    const render = await editorialRenderFor(rt.db, address, "qc", next);
    if (render?.kind === "finished" && render.state === "failed" && renderInputsCurrent(render, view.state)) {
      return { ok: false, line: studioRenderFailureLine(render.failure?.code ?? "render_failed"), links: [], renderRetry: true };
    }
  }
  return { ok: true };
}

/** Only authored names and titles, never inferred names, are permitted on screen. */
export async function finishingNames(rt: StudioRuntime, address: StudioAddress): Promise<string[]> {
  const view = await readStudioProductionView(rt.db, address, rt.release ?? STUDIO_GATE_RELEASE());
  const brief = validateBrief(view.state.artifacts.get("brief")?.content);
  const cast = validateCast(view.state.artifacts.get("cast")?.content);
  const arc = validateEpisodeArc(view.state.artifacts.get("episode-arc")?.content);
  const placement = await readStudioPlacement(rt.db, address);
  const series = placement?.chain.find((item) => item.projectId === placement.seriesId);
  const script = validateScript(view.state.artifacts.get("script")?.content);
  // The chapters of a sound-only production are named for the parts of the episode, as its script heads them.
  const headings = view.state.medium === "audio" && script.valid ? (script.value.scenes ?? []).map((scene) => scene.heading) : [];
  const names = [...headings, brief.valid ? brief.value.title : null, series?.title ?? null,
    arc.valid ? `Episode ${arc.value.episodeNumber}: ${arc.value.title}` : null, arc.valid ? arc.value.title : null,
    ...(cast.valid ? cast.value.members.map((member) => member.name) : [])];
  return [...new Set(names.filter((name): name is string => typeof name === "string" && name.length > 0))];
}

/** Extra instructions are grounded in the current documents and the measured render. */
export async function finishingAgentContext(
  rt: StudioRuntime, address: StudioAddress, work: StudioAgentWorkRecord,
): Promise<{ readonly kind: string; readonly value: Json; readonly lineage: StudioAudioConsentScope } | null> {
  const { view, decision } = await finishingLock(rt, address);
  const notes = work.notesStageId === null ? [] : (await readStageNotes(rt.db, address, work.notesStageId))
    .filter((record) => work.noteIds.includes(record.note.id)).map(({ note }) => ({ noteId: note.id, body: note.body, anchor: note.anchor }));
  if (work.stageId === "picture") {
    const direction = validateDirectionBook(view.state.artifacts.get("direction-book")?.content);
    const current = validatePictureTreatment(view.state.artifacts.get("picture-treatment")?.content);
    if (!direction.valid) return null;
    return {
      kind: "grade-sheet", value: {
        look: direction.value.look, gradeIntent: direction.value.gradeIntent ?? null,
        current: current.valid ? current.value.filter : null, notes
      } as Json, lineage: { refs: work.bases, digests: [] }
    };
  }
  if (!decision) return null;
  const editRef = { artifactId: decision.artifactId, revision: decision.revision, digest: decision.digest };
  const model = await cutModelOfVersion(rt.db, address, decision.revision);
  if (!model) return null;
  const currentDocument = async (id: "mix" | "titles") => {
    const artifact = view.state.artifacts.get(id);
    if (!artifact) return null;
    const ref = { artifactId: artifact.artifactId, revision: artifact.revision, digest: artifact.digest };
    if (view.state.medium === "audio" && work.kind === "make" && !await studioConsentCovered(rt, address, { refs: [ref], digests: [] })) return null;
    return { artifact, ref };
  };
  if (work.stageId === "mix") {
    const cut = await editorialRenderFor(rt.db, address, "cut", decision.revision);
    const stems = Object.fromEntries(["voice", "score", "bed", "effect"].map((kind) => {
      const value = cut?.outcome?.measurements.find((entry) => entry.id === `stem-${kind}`)?.values.integratedLufs;
      return [kind, { integratedLufs: typeof value === "number" ? value : null }];
    }));
    const document = await currentDocument("mix");
    const current = validateMix(document?.artifact.content);
    return {
      kind: "mix-sheet", value: { standard: view.state.policy.programLoudness ?? null, stems, current: current.valid ? current.value : null, notes } as Json,
      lineage: { refs: [editRef, ...studioRecordingLineage([...(cut?.inputs ?? []), ...(cut?.writes?.inputs ?? [])]), ...(current.valid && document ? [document.ref] : [])], digests: [] }
    };
  }
  if (work.stageId === "titles-captions" && model.medium === "audio") {
    const document = await currentDocument("titles");
    const current = validateTitles(document?.artifact.content);
    const script = validateScript(view.state.artifacts.get("script")?.content);
    const planned = view.state.audioPlan?.ok ? view.state.audioPlan.plan.recordings : [];
    const headings = new Map(script.valid ? (script.value.scenes ?? []).map((scene) => [scene.id, scene.heading] as const) : []);
    const recordings = model.items.filter((item) => item.track === "A1").map((item) => ({
      recordingId: item.cueId ?? item.id, start: item.start, frames: item.duration,
      heading: headings.get(planned.find((entry) => entry.id === item.cueId)?.segmentId ?? "") ?? null
    }));
    return {
      kind: "chapter-sheet", value: { names: await finishingNames(rt, address), frames: model.frames, recordings, current: current.valid ? current.value : null, notes } as Json,
      lineage: { refs: [editRef, ...(current.valid && document ? [document.ref] : [])], digests: [] }
    };
  }
  if (work.stageId === "titles-captions") {
    const current = validateTitles(view.state.artifacts.get("titles")?.content);
    const plan = view.state.plan.ok ? view.state.plan.plan : null;
    const shots = model.items.filter((item) => item.track === "V1").map((item) => ({
      shotId: item.id, start: item.start, frames: item.duration,
      subject: plan?.shots.find((shot) => shot.id === item.id)?.subjectAction ?? null
    }));
    return {
      kind: "title-sheet", value: { names: await finishingNames(rt, address), frames: model.frames, shots, current: current.valid ? current.value : null, notes } as Json,
      lineage: { refs: [editRef], digests: [] }
    };
  }
  return null;
}

function changedTitles(before: Titles, after: Titles, start: number, duration: number): boolean {
  const ids = new Set([...Object.keys(before.titles), ...Object.keys(after.titles)]);
  for (const id of ids) {
    const a = before.titles[id], b = after.titles[id];
    const overlaps = (title: typeof a) => title !== undefined && title.fromFrame < start + duration && start < title.toFrame;
    if ((overlaps(a) || overlaps(b)) && studioDigest(a ?? null) !== studioDigest(b ?? null)) return true;
  }
  return false;
}

/** Validate the policy-selected program and the complete allowlist of title texts. */
export function finishingDocumentRefusals(stageId: string, document: unknown, policy: StudioPolicySnapshot, names: readonly string[]): readonly string[] {
  if (stageId === "mix") {
    const mix = validateMix(document);
    return mix.valid && mixMatchesPolicy(mix.value, policy) ? [] : ["program_not_policy"];
  }
  if (stageId === "titles-captions") {
    const titles = validateTitles(document);
    return titles.valid && Object.values(titles.value.titles).every((title) => names.includes(title.text)) ? [] : ["title_not_named"];
  }
  return [];
}

/** A reply is accepted only when the filter, relevant stem or title at that note actually changed. */
export async function checkFinishingCandidate(rt: StudioRuntime, address: StudioAddress, input: CandidateInput): Promise<readonly string[]> {
  const { view, decision } = await finishingLock(rt, address);
  const { stageId } = input.work;
  const codes = new Set<string>();
  const doc = input.documents.find((entry) => entry.artifactId === (stageId === "picture" ? "picture-treatment" : stageId === "mix" ? "mix" : "titles"))?.content;
  const before = input.base.find((entry) => entry.artifactId === (stageId === "picture" ? "picture-treatment" : stageId === "mix" ? "mix" : "titles"))?.content;
  const grade = validatePictureTreatment(doc), oldGrade = validatePictureTreatment(before);
  const mix = validateMix(doc), oldMix = validateMix(before);
  const titles = validateTitles(doc), oldTitles = validateTitles(before);
  for (const code of finishingDocumentRefusals(stageId, doc, view.state.policy, stageId === "titles-captions" ? await finishingNames(rt, address) : [])) codes.add(code);
  if (!decision && stageId === "mix") codes.add("program_not_policy");
  if (!decision && stageId === "titles-captions") codes.add("title_not_named");
  if (input.work.kind !== "revise") return input.answers.length ? [...codes, "unknown_note"] : [...codes];
  if (studioDigest(before ?? null) === studioDigest(doc ?? null)) codes.add("nothing_changed");
  const notes = input.work.notesStageId === null ? [] : await readStageNotes(rt.db, address, input.work.notesStageId);
  const model = decision ? await cutModelOfVersion(rt.db, address, decision.revision) : null;
  for (const answer of input.answers) {
    const note = notes.find((record) => record.note.id === answer.noteId && input.work.noteIds.includes(answer.noteId));
    if (!note) { codes.add("unknown_note"); continue; }
    let changed = false;
    if (stageId === "picture" && grade.valid && oldGrade.valid) changed = studioDigest(grade.value.filter) !== studioDigest(oldGrade.value.filter);
    if (stageId === "mix" && mix.valid && oldMix.valid) {
      const track = note.note.anchor?.kind === "timeline" ? note.note.anchor.track : null;
      const stem = ({ A1: "voice", A2: "score", A3: "bed", A4: "effect" } as const)[track as "A1" | "A2" | "A3" | "A4"];
      changed = mix.value.rule !== oldMix.value.rule || (stem ? mix.value.stems[stem].gainDb !== oldMix.value.stems[stem].gainDb
        : studioDigest(mix.value.stems) !== studioDigest(oldMix.value.stems));
    }
    if (stageId === "titles-captions" && titles.valid && oldTitles.valid && model) {
      const pin = editorialPin(model, note.note.anchor);
      changed = changedTitles(oldTitles.value, titles.value, pin.start, pin.duration);
    }
    if (!changed) codes.add(`unchanged_at_note:${answer.noteId}`);
  }
  return [...codes];
}

/** The player shows the current revision and, while it waits for a call, the candidate's render. */
export async function finishingMade(ctx: StudioStageContext): Promise<StudioStageMade> {
  const id = ctx.definition.id;
  if (id !== "picture" && id !== "mix" && id !== "titles-captions" && id !== "qc") return studioNothingMade();
  if (ctx.binding.medium === "audio" && (id === "titles-captions" || id === "qc")) return audioFinishingMade(ctx, id);
  const current = ctx.primary?.revision.revision ?? 0;
  const candidate = id === "qc" ? null : (await readStageAgentState(ctx.rt.db, ctx.address, id)).candidate;
  const pending = candidate?.state === "current" && candidate.kind === "made";
  if ((!current && !pending) || !ctx.rt.media) return studioNothingMade();
  const version = current + (pending ? 1 : 0);
  const previous = pending ? current : version > 1 ? version - 1 : 0;
  const madeBy = id === "qc" && ctx.primary ? { maker: { kind: "tool" as const, tool: "final-checks", label: "The final checks", version: null }, at: ctx.primary.revision.createdAt } : ctx.madeBy ?? UNKNOWN_MAKER;
  const player = await studioPlayerMade(ctx.rt as StudioReviewRuntime, ctx.address, {
    stageId: id, madeBy, title: id === "qc" ? "The finished film" : id === "picture" && !ctx.binding.artifacts.has("edit-decision") ? "The takes" : "The cut",
    focus: id === "picture" ? "grade" : id === "mix" ? "sound" : id === "titles-captions" ? "captions" : "review",
    versions: previous > 0 ? [previous, version] : [version],
    ...(id === "mix" ? { emphasize: ["A1", "A2", "A3", "A4"] } : {}),
  });
  const blocks: StudioBlock[] = [];
  if (id === "qc") {
    const status = await ctx.rt.db.get<{ readonly format?: string; readonly editDigest?: string; readonly sourceDigest?: string; readonly callsDigest?: string; readonly reason?: string }>(finishingStatusPath(ctx.address));
    if (status?.format === "studio-finishing-status-v1" && status.editDigest === ctx.binding.artifacts.get("edit-decision")?.digest && typeof status.reason === "string" && status.reason) {
      const [source, calls] = await Promise.all([readStageSourceFence(ctx.rt.db, ctx.address), readStageCallsHead(ctx.rt.db, ctx.address, "qc")]);
      if (status.sourceDigest === studioDigest(source) && status.callsDigest === studioDigest(calls)) {
        blocks.push({ type: "read", text: `The production cannot move to delivery yet: ${status.reason.replace(/\.$/, "")}.` });
      }
    }
  }
  if (id === "titles-captions") {
    const document = pending && candidate ? candidate.documents.find((item) => item.artifactId === "titles") : null;
    const value = document ? await loadJsonValue(ctx.rt.db, studioProductionScope(ctx.address.accountId, ctx.address.productionId), document.content) : ctx.primary?.content;
    const parsed = validateTitles(value);
    if (parsed.valid) {
      const titles = Object.values(parsed.value.titles).sort((a, b) => a.fromFrame - b.fromFrame);
      if (titles.length) blocks.push({ type: "rows", rows: titles.map((title, index) => [index === 0 ? "Title cards" : "", title.text]) });
    }
  }
  let render = await editorialRenderFor(ctx.rt.db, ctx.address, id, pending && candidate ? candidate.candidateId : version);
  if (id === "picture" && !ctx.binding.artifacts.has("edit-decision")) {
    const probe = await failedTakeProbe(ctx.rt, ctx.address, ctx.binding);
    const takes = [...acceptedEditorialMedia(ctx.binding).takes.values()];
    if (probe) render = probe;
    else {
      const reel = await editorialRenderFor(ctx.rt.db, ctx.address, "picture", "reel");
      if (reel?.state === "failed" && reel.inputs.every((input) =>
        takes.some((take) => take.artifactId === input.artifactId && take.revision === input.revision && take.digest === input.digest))) render = reel;
    }
    if (!render && await missingTakeSource(ctx.rt, ctx.address, ctx.binding)) {
      return {
        ...player, blocks, player: { ...player.player, state: "failed", line: studioMeasurementFailureLine("source_missing"), records: [] },
        render: { renderId: null, state: "failed" }
      };
    }
  }
  if (id === "picture") {
    const decision = ctx.binding.artifacts.get("edit-decision");
    const cut = decision ? await editorialRenderFor(ctx.rt.db, ctx.address, "cut", decision.revision) : null;
    if (cut?.kind === "cut" && cut.state === "failed" && renderInputsCurrent(cut, ctx.binding)) render = cut;
  }
  if (id === "titles-captions") {
    const decision = ctx.binding.artifacts.get("edit-decision");
    const failed = decision ? await failedPauses(ctx.rt, ctx.address, ctx.binding, decision.revision) : null;
    if (failed) render = failed;
  }
  if (id === "qc") {
    const failed = await editorialRenderFor(ctx.rt.db, ctx.address, "qc", current + 1);
    if (failed?.kind === "finished" && failed.state === "failed" && renderInputsCurrent(failed, ctx.binding)) render = failed;
  }
  return withEditorialRender({ ...player, blocks }, render);
}

/**
 * Chapters & transcript and Final checks for a sound-only production. There is no picture to put a title on and no finished
 * film to render, so each shows what it holds as a document: the chapters, the transcript's captions, and the program mix the
 * production locks on.
 */
async function audioFinishingMade(ctx: StudioStageContext, id: "titles-captions" | "qc"): Promise<StudioStageMade> {
  const madeBy = ctx.madeBy ?? UNKNOWN_MAKER;
  const blocks: StudioBlock[] = [];
  if (id === "titles-captions") {
    const candidate = (await readStageAgentState(ctx.rt.db, ctx.address, id)).candidate;
    const document = candidate?.state === "current" && candidate.kind === "made" ? candidate.documents.find((item) => item.artifactId === "titles") : null;
    const value = document ? await loadJsonValue(ctx.rt.db, studioProductionScope(ctx.address.accountId, ctx.address.productionId), document.content) : ctx.primary?.content;
    const parsed = validateTitles(value);
    if (parsed.valid) {
      const chapters = Object.values(parsed.value.titles).sort((a, b) => a.fromFrame - b.fromFrame);
      blocks.push({ type: "rows", rows: chapters.map((chapter, index) => [`Chapter ${index + 1}`, chapter.text]) });
    }
    const captions = validateCaptions(ctx.binding.artifacts.get("captions")?.content);
    if (captions.valid) blocks.push({ type: "read", text: `${captions.value.cues.length} caption ${captions.value.cues.length === 1 ? "cue" : "cues"}, timed to what was said.` });
  } else {
    const mix = ctx.binding.artifacts.get("program-mix");
    blocks.push({ type: "read", text: mix === undefined ? "The program mix is not made yet." : `The program mix, version ${mix.revision}, is what this production locks on.` });
    const status = await ctx.rt.db.get<{ readonly format?: string; readonly editDigest?: string; readonly sourceDigest?: string; readonly callsDigest?: string; readonly reason?: string }>(finishingStatusPath(ctx.address));
    if (status?.format === "studio-finishing-status-v1" && status.editDigest === ctx.binding.artifacts.get("edit-decision")?.digest && typeof status.reason === "string" && status.reason) {
      const [source, calls] = await Promise.all([readStageSourceFence(ctx.rt.db, ctx.address), readStageCallsHead(ctx.rt.db, ctx.address, "qc")]);
      if (status.sourceDigest === studioDigest(source) && status.callsDigest === studioDigest(calls)) {
        blocks.push({ type: "read", text: `The production cannot move to delivery yet: ${status.reason.replace(/\.$/, "")}.` });
      }
    }
  }
  // The program Final checks is accepted on is played here, from the review copy of the exact program-mix revision the call binds.
  const program = id === "qc" ? ctx.binding.artifacts.get("program-mix") : undefined;
  if (program !== undefined && ctx.rt.media) {
    const maker = ctx.primary ? { maker: { kind: "tool" as const, tool: "final-checks", label: "The final checks", version: null }, at: ctx.primary.revision.createdAt } : madeBy;
    const player = await studioPlayerMade(ctx.rt as StudioReviewRuntime, ctx.address, {
      stageId: id, madeBy: maker, title: "The final program", focus: "review", versions: [program.revision],
    });
    return { ...player, blocks };
  }
  return blocks.length === 0 ? studioNothingMade() : { kind: "document", madeBy, blocks };
}
