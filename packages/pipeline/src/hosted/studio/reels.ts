import { loadStudioPack } from "./pack/load.ts";
import { randomBytes } from "node:crypto";
import type { ProductionPlanV3 } from "../../../../core/src/production-plan-v3.ts";

import type { ArtifactRef, ArtifactType } from "../../../../core/src/studio/common.ts";
import { validateSoundEdit } from "../../../../core/src/studio/documents/sound-edit.ts";
import { validateTimeline } from "../../../../core/src/studio/documents/timeline.ts";
import { validateStudioSourceLedger, type StudioSourceLedgerRecord, type StudioSourceLedgerWhat } from "../../../../core/src/studio/source-ledger.ts";
import { validateReviewSource, type StudioReviewSource } from "../../../../core/src/studio/review-media.ts";
import type { StudioPointer, StudioRevision } from "../../../../core/src/studio/revision.ts";
import { loadProviderCatalog } from "../provider-catalog.ts";
import { hostedProductionPath, StateConflict, type Production } from "../production-state.ts";
import { assertStateMutationBudget, StateValueIntegrityError } from "../state-values.ts";
import type { StudioRenderJob, StudioRenderOutcome, StudioToolOutputOwner } from "./agent-ports.ts";
import { loadStudioArtifacts, readStudioArtifact, studioArtifactFence, writeStudioArtifact } from "./artifact-store.ts";
import { readStudioProductionView } from "./controller.ts";
import { fenceStudioWorkDatabase, sameStudioCommitFence, studioCommitFence, type StudioAddress } from "./controller-core.ts";
import { studioArtifactPointerPath, type StudioArtifactSnapshot, type StudioBindingState, type StudioRuntime } from "./contract.ts";
import { graphStateOf } from "./evaluation.ts";
import { studioArtifactCurrency, studioArtifactInputDigest } from "./graph.ts";
import { isStudioState } from "./kind.ts";
import { STUDIO_REEL_SEGMENT_FILES, STUDIO_REEL_SEGMENTS, studioAudioJoinGraph, studioAudioSegmentGraph, studioPictureJoinGraph, studioPictureSegmentGraph, studioReelSampleOf } from "./l-prod-graphs.ts";
import { studioProductionScorePlan, studioProductionSoundBeds, studioProductionVoiceLines, type StudioAnimaticHoldTiming } from "./production-audio.ts";
import { ledgerRights } from "./production-rights.ts";
import { runStudioRenderJob } from "./render-receipt.ts";
import { requestStudioReviewMedia, type StudioReviewMediaRequestResult } from "./review-media.ts";
import { studioRightsCover } from "./rights-ledger.ts";
import { studioRepeatedInputName } from "./tools.ts";
const MEDIA_KIND: Readonly<Record<string, StudioSourceLedgerWhat>> = {
  "poc-study": "Sketches", "board-study": "Sketches", "shot-still": "Stills",
  take: "Takes", "bridge-take": "Takes", "voice-take": "Narration lines",
  "score-take": "Music cues", sound: "Sound effects", source: "Source files",
};
const KIND_ORDER: readonly StudioSourceLedgerWhat[] = [
  "Sketches", "Stills", "Takes", "Narration lines", "Music cues", "Sound effects", "Source files",
  "Picture clips in the cut", "Sound clips in the cut",
];


/** Checks each distinct file once and records the result against every current revision. */
export async function buildStudioSourceLedger(input: StudioRuntime, address: StudioAddress, expectedEpoch: string | null): Promise<StudioSourceLedgerRecord> {
  const rt: StudioRuntime = { ...input, db: (await fenceStudioWorkDatabase(input.db, address, expectedEpoch)).db };
  if (!rt.media) throw new StateConflict("the media store is unavailable");
  const store = rt.media.store;
  if (!store.checkIntegrity) throw new StateConflict("the media store cannot check file integrity");
  const fence = await studioArtifactFence(rt.db, address);
  const snapshots = await loadStudioArtifacts(rt.db, address);
  const media: { snapshot: StudioArtifactSnapshot; revision: StudioRevision }[] = [];
  for (const snapshot of snapshots) {
    if (snapshot.content !== null) continue;
    const artifact = await readStudioArtifact(rt.db, { ...address, artifactId: snapshot.artifactId });
    if (artifact === null || artifact.revision.revision !== snapshot.revision || artifact.revision.digest !== snapshot.digest) {
      throw new StateConflict("the artifacts moved while the source ledger was read");
    }
    if (artifact.revision.schemaVersion === null) media.push({ snapshot, revision: artifact.revision });
  }
  if (media.length > 5000) throw new StateConflict("the source ledger exceeds 5000 files");
  const at = new Date((rt.clock ?? Date.now)()).toISOString();
  const checked = new Map<string, { bytes: number; mediaType: string; matched: boolean }>();
  const files: StudioSourceLedgerRecord["files"] = [];
  const groups = new Map<StudioSourceLedgerWhat, { count: number; makers: Set<string> }>();
  const catalog = loadProviderCatalog();
  for (const { snapshot, revision } of media) {
    let verified = checked.get(snapshot.digest);
    if (!verified) {
      const integrity = await store.checkIntegrity(address, snapshot.digest);
      if (integrity.kind === "unavailable") {
        throw new StateConflict(`source ledger media is unavailable: ${snapshot.artifactId} (${integrity.reason})`);
      }
      verified = { bytes: integrity.bytes, mediaType: integrity.mediaType, matched: integrity.kind === "matched" };
      checked.set(snapshot.digest, verified);
    }
    files.push({ artifactId: snapshot.artifactId, revision: snapshot.revision, digest: snapshot.digest, ...verified, checkedAt: at });
    const what = MEDIA_KIND[snapshot.type];
    if (what === undefined) continue;
    const group = groups.get(what) ?? { count: 0, makers: new Set<string>() };
    group.count++;
    if (revision.generator) {
      const generator = revision.generator;
      const model = generator.catalogRevision === catalog.revision ? catalog.entry(generator.provider, generator.model)?.name : undefined;
      const provider = loadStudioPack().code.providerData.records[generator.provider]?.name ?? generator.provider;
      group.makers.add(`${model ?? generator.model}, ${provider}`);
    } else if (revision.origin === "transform") {
      group.makers.add("The studio's own tools");
    }
    if (group.makers.size > 20) throw new StateConflict(`the ${what} ledger has more than 20 makers`);
    groups.set(what, group);
  }
  const timeline = snapshots.find((entry) => entry.artifactId === "timeline" && entry.content !== null);
  if (timeline) {
    const cut = validateTimeline(timeline.content);
    if (!cut.valid) throw new StateValueIntegrityError("the timeline is invalid");
    groups.set("Picture clips in the cut", { count: cut.value.items.length, makers: new Set() });
    const sound = snapshots.find((entry) => entry.artifactId === "sound-edit" && entry.content !== null);
    if (sound) {
      const edit = validateSoundEdit(sound.content);
      if (!edit.valid) throw new StateValueIntegrityError("the sound edit is invalid");
      groups.set("Sound clips in the cut", { count: Object.keys(edit.value.placements).length, makers: new Set() });
    }
  }
  const rows = KIND_ORDER.flatMap((what) => {
    const group = groups.get(what);
    return group ? [{ what, count: group.count, madeWith: [...group.makers].sort() }] : [];
  });
  const path = `${hostedProductionPath(address.accountId, address.productionId)}/sourceLedger/current`;
  return rt.db.transaction(async (tx) => {
    const production = await tx.get<Production>(hostedProductionPath(address.accountId, address.productionId));
    if (production === null || !isStudioState(production.state) || production.status === "cancelled" || production.status === "completed") {
      throw new StateConflict("the production is unavailable for a source ledger");
    }
    if (await studioArtifactFence(tx, address) !== fence) throw new StateConflict("the artifacts moved while the source ledger was checked");
    const rights = await ledgerRights(tx, address);
    const sources = files.filter((file) => file.artifactId.startsWith("source/")).map((file) => {
      const coverage = studioRightsCover(rights, { kind: "source_licence", subject: file.digest, at });
      return { artifactId: file.artifactId, rights: coverage.covered ? "covered" as const : coverage.reason };
    });
    const ledger = validateStudioSourceLedger({ schemaVersion: 1, format: "studio-source-ledger-v1", productionId: address.productionId, rows, files, sources, ranAt: at });
    if (!ledger.valid) throw new StateValueIntegrityError(`invalid source ledger: ${JSON.stringify(ledger.failures)}`);
    assertStateMutationBudget([ledger.value]);
    tx.set(path, ledger.value);
    return ledger.value;
  });
}

export type StudioReelStage = "takes" | "voice" | "score" | "sound";
export interface StudioReelTiming {
  /** A verified animatic revision and its measured hold positions, or null until WS-13 supplies them. */
  readonly animatic: StudioAnimaticHoldTiming | null;
}
export interface StudioReelFile extends ArtifactRef {
  readonly mediaType: "video/mp4" | "audio/mp4" | "audio/wav" | "audio/x-wav" | "audio/mpeg" | "audio/flac" | "audio/x-flac";
  readonly bytes: number;
  readonly start: number;
  readonly duration: number;
}
export interface StudioReelItem {
  readonly id: string;
  readonly label: string;
  readonly description: string | null;
  readonly start: number;
  readonly duration: number;
  readonly source: StudioReelFile | null;
}
export interface StudioReelSegment {
  readonly start: number;
  readonly duration: number;
  readonly items: readonly StudioReelItem[];
}
export interface StudioReelUnplacedLine {
  readonly id: string;
  readonly reason: "dialogue has no authored timing";
}
export interface StudioReelPlan {
  readonly stage: StudioReelStage;
  readonly title: string;
  readonly fps: number;
  readonly frames: number;
  readonly width: number;
  readonly height: number;
  readonly plan: ArtifactRef;
  readonly inputs: readonly ArtifactRef[];
  readonly inputDigest: string;
  readonly items: readonly StudioReelItem[];
  readonly unplaced: readonly StudioReelUnplacedLine[];
  readonly markers: StudioReviewSource["markers"];
  readonly segments: readonly StudioReelSegment[];
}
export type StudioReelRender = {
  readonly kind: "made" | "current";
  readonly artifactId: string;
  readonly revision: number;
  readonly digest: string;
  readonly unplaced: readonly StudioReelUnplacedLine[];
};
export class StudioReelUnavailable extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "StudioReelUnavailable";
  }
}

const REEL_TRACK: Readonly<Record<StudioReelStage, { readonly id: string; readonly kind: "Video" | "Audio"; readonly label: string }>> = {
  takes: { id: "V1", kind: "Video", label: "Picture" },
  voice: { id: "A1", kind: "Audio", label: "Narration" },
  score: { id: "A2", kind: "Audio", label: "Music" },
  sound: { id: "A3", kind: "Audio", label: "Sound bed" },
};

function ref(snapshot: StudioArtifactSnapshot): ArtifactRef {
  return { artifactId: snapshot.artifactId, revision: snapshot.revision, digest: snapshot.digest };
}
function sourceOrder(a: ArtifactRef, b: ArtifactRef): number {
  return a.artifactId < b.artifactId ? -1 : a.artifactId > b.artifactId ? 1 : a.revision - b.revision;
}
function currentNumbered(state: StudioBindingState, prefix: string): StudioArtifactSnapshot | null {
  let selected: StudioArtifactSnapshot | null = null;
  let highest = 0;
  for (const artifact of state.artifacts.values()) {
    if (!artifact.artifactId.startsWith(prefix)) continue;
    const suffix = artifact.artifactId.slice(prefix.length);
    if (!/^[1-9][0-9]*$/.test(suffix)) throw new StudioReelUnavailable(`${artifact.artifactId} has a non-canonical revision`);
    const ordinal = Number(suffix);
    if (!Number.isSafeInteger(ordinal)) throw new StudioReelUnavailable(`${artifact.artifactId} has an invalid revision`);
    if (ordinal <= highest) continue;
    highest = ordinal;
    selected = artifact;
  }
  return selected !== null && studioArtifactCurrency(graphStateOf(state), selected.artifactId).current ? selected : null;
}
function currentExact(state: StudioBindingState, id: string): StudioArtifactSnapshot | null {
  const artifact = state.artifacts.get(id);
  return artifact && studioArtifactCurrency(graphStateOf(state), id).current ? artifact : null;
}

/** Gaps are explicit in the render plan; the review timeline converts them to OTIO gaps. */
function fillReelGaps(items: readonly StudioReelItem[], frames: number): StudioReelItem[] {
  const sorted = [...items].sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
  const result: StudioReelItem[] = [];
  let position = 0;
  let gap = 0;
  for (const item of sorted) {
    if (!Number.isSafeInteger(item.start) || !Number.isSafeInteger(item.duration) || item.duration < 1 ||
      item.start < position || item.start + item.duration > frames) throw new StudioReelUnavailable("reel items overlap or exceed the program");
    if (item.start > position) result.push({ id: `gap-${++gap}`, label: "Gap", description: null, start: position, duration: item.start - position, source: null });
    result.push(item);
    position = item.start + item.duration;
  }
  if (position < frames) result.push({ id: `gap-${++gap}`, label: "Gap", description: null, start: position, duration: frames - position, source: null });
  return result;
}

/** Splits at no more than 15 sourced items, preserving every gap and at most 16 segments. */
export function studioReelSegments(items: readonly StudioReelItem[], frames: number): readonly StudioReelSegment[] {
  if (!Number.isSafeInteger(frames) || frames < 1) throw new StudioReelUnavailable("the program has no frames");
  const complete = fillReelGaps(items, frames);
  const segments: StudioReelSegment[] = [];
  let pending: StudioReelItem[] = [];
  let count = 0;
  let start = 0;
  for (const item of complete) {
    if (item.source !== null && count === STUDIO_REEL_SEGMENT_FILES) {
      segments.push({ start, duration: item.start - start, items: pending });
      pending = [];
      start = item.start;
      count = 0;
    }
    pending.push(item);
    if (item.source !== null) count++;
  }
  segments.push({ start, duration: frames - start, items: pending });
  if (segments.length > STUDIO_REEL_SEGMENTS) throw new StudioReelUnavailable(`a reel has more than ${STUDIO_REEL_SEGMENT_FILES * STUDIO_REEL_SEGMENTS} media items`);
  return segments;
}

async function reelFile(rt: StudioRuntime, address: StudioAddress, snapshot: StudioArtifactSnapshot, kind: "video/mp4" | "audio/mp4", start: number, duration: number, fps: number): Promise<StudioReelFile> {
  const media = await rt.media?.store.stat(address, snapshot.digest);
  const audioTypes = ["audio/mp4", "audio/wav", "audio/x-wav", "audio/mpeg", "audio/flac", "audio/x-flac"] as const;
  const permitted = kind === "audio/mp4" ? audioTypes.some((type) => type === media?.mediaType) : media?.mediaType === kind;
  if (!media || media.digest !== snapshot.digest || !permitted || !Number.isSafeInteger(media.bytes) || media.bytes < 1) {
    throw new StudioReelUnavailable(`media for ${snapshot.artifactId} is unavailable`);
  }
  if (media.durationSeconds === null || !Number.isFinite(media.durationSeconds) || media.durationSeconds <= 0) {
    throw new StudioReelUnavailable(`the duration of ${snapshot.artifactId} has not been measured`);
  }
  const available = Math.floor(media.durationSeconds * fps + 0.000001) - start;
  if (available < 1 || (kind === "video/mp4" && available < duration)) {
    throw new StudioReelUnavailable(`media for ${snapshot.artifactId} is shorter than the requested frames`);
  }
  const mediaType = media.mediaType as StudioReelFile["mediaType"];
  return { ...ref(snapshot), mediaType, bytes: media.bytes, start, duration: Math.min(duration, available) };
}

function programSpans(plan: ProductionPlanV3): { readonly shot: ProductionPlanV3["shots"][number]; readonly start: number; readonly end: number }[] {
  let frame = 0;
  return plan.shots.map((shot) => {
    const start = frame;
    frame += shot.targetFrames;
    if (!Number.isSafeInteger(frame)) throw new StudioReelUnavailable("the program is too long");
    return { shot, start, end: frame };
  });
}

/** Resolves each entry from the production's current, graph-qualified media revision. */
export async function studioReelPlan(rt: StudioRuntime, address: StudioAddress, stage: StudioReelStage, timing: StudioReelTiming = { animatic: null }): Promise<StudioReelPlan> {
  if (!rt.media) throw new StudioReelUnavailable("the media store is unavailable");
  const view = await readStudioProductionView(rt.db, address, rt.release ?? null);
  const state = view.state;
  if (!state.plan.ok) throw new StudioReelUnavailable("the production plan is unavailable");
  const plan = state.plan.plan;
  const planArtifact = state.artifacts.get("production-plan");
  if (!planArtifact || planArtifact.digest !== state.plan.digest) throw new StudioReelUnavailable("the production plan is out of date");
  if (plan.fps > 120) throw new StudioReelUnavailable("the player cannot use this frame rate");
  const spans = programSpans(plan);
  const frames = spans.at(-1)?.end ?? 0;
  if (frames < 1) throw new StudioReelUnavailable("the production plan has no frames");
  const computed = studioArtifactInputDigest(graphStateOf(state), `reel/${stage}`);
  if (!computed.ok) throw new StudioReelUnavailable(computed.reasons.join("; "));
  const inputs: ArtifactRef[] = [ref(planArtifact)];
  const lines = stage === "takes" || stage === "voice" ? studioProductionVoiceLines(plan) : [];
  const unplaced: StudioReelUnplacedLine[] = stage === "voice"
    ? lines.filter((line) => line.startFrame === null).map((line) => ({ id: line.id, reason: "dialogue has no authored timing" }))
    : [];
  const narration = new Set(plan.narration.map((cue) => cue.id));
  const markers: StudioReviewSource["markers"] = lines.flatMap((line, index) => {
    if (!narration.has(line.id)) return [];
    if (line.startFrame === null || line.startFrame < 0 || line.startFrame >= frames) throw new StudioReelUnavailable(`the timing of line ${line.id} is unavailable`);
    return [{ kind: "line" as const, id: line.id, label: `Line ${index + 1}`, text: line.text, start: line.startFrame, duration: 1 }];
  });
  const items: StudioReelItem[] = [];
  if (stage === "takes") {
    for (const { shot, start } of spans) {
      const artifact = currentNumbered(state, `take/${shot.id}/`);
      const source = artifact === null ? null : await reelFile(rt, address, artifact, "video/mp4", shot.handleFrames, shot.targetFrames, plan.fps);
      items.push({ id: shot.id, label: shot.id, description: shot.subjectAction ?? shot.narrativePurpose, start, duration: shot.targetFrames, source });
    }
  } else if (stage === "voice") {
    for (const [index, line] of lines.entries()) {
      if (line.startFrame === null) continue;
      const artifact = currentNumbered(state, `voice-take/${line.id}/`);
      if (!artifact) continue;
      const source = await reelFile(rt, address, artifact, "audio/mp4", 0, frames - line.startFrame, plan.fps);
      items.push({ id: line.id, label: `Line ${index + 1}`, description: line.text, start: line.startFrame, duration: source.duration, source });
    }
  } else if (stage === "score") {
    const cues = studioProductionScorePlan(plan, state.policy.animaticSound.music, timing.animatic);
    if (cues.kind === "held") throw new StudioReelUnavailable(cues.reason);
    if (timing.animatic !== null) {
      const source = timing.animatic.animatic;
      const current = state.artifacts.get(source.artifactId);
      if (!current || current.revision !== source.revision || current.digest !== source.digest) throw new StudioReelUnavailable("the animatic timing is out of date");
      inputs.push(source);
    }
    for (const cue of cues.cues) {
      const artifact = currentExact(state, `score-take/${cue.number}`);
      if (!artifact) continue;
      const duration = cue.endFrame - cue.startFrame;
      const source = await reelFile(rt, address, artifact, "audio/mp4", 0, duration, plan.fps);
      items.push({ id: `cue-${cue.number}`, label: `Cue ${cue.number}`, description: `Music, ${cue.startFrame} to ${cue.endFrame}`, start: cue.startFrame, duration: source.duration, source });
    }
  } else {
    for (const bed of studioProductionSoundBeds(plan)) {
      const artifact = currentNumbered(state, `sound/${bed.sceneId}/`);
      if (!artifact) continue;
      const duration = Math.min(bed.endFrame - bed.startFrame, Math.floor(bed.durationSeconds * plan.fps));
      const source = await reelFile(rt, address, artifact, "audio/mp4", 0, duration, plan.fps);
      items.push({ id: bed.sceneId, label: bed.sceneId, description: bed.description, start: bed.startFrame, duration: source.duration, source });
    }
  }
  for (const item of items) {
    if (item.source !== null) {
      inputs.push({ artifactId: item.source.artifactId, revision: item.source.revision, digest: item.source.digest });
    }
  }
  const uniqueInputs = new Map<string, ArtifactRef>();
  for (const input of inputs) {
    const prior = uniqueInputs.get(input.artifactId);
    if (prior && (prior.revision !== input.revision || prior.digest !== input.digest)) throw new StudioReelUnavailable("a reel input names conflicting revisions");
    uniqueInputs.set(input.artifactId, input);
  }
  const segments = studioReelSegments(items, frames);
  return {
    stage, title: plan.title, fps: plan.fps, frames, width: plan.resolution.width, height: plan.resolution.height,
    plan: ref(planArtifact), inputs: [...uniqueInputs.values()].sort(sourceOrder), inputDigest: computed.digest,
    items: segments.flatMap((segment) => segment.items), unplaced, markers, segments,
  };
}

const REEL_ARTIFACT_TYPE: Readonly<Record<StudioReelStage, ArtifactType>> = {
  takes: "takes-reel", voice: "voice-reel", score: "score-reel", sound: "sound-reel",
};

function sameReelInputs(left: readonly ArtifactRef[], right: readonly ArtifactRef[]): boolean {
  if (left.length !== right.length) return false;
  const a = [...left].sort(sourceOrder);
  const b = [...right].sort(sourceOrder);
  return a.every((item, index) => {
    const other = b[index]!;
    return item.artifactId === other.artifactId && item.revision === other.revision && item.digest === other.digest;
  });
}

type ReelOutput = { readonly digest: string; readonly bytes: number; readonly mediaType: "video/mp4" | "audio/mp4" };

async function runReelJob(
  rt: StudioRuntime, address: StudioAddress, owner: StudioToolOutputOwner, command: string, input: string,
  output: string, graph: string, inputs: StudioRenderJob["inputs"], mediaType: ReelOutput["mediaType"],
  expectedEpoch: string | null,
): Promise<ReelOutput> {
  const job: StudioRenderJob = {
    schemaVersion: 1, jobId: `reel_${randomBytes(16).toString("hex")}`, command,
    params: { input, output, graph }, inputs, deadlineMs: 600000,
  };
  const outcome: StudioRenderOutcome = await runStudioRenderJob(rt, address, job, owner, expectedEpoch);
  const file = outcome.outputs.find((entry) => entry.name === output);
  if (!file || file.mediaType !== mediaType) throw new StudioReelUnavailable("the render did not produce the requested reel");
  return { digest: file.digest, bytes: file.bytes, mediaType };
}

function segmentSamples(segment: StudioReelSegment, fps: number): number {
  return studioReelSampleOf(segment.start + segment.duration, fps) - studioReelSampleOf(segment.start, fps);
}

async function renderReelSegment(
  rt: StudioRuntime, address: StudioAddress, owner: StudioToolOutputOwner, plan: StudioReelPlan, segment: StudioReelSegment,
  expectedEpoch: string | null,
): Promise<ReelOutput> {
  const picture = plan.stage === "takes";
  const items = segment.items.filter((item): item is StudioReelItem & { readonly source: StudioReelFile } => item.source !== null);
  if (items.length === 0) throw new StudioReelUnavailable("the stage has nothing to show yet");
  const input = picture ? "take-%d.mp4" : "clip-%d.audio";
  const output = picture ? "segment.mp4" : "segment.m4a";
  const inputs: StudioRenderJob["inputs"] = items.map(({ source }, index) => ({
    name: studioRepeatedInputName(input, index), digest: source.digest, bytes: source.bytes, mediaType: source.mediaType,
  }));
  let graph: string;
  if (picture) {
    graph = studioPictureSegmentGraph({
      width: plan.width, height: plan.height, fps: plan.fps,
      clips: items.map((item, index) => ({
        start: item.source.start, frames: item.source.duration,
        before: index === 0 ? item.start - segment.start : 0,
        after: (items[index + 1]?.start ?? segment.start + segment.duration) - item.start - item.duration,
      })),
    });
  } else {
    const samples = segmentSamples(segment, plan.fps);
    graph = studioAudioSegmentGraph({
      samples,
      clips: items.map((item) => {
        const startSample = studioReelSampleOf(item.source.start, plan.fps);
        const delaySamples = studioReelSampleOf(item.start, plan.fps) - studioReelSampleOf(segment.start, plan.fps);
        const sourceLength = studioReelSampleOf(item.source.start + item.source.duration, plan.fps) - startSample;
        const timelineLength = studioReelSampleOf(item.start + item.duration, plan.fps) - studioReelSampleOf(item.start, plan.fps);
        return { startSample, endSample: startSample + Math.min(sourceLength, timelineLength, samples - delaySamples), delaySamples };
      }),
    });
  }
  return runReelJob(rt, address, owner, `ffmpeg/reel-${picture ? "picture" : "audio"}-segment`, input, output, graph, inputs,
    picture ? "video/mp4" : "audio/mp4", expectedEpoch);
}

/** Renders a plan's bounded jobs; publishing the result still requires the caller's commit fence. */
export async function renderStudioReelSegments(rt: StudioRuntime, address: StudioAddress, plan: StudioReelPlan, expectedEpoch: string | null): Promise<ReelOutput> {
  if (!plan.items.some((item) => item.source !== null)) throw new StudioReelUnavailable("the stage has nothing to show yet");
  const owner: StudioToolOutputOwner = { unitId: `reel/${plan.stage}`, operation: `reel_${randomBytes(16).toString("hex")}` };
  const segments: ReelOutput[] = [];
  for (const segment of plan.segments) segments.push(await renderReelSegment(rt, address, owner, plan, segment, expectedEpoch));
  if (segments.length === 1) return segments[0]!;
  const picture = plan.stage === "takes";
  const input = picture ? "segment-%d.mp4" : "segment-%d.m4a";
  const output = picture ? "reel.mp4" : "reel.m4a";
  const inputs: StudioRenderJob["inputs"] = segments.map((segment, index) => ({
    name: studioRepeatedInputName(input, index), ...segment,
  }));
  const graph = picture
    ? studioPictureJoinGraph(plan.segments.map((segment) => segment.duration))
    : studioAudioJoinGraph(plan.segments.map((segment) => segmentSamples(segment, plan.fps)));
  return runReelJob(rt, address, owner, `ffmpeg/reel-${picture ? "picture" : "audio"}-join`,
    input, output, graph, inputs, picture ? "video/mp4" : "audio/mp4", expectedEpoch);
}

/** Renders the planned sources and publishes only against the same artifact and review fence. */
export async function renderStudioReel(
  input: StudioRuntime, address: StudioAddress, stage: StudioReelStage, expectedEpoch: string | null, timing: StudioReelTiming = { animatic: null },
): Promise<StudioReelRender> {
  const rt: StudioRuntime = { ...input, db: (await fenceStudioWorkDatabase(input.db, address, expectedEpoch)).db };
  const artifactId = `reel/${stage}`;
  const fence = await studioCommitFence(rt.db, address);
  const plan = await studioReelPlan(rt, address, stage, timing);
  const current = await readStudioArtifact(rt.db, { ...address, artifactId });
  if (!sameStudioCommitFence(fence, await studioCommitFence(rt.db, address))) throw new StudioReelUnavailable("the artifacts or reviews moved while the reel was planned");
  if (current && current.revision.inputDigest === plan.inputDigest && current.revision.inputs &&
    sameReelInputs(current.revision.inputs, plan.inputs)) {
    return { kind: "current", artifactId, revision: current.revision.revision, digest: current.revision.digest, unplaced: plan.unplaced };
  }
  const output = await renderStudioReelSegments(rt, address, plan, expectedEpoch);
  const revision = await writeStudioArtifact(rt.db, {
    ...address, artifactId, type: REEL_ARTIFACT_TYPE[stage], baseRevision: current?.revision.revision ?? null,
    content: null, digest: output.digest, inputs: plan.inputs, inputDigest: plan.inputDigest, lineage: plan.inputs.length > 0 ? { from: "sources", refs: plan.inputs } : { from: "no_recording_content" },
    author: { kind: "system", component: "studio-reel" }, origin: "transform", summary: `${stage} reel`,
  }, { ...(rt.clock ? { clock: rt.clock } : {}), expectedEpoch }, async (tx) => {
    if (!sameStudioCommitFence(fence, await studioCommitFence(tx, address))) {
      throw new StudioReelUnavailable("the artifacts or reviews moved while the reel was rendered");
    }
    return null;
  });
  return { kind: "made", artifactId, revision: revision.revision, digest: revision.digest, unplaced: plan.unplaced };
}

/** Queues a review copy only while the planned reel and its inputs remain current. */
export async function requestStudioReelReviewMedia(
  input: StudioRuntime, address: StudioAddress, stage: StudioReelStage, expectedEpoch: string | null, timing: StudioReelTiming = { animatic: null },
  reviewStage: StudioReelStage | "shot-review" = stage,
): Promise<StudioReviewMediaRequestResult> {
  const rt: StudioRuntime = { ...input, db: (await fenceStudioWorkDatabase(input.db, address, expectedEpoch)).db };
  if (!rt.media) throw new StudioReelUnavailable("the media store is unavailable");
  const artifactId = `reel/${stage}`;
  const fence = await studioCommitFence(rt.db, address);
  const plan = await studioReelPlan(rt, address, stage, timing);
  const current = await readStudioArtifact(rt.db, { ...address, artifactId });
  if (!current || !current.revision.inputs || !current.revision.inputDigest) throw new StudioReelUnavailable("the current reel is unavailable");
  const stored = await rt.media.store.stat(address, current.revision.digest);
  const mediaType = stage === "takes" ? "video/mp4" : "audio/mp4";
  if (!stored || stored.digest !== current.revision.digest || stored.mediaType !== mediaType) {
    throw new StudioReelUnavailable("the current reel media is unavailable");
  }
  const source = studioReelReviewSource(plan, {
    revision: current.revision.revision, digest: current.revision.digest, mediaType: stored.mediaType,
    inputs: current.revision.inputs, inputDigest: current.revision.inputDigest,
  }, address, reviewStage);
  if (!sameStudioCommitFence(fence, await studioCommitFence(rt.db, address))) throw new StudioReelUnavailable("the artifacts or reviews moved while the review was planned");
  return requestStudioReviewMedia(rt as StudioRuntime & { media: NonNullable<StudioRuntime["media"]> }, address, source, null, async (tx) => {
    const pointer = await tx.get<StudioPointer>(studioArtifactPointerPath(address.accountId, address.productionId, artifactId));
    if (!sameStudioCommitFence(fence, await studioCommitFence(tx, address)) || !pointer ||
      pointer.artifactId !== artifactId || pointer.type !== REEL_ARTIFACT_TYPE[stage] ||
      pointer.revision !== current.revision.revision || pointer.digest !== current.revision.digest) {
      throw new StudioReelUnavailable("the reel or its inputs moved while the review was requested");
    }
  }, expectedEpoch);
}

/** A program may be shown only with the exact input revisions used to make it. */
export function studioReelReviewSource(
  plan: StudioReelPlan,
  reel: { readonly revision: number; readonly digest: string; readonly mediaType: string; readonly inputs: readonly ArtifactRef[]; readonly inputDigest: string },
  address: StudioAddress,
  stageId: StudioReelStage | "shot-review",
): StudioReviewSource {
  if (stageId !== plan.stage && !(stageId === "shot-review" && plan.stage === "takes")) throw new StudioReelUnavailable("the reel belongs to another stage");
  if (reel.inputDigest !== plan.inputDigest || !sameReelInputs(reel.inputs, plan.inputs)) {
    throw new StudioReelUnavailable("the reel no longer holds the current media revisions");
  }
  const track = REEL_TRACK[plan.stage];
  const sourced = plan.items.filter((item) => item.source !== null).map((item) => {
    const source = item.source!;
    return {
      id: item.id, label: item.label, description: item.description, start: item.start, duration: item.duration,
      source: { artifactId: source.artifactId, revision: source.revision, digest: source.digest, start: source.start, duration: source.duration },
    };
  });
  const checked = validateReviewSource({
    schemaVersion: 1, productionId: address.productionId, stageId, version: reel.revision,
    label: `Version ${reel.revision}`, title: plan.title, rate: plan.fps, frames: plan.frames,
    programs: [{ key: "DEFAULT_MEDIA", digest: reel.digest, mediaType: reel.mediaType }],
    tracks: [{ ...track, items: sourced }], markers: plan.markers, joins: null,
    ...(sourced.length === 0 ? {} : { itemClips: true }),
  });
  if (!checked.valid) throw new StudioReelUnavailable(`invalid review source: ${JSON.stringify(checked.failures)}`);
  return checked.value;
}
