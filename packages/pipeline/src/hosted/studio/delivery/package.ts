import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ArtifactDigest } from "../../../../../core/src/domain.ts";
import type { StoredArtifact } from "../../../../../core/src/ports.ts";
import type { ArtifactRef, CreativeStation } from "../../../../../core/src/studio/common.ts";
import type { DeliveryWork, MastersOutputs, PackageOutputs } from "../../../../../core/src/studio/delivery-work.ts";
import { validateDeliverables } from "../../../../../core/src/studio/documents/deliverables.ts";
import { validateCurrentDeliveryManifest } from "../../../../../core/src/studio/documents/delivery-manifest.ts";
import { validateCaptions } from "../../../../../core/src/studio/documents/captions.ts";
import { validateBrief } from "../../../../../core/src/studio/documents/brief.ts";
import { deserializeOtio, serializeOtio } from "../../../../../assembly/src/otio/convert.ts";
import { hostedActionPath, hostedProductionPath, ProductionRepository, StateConflict, type Action, type Json, type Production, type StateTransaction } from "../../production-state.ts";
import { readStudioArtifact, writeStudioArtifact, type StudioArtifactRead } from "../artifact-store.ts";
import { loadHistory } from "../../state-history.ts";
import { DELIVER_UNIT, studioArtifactPointerPath, studioDigest, studioProductionScope, type StudioArtifactSnapshot, type StudioBindingState, type StudioRuntime } from "../contract.ts";
import { assertStudioArtifactDerivable, enqueueStudioGateAction, readStudioProductionView, StudioControllerRefused } from "../controller.ts";
import type { StudioAddress } from "../controller-core.ts";
import { graphStateOf } from "../evaluation.ts";
import { studioArtifactCurrency, studioEvidenceNodes, studioGateBinding } from "../graph.ts";
import { hostedActionId } from "../../controller.ts";
import { studioInstrumentCost } from "../control-standing.ts";
import { STUDIO_INSTRUMENTS } from "../instruments/index.ts";
import { studioProduceLockCurrent } from "../lock.ts";
import { runStudioGate } from "../loop.ts";
import { studioLoopOptionsOf } from "../hold-writer-cutover.ts";
import { STUDIO_GATE_RELEASE } from "../release-data.ts";
import { requestStudioReviewMedia, studioReviewMediaFor } from "../review-media.ts";
import { StudioReviewWorkFullError } from "../review-media-index.ts";
import { StudioWorkStopped } from "../resume-hold.ts";
import { StudioMediaRefused } from "../media-store.ts";
import type { StudioMediaOwner, StudioMediaWriteGuard, StudioReviewSourceSlot } from "../media-ports.ts";
import { readStageBinding, readStageCalls, readStageNotes, readStageNoteSends, noteStates, stageCallState } from "../stage-calls.ts";
import { loadStudioStageRegistry } from "../stage-registry.ts";
import { finishingLock } from "../editorial/finishing-candidates.ts";
import { cutModelOfVersion } from "../editorial/cut-model.ts";
import { buildStudioHandoffTimeline } from "./handoff.ts";
import { studioHandoffFilename } from "./sidecars.ts";
import { readLatestStudioDeliveryWork, studioDeliveryFencedDatabase, StudioDeliveryClaimLost, StudioDeliveryFailure, StudioDeliverySuperseded, type StudioDeliveryLease } from "./work.ts";

/** Loads the archive verifier only when a handoff must be checked. */
async function verifyHandoffArchive(path: string) {
  const { verifyTimelineArchive } = await import("../../../../../assembly/src/otio/archive.ts");
  return verifyTimelineArchive(path);
}

const ref = (a: StudioArtifactSnapshot): ArtifactRef => ({ artifactId: a.artifactId, revision: a.revision, digest: a.digest });
const stages = ["cut", "continuity", "sound-edit", "cut-review", "picture", "mix", "titles-captions", "qc"] as const satisfies readonly CreativeStation[];
/** The package gate's action id, derived as controller.ts derives it for this binding. Null when the gate is not admitted on this state. */
function packageGateActionId(rt: StudioRuntime, address: StudioAddress, state: StudioBindingState): string | null {
  const release = rt.release ?? STUDIO_GATE_RELEASE();
  const nodes = studioEvidenceNodes(state).filter((node) => node.unitKind === DELIVER_UNIT.kind && node.gate === "package" && node.authority === "instrument");
  const group = nodes.length === 0 ? undefined : { cost: "free" as const, instruments: nodes.filter((node) => studioInstrumentCost({ node, state, unit: DELIVER_UNIT, release, registry: STUDIO_INSTRUMENTS() }) === "free").map((node) => node.instrument) };
  const bound = studioGateBinding(state, DELIVER_UNIT, "package", "instrument", group);
  return bound.ok ? hostedActionId(address.productionId, `gate/${DELIVER_UNIT.id}/package/instrument`, studioDigest(bound.binding)) : null;
}
/** A settled package gate: its outcome when it succeeded, null while it is pending or running (it wakes the work when it finishes). */
function settledGate(action: Action): PackageOutputs["gate"] {
  const outcome = action.result;
  if (action.status !== "succeeded" || outcome === null || typeof outcome !== "object" || Array.isArray(outcome)) return null;
  const result = outcome.result;
  return result === "pass" || result === "fail" || result === "held" ? { actionId: action.id, result } : null;
}

async function packageInputs(rt: StudioRuntime, address: StudioAddress) {
  const release = rt.release ?? STUDIO_GATE_RELEASE();
  const { view, decision } = await finishingLock(rt, address);
  if (!decision) return null;
  const binding = await readStageBinding(rt.db, address, loadStudioStageRegistry().byId.qc, release);
  const call = stageCallState(await readStageCalls(rt.db, address, "qc"), binding.binding.digest);
  if (call?.call !== "accept" || call.actor.kind !== "person") return null;
  const state = view.state;
  const deliverables = validateDeliverables(state.artifacts.get("deliverables")?.content);
  const latest = await readLatestStudioDeliveryWork(rt.db, address, "masters");
  if (!deliverables.valid || latest?.state !== "finished" || latest.outputs?.kind !== "masters") return null;
  const ids = Object.keys(deliverables.value.outputs).map((key) => key.startsWith("master/") ? key.slice(7) : key).sort();
  if (ids.length !== latest.outputs.masters.length) return null;
  const graph = graphStateOf(state);
  const outputs: MastersOutputs["masters"][number][] = [];
  for (const id of ids) {
    const item = latest.outputs.masters.find((candidate) => candidate.deliverableId === id);
    const master = state.artifacts.get(`master/${id}`), spec = state.artifacts.get(`master-spec/${id}`);
    if (!item || !master || !spec || !studioArtifactCurrency(graph, master.artifactId).current ||
      master.revision !== item.master.revision || master.digest !== item.master.digest ||
      spec.revision !== item.specification.revision || spec.digest !== item.specification.digest) return null;
    outputs.push(item);
  }
  const digest = studioDigest({ masters: outputs.map((item) => ({ master: { artifactId: item.master.artifactId, revision: item.master.revision, digest: item.master.digest }, files: item.files.map((file) => ({ kind: file.kind, digest: file.digest })) })), specifications: outputs.map((item) => item.specification), editDecision: ref(decision) });
  return { state, view, decision, outputs, digest };
}

/** A published manifest is reusable only for the exact inputs of this package. */
function matchingManifest(input: { readonly state: StudioBindingState; readonly decision: StudioArtifactSnapshot; readonly outputs: MastersOutputs["masters"] }, current: StudioArtifactRead | null) {
  if (!current) return null;
  const snapshot = input.state.artifacts.get("delivery-manifest");
  const parsed = validateCurrentDeliveryManifest(current.content);
  if (!parsed.valid || !snapshot || snapshot.revision !== current.revision.revision || snapshot.digest !== current.revision.digest ||
    !studioArtifactCurrency(graphStateOf(input.state), "delivery-manifest").current ||
    parsed.value.editDecision.revision !== input.decision.revision || parsed.value.editDecision.digest !== input.decision.digest) return null;
  const refs = [ref(input.decision), ...input.outputs.flatMap((item) => [item.master, item.specification])];
  const recorded = current.revision.inputs ?? [];
  if (recorded.length !== refs.length || refs.some((item) => !recorded.some((entry) =>
    entry.artifactId === item.artifactId && entry.revision === item.revision && entry.digest === item.digest))) return null;
  if (Object.keys(parsed.value.outputs).length !== input.outputs.length || !input.outputs.every((item) => {
    const output = parsed.value.outputs[item.deliverableId];
    if (!output || output.master.artifactId !== item.master.artifactId || output.master.digest !== item.master.digest ||
      output.specification.artifactId !== item.specification.artifactId || output.specification.revision !== item.specification.revision ||
      output.specification.digest !== item.specification.digest) return false;
    const files = output.kind === "picture"
      ? [{ kind: "captions", file: output.captions }]
      : [{ kind: "transcript", file: output.transcript }, { kind: "chapters", file: output.chapters }];
    const present = files.filter((entry) => entry.file !== null);
    return present.length === item.files.length && item.files.every((file, index) =>
      present[index]?.kind === file.kind && present[index]?.file?.digest === file.digest);
  })) return null;
  return parsed.value;
}

type PackageLockPorts = { readonly readLockView?: typeof readStudioProductionView };

export async function studioPackageStart(rt: StudioRuntime, address: StudioAddress, ports: PackageLockPorts = {}): Promise<{ inputDigest: string } | null> {
  const inputs = await packageInputs(rt, address);
  if (!inputs) return null;
  const lockView = await (ports.readLockView ?? readStudioProductionView)(rt.db, address, rt.release ?? STUDIO_GATE_RELEASE());
  if (!await studioProduceLockCurrent(rt.db, address, lockView)) return null;
  const manifest = inputs.state.artifacts.has("delivery-manifest") ? await readStudioArtifact(rt.db, { ...address, artifactId: "delivery-manifest" }) : null;
  if (manifest && matchingManifest(inputs, manifest)) {
    const media = await studioReviewMediaFor(rt.db, address, "package", manifest.revision.revision);
    const gateId = packageGateActionId(rt, address, inputs.state);
    const action = gateId === null ? null : await rt.db.get<Action>(hostedActionPath(address.accountId, gateId));
    const previous = await readLatestStudioDeliveryWork(rt.db, address, "package");
    if (previous?.state === "finished" && previous.inputDigest === inputs.digest && media !== null && media.state.state !== "failed" &&
      action !== null && (action.status === "succeeded" || action.status === "pending" || action.status === "running")) return null;
  }
  return { inputDigest: inputs.digest };
}

export async function runStudioPackageWork(rt: StudioRuntime, address: StudioAddress, record: DeliveryWork, lease: StudioDeliveryLease, ports: PackageLockPorts & { readonly verifyArchive?: typeof verifyHandoffArchive } = {}): Promise<PackageOutputs> {
  const input = await packageInputs(rt, address);
  if (!input || input.digest !== record.inputDigest) throw new StudioDeliverySuperseded();
  await lease.assertHeld();
  const lockView = await (ports.readLockView ?? readStudioProductionView)(rt.db, address, rt.release ?? STUDIO_GATE_RELEASE());
  if (!await studioProduceLockCurrent(rt.db, address, lockView)) {
    const unit = lockView.evaluation?.graph.stations.find((station) => station.id === "produce")?.units.find((item) => item.status !== "passed");
    throw new StudioDeliveryFailure("produce_not_locked", `${unit?.id ?? "produce"} is ${unit?.status ?? "unlocked"}`);
  }
  const history = input.view.head ? await loadHistory(rt.db, studioProductionScope(address.accountId, address.productionId), input.view.head) : [];
  const locked = [...history].reverse().find((entry) => entry.kind === "studio.lock" && entry.payload !== null && typeof entry.payload === "object" && !Array.isArray(entry.payload) && entry.payload.station === "produce");
  const lockRevision = locked?.productionRevisionAfter ?? null;
  if (!rt.media) throw new StudioDeliveryFailure("store_failed", "the media store is unavailable");
  const refs = [ref(input.decision), ...input.outputs.flatMap((item) => [item.master, item.specification])];
  const current = await readStudioArtifact(rt.db, { ...address, artifactId: "delivery-manifest" });
  const published = matchingManifest(input, current);
  const guard = async (tx: Parameters<StudioDeliveryLease["assertHeld"]>[0]) => {
    await lease.assertHeld(tx);
    const production = await tx!.get<Production>(hostedProductionPath(address.accountId, address.productionId));
    if (!production || production.revision !== input.view.production.revision) throw new StudioDeliverySuperseded();
    for (const item of refs) {
      const pointer = await tx!.get<{ revision: number; digest: string }>(studioArtifactPointerPath(address.accountId, address.productionId, item.artifactId));
      if (!pointer || pointer.revision !== item.revision || pointer.digest !== item.digest) throw new StudioDeliverySuperseded();
    }
    if (published && current) {
      const pointer = await tx!.get<{ revision: number; digest: string }>(studioArtifactPointerPath(address.accountId, address.productionId, "delivery-manifest"));
      if (!pointer || pointer.revision !== current.revision.revision || pointer.digest !== current.revision.digest) throw new StudioDeliverySuperseded();
    }
  };
  const owner = { ...address, unitId: "deliver", operation: record.workId };
  const store = rt.media.store.artifactStore(owner, guard, { files: "publish" });
  let revision = current?.revision;
  let handoff: PackageOutputs["handoff"];
  let dir: string | null = null;
  try {
    if (published && current) {
      let saved: [StoredArtifact | null, StoredArtifact | null];
      try {
        saved = await Promise.all([
          store.get(published.handoff.digest as ArtifactDigest), store.get(published.handoff.contentDigest as ArtifactDigest),
        ]);
      } catch (error) {
        if (error instanceof StudioDeliveryClaimLost || error instanceof StudioDeliverySuperseded || error instanceof StudioWorkStopped) throw error;
        await guard(rt.db);
        throw new StudioDeliveryFailure("store_failed", "the published handoff could not be read");
      }
      const [archive, content] = saved;
      if (!archive || archive.bytes !== published.handoff.byteCount || !content) throw new StudioDeliveryFailure("store_failed", "the published handoff is unavailable");
      const verified = await (ports.verifyArchive ?? verifyHandoffArchive)(archive.path);
      if (!verified.valid || verified.archiveDigest !== published.handoff.digest || verified.contentDigest !== published.handoff.contentDigest || verified.mediaCount !== 1) {
        throw new StudioDeliveryFailure("handoff_invalid", verified.errors.join("; ") || "the published handoff is invalid");
      }
      let text: string;
      try { text = await readFile(content.path, "utf8"); }
      catch (error) {
        if (error instanceof StudioDeliveryClaimLost || error instanceof StudioDeliverySuperseded || error instanceof StudioWorkStopped) throw error;
        await guard(rt.db);
        throw new StudioDeliveryFailure("store_failed", "the published timeline could not be read");
      }
      if (`sha256:${createHash("sha256").update(text).digest("hex")}` !== published.handoff.contentDigest) throw new StudioDeliveryFailure("handoff_invalid", "the published timeline digest differs");
      let timeline;
      try { timeline = deserializeOtio(text); }
      catch { throw new StudioDeliveryFailure("handoff_invalid", "the published timeline is invalid"); }
      if (!timeline.tracks || !Array.isArray(timeline.tracks.children) || timeline.tracks.children.some((track) => track.OTIO_SCHEMA !== "Track.1" || !Array.isArray(track.children))) {
        throw new StudioDeliveryFailure("handoff_invalid", "the published timeline tracks are invalid");
      }
      const tracks = timeline.tracks.children;
      handoff = { digest: archive.digest, bytes: archive.bytes, contentDigest: content.digest, contentBytes: content.bytes, name: published.handoff.name,
        tracks: tracks.length, clips: tracks.reduce((sum, track) => sum + (track.OTIO_SCHEMA === "Track.1" ? track.children.filter((child: { readonly OTIO_SCHEMA?: unknown }) => child.OTIO_SCHEMA === "Clip.2").length : 0), 0), media: verified.mediaCount };
    } else {
      const brief = validateBrief(input.state.artifacts.get("brief")?.content);
      const captions = validateCaptions(input.state.artifacts.get("captions")?.content);
      const model = await cutModelOfVersion(rt.db, address, input.decision.revision);
      if (!brief.valid || !captions.valid || !model) throw new StudioDeliveryFailure("handoff_invalid", "the locked cut documents are unavailable");
      const chosen = [...input.outputs].sort((a, b) => Number(a.facts.videoCodec === null) - Number(b.facts.videoCodec === null) || (a.deliverableId < b.deliverableId ? -1 : a.deliverableId > b.deliverableId ? 1 : 0))[0]!;
      const masterMedia = await rt.media.store.stat(address, chosen.master.digest);
      if (!masterMedia || masterMedia.bytes !== chosen.master.bytes) throw new StudioDeliveryFailure("store_failed", "the master is unavailable");
      const source = await store.get(chosen.master.digest as ArtifactDigest);
      if (!source) throw new StudioDeliveryFailure("store_failed", "the master could not be read");
      const noteLists = await Promise.all(stages.map(async (stage) => noteStates(await readStageNotes(rt.db, address, stage), await readStageNoteSends(rt.db, address, stage))));
      const picture = chosen.facts.videoCodec !== null;
      const rate = picture ? chosen.facts.fps : chosen.facts.sampleRate;
      const duration = picture ? chosen.facts.frames : chosen.facts.sampleCount;
      if (!rate || !duration) throw new StudioDeliveryFailure("handoff_invalid", "the master has no duration or rate");
      const items = model.items.filter((item) => item.track === "V1" && item.source !== null);
      const chapters: { id: string; text: string; start: number; duration: number }[] = [];
      const chapterFile = !picture ? chosen.files.find((file) => file.kind === "chapters") : undefined;
      if (chapterFile) {
        const stored = await store.get(chapterFile.digest as ArtifactDigest);
        if (!stored) throw new StudioDeliveryFailure("store_failed", "the chapters file is unavailable");
        let raw: unknown;
        try { raw = JSON.parse(await readFile(stored.path, "utf8")); }
        catch { throw new StudioDeliveryFailure("handoff_invalid", "the chapters file is invalid"); }
        if (!raw || typeof raw !== "object" || !("chapters" in raw) || !Array.isArray(raw.chapters)) throw new StudioDeliveryFailure("handoff_invalid", "the chapters file is invalid");
        const entries = raw.chapters;
        for (const [index, entry] of entries.entries()) {
          if (!entry || typeof entry !== "object" || typeof entry.startTime !== "number" || !Number.isFinite(entry.startTime) || entry.startTime < 0 || typeof entry.title !== "string") {
            throw new StudioDeliveryFailure("handoff_invalid", "a chapter is invalid");
          }
          const start = Math.round(entry.startTime * rate);
          const next = entries[index + 1];
          const end = next && typeof next.startTime === "number" ? Math.round(next.startTime * rate) : duration;
          if (end <= start || end > duration) throw new StudioDeliveryFailure("handoff_invalid", "chapter timing is invalid");
          chapters.push({ id: `chapter-${index + 1}`, text: entry.title, start, duration: end - start });
        }
      }
      const cues = picture ? captions.value.cues : captions.value.cues.map((cue) => ({
        ...cue,
        fromFrame: Math.round(cue.fromFrame * rate / model.fps), toFrame: Math.round(cue.toFrame * rate / model.fps)
      }));
      if (cues.some((cue) => cue.fromFrame < 0 || cue.toFrame <= cue.fromFrame || cue.toFrame > duration)) throw new StudioDeliveryFailure("handoff_invalid", "a caption cue falls outside the program");
      const timeline = buildStudioHandoffTimeline({
        title: brief.value.title, production: address.productionId,
        editDecision: { revision: input.decision.revision, digest: input.decision.digest }, master: { ...chosen.master, deliverableId: chosen.deliverableId, mediaType: masterMedia.mediaType },
        kind: picture ? "picture" : "sound", rate, duration,
        items: items.map((item, index) => ({ start: item.start, duration: (items[index + 1]?.start ?? model.frames) - item.start, source: item.source! })),
        captions: cues, chapters, notes: noteLists.flat()
      });
      const text = serializeOtio(timeline), contentDigest = `sha256:${createHash("sha256").update(text).digest("hex")}`;
      const name = studioHandoffFilename(brief.value.title, (current?.revision.revision ?? 0) + 1);
      dir = await mkdtemp(join(tmpdir(), "studio-handoff-"));
      const path = join(dir, name);
      try {
        // Archive creation stays off the delivery module's startup path.
        const { createProgramTimelineArchive } = await import("../../../../../assembly/src/program/archive.ts");
        await createProgramTimelineArchive({ timeline: text, timelineDigest: contentDigest, media: [{ digest: source.digest, path: source.path }], output: path });
      }
      catch (error) { throw new StudioDeliveryFailure("handoff_invalid", error instanceof Error ? error.message : String(error)); }
      const size = (await stat(path)).size;
      if (size > 2 * 1024 * 1024 * 1024) throw new StudioDeliveryFailure("handoff_too_large", "the handoff exceeds 2 GiB");
      const verified = await (ports.verifyArchive ?? verifyHandoffArchive)(path);
      if (!verified.valid || verified.mediaCount !== 1) throw new StudioDeliveryFailure("handoff_invalid", verified.errors.join("; ") || "the archive must contain one media file");
      await lease.assertHeld();
      let archive: StoredArtifact;
      let content: StoredArtifact;
      try {
        archive = await store.put(path, "application/zip");
        content = await store.put(new TextEncoder().encode(text), "application/json");
      } catch (error) {
        if (error instanceof StudioDeliveryClaimLost || error instanceof StudioDeliverySuperseded || error instanceof StudioWorkStopped) throw error;
        await guard(rt.db);
        throw new StudioDeliveryFailure("store_failed", "the handoff file could not be stored");
      }
      const outputs: Record<string, unknown> = {};
      for (const item of input.outputs) {
        const media = await rt.media.store.stat(address, item.master.digest);
        if (!media || media.bytes !== item.master.bytes) throw new StudioDeliveryFailure("store_failed", `master ${item.deliverableId} is unavailable`);
        for (const sidecar of item.files) {
          const stored = await rt.media.store.stat(address, sidecar.digest);
          if (!stored || stored.bytes !== sidecar.bytes || stored.mediaType !== sidecar.mediaType) throw new StudioDeliveryFailure("store_failed", `${sidecar.kind} for ${item.deliverableId} is unavailable`);
        }
        const f = item.facts;
        const file = (kind: "captions" | "transcript" | "chapters") => { const x = item.files.find((entry) => entry.kind === kind); return x ? { digest: x.digest, byteCount: x.bytes, mediaType: x.mediaType, name: x.name } : null; };
        const common = {
          deliverableId: item.deliverableId, master: { artifactId: item.master.artifactId, digest: item.master.digest, byteCount: media.bytes }, specification: item.specification,
          measuredLoudness: { integratedLufs: f.integratedLufs, loudnessRangeLu: f.loudnessRangeLu, truePeakDbfs: f.truePeakDbfs }
        };
        outputs[item.deliverableId] = f.videoCodec !== null ? { ...common, kind: "picture", raster: { width: f.width, height: f.height }, fps: f.fps, frameCount: f.frames, captions: file("captions") }
          : { ...common, kind: "sound", sampleRate: f.sampleRate, channels: f.channels, sampleCount: f.sampleCount, transcript: file("transcript"), chapters: file("chapters") };
      }
      const manifest = { schemaVersion: 1, editDecision: { revision: input.decision.revision, digest: input.decision.digest }, handoff: { digest: archive.digest, byteCount: archive.bytes, contentDigest: content.digest, name, deliverableId: chosen.deliverableId }, outputs };
      const parsed = validateCurrentDeliveryManifest(manifest);
      if (!parsed.valid) throw new StudioDeliveryFailure("handoff_invalid", "the delivery manifest is invalid");
      revision = await writeStudioArtifact(rt.db, { ...address, artifactId: "delivery-manifest", type: "delivery-manifest", baseRevision: current?.revision.revision ?? null, content: manifest as Json, author: { kind: "system", component: "master" }, origin: "transform", inputs: refs.map(({ artifactId, revision, digest }) => ({ artifactId, revision, digest })), lineage: { from: "sources", refs: refs.map(({ artifactId, revision, digest }) => ({ artifactId, revision, digest })) }, inputDigest: assertStudioArtifactDerivable(input.state, "delivery-manifest"), summary: `Packed ${input.outputs.length} ${input.outputs.length === 1 ? "master" : "masters"} and the handoff.` }, { ...(rt.clock ? { clock: rt.clock } : {}), expectedEpoch: lease.epoch, guard });
      handoff = { digest: archive.digest, bytes: archive.bytes, contentDigest: content.digest, contentBytes: content.bytes, name, tracks: timeline.tracks.children.length, clips: (picture ? items.length : 0) + 1, media: verified.mediaCount };
    }
    await lease.assertHeld();
    // Stage registration reaches delivery work, so defer this dependency until the manifest exists.
    const { stage } = await import("../stages/package.ts");
    const reviewSource = await stage.reviewSource?.(rt, address, revision!.revision, "package");
    if (!reviewSource) throw new StudioDeliveryFailure("store_failed", "the package review source is unavailable");
    const fenced = studioDeliveryFencedDatabase(rt.db, lease);
    const staging = rt.media.store.staging;
    const reviewGuard = (inner: StudioMediaWriteGuard): StudioMediaWriteGuard => async (tx: StateTransaction) => {
      await guard(tx);
      await inner(tx);
    };
    const fencedStaging = staging === undefined ? undefined : new Proxy(staging, { get(target, key) {
      if (key === "stageSource" && target.stageSource) return (sourceOwner: StudioMediaOwner, bytes: Uint8Array, mediaType: string, inner: StudioMediaWriteGuard, token: string) =>
        target.stageSource!(sourceOwner, bytes, mediaType, reviewGuard(inner), token);
      if (key === "commitSource" && target.commitSource) return (sourceOwner: StudioMediaOwner, slot: StudioReviewSourceSlot, inner: StudioMediaWriteGuard) =>
        target.commitSource!(sourceOwner, slot, reviewGuard(inner));
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    const reviewStore = new Proxy(rt.media.store, { get(target, key) {
      if (key === "staging") return fencedStaging;
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    try {
      const review = await requestStudioReviewMedia({ ...rt, db: fenced, media: { ...rt.media, store: reviewStore } }, address, reviewSource, null, async (tx) => guard(tx), lease.epoch);
      if (review.state.state === "failed" && !review.started) throw new StudioDeliveryFailure("store_failed", "the handoff review copy could not be made");
    } catch (error) {
      await guard(rt.db);
      if (error instanceof StudioReviewWorkFullError || error instanceof StudioMediaRefused) throw new StudioDeliveryFailure("store_failed", "the handoff review copy could not be made");
      throw error;
    }
    const options = { release: rt.release ?? STUDIO_GATE_RELEASE(), ...(rt.clock ? { clock: rt.clock } : {}), maxClockSkewMs: rt.maxClockSkewMs, expectedEpoch: lease.epoch };
    const gateId = packageGateActionId(rt, address, (await readStudioProductionView(fenced, address, options.release)).state);
    let action = gateId === null ? null : await fenced.get<Action>(hostedActionPath(address.accountId, gateId));
    if (action === null) {
      try {
        action = (await enqueueStudioGateAction(fenced, address, { unit: DELIVER_UNIT, gate: "package", authority: "instrument" }, options)).action;
      } catch (error) {
        if (error instanceof StudioDeliveryClaimLost || error instanceof StudioDeliverySuperseded || error instanceof StudioWorkStopped) throw error;
        if (error instanceof StudioControllerRefused) {
          const detail = Buffer.from(error.reasons.join("; ") || error.message);
          let length = Math.min(detail.length, 500);
          while (length > 0 && length < detail.length && (detail[length]! & 0xc0) === 0x80) length--;
          throw new StudioDeliveryFailure("gate_unavailable", detail.subarray(0, length).toString("utf8"));
        }
        if (!(error instanceof StateConflict)) throw error;
        action = gateId === null ? null : await fenced.get<Action>(hostedActionPath(address.accountId, gateId));
      }
    }
    if (action?.status === "failed") throw new StudioDeliveryFailure("gate_unavailable", "the package check failed to run");
    let gate: PackageOutputs["gate"] = action === null ? null : settledGate(action);
    const now = (rt.clock ?? Date.now)();
    if (action && rt.measure && (action.status === "pending" || (action.status === "running" && (action.expiresAtMs === null || action.expiresAtMs <= now - rt.maxClockSkewMs)))) {
      const production = await fenced.get<Production>(hostedProductionPath(address.accountId, address.productionId));
      if (!production) throw new StateConflict("production not found");
      const repository = new ProductionRepository(fenced, address.accountId, { maxClockSkewMs: rt.maxClockSkewMs, ...(rt.clock ? { clock: rt.clock } : {}) });
      const claim = await repository.claim(address.productionId, action.id, production.revision, "studio-delivery", randomUUID(), rt.leaseMs, lease.epoch);
      if (claim) {
        try {
          const done = await runStudioGate(fenced, address, claim, production.revision, { isProven: rt.isProven, catalog: rt.catalog, measure: rt.measure, editJudge: rt.editJudge, release: options.release, clock: rt.clock, leaseMs: rt.leaseMs, maxClockSkewMs: rt.maxClockSkewMs, expectedEpoch: lease.epoch, ...studioLoopOptionsOf(rt, address) });
          const result = done.evidence.result;
          gate = { actionId: done.action.id, result: result === "pass" ? "pass" : result === "fail" ? "fail" : "held" };
        } catch (error) {
          await lease.assertHeld();
          throw error;
        }
      }
    }
    return { kind: "package", produceLock: lockRevision === null ? null : { revision: lockRevision }, manifest: { revision: revision!.revision, digest: revision!.digest }, handoff, gate };
  } finally { if (dir !== null) await rm(dir, { recursive: true, force: true }); }
}
