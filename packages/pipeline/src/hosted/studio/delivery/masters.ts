import { validateDeliverables } from "../../../../../core/src/studio/documents/deliverables.ts";
import { validateMasterSpec, type MasterSpec } from "../../../../../core/src/studio/documents/master-spec.ts";
import { validateCaptions } from "../../../../../core/src/studio/documents/captions.ts";
import { validateScript } from "../../../../../core/src/studio/documents/script.ts";
import { validateBrief } from "../../../../../core/src/studio/documents/brief.ts";
import { validateRecordingPlan } from "../../../../../core/src/studio/documents/recording-plan.ts";
import type { ArtifactRef } from "../../../../../core/src/studio/common.ts";
import type { DeliveryWork, MastersOutputs } from "../../../../../core/src/studio/delivery-work.ts";
import type { ArtifactDigest } from "../../../../../core/src/domain.ts";
import type { StateTransaction } from "../../production-state.ts";
import { MasterError } from "../../../../../bridge/src/inspection/master.ts";
import { studioArtifactPointerPath, studioDigest, type StudioArtifactSnapshot, type StudioBindingState, type StudioRuntime } from "../contract.ts";
import type { StudioAddress } from "../controller-core.ts";
import { assertStudioArtifactDerivable, readStudioProductionView } from "../controller.ts";
import { graphStateOf } from "../evaluation.ts";
import { studioArtifactCurrency } from "../graph.ts";
import { readStageBinding, readStageCalls, readStageCallsHead, stageCallState } from "../stage-calls.ts";
import { loadStudioStageRegistry } from "../stage-registry.ts";
import { STUDIO_GATE_RELEASE } from "../release-data.ts";
import { readStudioArtifact, writeStudioArtifact } from "../artifact-store.ts";
import { cutModelOfVersion } from "../editorial/cut-model.ts";
import { studioPodcastChapters, studioSidecarFilename, studioWebVtt } from "./sidecars.ts";
import { StudioDeliveryClaimLost, StudioDeliveryFailure, StudioDeliverySuperseded, type StudioDeliveryLease } from "./work.ts";
import { StudioWorkStopped } from "../resume-hold.ts";
import { assertStudioMasterOutcome } from "./master-check.ts";
import { masterSpecConstraint } from "./master-spec-constraints.ts";
import { readLatestStudioDeliveryWork } from "./work.ts";

const ref = (a: StudioArtifactSnapshot): ArtifactRef => ({ artifactId: a.artifactId, revision: a.revision, digest: a.digest });
interface Inputs {
  readonly state: StudioBindingState;
  readonly specs: readonly { readonly spec: MasterSpec; readonly artifact: StudioArtifactSnapshot; readonly program: StudioArtifactSnapshot }[];
  readonly captions: StudioArtifactSnapshot;
  readonly script: StudioArtifactSnapshot;
  readonly digest: string;
}
async function inputsOf(rt: StudioRuntime, address: StudioAddress, requireWork: boolean): Promise<Inputs | null> {
  const { state } = await readStudioProductionView(rt.db, address, rt.release ?? STUDIO_GATE_RELEASE());
  const deliverables = validateDeliverables(state.artifacts.get("deliverables")?.content);
  const captions = state.artifacts.get("captions"), script = state.artifacts.get("script");
  if (!deliverables.valid || !captions || !script) return null;
  const graph = graphStateOf(state);
  const ids = Object.keys(deliverables.value.outputs).sort();
  const specs: { spec: MasterSpec; artifact: StudioArtifactSnapshot; program: StudioArtifactSnapshot }[] = [];
  for (const key of ids) {
    const id = key.startsWith("master/") ? key.slice(7) : key;
    const artifact = state.artifacts.get(`master-spec/${id}`);
    const parsed = validateMasterSpec(artifact?.content);
    if (!artifact || !parsed.valid || parsed.value.deliverableId !== id || !studioArtifactCurrency(graph, artifact.artifactId).current) return null;
    const output = deliverables.value.outputs[key]!;
    const program = state.artifacts.get(output.kind === "picture" ? "finished-cut" : "program-mix");
    if (!program || !studioArtifactCurrency(graph, program.artifactId).current) return null;
    specs.push({ spec: parsed.value, artifact, program });
  }
  const { binding } = await readStageBinding(rt.db, address, loadStudioStageRegistry().byId["master-spec"], rt.release ?? STUDIO_GATE_RELEASE());
  const head = await readStageCallsHead(rt.db, address, "master-spec");
  const call = stageCallState(await readStageCalls(rt.db, address, "master-spec", head), binding.digest);
  if (!call || call.call !== "accept" || call.actor.kind !== "person") return null;
  const finished = state.artifacts.get("finished-cut"), mix = state.artifacts.get("program-mix");
  const digest = studioDigest({ finishedCut: finished ? ref(finished) : null, programMix: mix ? ref(mix) : null,
    specifications: specs.map(({ artifact }) => ref(artifact)), captions: ref(captions), script: ref(script) });
  if (requireWork && specs.every(({ spec }) => studioArtifactCurrency(graph, `master/${spec.deliverableId}`).current)) {
    const latest = await readLatestStudioDeliveryWork(rt.db, address, "masters");
    if (latest?.state === "finished" && latest.inputDigest === digest && latest.outputs?.kind === "masters") return null;
  }
  return { state, specs, captions, script, digest };
}
export async function studioMastersStart(rt: StudioRuntime, address: StudioAddress): Promise<{ inputDigest: string } | null> {
  const inputs = await inputsOf(rt, address, true);
  return inputs ? { inputDigest: inputs.digest } : null;
}
export async function runStudioMastersWork(rt: StudioRuntime, address: StudioAddress, record: DeliveryWork, lease: StudioDeliveryLease): Promise<MastersOutputs> {
  const { state } = await readStudioProductionView(rt.db, address, rt.release ?? STUDIO_GATE_RELEASE());
  const wanted = validateDeliverables(state.artifacts.get("deliverables")?.content);
  if (wanted.valid) for (const [key, item] of Object.entries(wanted.value.outputs)) {
    const id = key.startsWith("master/") ? key.slice(7) : key;
    if (!state.artifacts.has(item.kind === "picture" ? "finished-cut" : "program-mix"))
      throw new StudioDeliveryFailure("program_missing", `no finished-cut or program-mix exists for ${id}`, id);
  }
  const inputs = await inputsOf(rt, address, false);
  if (!inputs || inputs.digest !== record.inputDigest) throw new StudioDeliverySuperseded();
  if (wanted.valid) for (const { spec } of inputs.specs) {
    const output = wanted.value.outputs[`master/${spec.deliverableId}`] ?? wanted.value.outputs[spec.deliverableId];
    const code = masterSpecConstraint(spec, output);
    if (code) throw new StudioDeliveryFailure(code, `The master specification does not match the accepted deliverable: ${code}.`, spec.deliverableId);
  }
  const captionDoc = validateCaptions(inputs.captions.content), scriptDoc = validateScript(inputs.script.content);
  const brief = validateBrief(inputs.state.artifacts.get("brief")?.content);
  const decision = inputs.state.artifacts.get("edit-decision");
  if (!captionDoc.valid || !scriptDoc.valid || !brief.valid || !decision) throw new StudioDeliveryFailure("spec_missing", "master documents are invalid");
  const model = await cutModelOfVersion(rt.db, address, decision.revision);
  if (!model) throw new StudioDeliveryFailure("spec_missing", "the locked cut documents are unavailable");
  const programFrames = model.frames;
  const rate = model.fps;
  if (!programFrames) throw new StudioDeliveryFailure("program_missing", "the locked cut has no picture timing");
  // A sound-only cut names its cues for its recordings, so the chapters find a scene's line through the recording plan.
  const plan = validateRecordingPlan(inputs.state.artifacts.get("recording-plan")?.content);
  const recordings = plan.valid ? plan.value.recordings : [];
  const outputs: MastersOutputs["masters"] = [];
  const allRefs = [inputs.captions, inputs.script, ...inputs.specs.flatMap(({ artifact, program }) => [artifact, program]), ...["edit-decision", "deliverables", "timeline"].flatMap((id) => { const item = inputs.state.artifacts.get(id); return item ? [item] : []; })].map(ref);
  const guard = async (tx: Pick<StateTransaction, "get">) => {
    await lease.assertHeld(tx);
    for (const item of allRefs) {
      const pointer = await tx.get<{ revision: number; digest: string }>(studioArtifactPointerPath(address.accountId, address.productionId, item.artifactId));
      if (!pointer || pointer.revision !== item.revision || pointer.digest !== item.digest) throw new StudioDeliverySuperseded();
    }
  };
  for (const { spec, artifact, program } of inputs.specs) {
    const id = spec.deliverableId;
    await lease.assertHeld();
    let inputDigest: string;
    try { inputDigest = assertStudioArtifactDerivable(inputs.state, `master/${id}`); }
    catch (error) { throw new StudioDeliveryFailure("program_missing", error instanceof Error ? error.message : String(error), id); }
    if (!rt.delivery?.tool || !rt.media) throw new StudioDeliveryFailure("worker_unavailable", "The studio's media tool did not answer.", id);
    const source = await rt.media.store.stat(address, program.digest);
    if (!source) throw new StudioDeliveryFailure("source_unreadable", "The finished program could not be read.", id);
    const owner = { ...address, unitId: "deliver", operation: record.workId };
    const sink = rt.media.store.artifactStore(owner, guard);
    let outcome;
    try {
      outcome = await rt.delivery.tool.master({ owner, program: source, master: { sourceDigest: program.digest, master: {
        kind: spec.kind, container: spec.container, codec: spec.codec,
        width: spec.kind === "picture" ? spec.raster.width : null, height: spec.kind === "picture" ? spec.raster.height : null,
        fps: spec.kind === "picture" ? spec.fps : null, sampleRate: spec.kind === "picture" ? spec.audio.sampleRate : spec.sampleRate,
        channels: spec.kind === "picture" ? spec.audio.channels : spec.channels, loudness: spec.loudness, programFrames,
      } } }, sink);
    } catch (error) {
      if (error instanceof MasterError) throw new StudioDeliveryFailure(error.code, error.message, id);
      if (error instanceof StudioDeliveryClaimLost || error instanceof StudioDeliverySuperseded || error instanceof StudioWorkStopped) throw error;
      throw new StudioDeliveryFailure("worker_unavailable", error instanceof Error ? error.message : String(error), id);
    }
    await lease.renew();
    assertStudioMasterOutcome(spec, outcome, programFrames);
    const stored = await rt.media.store.stat(address, outcome.output.digest);
    if (!stored || stored.bytes !== outcome.output.bytes || !await sink.verify(outcome.output.digest as ArtifactDigest)) throw new StudioDeliveryFailure("store_failed", "the mastered file was not stored with its measured digest", id);
    const refs = [ref(program), ref(artifact), ref(inputs.captions), ref(inputs.script)];
    const current = await readStudioArtifact(rt.db, { ...address, artifactId: `master/${id}` });
    let revision = current?.revision;
    if (!current || current.revision.digest !== stored.digest || current.revision.inputDigest !== inputDigest) {
      const summary = spec.kind === "picture" ? `Mastered to ${spec.raster.width} by ${spec.raster.height}, ${spec.fps} frames a second, H.264 and AAC.`
        : `Mastered to ${spec.container.toUpperCase()}, ${spec.sampleRate / 1000} kHz, ${spec.channels === 1 ? "mono" : "stereo"}.`;
      revision = await writeStudioArtifact(rt.db, { ...address, artifactId: `master/${id}`, type: "master", baseRevision: current?.revision.revision ?? null,
        content: null, digest: stored.digest, author: { kind: "system", component: "master" }, origin: "transform", inputs: refs, lineage: { from: "sources", refs }, inputDigest, summary }, { ...(rt.clock ? { clock: rt.clock } : {}), expectedEpoch: lease.epoch, guard });
    }
    const files: MastersOutputs["masters"][number]["files"] = [];
    const put = async (kind: "captions" | "transcript" | "chapters", value: string, mediaType: string) => {
      try {
        const file = await rt.media!.store.put(owner, new TextEncoder().encode(value), mediaType, guard);
        files.push({ kind, digest: file.digest, bytes: file.bytes, mediaType, name: studioSidecarFilename(brief.value.title, id, kind) });
      } catch (error) {
        if (error instanceof StudioDeliveryClaimLost || error instanceof StudioDeliverySuperseded || error instanceof StudioWorkStopped) throw error;
        await guard(rt.db);
        throw new StudioDeliveryFailure("store_failed", `the ${kind} file could not be stored`, id);
      }
    };
    if (spec.kind === "picture" && spec.captionFormat === "webvtt") await put("captions", studioWebVtt(captionDoc.value.cues, rate), "text/vtt");
    if (spec.kind === "sound" && spec.transcript === "webvtt") await put("transcript", studioWebVtt(captionDoc.value.cues, rate), "text/vtt");
    if (spec.kind === "sound" && spec.chapters === "podcast-json") await put("chapters", studioPodcastChapters(scriptDoc.value, captionDoc.value.cues, rate, recordings), "application/json");
    outputs.push({ deliverableId: id, master: { artifactId: `master/${id}`, revision: revision!.revision, digest: stored.digest, bytes: stored.bytes }, program: ref(program), specification: ref(artifact),
      facts: outcome.output.facts, gainDb: outcome.gainDb, files, commands: outcome.commands, tool: outcome.tool, ranAt: new Date((rt.clock ?? Date.now)()).toISOString() });
  }
  return { kind: "masters", masters: outputs };
}
