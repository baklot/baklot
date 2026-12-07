import { randomBytes } from "node:crypto";
import { z } from "zod";
import { withArtifactScope } from "../../../../core/src/gcs-store.ts";
import { artifactRefSchema, digestSchema, type ArtifactRef } from "../../../../core/src/studio/common.ts";
import type { StudioPointer, StudioRevision } from "../../../../core/src/studio/revision.ts";
import { StateConflict } from "../production-state.ts";
import type { StudioRenderJob } from "./agent-ports.ts";
import { buildStudioAnimatic, studioAnimaticClipFrames, studioAnimaticFrameSize, studioAnimaticMeasurement, studioAnimaticReviewSource, StudioAnimaticRefused, type StudioAnimaticBuild, type StudioAnimaticFile, type StudioAnimaticJoin, type StudioAnimaticSources } from "./animatic.ts";
import { studioCutJoinOf } from "./editorial/cut-joins.ts";
import { TRANSITION_EFFECT_KINDS } from "../../../../core/src/studio/documents/transition-intent.ts";
import { studioJoinsOf } from "./joins/joins.ts";
import { parseStudioAnimaticEvidence, readStudioAnimaticEvidence, studioAnimaticEvidencePath, studioAnimaticWorkPath, type StudioAnimaticEvidenceRecord } from "./animatic-record.ts";
import { readStudioArtifact, StudioArtifactConflict, writeStudioArtifact } from "./artifact-store.ts";
import { studioArtifactPointerPath, studioDigest, type StudioBindingState, type StudioRuntime } from "./contract.ts";
import { loadStudioBindingState } from "./controller.ts";
import type { StudioAddress, StudioReader } from "./controller-core.ts";
import { readEditorialRender, requestEditorialRender } from "./editorial/renders.ts";
import { studioArtifactCurrency, studioArtifactInputDigest } from "./graph.ts";
import { makeStudioAnimaticSources } from "./intent-generation.ts";
import type { StudioMediaRuntime } from "./media-ports.ts";
import { prepareStudioOpenWork } from "./open-work-index.ts";
import { studioProductionVoiceLines } from "./production-audio.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";
import { assertStudioWorkActive, readStudioWorkFence, StudioWorkStopped } from "./resume-hold.ts";
import { requestStudioReviewMedia, studioReviewMediaFor, type StudioReviewMediaRequestResult } from "./review-media.ts";
import { StudioRoundRefused, studioRoundStanding } from "./rounds.ts";
import { StudioGreenlightGone } from "./animatic-greenlight.ts";
import { openStudioScreening, SCREENING_ROUND } from "./screening.ts";
import { StudioStageCallRefused } from "./stage-calls.ts";

/** How long the timeline file may take to reach the store: the same bound a render's own files have. */
const STORE_WINDOW_MS = 10 * 60 * 1000;

const GREENLIGHT_GONE: StudioAnimaticProgress = { kind: "waiting", detail: "The greenlight no longer stands, so no source is started." };

export type StudioAnimaticMakeRuntime = StudioRuntime & { readonly media: StudioMediaRuntime };

/**
 * `expectedEpoch` is the work epoch the caller began under. Absent, it is the epoch in force when the call starts. Either
 * way the call is refused, before it reads or writes anything else, unless the production is active under it, and
 * everything the call starts or writes carries it: a pause or a resume part-way through stops the call instead of moving
 * its work into the new epoch.
 */
export interface StudioAnimaticOptions {
  readonly expectedEpoch?: string | null | undefined;
  /**
   * Paid sources are bought only under the owner's greenlight: each is queued, and admitted, only while the greenlight stands on the
   * state read there, so a board sent back or replaced after the maker read the production stops the purchase. Absent, nothing is asked.
   */
  readonly requireGreenlight?: boolean | undefined;
}

export interface StudioAnimaticRecordInput {
  /** What was rendered: the timeline file and the plan the renderer ran. */
  readonly build: StudioAnimaticBuild;
  /** The production plan the sources were read from. The animatic is recorded only while it is still the current plan. */
  readonly plan: { readonly revision: number; readonly digest: string; readonly fps: number };
  readonly renderId: string;
  /** The artifacts the animatic was made from, kept on its revision. Each must still be the current revision when the animatic is recorded. */
  readonly inputs: readonly ArtifactRef[];
  /** The graph's input digest for the animatic when those sources were read. Absent: the live digest is taken. A digest that has moved since makes the render stale. */
  readonly inputDigest?: string | undefined;
  /** The work item this render belongs to. The record settles exactly this item in the transaction that writes the revision, so a render is recorded once however many advance it. */
  readonly work?: { readonly workId: string } | undefined;
  readonly expectedEpoch?: string | null | undefined;
}

export type StudioAnimaticRecorded =
  | { readonly kind: "recorded"; readonly revision: StudioRevision; readonly review: StudioReviewMediaRequestResult }
  /** The plan or a source moved after the render was asked for, so what was rendered answers older inputs. Nothing was written. */
  | { readonly kind: "stale" }
  /** The work item this render belongs to is gone: another advancement recorded it, or dropped it. Nothing was written. */
  | { readonly kind: "settled" };

/**
 * The work epoch a call works under: the caller's, or the one in force when the call starts. The production must be active
 * under it. Every write of the call then carries the same epoch.
 */
async function studioAnimaticEpoch(db: StudioReader, address: StudioAddress, expectedEpoch: string | null | undefined): Promise<string | null> {
  const epoch = expectedEpoch !== undefined ? expectedEpoch : (await readStudioWorkFence(db, address)).epoch;
  await assertStudioWorkActive(db, address, epoch);
  return epoch;
}

/** Thrown inside the commit transaction to abandon it: the render's work item was settled by another, or one of its inputs moved. */
class StudioAnimaticCommitRefused extends Error {
  constructor(readonly outcome: "stale" | "settled") {
    super(`the animatic was not recorded: ${outcome}`);
    this.name = "StudioAnimaticCommitRefused";
  }
}

/**
 * Records a finished render as the `animatic`: the OTIO timeline into the store, then one transaction that writes the
 * revision and the evidence sidecar carrying the measurement and settles the render's work item. The revision's digest is
 * the timeline file's, so the gate reads the bytes it judges. The same transaction reads every input the render ran on and
 * the work item: it commits only while each input is still the revision the render used and the item is still this one, so
 * a render of old inputs is never stamped current and a render is never recorded twice. The review copy is requested once
 * the revision stands; if that request fails, the next advancement asks again for the revision that is there.
 */
export async function recordStudioAnimatic(rt: StudioAnimaticMakeRuntime, address: StudioAddress, input: StudioAnimaticRecordInput): Promise<StudioAnimaticRecorded> {
  const epoch = await studioAnimaticEpoch(rt.db, address, input.expectedEpoch);
  const { build } = input;
  const render = await readEditorialRender(rt.db, address, input.renderId);
  if (render === null || render.state !== "finished" || render.outcome === null || render.outcome.status !== "ok") throw new StudioAnimaticRefused("invalid_sources", "the render has not finished");
  // A render finished under another epoch is never published by this one: the epoch it was requested under is the epoch this call works under.
  if (render.workEpoch !== epoch) return { kind: "stale" };
  if (render.kind !== "cut" || render.planDigest !== studioDigest(build.program)) throw new StudioAnimaticRefused("invalid_sources", "the render is of another plan");
  const outcome = render.outcome;
  const program = outcome.outputs.find((output) => output.name === "program");
  if (program === undefined) throw new StudioAnimaticRefused("invalid_sources", "the render made no program");

  const state = await loadStudioBindingState(rt.db, address, rt.release ?? STUDIO_GATE_RELEASE());
  if (!state.plan.ok || state.plan.digest !== input.plan.digest) return { kind: "stale" };
  const live = studioArtifactInputDigest(state, "animatic");
  if (!live.ok) throw new StudioAnimaticRefused("invalid_sources", `the animatic's inputs are not current: ${live.reasons.join("; ")}`);
  if (input.inputDigest !== undefined && input.inputDigest !== live.digest) return { kind: "stale" };
  const inputDigest = input.inputDigest ?? live.digest;

  const current = await readStudioArtifact(rt.db, { ...address, artifactId: "animatic" });
  const base = current?.pointer.revision ?? null;
  const revision = (base ?? 0) + 1;
  const animatic = { artifactId: "animatic", revision, digest: build.timeline.digest };
  const measurement = studioAnimaticMeasurement({ build, outcome, animatic, plan: input.plan });
  const record: StudioAnimaticEvidenceRecord = parseStudioAnimaticEvidence({
    format: "studio-animatic-evidence-v1", planRevision: input.plan.revision, measurement, timeline: build.timeline.text,
    media: Object.fromEntries(Object.entries(build.files).map(([path, file]) => [path, { digest: file.digest, bytes: file.bytes, mediaType: file.mediaType }])),
    render: { renderId: input.renderId, program: { digest: program.digest, bytes: program.bytes, mediaType: program.mediaType } },
  }, build.timeline.digest);

  const stored = await withArtifactScope({ untilMs: Date.now() + STORE_WINDOW_MS }, () =>
    rt.media.store.put({ ...address, unitId: "animatic", operation: input.renderId }, build.timeline.bytes, "application/json"));
  if (stored.digest !== build.timeline.digest) throw new StateConflict("the stored timeline differs from the timeline that was built");

  let written: StudioRevision;
  try {
    written = await writeStudioArtifact(rt.db, {
      ...address, artifactId: "animatic", type: "animatic", baseRevision: base, content: null, digest: build.timeline.digest,
      author: { kind: "system", component: "studio.animatic" }, origin: "transform", summary: "Animatic",
      inputs: [...input.inputs], inputDigest,
    lineage: input.inputs.length > 0 ? { from: "sources", refs: input.inputs } : { from: "no_recording_content" },}, {
      ...(rt.clock === undefined ? {} : { clock: rt.clock }),
      expectedEpoch: epoch,
      guard: async (tx) => {
        // Every read first, then the writes: the item and each input are read in the transaction that installs the revision.
        const [standing, ...pointers] = await Promise.all([
          tx.get<unknown>(studioAnimaticWorkPath(address)),
          ...input.inputs.map((ref) => tx.get<StudioPointer>(studioArtifactPointerPath(address.accountId, address.productionId, ref.artifactId))),
        ]);
        if (input.work !== undefined && (standing === null || workSchema.parse(standing).workId !== input.work.workId)) throw new StudioAnimaticCommitRefused("settled");
        if (pointers.some((pointer, index) => pointer === null || pointer.revision !== input.inputs[index]!.revision || pointer.digest !== input.inputs[index]!.digest)) throw new StudioAnimaticCommitRefused("stale");
        if (input.work !== undefined) tx.delete(studioAnimaticWorkPath(address));
        tx.create(studioAnimaticEvidencePath(address, revision), record);
      },
    });
  } catch (error) {
    if (error instanceof StudioAnimaticCommitRefused) return { kind: error.outcome };
    // The base moved because another advancement recorded this very render first: its commit settled the item.
    if (error instanceof StudioArtifactConflict && input.work !== undefined) {
      const standing = await readWork(rt.db, address);
      if (standing === null || standing.workId !== input.work.workId) return { kind: "settled" };
    }
    throw error;
  }
  if (written.revision !== revision) throw new StateConflict("the animatic revision moved while it was written");
  const review = await requestStudioReviewMedia(rt, address, studioAnimaticReviewSource(record, { productionId: address.productionId, version: revision }), null, undefined, epoch);
  return { kind: "recorded", revision: written, review };
}

const fileSchema = z.object({ digest: digestSchema, bytes: z.number().int().positive(), mediaType: z.string().min(1).max(200) }).strict();
const workSchema = z.object({
  format: z.literal("studio-animatic-work-v2"),
  workId: z.string().regex(/^[0-9a-f]{32}$/),
  epoch: z.string().min(1).max(200).nullable(),
  renderId: z.string().regex(/^render_[0-9a-f]{32}$/),
  version: z.number().int().positive(),
  plan: z.object({ revision: z.number().int().positive(), digest: digestSchema, fps: z.number().int().positive() }).strict(),
  inputs: z.array(artifactRefSchema),
  inputDigest: digestSchema,
  sources: z.object({
    productionId: z.string().min(1),
    plan: z.object({ revision: z.number().int().positive(), digest: digestSchema, fps: z.number().int().positive(), width: z.number().int().positive(), height: z.number().int().positive() }).strict(),
    shots: z.array(z.object({ shotId: z.string().min(1), frames: z.number().int().positive(), clip: fileSchema }).strict()),
    joins: z.array(z.object({ method: z.enum(["cut", "dissolve", "effect"]), effect: z.enum(TRANSITION_EFFECT_KINDS).optional(), frames: z.number().int().nonnegative() }).strict()).optional(),
    lines: z.array(z.object({ lineId: z.string().min(1), startFrame: z.number().int().nonnegative(), frames: z.number().int().positive(), audio: fileSchema, speakerId: z.string().min(1), text: z.string() }).strict()),
    score: fileSchema.nullable(),
  }).strict(),
}).strict();

/** What the maker keeps between the request of a render and the record of its result: the sources the render ran on, and who may record it. */
export interface StudioAnimaticWork {
  readonly format: "studio-animatic-work-v2";
  /** Names this item. The record settles exactly this one. */
  readonly workId: string;
  /** The work epoch the item was started under. Only a call under the same epoch records it. */
  readonly epoch: string | null;
  readonly renderId: string;
  /** The `animatic` revision the render is for. */
  readonly version: number;
  readonly plan: { readonly revision: number; readonly digest: string; readonly fps: number };
  readonly inputs: readonly ArtifactRef[];
  /** The graph's input digest for the animatic when the sources were read. The revision carries it. */
  readonly inputDigest: string;
  readonly sources: StudioAnimaticSources;
}
async function readWork(db: StudioReader, address: StudioAddress): Promise<StudioAnimaticWork | null> {
  const raw = await db.get<unknown>(studioAnimaticWorkPath(address));
  return raw === null ? null : workSchema.parse(raw);
}

export type StudioAnimaticProgress =
  | { readonly kind: "held"; readonly reason: "plan_unavailable" | "sources_missing" | "tools_unavailable" | "render_unavailable" | "render_failed" | "review_failed"; readonly detail: string }
  /** A scratch narration or the temporary score was started; the animatic waits for it. */
  | { readonly kind: "queued"; readonly actionId: string }
  | { readonly kind: "rendering"; readonly renderId: string }
  | { readonly kind: "recorded"; readonly revision: number }
  | { readonly kind: "screening"; readonly version: number }
  | { readonly kind: "waiting"; readonly detail: string };

const STUDY_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
type StudyType = (typeof STUDY_TYPES)[number];

/** One shot's picture: its study held for the shot's frames, made by the declared `image-to-video` command. */
async function makeClip(rt: StudioAnimaticMakeRuntime, address: StudioAddress, input: {
  readonly shotId: string; readonly study: { readonly digest: string; readonly bytes: number; readonly mediaType: StudyType };
  readonly frames: number; readonly fps: number; readonly width: number; readonly height: number; readonly runId: string; readonly expectedEpoch: string | null;
}): Promise<StudioAnimaticFile | null> {
  if (rt.tools === undefined) return null;
  const { width, height } = input;
  const job: StudioRenderJob = {
    schemaVersion: 1, jobId: `animatic_${randomBytes(16).toString("hex")}`, command: "ffmpeg/image-to-video",
    params: { fps: input.fps, input: "study", filter: `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`, frames: input.frames, output: "clip.mp4" },
    inputs: [{ name: "study", digest: input.study.digest, bytes: input.study.bytes, mediaType: input.study.mediaType }], deadlineMs: 600000,
  };
  const outcome = await rt.tools.run(address, job, { unitId: `animatic/${input.shotId}`, operation: input.runId }, input.expectedEpoch);
  const output = outcome.outputs[0];
  return outcome.status === "ok" && outcome.outputs.length === 1 && output !== undefined ? { digest: output.digest, bytes: output.bytes, mediaType: "video/mp4" } : null;
}

/** Whether the production's animatic is the render of its current plan, and its inputs are current. */
export function studioAnimaticCurrent(state: StudioBindingState): boolean {
  const animatic = state.artifacts.get("animatic");
  return animatic?.animatic !== undefined && state.plan.ok && animatic.animatic.measurement.plan.digest === state.plan.digest && studioArtifactCurrency(state, "animatic").current;
}

/**
 * One step toward the animatic: start the scratch narration or the temporary score that is missing, or, with every source
 * in the store, make a picture for each shot, build the plan and the timeline, and request the render. The render's result
 * is recorded by `advanceStudioAnimatic`. Nothing here decides a gate.
 *
 * The step runs under one work epoch, checked before anything is read or started. The render is requested under it, and the
 * work item that remembers the render carries it, so only a call under the same epoch records the result. A second call
 * while an item stands starts nothing: the item stands.
 */
export async function makeStudioAnimatic(rt: StudioAnimaticMakeRuntime, address: StudioAddress, options: StudioAnimaticOptions = {}): Promise<StudioAnimaticProgress> {
  const epoch = await studioAnimaticEpoch(rt.db, address, options.expectedEpoch);
  const standing = await readWork(rt.db, address);
  if (standing !== null) {
    return standing.epoch === epoch ? { kind: "rendering", renderId: standing.renderId }
      : { kind: "waiting", detail: "The animatic's render was started before the production was paused. Advance it to start it again." };
  }
  const state = await loadStudioBindingState(rt.db, address, rt.release ?? STUDIO_GATE_RELEASE());
  if (!state.plan.ok) return { kind: "held", reason: "plan_unavailable", detail: "The shot plan is unavailable." };
  const plan = state.plan.plan;
  const planArtifact = state.artifacts.get("production-plan");
  if (planArtifact === undefined) return { kind: "held", reason: "plan_unavailable", detail: "The shot plan is unavailable." };
  // Nothing is started that the animatic could not finish: the scratch narration and the score cost, so the tools and the renderer are checked first.
  if (rt.tools === undefined) return { kind: "held", reason: "tools_unavailable", detail: "No tool runner is configured to make the pictures." };
  if (rt.editorial === undefined) return { kind: "held", reason: "render_unavailable", detail: "No editorial renderer is configured." };
  const lines = studioProductionVoiceLines(plan).filter((line) => line.startFrame !== null);
  const needed = [...lines.map((line) => `scratch-narration/${line.id}`), "temp-score"];
  const stale = needed.filter((id) => state.artifacts.get(id) === undefined || !studioArtifactCurrency(state, id).current);
  if (stale.length > 0) {
    let started: Awaited<ReturnType<typeof makeStudioAnimaticSources>>;
    try { started = await makeStudioAnimaticSources(rt, address, { expectedWorkEpoch: epoch, requireGreenlight: options.requireGreenlight === true }); }
    catch (error) {
      if (error instanceof StudioGreenlightGone) return GREENLIGHT_GONE;
      throw error;
    }
    return started.kind === "queued" ? started : { kind: "held", reason: "sources_missing", detail: started.kind === "waiting" ? started.reason : `${stale.join(", ")} is not current.` };
  }
  const inputDigest = studioArtifactInputDigest(state, "animatic");
  if (!inputDigest.ok) return { kind: "held", reason: "sources_missing", detail: `The animatic's inputs are not current: ${inputDigest.reasons.join("; ")}` };
  const stored = async (artifactId: string) => {
    const artifact = state.artifacts.get(artifactId);
    if (artifact === undefined) return null;
    const media = await rt.media.store.stat(address, artifact.digest);
    return media === null ? null : { ref: { artifactId, revision: artifact.revision, digest: artifact.digest }, media };
  };
  const refs: ArtifactRef[] = [{ artifactId: planArtifact.artifactId, revision: planArtifact.revision, digest: planArtifact.digest }];
  const narration: StudioAnimaticSources["lines"][number][] = [];
  for (const line of lines) {
    const found = await stored(`scratch-narration/${line.id}`);
    if (found === null || found.media.durationSeconds === null || found.media.durationSeconds <= 0) return { kind: "held", reason: "sources_missing", detail: `The scratch narration of ${line.id} is not in the store with a measured length.` };
    refs.push(found.ref);
    narration.push({
      lineId: line.id, startFrame: line.startFrame!, frames: Math.max(1, Math.floor(found.media.durationSeconds * plan.fps)),
      audio: { digest: found.media.digest, bytes: found.media.bytes, mediaType: found.media.mediaType }, speakerId: line.speakerId, text: line.text,
    });
  }
  const score = await stored("temp-score");
  if (score === null) return { kind: "held", reason: "sources_missing", detail: "The temporary score is not in the store." };
  refs.push(score.ref);
  const size = studioAnimaticFrameSize(plan.aspectRatio);
  const runId = `animatic-${randomBytes(8).toString("hex")}`;
  // The authored transitions, as the editor's working intent says them: a contract match or a held generated bridge is a hard cut here, as it
  // is drawn nowhere until its check is armed. A pair with none is a cut.
  const listed = studioJoinsOf(plan, state.artifacts).joins;
  const joins: StudioAnimaticJoin[] = [];
  for (const [index, shot] of plan.shots.slice(1).entries()) {
    const found = listed.find((join) => join.from === plan.shots[index]!.id && join.to === shot.id);
    if (found === undefined) { joins.push({ method: "cut", frames: 0 }); continue; }
    const normalized = studioCutJoinOf(found);
    if (normalized.state === "held") { joins.push({ method: "cut", frames: 0 }); continue; }
    const drawn = normalized.picture;
    if (drawn === null) return { kind: "held", reason: "sources_missing", detail: `The join from ${found.from} to ${found.to} cannot be drawn in the animatic.` };
    if (found.kind === "intent") {
      const intent = state.artifacts.get(`transition-intent/${found.from}~${found.to}`)!;
      refs.push({ artifactId: intent.artifactId, revision: intent.revision, digest: intent.digest });
    }
    joins.push(drawn.method === "effect" ? { method: "effect", effect: drawn.effect, frames: drawn.frames } : { method: drawn.method, frames: drawn.frames });
  }
  const shots: StudioAnimaticSources["shots"][number][] = [];
  for (const [index, shot] of plan.shots.entries()) {
    const found = await stored(`board-study/${shot.id}`);
    const type = found?.media.mediaType;
    if (found === null || !(STUDY_TYPES as readonly string[]).includes(type!)) return { kind: "held", reason: "sources_missing", detail: `Shot ${shot.id} has no sketch in the store.` };
    refs.push(found.ref);
    const clip = await makeClip(rt, address, {
      shotId: shot.id, study: { digest: found.media.digest, bytes: found.media.bytes, mediaType: type as StudyType }, fps: plan.fps,
      // The clip holds the shot's frames and the half of each join that lands on it, so the program keeps the plan's own length.
      frames: studioAnimaticClipFrames(shot.targetFrames, index === 0 ? 0 : joins[index - 1]!.frames, joins[index]?.frames ?? 0),
      ...size, runId, expectedEpoch: epoch,
    });
    if (clip === null) return { kind: "held", reason: "tools_unavailable", detail: `The picture of shot ${shot.id} could not be made.` };
    shots.push({ shotId: shot.id, frames: shot.targetFrames, clip });
  }
  const sources: StudioAnimaticSources = {
    productionId: address.productionId, plan: { revision: planArtifact.revision, digest: state.plan.digest, fps: plan.fps, ...size },
    shots, joins, lines: narration, score: { digest: score.media.digest, bytes: score.media.bytes, mediaType: score.media.mediaType },
  };
  let build: StudioAnimaticBuild;
  try { build = buildStudioAnimatic(sources); }
  catch (error) { if (error instanceof StudioAnimaticRefused) return { kind: "held", reason: "sources_missing", detail: error.message }; throw error; }
  // The revision observed with the state this call decided on, before anything was built: the install is refused when another recorded one since.
  const version = (state.artifacts.get("animatic")?.revision ?? 0) + 1;
  const requested = await requestEditorialRender({ db: rt.db, ...(rt.clock === undefined ? {} : { clock: rt.clock }), media: rt.media, editorial: rt.editorial }, address, {
    kind: "cut", subject: { stageId: "animatic", version, candidateId: null },
    plan: build.program, inputs: refs, writes: null, timeline: null,
  }, { expectedEpoch: epoch });
  const work: StudioAnimaticWork = {
    format: "studio-animatic-work-v2", workId: randomBytes(16).toString("hex"), epoch, renderId: requested.renderId, version,
    plan: { revision: planArtifact.revision, digest: state.plan.digest, fps: plan.fps }, inputs: refs, inputDigest: inputDigest.digest, sources,
  };
  const now = (rt.clock ?? Date.now)();
  const kept = await rt.db.transaction(async (tx) => {
    await assertStudioWorkActive(tx, address, epoch);
    // The animatic recorded since this call read it settles the render it prepared: a render already recorded is not installed again under a new item.
    const pointer = await tx.get<StudioPointer>(studioArtifactPointerPath(address.accountId, address.productionId, "animatic"));
    if ((pointer?.revision ?? 0) + 1 !== version) return null;
    const raw = await tx.get<unknown>(studioAnimaticWorkPath(address));
    const existing = raw === null ? null : workSchema.parse(raw);
    // The production stays in the work index while the item stands, so the sweep records a render that finishes in another process.
    const open = await prepareStudioOpenWork(tx, address, now);
    // Another call that began under this epoch kept its item first: it stands, and this render is the same render (or an orphan nobody records).
    if (existing !== null && existing.epoch === epoch) return existing;
    tx.set(studioAnimaticWorkPath(address), workSchema.parse(work));
    open();
    return work;
  });
  if (kept === null) return { kind: "waiting", detail: "The animatic was recorded while its render was being prepared." };
  return { kind: "rendering", renderId: kept.renderId };
}

/** Drops exactly this work item, if it still stands. */
async function dropWork(rt: StudioAnimaticMakeRuntime, address: StudioAddress, workId: string, epoch: string | null): Promise<void> {
  await rt.db.transaction(async (tx) => {
    await assertStudioWorkActive(tx, address, epoch);
    const raw = await tx.get<unknown>(studioAnimaticWorkPath(address));
    if (raw === null || workSchema.parse(raw).workId !== workId) return;
    tx.delete(studioAnimaticWorkPath(address));
  });
}

/**
 * The work item's next step, or null when the item is gone and the animatic is read from the production's state instead.
 * An item started under another epoch is dropped: no call under this one may record what the old epoch began.
 */
async function advanceWork(rt: StudioAnimaticMakeRuntime, address: StudioAddress, work: StudioAnimaticWork, epoch: string | null, requireGreenlight: StudioAnimaticOptions["requireGreenlight"]): Promise<StudioAnimaticProgress | null> {
  if (work.epoch !== epoch) {
    await dropWork(rt, address, work.workId, epoch);
    return null;
  }
  const render = await readEditorialRender(rt.db, address, work.renderId);
  if (render === null || render.state === "queued" || render.state === "running") {
    if (render !== null && rt.editorial !== undefined) {
      // The same request again: a record that was never started, or whose run died, is started again. A fresh one changes nothing.
      await requestEditorialRender({ db: rt.db, ...(rt.clock === undefined ? {} : { clock: rt.clock }), media: rt.media, editorial: rt.editorial }, address, {
        kind: "cut", subject: { stageId: "animatic", version: work.version, candidateId: null },
        plan: buildStudioAnimatic(work.sources).program, inputs: work.inputs, writes: null, timeline: null,
      }, { expectedEpoch: work.epoch });
    }
    return { kind: "waiting", detail: "The animatic is rendering." };
  }
  if (render.state === "failed" || render.outcome === null || render.outcome.status !== "ok") {
    await dropWork(rt, address, work.workId, epoch);
    return { kind: "held", reason: "render_failed", detail: render.failure?.detail ?? render.outcome?.detail ?? "The render did not finish." };
  }
  const recorded = await recordStudioAnimatic(rt, address, {
    build: buildStudioAnimatic(work.sources), plan: work.plan, renderId: work.renderId, inputs: work.inputs, inputDigest: work.inputDigest,
    work: { workId: work.workId }, expectedEpoch: epoch,
  });
  if (recorded.kind === "recorded") return { kind: "recorded", revision: recorded.revision.revision };
  if (recorded.kind === "settled") return null;
  // A source moved while the render ran: what it made answers older inputs. The item is dropped and the animatic is made again.
  await dropWork(rt, address, work.workId, epoch);
  return makeStudioAnimatic(rt, address, { expectedEpoch: epoch, requireGreenlight });
}

/**
 * The animatic's review copy, asked for again when the first request did not land: the same source is the same copy, so
 * asking is safe whenever the copy is not finished. "finished", "failed" for good, or "preparing".
 */
async function reviewCopyOf(rt: StudioAnimaticMakeRuntime, address: StudioAddress, animatic: { readonly revision: number; readonly digest: string }, epoch: string | null): Promise<"finished" | "failed" | "preparing"> {
  const read = await studioReviewMediaFor(rt.db, address, "animatic", animatic.revision);
  if (read?.state.state === "finished") return "finished";
  const evidence = await readStudioAnimaticEvidence(rt.db, address, animatic.revision, animatic.digest);
  if (evidence === null) return "failed";
  const requested = await requestStudioReviewMedia(rt, address, studioAnimaticReviewSource(evidence, { productionId: address.productionId, version: animatic.revision }), null, undefined, epoch);
  if (requested.state.state === "finished") return "finished";
  return requested.state.state === "failed" ? "failed" : "preparing";
}

/**
 * The animatic's next step, wherever it stands: record a finished render, start the next source or the render, ask again for
 * a review copy that was never made, or open the screening when the animatic is current and its review copy is finished.
 * Safe to call again at any time, and from any number of callers at once: a render is recorded once, the copy is asked for
 * once per source, and the screening names the screeners invited now. The wake after a render finishes, the sweep, and each
 * act the studio runs call it.
 *
 * It works under one work epoch (the caller's, or the one in force), checked first. A render started under another epoch
 * is dropped and made again under this one.
 */
export async function advanceStudioAnimatic(rt: StudioAnimaticMakeRuntime, address: StudioAddress, options: StudioAnimaticOptions = {}): Promise<StudioAnimaticProgress> {
  const epoch = await studioAnimaticEpoch(rt.db, address, options.expectedEpoch);
  const work = await readWork(rt.db, address);
  if (work !== null) {
    const progress = await advanceWork(rt, address, work, epoch, options.requireGreenlight);
    if (progress !== null) return progress;
  }
  const state = await loadStudioBindingState(rt.db, address, rt.release ?? STUDIO_GATE_RELEASE());
  if (!studioAnimaticCurrent(state)) return makeStudioAnimatic(rt, address, { expectedEpoch: epoch, requireGreenlight: options.requireGreenlight });
  const animatic = state.artifacts.get("animatic")!;
  const copy = await reviewCopyOf(rt, address, animatic, epoch);
  if (copy === "failed") return { kind: "held", reason: "review_failed", detail: "The review copy of the animatic could not be made." };
  if (copy === "preparing") return { kind: "waiting", detail: "The review copy is still being prepared." };
  const reads = { release: rt.release ?? STUDIO_GATE_RELEASE(), agentGrants: [] };
  const owner = { kind: "person" as const, accountId: address.accountId };
  for (let attempt = 0; ; attempt++) {
    let snapshot: Awaited<ReturnType<typeof studioRoundStanding>>;
    try { snapshot = await studioRoundStanding(rt, address, owner, SCREENING_ROUND, reads); }
    catch (error) {
      // A decision or an invitation landed while the round was being read: read it again.
      if ((error instanceof StudioStageCallRefused || error instanceof StudioRoundRefused) && error.code === "view_changed" && attempt < 2) continue;
      throw error;
    }
    const { view, standing } = snapshot;
    // The version shows itself to the people it names when it opens, so an undecided version stands only for the screeners it was
    // opened for, and is opened again when they change. A version that holds a decision stands as decided, whoever signed it and
    // whether or not they are named now: an invitation or a withdrawal does not void a call made on what that person watched.
    // The view, the roster and the opening's token are one snapshot, so a signature cannot be seen by one read and missed by another.
    const named = standing.frozen !== null && standing.frozen.length === standing.live.length && standing.frozen.every((id, index) => id === standing.live[index]);
    if (view.version !== null && (named || standing.current.decisions > 0)) return { kind: "screening", version: view.version.version };
    if (standing.live.length === 0) return { kind: "waiting", detail: "No screener is invited yet." };
    try { return { kind: "screening", version: (await openStudioScreening(rt, address, { expectedEpoch: epoch, replaces: standing.current })).version }; }
    catch (error) {
      if (error instanceof StudioRoundRefused && error.code === "not_ready") return { kind: "waiting", detail: "The review copy is still being prepared." };
      // Another call opened it, or a screener decided it, while this one was deciding to open: decide again on what stands now. What stands is never replaced.
      if ((error instanceof StudioRoundRefused || error instanceof StudioStageCallRefused) && error.code === "view_changed" && attempt < 2) continue;
      throw error;
    }
  }
}

/**
 * The wake after an editorial render finishes: a local stack passes this to `localEditorialJobs`. A render for another
 * stage, or a runtime with no media, is left alone. The wake advances under the epoch the render was requested under: a
 * production paused or resumed since is not advanced by the old epoch, and its next act or sweep advances it under the new
 * one. The deployed job runs in its own process with no studio runtime, so its wake is the work sweep (`resumeStudioAnimatic`).
 */
export function studioAnimaticWake(runtime: () => StudioRuntime): (target: StudioAddress & { readonly renderId: string }) => Promise<void> {
  return async (target) => {
    const rt = runtime();
    if (rt.media === undefined) return;
    const render = await readEditorialRender(rt.db, target, target.renderId);
    if (render === null || render.subject.stageId !== "animatic") return;
    try {
      const address = { accountId: target.accountId, productionId: target.productionId };
      await advanceStudioAnimatic({ ...rt, media: rt.media }, address, { expectedEpoch: render.workEpoch, requireGreenlight: true });
    } catch (error) {
      if (!(error instanceof StudioWorkStopped)) throw error;
    }
  };
}
