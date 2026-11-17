import { createHash } from "node:crypto";
import type { OtioTimeline } from "../../../../assembly/src/otio/schema.ts";
import { serializeOtio } from "../../../../assembly/src/otio/convert.ts";
import { ReviewMediaError, type ReviewMediaOutcome } from "../../../../bridge/src/inspection/review-media.ts";
import { REVIEW_MAX_FRAMES, REVIEW_MAX_WINDOWS, REVIEW_PROFILE_ID } from "../../../../bridge/src/review-profile.ts";
import { reviewMediaOutputsSchema, validateReviewMediaRecord, validateReviewMediaState, validateReviewSource, type ReviewMediaFailure, type ReviewMediaOutputs, type ReviewMediaRecord, type ReviewMediaState, type StudioReviewSource } from "../../../../core/src/studio/review-media.ts";
import type { StudioReviewVersion } from "../../../../core/src/studio/review.ts";
import { hostedProductionPath, StateConflict, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { canonicalStateJson } from "../state-values.ts";
import type { StudioPerson, StudioRuntime } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { studioMediaRef, type StudioMediaOwner, type StudioMediaStore, type StudioStoredMedia } from "./media-store.ts";
import { buildStudioReviewTimeline, studioReviewTargetUrl } from "./review-timeline.ts";
import type { StageId, StudioMadeBy, StudioMediaRef, StudioStageNote, StudioStageView } from "./stage-view.ts";

export type StudioReviewMediaState = ReviewMediaState;
export type StudioDerivedReviewMedia = ReviewMediaOutcome;
export interface StudioReviewMediaTool {
  derive(input: { readonly owner: StudioMediaOwner; readonly program: StudioStoredMedia; readonly rate: number | null; readonly windows: readonly { readonly start: number; readonly duration: number }[]; readonly guard: (tx: StateTransaction) => Promise<void> }): Promise<StudioDerivedReviewMedia>;
}
export interface StudioMediaJobs {
  start(target: { readonly accountId: string; readonly productionId: string; readonly id: string }): Promise<boolean>;
}
export interface StudioReviewOpened {
  readonly address: StudioAddress;
  readonly stageId: StageId;
  readonly version: StudioReviewVersion;
}
export interface StudioMediaRuntime {
  readonly store: StudioMediaStore;
  readonly tool: StudioReviewMediaTool | null;
  readonly jobs: StudioMediaJobs;
  readonly notify: (event: StudioReviewOpened) => Promise<void>;
}
/** The wiring slice adds this field to the shared runtime. */
export type StudioReviewRuntime = StudioRuntime & { readonly media: StudioMediaRuntime };
export type StudioReviewJobRuntime = Pick<StudioRuntime, "db" | "clock"> & {
  readonly media: Pick<StudioMediaRuntime, "store" | "tool">;
};
export type StudioReviewJobDisposition = "claimed" | "settled" | "busy" | "exhausted" | "lost";
export interface StudioReviewJobOptions {
  readonly runner: string;
  readonly onDisposition?: (status: StudioReviewJobDisposition) => void;
}
export interface StudioReviewMediaRead { readonly record: ReviewMediaRecord; readonly state: StudioReviewMediaState }
export type StudioPlayerFocus = "picture" | "sound" | "screening" | "review" | "captions" | "takes" | "handoff" | "grade";
export interface StudioPlayerTimeline {
  readonly version: number;
  readonly label: string;
  readonly otio: StudioMediaRef;
  readonly media: Readonly<Record<string, StudioMediaRef>>;
}
export interface StudioPlayerSource {
  readonly stageId: StageId;
  readonly title: string;
  readonly focus: StudioPlayerFocus;
  readonly emphasize: readonly string[];
  readonly shotDetails: boolean;
  readonly range: readonly [number, number] | null;
  readonly current: number;
  readonly timelines: readonly StudioPlayerTimeline[];
  readonly pins: readonly StudioStageNote[];
  readonly state: "ready" | "preparing" | "failed" | "missing";
  readonly line: string;
  readonly records: readonly string[];
}
export interface StudioPlayerMadeInput {
  readonly stageId: StageId;
  readonly madeBy: StudioMadeBy;
  readonly title: string;
  readonly focus: StudioPlayerFocus;
  readonly versions: readonly number[];
  readonly emphasize?: readonly string[];
  readonly shotDetails?: boolean;
  readonly range?: readonly [number, number] | null;
}

export class StudioReviewMediaRefused extends Error {
  constructor(readonly code: "invalid_source" | "not_found" | "read_only", message: string) {
    super(message);
    this.name = "StudioReviewMediaRefused";
  }
}

const LEASE_MS = 10 * 60 * 1000;
const RESTART_MS = 60 * 1000;
const MAX_SOURCE_JSON_BYTES = 64 * 1024 * 1024;
const ID = /^rm_[a-f0-9]{40}$/;
const ERROR_LINES: Readonly<Record<ReviewMediaFailure["code"], string>> = {
  source_missing: "A file this needs is missing.",
  source_unreadable: "A file could not be read.",
  too_long: "It is longer than the player can show.",
  worker_unavailable: "The studio's media tool did not answer.",
  invalid_source: "What this stage gave to show is not valid.",
};

function recordPath(address: StudioAddress, id: string): string {
  if (!ID.test(id)) throw new StudioReviewMediaRefused("not_found", "Review media not found");
  return `${hostedProductionPath(address.accountId, address.productionId)}/reviewMedia/${id}`;
}
function statePath(address: StudioAddress, id: string): string {
  return `${recordPath(address, id)}/state/current`;
}
function claimPath(address: StudioAddress, id: string): string {
  return `${recordPath(address, id)}/claim/current`;
}
function indexPath(address: StudioAddress, stageId: StageId, version: number): string {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(stageId) || !Number.isSafeInteger(version) || version < 1) throw new StudioReviewMediaRefused("invalid_source", "Invalid review version");
  return `${hostedProductionPath(address.accountId, address.productionId)}/reviewMediaIndex/${stageId}/versions/${String(version).padStart(20, "0")}`;
}
function checkedRecord(value: unknown, address: StudioAddress, id: string): ReviewMediaRecord {
  const checked = validateReviewMediaRecord(value);
  if (!checked.valid || checked.value.id !== id || checked.value.productionId !== address.productionId) throw new StateConflict("invalid review media record");
  return checked.value;
}
function checkedState(value: unknown): StudioReviewMediaState {
  const checked = validateReviewMediaState(value);
  if (!checked.valid) throw new StateConflict("invalid review media state");
  return checked.value;
}
function claimGeneration(value: unknown): number {
  if (value === null) return 0;
  if (typeof value !== "object" || Array.isArray(value) || !("schemaVersion" in value) || value.schemaVersion !== 1 ||
    !("generation" in value) || typeof value.generation !== "number" || !Number.isSafeInteger(value.generation) || value.generation < 1) {
    throw new StateConflict("invalid review claim generation");
  }
  return value.generation;
}
function imported(production: Production | null): boolean {
  const value = production?.state;
  return value !== null && typeof value === "object" && !Array.isArray(value) && value.hostedAdmission === "imported-v1" && value.stateFormat === "imported-state-v1";
}
function requireWritableProduction(production: Production | null, address: StudioAddress): void {
  if (production === null || production.id !== address.productionId) throw new StudioReviewMediaRefused("not_found", "Production not found");
  if (imported(production)) throw new StudioReviewMediaRefused("read_only", "Imported productions are read only");
}
function clock(rt: Pick<StudioRuntime, "clock">): number {
  return (rt.clock ?? Date.now)();
}
function ownerOf(address: StudioAddress, stageId: StageId, id: string): StudioMediaOwner {
  return { ...address, unitId: `review-media/${stageId}`, operation: id };
}

async function readSource(store: StudioMediaStore, address: StudioAddress, record: ReviewMediaRecord): Promise<StudioReviewSource> {
  const stored = await store.stat(address, record.sourceDigest);
  if (stored === null || stored.mediaType !== "application/json" || stored.bytes < 1 || stored.bytes > MAX_SOURCE_JSON_BYTES) throw new MediaFailure("source_missing", "Review source is missing");
  const bytes = await store.readRange(address, record.sourceDigest, { start: 0, end: stored.bytes - 1 });
  if (bytes === null || bytes.byteLength !== stored.bytes) throw new MediaFailure("source_missing", "Review source could not be read");
  let value: unknown;
  try { value = JSON.parse(Buffer.from(bytes).toString("utf8")); }
  catch { throw new MediaFailure("invalid_source", "Review source is not JSON"); }
  const checked = validateReviewSource(value);
  if (!checked.valid || checked.value.productionId !== record.productionId || checked.value.stageId !== record.stageId || checked.value.version !== record.version) {
    throw new MediaFailure("invalid_source", "Review source does not match its record");
  }
  return checked.value;
}

class MediaFailure extends Error {
  constructor(readonly code: ReviewMediaFailure["code"], message: string) { super(message); }
}
function failureOf(error: unknown): ReviewMediaFailure {
  const code = error instanceof MediaFailure || error instanceof ReviewMediaError ? error.code : "worker_unavailable";
  const detail = error instanceof Error && error.message ? [...error.message].slice(0, 500).join("") : "The review media worker did not answer";
  return { code, detail };
}

export type StudioReviewRequestAuthorization = (tx: StateTransaction) => Promise<void>;
export interface StudioReviewMediaRequestResult {
  readonly id: string;
  readonly state: StudioReviewMediaState;
  readonly started: boolean;
}
export function requestStudioReviewMedia(rt: StudioReviewRuntime, address: StudioAddress, source: StudioReviewSource, by: null): Promise<StudioReviewMediaRequestResult>;
export function requestStudioReviewMedia(rt: StudioReviewRuntime, address: StudioAddress, source: StudioReviewSource, by: StudioPerson, authorize: StudioReviewRequestAuthorization): Promise<StudioReviewMediaRequestResult>;
export async function requestStudioReviewMedia(rt: StudioReviewRuntime, address: StudioAddress, source: StudioReviewSource, by: StudioPerson | null, authorize?: StudioReviewRequestAuthorization): Promise<StudioReviewMediaRequestResult> {
  if (by !== null && typeof authorize !== "function") throw new StudioReviewMediaRefused("not_found", "Production not found");
  const checked = validateReviewSource(source);
  if (!checked.valid || checked.value.productionId !== address.productionId) throw new StudioReviewMediaRefused("invalid_source", "Invalid review source");
  requireWritableProduction(await rt.db.get<Production>(hostedProductionPath(address.accountId, address.productionId)), address);
  const content = Buffer.from(canonicalStateJson(checked.value), "utf8");
  const digest = `sha256:${createHash("sha256").update(content).digest("hex")}`;
  const id = `rm_${createHash("sha256").update(`${REVIEW_PROFILE_ID}\n${digest}`).digest("hex").slice(0, 40)}`;
  const at = clock(rt);
  const path = recordPath(address, id), stateDoc = statePath(address, id), claimDoc = claimPath(address, id), index = indexPath(address, checked.value.stageId, checked.value.version);
  const result = await rt.db.transaction(async (tx) => {
    const [production, existingRecord, existingState, existingIndex, existingClaim] = await Promise.all([
      tx.get<Production>(hostedProductionPath(address.accountId, address.productionId)), tx.get<unknown>(path), tx.get<unknown>(stateDoc), tx.get<unknown>(index), tx.get<unknown>(claimDoc),
    ]);
    requireWritableProduction(production, address);
    if (by !== null) await authorize!(tx);
    let state: StudioReviewMediaState;
    let start = false;
    if (existingRecord === null) {
      if (existingState !== null) throw new StateConflict("orphaned review media state");
      const record: ReviewMediaRecord = { schemaVersion: 1, id, productionId: address.productionId, stageId: checked.value.stageId, version: checked.value.version, sourceDigest: digest, profile: REVIEW_PROFILE_ID, requestedAt: new Date(at).toISOString(), requestedBy: by };
      state = { schemaVersion: 1, state: "queued", attempt: 0, runner: null, leaseUntil: null, updatedAt: new Date(at).toISOString(), outputs: null, failure: null };
      tx.create(path, record);
      tx.create(stateDoc, state);
      start = true;
    } else {
      const record = checkedRecord(existingRecord, address, id);
      if (record.sourceDigest !== digest || record.stageId !== checked.value.stageId || record.version !== checked.value.version) throw new StateConflict("review media identity conflict");
      state = checkedState(existingState);
      if (state.state === "failed") {
        state = { schemaVersion: 1, state: "queued", attempt: 0, runner: null, leaseUntil: null, updatedAt: new Date(at).toISOString(), outputs: null, failure: null };
        tx.set(stateDoc, state);
        start = true;
      } else if (state.state === "queued" && Date.parse(state.updatedAt) + RESTART_MS < at) {
        state = { ...state, updatedAt: new Date(at).toISOString() };
        tx.set(stateDoc, state);
        start = true;
      } else if (state.state === "running" && (state.leaseUntil === null || !(Date.parse(state.leaseUntil) > at))) {
        start = true;
      }
    }
    if (existingIndex === null || typeof existingIndex !== "object" || !("schemaVersion" in existingIndex) || existingIndex.schemaVersion !== 1 || !("id" in existingIndex) || existingIndex.id !== id) tx.set(index, { schemaVersion: 1, id });
    return { state, start, generation: start ? claimGeneration(existingClaim) : null };
  });
  const stored = await rt.media.store.put(ownerOf(address, checked.value.stageId, id), content, "application/json");
  if (stored.digest !== digest || stored.bytes !== content.byteLength || stored.mediaType !== "application/json") throw new StateConflict("review source storage mismatch");
  let started = false;
  if (result.start) {
    try { started = await rt.media.jobs.start({ ...address, id }); } catch { /* A later request restarts a queued record. */ }
    if (!started && rt.media.tool === null) {
      const state = await rt.db.transaction(async (tx) => {
        const [rawState, rawClaim] = await Promise.all([tx.get<unknown>(stateDoc), tx.get<unknown>(claimDoc)]);
        const current = checkedState(rawState), now = clock(rt);
        const unclaimed = current.state === "queued" ||
          (current.state === "running" && (current.leaseUntil === null || !(Date.parse(current.leaseUntil) > now)));
        const unchanged = current.state === result.state.state && current.attempt === result.state.attempt &&
          current.runner === result.state.runner && current.leaseUntil === result.state.leaseUntil && current.updatedAt === result.state.updatedAt;
        if (!unclaimed || !unchanged || claimGeneration(rawClaim) !== result.generation) return current;
        const failed: StudioReviewMediaState = { ...current, state: "failed", leaseUntil: null, updatedAt: new Date(now).toISOString(), failure: { code: "worker_unavailable", detail: "Media tool unavailable" } };
        tx.set(stateDoc, failed);
        return failed;
      });
      return { id, state, started };
    }
  }
  return { id, state: result.state, started };
}

/** Reads a version's media through the caller's transaction or another consistent reader. */
export async function studioReviewMediaFrom(reader: Pick<StateTransaction, "get">, address: StudioAddress, stageId: StageId, version: number): Promise<StudioReviewMediaRead | null> {
  const index = await reader.get<{ readonly schemaVersion: number; readonly id: string }>(indexPath(address, stageId, version));
  if (index === null) return null;
  if (index.schemaVersion !== 1 || typeof index.id !== "string" || !ID.test(index.id)) throw new StateConflict("invalid review media index");
  const [rawRecord, rawState] = await Promise.all([reader.get<unknown>(recordPath(address, index.id)), reader.get<unknown>(statePath(address, index.id))]);
  const record = checkedRecord(rawRecord, address, index.id), state = checkedState(rawState);
  if (record.stageId !== stageId || record.version !== version) throw new StateConflict("review media index mismatch");
  return { record, state };
}

export async function studioReviewMediaFor(db: StateDatabase, address: StudioAddress, stageId: StageId, version: number): Promise<StudioReviewMediaRead | null> {
  return db.transaction((tx) => studioReviewMediaFrom(tx, address, stageId, version));
}

type Claim = { readonly runner: string; readonly attempt: number; readonly generation: number };
async function readClaim(tx: StateTransaction, rt: StudioReviewJobRuntime, address: StudioAddress, id: string, claim: Claim): Promise<{ readonly state: StudioReviewMediaState; readonly now: number; readonly held: boolean }> {
  const [rawState, rawGeneration] = await Promise.all([tx.get<unknown>(statePath(address, id)), tx.get<unknown>(claimPath(address, id))]);
  const state = checkedState(rawState), now = clock(rt);
  const held = state.state === "running" && state.runner === claim.runner && state.attempt === claim.attempt &&
    state.leaseUntil !== null && Date.parse(state.leaseUntil) > now && claimGeneration(rawGeneration) === claim.generation;
  return { state, now, held };
}
async function updateClaim(rt: StudioReviewJobRuntime, address: StudioAddress, id: string, claim: Claim, change: "renew" | { readonly outputs: ReviewMediaOutputs } | { readonly failure: ReviewMediaFailure }): Promise<{ readonly held: boolean; readonly state: StudioReviewMediaState }> {
  return rt.db.transaction(async (tx) => {
    const path = statePath(address, id);
    const { state, now, held } = await readClaim(tx, rt, address, id, claim);
    if (!held) return { held: false, state };
    const updated: StudioReviewMediaState = change === "renew"
      ? { ...state, leaseUntil: new Date(now + LEASE_MS).toISOString(), updatedAt: new Date(now).toISOString() }
      : "outputs" in change
        ? { ...state, state: "finished", leaseUntil: null, updatedAt: new Date(now).toISOString(), outputs: change.outputs, failure: null }
        : { ...state, state: "failed", leaseUntil: null, updatedAt: new Date(now).toISOString(), outputs: null, failure: change.failure };
    tx.set(path, updated);
    return { held: true, state: updated };
  });
}

interface Join { readonly at: number; readonly before: string; readonly after: string; readonly label: string }
function joinsOf(source: StudioReviewSource): Join[] {
  if (source.joins !== null) return [...source.joins].sort((a, b) => a.at - b.at);
  const joins: Join[] = [];
  for (const track of source.tracks) {
    if (track.kind !== "Video") continue;
    const items = [...track.items].sort((a, b) => a.start - b.start);
    for (let i = 1; i < items.length; i++) {
      const before = items[i - 1]!, after = items[i]!;
      if (before.start + before.duration === after.start) joins.push({ at: after.start, before: before.label, after: after.label, label: [...`${before.label} to ${after.label}`].slice(0, 500).join("") });
    }
  }
  return joins.sort((a, b) => a.at - b.at);
}

async function deriveWithHeartbeat(rt: StudioReviewJobRuntime, address: StudioAddress, id: string, claim: Claim, input: Parameters<StudioReviewMediaTool["derive"]>[0]): Promise<ReviewMediaOutcome> {
  if (rt.media.tool === null) throw new MediaFailure("worker_unavailable", "Media tool unavailable");
  let held = true;
  let renewal: Promise<void> = Promise.resolve();
  const timer = setInterval(() => {
    renewal = renewal.then(async () => { if (held) held = (await updateClaim(rt, address, id, claim, "renew")).held; }).catch(() => { held = false; });
  }, LEASE_MS / 3);
  try {
    const output = await rt.media.tool.derive(input);
    await renewal;
    if (!held) throw new MediaFailure("worker_unavailable", "Review lease was lost");
    return output;
  } finally {
    clearInterval(timer);
    await renewal;
  }
}

async function verifyFile(store: StudioMediaStore, address: StudioAddress, file: { readonly digest: string; readonly bytes: number }, mediaType: string): Promise<void> {
  const stored = await store.stat(address, file.digest);
  if (stored === null || stored.bytes !== file.bytes || stored.mediaType !== mediaType) throw new MediaFailure("source_unreadable", "Review output was not stored");
}

export async function runStudioReviewMedia(rt: StudioReviewJobRuntime, address: StudioAddress, id: string, options: StudioReviewJobOptions): Promise<StudioReviewMediaState> {
  if (!options.runner || [...options.runner].length > 500) throw new StudioReviewMediaRefused("invalid_source", "Invalid review runner");
  const claimed = await rt.db.transaction(async (tx) => {
    const [rawRecord, rawState] = await Promise.all([tx.get<unknown>(recordPath(address, id)), tx.get<unknown>(statePath(address, id))]);
    const record = checkedRecord(rawRecord, address, id), state = checkedState(rawState), now = clock(rt);
    if (state.state === "finished" || state.state === "failed") return { record, state, claim: null, disposition: "settled" as const };
    if (state.state === "running" && state.leaseUntil !== null && Date.parse(state.leaseUntil) > now) return { record, state, claim: null, disposition: "busy" as const };
    if (state.attempt >= 3) {
      const failed: StudioReviewMediaState = { ...state, state: "failed", leaseUntil: null, updatedAt: new Date(now).toISOString(), outputs: null, failure: { code: "worker_unavailable", detail: "Review media attempts were exhausted" } };
      tx.set(statePath(address, id), failed);
      return { record, state: failed, claim: null, disposition: "exhausted" as const };
    }
    const generation = claimGeneration(await tx.get<unknown>(claimPath(address, id)));
    if (generation === Number.MAX_SAFE_INTEGER) throw new StateConflict("review claim generation exhausted");
    const claim = { runner: options.runner, attempt: state.attempt + 1, generation: generation + 1 };
    const running: StudioReviewMediaState = { ...state, state: "running", attempt: claim.attempt, runner: claim.runner, leaseUntil: new Date(now + LEASE_MS).toISOString(), updatedAt: new Date(now).toISOString(), outputs: null, failure: null };
    tx.set(claimPath(address, id), { schemaVersion: 1, generation: claim.generation });
    tx.set(statePath(address, id), running);
    return { record, state: running, claim, disposition: "claimed" as const };
  });
  options.onDisposition?.(claimed.disposition);
  if (claimed.claim === null) return claimed.state;
  const claim = claimed.claim, owner = ownerOf(address, claimed.record.stageId, id);
  const guard = async (tx: StateTransaction): Promise<void> => {
    if (!(await readClaim(tx, rt, address, id, claim)).held) throw new StateConflict("review media lease lost");
  };
  const lost = (state: StudioReviewMediaState): StudioReviewMediaState => {
    options.onDisposition?.("lost");
    return state;
  };
  try {
    const source = await readSource(rt.media.store, address, claimed.record);
    const joins = joinsOf(source);
    if (joins.length > REVIEW_MAX_WINDOWS) throw new MediaFailure("too_long", "Too many review windows");
    const declaredFrames = source.frames;
    if (declaredFrames !== null && (declaredFrames > REVIEW_MAX_FRAMES || joins.some((join) => join.at >= declaredFrames))) throw new MediaFailure(declaredFrames > REVIEW_MAX_FRAMES ? "too_long" : "invalid_source", "Review joins exceed the program");
    const active = source.programs.find((program) => program.key === "GRADED") ?? source.programs[0]!;
    const programs = [active, ...source.programs.filter((program) => program !== active)];
    const requestedWindows = active.mediaType === "video/mp4" ? joins.map((join) => {
      const start = Math.max(0, join.at - 60);
      const end = source.frames === null ? join.at + 60 : Math.min(source.frames, join.at + 60);
      return { start, duration: end - start };
    }) : [];
    const proxies: ReviewMediaOutputs["proxies"][number][] = [];
    let first: ReviewMediaOutcome | null = null;
    let windows: ReviewMediaOutputs["windows"][number][] = [];
    for (const program of programs) {
      const media = await rt.media.store.stat(address, program.digest);
      if (media === null) throw new MediaFailure("source_missing", "Program media is missing");
      if (media.mediaType !== program.mediaType) throw new MediaFailure("invalid_source", "Program media type does not match its source");
      const outcome = await deriveWithHeartbeat(rt, address, id, claim, { owner, program: media, rate: source.rate, windows: program === active ? requestedWindows : [], guard });
      if (outcome.sourceDigest !== program.digest || outcome.copy.frames !== outcome.probe.frames || !Number.isFinite(outcome.probe.durationSeconds) || outcome.probe.durationSeconds <= 0 ||
        (source.rate !== null && source.rate !== outcome.probe.rate) || (source.frames !== null && source.frames !== outcome.probe.frames) ||
        (first !== null && (outcome.probe.rate !== first.probe.rate || outcome.probe.frames !== first.probe.frames || outcome.tool.version !== first.tool.version))) {
        throw new MediaFailure("invalid_source", "Program media does not match the review timeline");
      }
      if (!Number.isSafeInteger(outcome.probe.frames) || outcome.probe.frames < 1 || outcome.probe.frames > REVIEW_MAX_FRAMES ||
        !Number.isSafeInteger(outcome.probe.rate) || outcome.probe.rate < 1 || outcome.probe.rate > 120) throw new MediaFailure("invalid_source", "Invalid measured program length or rate");
      if (source.markers.some((marker) => marker.start >= outcome.probe.frames || marker.duration > outcome.probe.frames - marker.start)) throw new MediaFailure("invalid_source", "Review marker is outside the program");
      if (joins.some((join) => join.at >= outcome.probe.frames)) throw new MediaFailure("invalid_source", "Review join is outside the program");
      if (program === active) {
        if (outcome.windows.length !== requestedWindows.length) throw new MediaFailure("source_unreadable", "Review windows are incomplete");
        windows = outcome.windows.map((window, index) => {
          const expected = requestedWindows[index]!, join = joins[index]!;
          if (window.start !== expected.start || window.duration !== Math.min(expected.duration, outcome.probe.frames - expected.start) || join.at < window.start || join.at >= window.start + window.duration) throw new MediaFailure("source_unreadable", "Review window does not cover its join");
          return { ...join, ...window };
        });
        first = outcome;
      }
      proxies.push({ key: program.key, ...outcome.copy, width: outcome.probe.width, height: outcome.probe.height, audio: outcome.probe.audio });
      const renewed = await updateClaim(rt, address, id, claim, "renew");
      if (!renewed.held) return lost(renewed.state);
    }
    if (first === null) throw new MediaFailure("invalid_source", "Review source has no program");
    for (const proxy of proxies) await verifyFile(rt.media.store, address, proxy, proxy.mediaType);
    for (const window of windows) await verifyFile(rt.media.store, address, window, "video/mp4");
    if (first.preview !== null) await verifyFile(rt.media.store, address, first.preview, "image/jpeg");
    if (first.strip !== null) await verifyFile(rt.media.store, address, first.strip, "image/jpeg");
    const originalMediaTypes: Record<string, string> = {};
    const originals = new Set(source.tracks.flatMap((track) => track.items.flatMap((item) => item.source === null ? [] : [item.source.digest])));
    await Promise.all([...originals].map(async (digest) => {
      const original = await rt.media.store.stat(address, digest);
      if (original !== null) originalMediaTypes[digest] = original.mediaType;
    }));
    const timeline = buildStudioReviewTimeline({ source, sourceDigest: claimed.record.sourceDigest, frames: first.probe.frames, rate: first.probe.rate, proxies, windows, originalMediaTypes });
    // The serializer only inspects the OTIO discriminator; review metadata differs from assembly metadata.
    const encoded = Buffer.from(serializeOtio(timeline as unknown as OtioTimeline), "utf8");
    const beforeTimeline = await updateClaim(rt, address, id, claim, "renew");
    if (!beforeTimeline.held) return lost(beforeTimeline.state);
    const timelineFile = await rt.media.store.put(owner, encoded, "application/json", guard);
    const outputs = { rate: first.probe.rate, frames: first.probe.frames, timeline: { digest: timelineFile.digest, bytes: timelineFile.bytes }, proxies, windows, tool: first.tool, preview: first.preview, strip: first.strip };
    const checked = reviewMediaOutputsSchema.safeParse(outputs);
    if (!checked.success) throw new MediaFailure("source_unreadable", "Review output facts are invalid");
    const finished = await updateClaim(rt, address, id, claim, { outputs: checked.data });
    return finished.held ? finished.state : lost(finished.state);
  } catch (error) {
    const failed = await updateClaim(rt, address, id, claim, { failure: failureOf(error) });
    return failed.held ? failed.state : lost(failed.state);
  }
}

export function studioViewingDigests(read: StudioReviewMediaRead): readonly string[] {
  const outputs = read.state.outputs;
  if (read.state.state !== "finished" || outputs === null) return [];
  return [...new Set([outputs.timeline.digest, ...outputs.proxies.map((proxy) => proxy.digest), ...outputs.windows.map((window) => window.digest)])].sort();
}

export async function studioPlayerMade(rt: StudioReviewRuntime, address: StudioAddress, input: StudioPlayerMadeInput): Promise<{ readonly kind: "player"; readonly madeBy: StudioMadeBy; readonly player: StudioPlayerSource; readonly blocks: readonly [] }> {
  if (input.versions.length < 1 || input.versions.length > 5 || new Set(input.versions).size !== input.versions.length) throw new StudioReviewMediaRefused("invalid_source", "A player needs one to five distinct versions");
  const reads = await Promise.all(input.versions.map((version) => studioReviewMediaFor(rt.db, address, input.stageId, version)));
  const timelines: StudioPlayerTimeline[] = [];
  const records: string[] = [];
  for (const read of reads) {
    if (read === null) continue;
    if (read.state.state === "queued" || read.state.state === "running") records.push(read.record.id);
    if (read.state.state !== "finished" || read.state.outputs === null) continue;
    const source = await readSource(rt.media.store, address, read.record);
    const ref = (digest: string, kind: StudioMediaRef["kind"]) => studioMediaRef({ productionId: address.productionId, stageId: input.stageId, artifactId: read.record.id, revision: read.record.version, digest, kind });
    const media: Record<string, StudioMediaRef> = {};
    for (const proxy of read.state.outputs.proxies) media[studioReviewTargetUrl(proxy.digest, proxy.mediaType)] = ref(proxy.digest, proxy.mediaType.startsWith("audio/") ? "audio" : "video");
    for (const window of read.state.outputs.windows) media[studioReviewTargetUrl(window.digest, "video/mp4")] = ref(window.digest, "video");
    timelines.push({ version: read.record.version, label: source.label, otio: ref(read.state.outputs.timeline.digest, "timeline"), media });
  }
  const current = input.versions[input.versions.length - 1]!;
  const currentRead = reads[reads.length - 1];
  const state: StudioPlayerSource["state"] = currentRead === null || currentRead === undefined ? "missing" : currentRead.state.state === "finished" ? "ready" : currentRead.state.state === "failed" ? "failed" : "preparing";
  const line = state === "ready" ? "" : state === "failed" && currentRead?.state.failure ? `The review copy could not be made. ${ERROR_LINES[currentRead.state.failure.code]}` : "Preparing this for review.";
  return { kind: "player", madeBy: input.madeBy, player: { stageId: input.stageId, title: input.title, focus: input.focus, emphasize: input.emphasize ?? [], shotDetails: input.shotDetails ?? false, range: input.range ?? null, current, timelines, pins: [], state, line, records }, blocks: [] };
}

/** Only media actually present in this viewer's stage projection may be served. */
export function studioViewMediaDigests(view: Pick<StudioStageView, "made">): ReadonlySet<string> {
  const digests = new Set<string>();
  const add = (ref: StudioMediaRef | null) => { if (ref !== null) digests.add(ref.digest); };
  const board = (cards: readonly { readonly sketch: StudioMediaRef | null }[]) => { for (const card of cards) add(card.sketch); };
  const made = view.made;
  if (made.kind === "player") {
    for (const timeline of made.player.timelines) { add(timeline.otio); for (const ref of Object.values(timeline.media)) add(ref); }
  } else if (made.kind === "board") board(made.board.cards);
  if (made.kind === "player" || made.kind === "document" || made.kind === "table" || made.kind === "checks") {
    for (const block of made.blocks) {
      switch (block.type) {
        case "sketch":
        case "mark":
          add(block.media);
          break;
        case "board":
          board(block.board.cards);
          break;
        case "stills":
          for (const card of block.cards) {
            add(card.still);
            add(card.sketch);
            for (const earlier of card.earlier) add(earlier.still);
          }
          break;
        case "shot-details":
          for (const shot of block.shots) add(shot.still);
          break;
        case "uploads":
        case "rows":
        case "read":
        case "heading":
        case "list":
        case "quote":
        case "points":
        case "table":
        case "page":
        case "shots":
        case "beats":
        case "swatches":
        case "source":
        case "archive":
        case "release":
          break;
        default: {
          const unhandled: never = block;
          throw new Error(`Unhandled stage block: ${JSON.stringify(unhandled)}`);
        }
      }
    }
  }
  return digests;
}
