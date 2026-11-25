import { randomBytes } from "node:crypto";
import { z } from "zod";
import { withArtifactScope } from "../../../../core/src/gcs-store.ts";
import { artifactRefSchema, digestSchema, type ArtifactRef } from "../../../../core/src/studio/common.ts";
import type { StudioRevision } from "../../../../core/src/studio/revision.ts";
import { hostedProductionPath, StateConflict, type StateDatabase } from "../production-state.ts";
import type { StudioRenderJob } from "./agent-ports.ts";
import { buildStudioAnimatic, studioAnimaticFrameSize, studioAnimaticMeasurement, studioAnimaticReviewSource, StudioAnimaticRefused, type StudioAnimaticBuild, type StudioAnimaticFile, type StudioAnimaticSources } from "./animatic.ts";
import { parseStudioAnimaticEvidence, studioAnimaticEvidencePath, type StudioAnimaticEvidenceRecord } from "./animatic-record.ts";
import { readStudioArtifact, writeStudioArtifact } from "./artifact-store.ts";
import { studioDigest, type StudioRuntime } from "./contract.ts";
import { loadStudioBindingState } from "./controller.ts";
import type { StudioAddress } from "./controller-core.ts";
import { readEditorialRender, requestEditorialRender } from "./editorial/renders.ts";
import { studioArtifactCurrency, studioArtifactInputDigest } from "./graph.ts";
import { makeStudioAnimaticSources } from "./intent-generation.ts";
import type { StudioMediaRuntime } from "./media-ports.ts";
import { studioProductionVoiceLines } from "./production-audio.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";
import { assertStudioWorkActive } from "./resume-hold.ts";
import { requestStudioReviewMedia, type StudioReviewMediaRequestResult } from "./review-media.ts";
import { StudioRoundRefused, studioEligibleReviewers, studioRoundView } from "./rounds.ts";
import { openStudioScreening, SCREENING_ROUND } from "./screening.ts";

/** How long the timeline file may take to reach the store: the same bound a render's own files have. */
const STORE_WINDOW_MS = 10 * 60 * 1000;

export type StudioAnimaticMakeRuntime = StudioRuntime & { readonly media: StudioMediaRuntime };

export interface StudioAnimaticRecordInput {
  /** What was rendered: the timeline file and the plan the renderer ran. */
  readonly build: StudioAnimaticBuild;
  /** The production plan the sources were read from. The animatic is recorded only while it is still the current plan. */
  readonly plan: { readonly revision: number; readonly digest: string; readonly fps: number };
  readonly renderId: string;
  /** The artifacts the animatic was made from, kept on its revision. */
  readonly inputs: readonly ArtifactRef[];
  readonly expectedEpoch?: string | null;
}

export type StudioAnimaticRecorded =
  | { readonly kind: "recorded"; readonly revision: StudioRevision; readonly review: StudioReviewMediaRequestResult }
  /** The plan moved after the sources were read, so what was rendered answers an older plan. Nothing was written. */
  | { readonly kind: "stale" };

/**
 * Records a finished render as the `animatic`: the OTIO timeline into the store, then one transaction writing the revision
 * and the evidence sidecar that carries the measurement. The revision's digest is the timeline file's, so the gate reads
 * the bytes it judges. The review copy is requested once the revision stands; the screening opens when that copy is finished.
 */
export async function recordStudioAnimatic(rt: StudioAnimaticMakeRuntime, address: StudioAddress, input: StudioAnimaticRecordInput): Promise<StudioAnimaticRecorded> {
  const { build } = input;
  const render = await readEditorialRender(rt.db, address, input.renderId);
  if (render === null || render.state !== "finished" || render.outcome === null || render.outcome.status !== "ok") throw new StudioAnimaticRefused("invalid_sources", "the render has not finished");
  if (render.kind !== "cut" || render.planDigest !== studioDigest(build.program)) throw new StudioAnimaticRefused("invalid_sources", "the render is of another plan");
  const outcome = render.outcome;
  const program = outcome.outputs.find((output) => output.name === "program");
  if (program === undefined) throw new StudioAnimaticRefused("invalid_sources", "the render made no program");

  const state = await loadStudioBindingState(rt.db, address, rt.release ?? STUDIO_GATE_RELEASE);
  if (!state.plan.ok || state.plan.digest !== input.plan.digest) return { kind: "stale" };
  const inputDigest = studioArtifactInputDigest(state, "animatic");
  if (!inputDigest.ok) throw new StudioAnimaticRefused("invalid_sources", `the animatic's inputs are not current: ${inputDigest.reasons.join("; ")}`);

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

  const written = await writeStudioArtifact(rt.db, {
    ...address, artifactId: "animatic", type: "animatic", baseRevision: base, content: null, digest: build.timeline.digest,
    author: { kind: "system", component: "studio.animatic" }, origin: "transform", summary: "Animatic",
    inputs: [...input.inputs], inputDigest: inputDigest.digest,
  }, {
    ...(rt.clock === undefined ? {} : { clock: rt.clock }),
    ...(input.expectedEpoch === undefined ? {} : { expectedEpoch: input.expectedEpoch }),
    guard: async (tx) => { tx.create(studioAnimaticEvidencePath(address, revision), record); },
  });
  if (written.revision !== revision) throw new StateConflict("the animatic revision moved while it was written");
  const review = await requestStudioReviewMedia(rt, address, studioAnimaticReviewSource(record, { productionId: address.productionId, version: revision }), null, undefined, input.expectedEpoch);
  return { kind: "recorded", revision: written, review };
}

const fileSchema = z.object({ digest: digestSchema, bytes: z.number().int().positive(), mediaType: z.string().min(1).max(200) }).strict();
const workSchema = z.object({
  format: z.literal("studio-animatic-work-v1"),
  renderId: z.string().regex(/^render_[0-9a-f]{32}$/),
  plan: z.object({ revision: z.number().int().positive(), digest: digestSchema, fps: z.number().int().positive() }).strict(),
  inputs: z.array(artifactRefSchema),
  sources: z.object({
    productionId: z.string().min(1),
    plan: z.object({ revision: z.number().int().positive(), digest: digestSchema, fps: z.number().int().positive(), width: z.number().int().positive(), height: z.number().int().positive() }).strict(),
    shots: z.array(z.object({ shotId: z.string().min(1), frames: z.number().int().positive(), clip: fileSchema }).strict()),
    lines: z.array(z.object({ lineId: z.string().min(1), startFrame: z.number().int().nonnegative(), frames: z.number().int().positive(), audio: fileSchema, speakerId: z.string().min(1), text: z.string() }).strict()),
    score: fileSchema.nullable(),
  }).strict(),
}).strict();

/** What the maker keeps between the request of a render and the record of its result: the sources the render ran on. */
export interface StudioAnimaticWork {
  readonly format: "studio-animatic-work-v1";
  readonly renderId: string;
  readonly plan: { readonly revision: number; readonly digest: string; readonly fps: number };
  readonly inputs: readonly ArtifactRef[];
  readonly sources: StudioAnimaticSources;
}
const workPath = (address: StudioAddress): string => `${hostedProductionPath(address.accountId, address.productionId)}/animaticWork/current`;
async function readWork(db: Pick<StateDatabase, "get">, address: StudioAddress): Promise<StudioAnimaticWork | null> {
  const raw = await db.get<unknown>(workPath(address));
  return raw === null ? null : workSchema.parse(raw);
}

export type StudioAnimaticProgress =
  | { readonly kind: "held"; readonly reason: "plan_unavailable" | "sources_missing" | "tools_unavailable" | "render_unavailable" | "render_failed"; readonly detail: string }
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

/**
 * One step toward the animatic: start the scratch narration or the temporary score that is missing, or, with every source
 * in the store, make a picture for each shot, build the plan and the timeline, and request the render. The render's result
 * is recorded by `advanceStudioAnimatic`. Nothing here decides a gate.
 */
export async function makeStudioAnimatic(rt: StudioAnimaticMakeRuntime, address: StudioAddress, options: { readonly expectedEpoch?: string | null } = {}): Promise<StudioAnimaticProgress> {
  const state = await loadStudioBindingState(rt.db, address, rt.release ?? STUDIO_GATE_RELEASE);
  if (!state.plan.ok) return { kind: "held", reason: "plan_unavailable", detail: "The shot plan is unavailable." };
  const plan = state.plan.plan;
  const planArtifact = state.artifacts.get("production-plan");
  if (planArtifact === undefined) return { kind: "held", reason: "plan_unavailable", detail: "The shot plan is unavailable." };
  const lines = studioProductionVoiceLines(plan).filter((line) => line.startFrame !== null);
  const needed = [...lines.map((line) => `scratch-narration/${line.id}`), "temp-score"];
  const stale = needed.filter((id) => state.artifacts.get(id) === undefined || !studioArtifactCurrency(state, id).current);
  if (stale.length > 0) {
    const started = await makeStudioAnimaticSources(rt, address, options.expectedEpoch === undefined ? {} : { expectedWorkEpoch: options.expectedEpoch });
    return started.kind === "queued" ? started : { kind: "held", reason: "sources_missing", detail: started.kind === "waiting" ? started.reason : `${stale.join(", ")} is not current.` };
  }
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
  if (rt.tools === undefined) return { kind: "held", reason: "tools_unavailable", detail: "No tool runner is configured to make the pictures." };
  if (rt.editorial === undefined) return { kind: "held", reason: "render_unavailable", detail: "No editorial renderer is configured." };
  const size = studioAnimaticFrameSize(plan.aspectRatio);
  const runId = `animatic-${randomBytes(8).toString("hex")}`;
  const shots: StudioAnimaticSources["shots"][number][] = [];
  for (const shot of plan.shots) {
    const found = await stored(`board-study/${shot.id}`);
    const type = found?.media.mediaType;
    if (found === null || !(STUDY_TYPES as readonly string[]).includes(type!)) return { kind: "held", reason: "sources_missing", detail: `Shot ${shot.id} has no sketch in the store.` };
    refs.push(found.ref);
    const clip = await makeClip(rt, address, {
      shotId: shot.id, study: { digest: found.media.digest, bytes: found.media.bytes, mediaType: type as StudyType }, frames: shot.targetFrames, fps: plan.fps,
      ...size, runId, expectedEpoch: options.expectedEpoch ?? null,
    });
    if (clip === null) return { kind: "held", reason: "tools_unavailable", detail: `The picture of shot ${shot.id} could not be made.` };
    shots.push({ shotId: shot.id, frames: shot.targetFrames, clip });
  }
  const sources: StudioAnimaticSources = {
    productionId: address.productionId, plan: { revision: planArtifact.revision, digest: state.plan.digest, fps: plan.fps, ...size },
    shots, lines: narration, score: { digest: score.media.digest, bytes: score.media.bytes, mediaType: score.media.mediaType },
  };
  let build: StudioAnimaticBuild;
  try { build = buildStudioAnimatic(sources); }
  catch (error) { if (error instanceof StudioAnimaticRefused) return { kind: "held", reason: "sources_missing", detail: error.message }; throw error; }
  const current = await readStudioArtifact(rt.db, { ...address, artifactId: "animatic" });
  const requested = await requestEditorialRender({ db: rt.db, ...(rt.clock === undefined ? {} : { clock: rt.clock }), media: rt.media, editorial: rt.editorial }, address, {
    kind: "cut", subject: { stageId: "animatic", version: (current?.pointer.revision ?? 0) + 1, candidateId: null },
    plan: build.program, inputs: refs, writes: null, timeline: null,
  });
  const work: StudioAnimaticWork = { format: "studio-animatic-work-v1", renderId: requested.renderId, plan: { revision: planArtifact.revision, digest: state.plan.digest, fps: plan.fps }, inputs: refs, sources };
  await rt.db.transaction(async (tx) => {
    await assertStudioWorkActive(tx, address, options.expectedEpoch);
    tx.set(workPath(address), workSchema.parse(work));
  });
  return { kind: "rendering", renderId: requested.renderId };
}

/**
 * The animatic's next step, wherever it stands: record a finished render, start the next source or the render, or open
 * the screening when the animatic is current and its review copy is finished. Safe to call again at any time; the wake
 * after a render finishes, and each act the studio runs, call it.
 */
export async function advanceStudioAnimatic(rt: StudioAnimaticMakeRuntime, address: StudioAddress, options: { readonly expectedEpoch?: string | null } = {}): Promise<StudioAnimaticProgress> {
  const epoch = options.expectedEpoch === undefined ? {} : { expectedEpoch: options.expectedEpoch };
  const clear = () => rt.db.transaction(async (tx) => { await assertStudioWorkActive(tx, address, options.expectedEpoch); tx.delete(workPath(address)); });
  const work = await readWork(rt.db, address);
  if (work !== null) {
    const render = await readEditorialRender(rt.db, address, work.renderId);
    if (render === null || render.state === "queued" || render.state === "running") return { kind: "waiting", detail: "The animatic is rendering." };
    if (render.state === "failed" || render.outcome === null || render.outcome.status !== "ok") {
      await clear();
      return { kind: "held", reason: "render_failed", detail: render.failure?.detail ?? render.outcome?.detail ?? "The render did not finish." };
    }
    const recorded = await recordStudioAnimatic(rt, address, { build: buildStudioAnimatic(work.sources), plan: work.plan, renderId: work.renderId, inputs: work.inputs, ...epoch });
    await clear();
    return recorded.kind === "stale" ? makeStudioAnimatic(rt, address, options) : { kind: "recorded", revision: recorded.revision.revision };
  }
  const state = await loadStudioBindingState(rt.db, address, rt.release ?? STUDIO_GATE_RELEASE);
  const animatic = state.artifacts.get("animatic");
  const current = animatic?.animatic !== undefined && state.plan.ok && animatic.animatic.measurement.plan.digest === state.plan.digest && studioArtifactCurrency(state, "animatic").current;
  if (!current) return makeStudioAnimatic(rt, address, options);
  const view = await studioRoundView(rt, address, { kind: "person", accountId: address.accountId }, SCREENING_ROUND, { release: rt.release ?? STUDIO_GATE_RELEASE, agentGrants: [] });
  if (view.version !== null) return { kind: "screening", version: view.version.version };
  // A review version shows itself to the people named when it opens, so it waits until someone is invited to screen.
  if ((studioEligibleReviewers(state.policy, "screening", address.accountId).screener ?? []).length === 0) return { kind: "waiting", detail: "No screener is invited yet." };
  try { return { kind: "screening", version: (await openStudioScreening(rt, address)).version }; }
  catch (error) {
    if (error instanceof StudioRoundRefused && error.code === "not_ready") return { kind: "waiting", detail: "The review copy is still being prepared." };
    throw error;
  }
}

/**
 * The wake after an editorial render finishes: a local stack passes this to `localEditorialJobs`. A render for another
 * stage, or a runtime with no media, is left alone. The deployed job runs in its own process with no studio runtime, so its
 * wake is the studio's next act or sweep calling `advanceStudioAnimatic`.
 */
export function studioAnimaticWake(runtime: () => StudioRuntime): (target: StudioAddress & { readonly renderId: string }) => Promise<void> {
  return async (target) => {
    const rt = runtime();
    if (rt.media === undefined) return;
    const render = await readEditorialRender(rt.db, target, target.renderId);
    if (render === null || render.subject.stageId !== "animatic") return;
    await advanceStudioAnimatic({ ...rt, media: rt.media }, { accountId: target.accountId, productionId: target.productionId });
  };
}
