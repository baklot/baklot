import { afterEach, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import type { ProductionPlanAudioV1 } from "../../../core/src/production-plan-audio-v1.ts";
import type { ArtifactRef } from "../../../core/src/studio/common.ts";
import type { RightsRecord } from "../../../core/src/studio/rights.ts";
import { validateReviewSource, type ReviewMediaState, type StudioReviewSource } from "../../../core/src/studio/review-media.ts";
import { readStudioAgentReviewSource } from "../../src/hosted/studio/agent-review-source.ts";
import { readStudioArtifact, loadStudioArtifacts, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { studioAnimaticEvidencePath } from "../../src/hosted/studio/animatic-record.ts";
import { INTENT_UNIT, studioArtifactPointerPath, studioDigest, studioHeadPath, studioProductionScope, type StudioBindingState, type StudioPerson, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { loadStudioRun, readStudioHead, type StudioAddress } from "../../src/hosted/studio/controller-core.ts";
import { studioDecisionBinding, studioGateBinding } from "../../src/hosted/studio/graph.ts";
import { STUDIO_AUDIO_INTENT_GATE_RECORDS } from "../../src/hosted/studio/audio/policy.ts";
import { studioPipelineFor } from "../../src/hosted/studio/pipelines.ts";
import type { StudioMediaStore } from "../../src/hosted/studio/media-ports.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedProductionPath, type Json, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { publishJsonValue } from "../../src/hosted/state-values.ts";
import type { StudioBlock, StudioStageMade } from "../../src/hosted/studio/stage-view.ts";
import { recordStudioRights } from "../../src/hosted/studio/rights-ledger.ts";
import { ledgerRights } from "../../src/hosted/studio/production-rights.ts";
import { requestStudioReviewMedia, studioPlayerMade, type StudioReviewRuntime } from "../../src/hosted/studio/review-media.ts";
import { effectiveStageDefinition, loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { STUDIO_STARTER } from "../../src/hosted/studio/starter.ts";
import { STUDIO_AUDIO_STAGE_MODULES } from "../../src/hosted/studio/audio/stages/index.ts";
import { audioRelationHow } from "../../src/hosted/studio/audio/stages/bridges.ts";
import { studioAudioConsentHold, studioRecordingConsent } from "../../src/hosted/studio/audio/consent.ts";
import { addStudioRecording, STUDIO_RECORDING_MEDIA_TYPES } from "../../src/hosted/studio/audio/recordings.ts";
import { readStudioTranscripts } from "../../src/hosted/studio/audio/transcripts.ts";
import { closeStudioRecordingsForTest, openStudioRecordingsForTest, studioRecordingsThrough, STUDIO_RECORDINGS_CLOSED_LINE, STUDIO_RECORDINGS_CLOSED_WORDS } from "../../src/hosted/studio/audio/recording-gate.ts";
import type { StudioStageContext } from "../../src/hosted/studio/stages/generic.ts";
import { STUDIO_STAGE_MODULES } from "../../src/hosted/studio/stages/index.ts";
import { studioStageModuleFor } from "../../src/hosted/studio/stages/modules.ts";
import { audioRecordingFixture, AUDIO_CLOCK, AUDIO_ID, AUDIO_NOW } from "./fixtures/audio-recording.ts";
import { f3Policy } from "./fixtures/produce-production.ts";

interface World {
  db: MemoryStateDatabase;
  rt: StudioRuntime;
  store: StudioMediaStore;
  address: StudioAddress;
  person: StudioPerson;
  grant(subject?: string): Promise<RightsRecord>;
  withdraw(subject?: string): Promise<void>;
  close(): Promise<void>;
}
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });
const maker = { maker: { kind: "person" as const, name: "you" }, at: "2026-11-16T12:00:00.000Z" };
const digest = (value: string) => studioDigest(value);

async function world() {
  const w = await audioRecordingFixture({ twoSpeakers: true });
  cleanup.push(w.close);
  const previous = await readStudioArtifact(w.db, { ...w.address, artifactId: "recording-plan" });
  if (!previous) throw new Error("recording plan missing");
  await writeStudioArtifact(w.db, { lineage: { from: "human_input" },
    ...w.address, artifactId: "recording-plan", type: "recording-plan", baseRevision: previous.pointer.revision,
    content: {
      schemaVersion: 1, recordings: [
      { id: AUDIO_ID, order: 1, segmentId: STUDIO_STARTER.sceneId, where: "Studio", speakerIds: ["guest-a", "guest-b"], lineIds: [STUDIO_STARTER.beatId], targetSeconds: 30 },
      { id: "outro", order: 2, segmentId: STUDIO_STARTER.sceneId, where: "Remote", speakerIds: ["guest-b"], lineIds: [], targetSeconds: 90 },
      ]
    }, author: w.person, origin: "human_edit", summary: "Two recording fixture."
  }, { clock: AUDIO_CLOCK });
  return w;
}

function audioPlan(): ProductionPlanAudioV1 {
  return {
    schemaVersion: 1, medium: "audio", title: "Conversation", brief: "Talk to guests.", canonVersion: digest("canon"), sampleRate: 48_000,
    durationEnvelope: { minSamples: 1, maxSamples: 48_000 * 600 },
    cast: [
      { role: "narrator", id: "narrator", name: "Narrator", voiceId: "voice-1" },
      { role: "known_person", id: "guest-a", name: "Ana Ruiz", personId: "person-a" },
      { role: "known_person", id: "guest-b", name: "Ben Reed", personId: "person-b" },
    ],
    recordings: [
      { id: "outro", order: 2, segmentId: STUDIO_STARTER.sceneId, where: "Remote", speakerIds: ["guest-b"], lineIds: [], targetSamples: 48_000 * 90 },
      { id: AUDIO_ID, order: 1, segmentId: STUDIO_STARTER.sceneId, where: "Studio", speakerIds: ["guest-a", "guest-b"], lineIds: [STUDIO_STARTER.beatId], targetSamples: 48_000 * 30 },
    ],
    lines: [{ id: STUDIO_STARTER.beatId, recordingId: AUDIO_ID, speakerId: "guest-a", text: "A planned line." }],
    prohibitions: [], contractDocuments: [], deliverables: [{ id: "master/audio", output: { kind: "sound", mixTarget: "podcast" } }],
  };
}

async function context(w: World, stageId: keyof typeof STUDIO_AUDIO_STAGE_MODULES): Promise<StudioStageContext> {
  const script = await readStudioArtifact(w.db, { ...w.address, artifactId: "script" });
  if (script === null) throw new Error("script missing");
  const snapshots = await loadStudioArtifacts(w.db, w.address, ["script", "recording-set", "recording", "source", "animatic"]);
  const binding = { productionId: w.address.productionId, medium: "audio", audioPlan: { ok: true, digest: digest("plan"), plan: audioPlan() }, artifacts: new Map(snapshots.map((item) => [item.artifactId, item])) } as unknown as StudioBindingState;
  return {
    rt: w.rt, address: w.address, person: w.person, timeZone: "UTC", reads: { release: STUDIO_GATE_RELEASE(), agentGrants: [] },
    definition: loadStudioStageRegistry().byId[stageId], artifacts: stageId === "pages" ? [script] : [], primary: stageId === "pages" ? script : null,
    binding, placement: null, effective: null, madeBy: maker,
  };
}

async function addFile(w: World, id: string, n: number, value: string) {
  const file = await w.store.put({ ...w.address, unitId: "audio", operation: `fixture-${id}-${n}` }, Buffer.from(value), "audio/wav");
  const artifactId = `recording/${id}/${n}`;
  await writeStudioArtifact(w.db, { lineage: { from: "recording_intake" }, ...w.address, artifactId, type: "recording", baseRevision: null, content: null, digest: file.digest, author: w.person, origin: "human_edit", summary: "Recorded." }, { clock: AUDIO_CLOCK });
  return { artifactId, revision: 1, digest: file.digest };
}

async function setRecordings(w: World, items: readonly { recordingId: string; file: ArtifactRef | null }[]) {
  const old = await readStudioArtifact(w.db, { ...w.address, artifactId: "recording-set" });
  await writeStudioArtifact(w.db, { lineage: (items.flatMap((item) => item.file ? [item.file] : [])).length ? { from: "sources", refs: items.flatMap((item) => item.file ? [item.file] : []) } : { from: "human_input" }, ...w.address, artifactId: "recording-set", type: "recording-set", baseRevision: old?.pointer.revision ?? null, content: { schemaVersion: 1, items: [...items] }, author: w.person, origin: "human_edit", summary: "Recording set.", inputs: items.flatMap((item) => item.file ? [item.file] : []) }, { clock: AUDIO_CLOCK });
}

async function cite(w: World, recordingId: string, n: number, castId: string, subject: string) {
  await recordStudioRights(w.db, w.address.accountId, { kind: "production", productionId: w.address.productionId }, {
    schemaVersion: 1, useId: `consent-${recordingId}-${n}-${castId}`, kind: "consent", subject, scope: "cue", scopeId: recordingId,
    evidenceDigest: digest(`release-${subject}`), terms: { commercialUse: "allowed", territory: "worldwide" }, recordedBy: w.person,
    recordedAt: new Date(AUDIO_CLOCK()).toISOString(), status: "active", withdrawnAt: null, withdrawnBy: null, cites: `grant-${subject}`,
  });
}

async function supersededRecording(w: World) {
  const grant = await w.grant("person-a");
  await w.grant("person-b");
  const oldGrant = { ...grant, useId: "grant-old-person-a", terms: { ...grant.terms, expires: "2026-11-17" } };
  await recordStudioRights(w.db, w.address.accountId, { kind: "project", projectId: "own" }, oldGrant);
  const first = await addFile(w, AUDIO_ID, 1, "old recording");
  await recordStudioRights(w.db, w.address.accountId, { kind: "production", productionId: w.address.productionId }, {
    ...oldGrant, useId: `consent-${AUDIO_ID}-1-guest-a`, scope: "cue", scopeId: AUDIO_ID, cites: oldGrant.useId,
  });
  await cite(w, AUDIO_ID, 1, "guest-b", "person-b");
  await setRecordings(w, [{ recordingId: AUDIO_ID, file: first }]);
  const current = await addFile(w, AUDIO_ID, 2, "current recording");
  await cite(w, AUDIO_ID, 2, "guest-a", "person-a"); await cite(w, AUDIO_ID, 2, "guest-b", "person-b");
  await setRecordings(w, [{ recordingId: AUDIO_ID, file: current }]);
  return { ...w, rt: { ...w.rt, clock: () => AUDIO_NOW + 2 * 86_400_000 }, first, current };
}

function madeBlocks(made: StudioStageMade): readonly StudioBlock[] {
  if (made.kind !== "table" && made.kind !== "checks" && made.kind !== "document" && made.kind !== "player") throw new Error("no stage blocks");
  return made.blocks;
}

function table(block: StudioBlock | undefined): Extract<StudioBlock, { type: "table" }> {
  if (block?.type !== "table") throw new Error("no table");
  return block;
}

function uploads(block: StudioBlock | undefined): Extract<StudioBlock, { type: "uploads" }> {
  if (block?.type !== "uploads") throw new Error("no uploads");
  return block;
}

describe("sound-only studio stage modules", () => {
  test("the audio modules replace exactly their own picture stages", () => {
    for (const id of ["shot-plan", "bridges", "screening", "sources", "voice", "pages"] as const) {
      expect(studioStageModuleFor(id, "audio")).toBe(STUDIO_AUDIO_STAGE_MODULES[id]!);
      expect(studioStageModuleFor(id, "picture")).toBe(STUDIO_STAGE_MODULES[id]);
      expect(studioStageModuleFor(id, "audio")).not.toBe(STUDIO_STAGE_MODULES[id]);
    }
    expect(studioStageModuleFor("brief", "audio")).toBe(STUDIO_STAGE_MODULES.brief);
    expect(STUDIO_AUDIO_STAGE_MODULES["shot-plan"]!.decision).toBe(STUDIO_STAGE_MODULES.storyboard.decision);
    expect(STUDIO_AUDIO_STAGE_MODULES.screening!.decision).toBe(STUDIO_STAGE_MODULES.screening.decision);
    expect(STUDIO_AUDIO_STAGE_MODULES.sources!.decision).toBeUndefined();
    const registry = loadStudioStageRegistry();
    const scope = { medium: "audio", form: "podcast", story: "factual essay" } as const;
    expect(effectiveStageDefinition(registry, "shot-plan", scope).definition.maker).toEqual({ kind: "agent", role: "producer" });
    expect(effectiveStageDefinition(registry, "screening", scope).definition.maker).toEqual({ kind: "agent", role: "editor" });
    expect(effectiveStageDefinition(registry, "voice", scope).definition.maker).toEqual({ kind: "none" });
    expect(effectiveStageDefinition(registry, "sources", scope).definition.decision).toBeNull();
  });

  test("the audio greenlight gate and plan decision bind the same plan without a picture board", async () => {
    const w = await world();
    const ctx = await context(w, "shot-plan");
    const base = f3Policy();
    const state: StudioBindingState = {
      ...ctx.binding,
      policy: { ...base, gates: [...base.gates.filter((gate) => gate.station !== "intent"), ...STUDIO_AUDIO_INTENT_GATE_RECORDS] },
      release: STUDIO_GATE_RELEASE(),
    };
    const gate = studioGateBinding(state, INTENT_UNIT, "greenlight");
    const decision = studioDecisionBinding(state, "plan", { kind: "production" });
    expect(gate.ok).toBe(true);
    expect(decision.ok).toBe(true);
    if (!gate.ok || !decision.ok) throw new Error("the audio greenlight is unbound");
    expect(gate.binding.inputDigest).toBe(decision.binding.inputDigest);
    expect(gate.resolutions.map((item) => item.selector)).toEqual(["production-plan"]);
  });

  test("Recording plan shows the script scene, speakers, locations and total in recording order", async () => {
    const w = await world();
    const ctx = await context(w, "shot-plan");
    const script = ctx.binding.artifacts.get("script")!.content as { scenes: { heading: string }[] };
    expect(madeBlocks(await STUDIO_AUDIO_STAGE_MODULES["shot-plan"]!.made(ctx))).toEqual([
      {
        type: "table", head: ["Recording", "Part", "Who is heard", "Where", "Length"], rows: [
        [AUDIO_ID, script.scenes[0]!.heading, "Ana Ruiz, Ben Reed", "Studio", "0:30"],
        ["outro", script.scenes[0]!.heading, "Ben Reed", "Remote", "1:30"],
        ]
      },
      { type: "rows", rows: [["Total", "2.0 minutes"]] },
    ]);
    for (const [seconds, expected] of [[12, "0.2 minutes"], [60, "1 minute"], [615, "10 minutes"]] as const) {
      const plan = audioPlan();
      plan.recordings[0]!.targetSamples = seconds * plan.sampleRate / 2;
      plan.recordings[1]!.targetSamples = seconds * plan.sampleRate / 2;
      const binding = { ...ctx.binding, audioPlan: { ok: true as const, digest: digest("plan"), plan } };
      expect(madeBlocks(await STUDIO_AUDIO_STAGE_MODULES["shot-plan"]!.made({ ...ctx, binding }))[1]).toEqual({ type: "rows", rows: [["Total", expected]] });
    }
    const missing = { ...ctx, binding: { ...ctx.binding, audioPlan: { ok: false as const, failures: [{ field: "script", reason: "missing" }] } } };
    expect(await STUDIO_AUDIO_STAGE_MODULES["shot-plan"]!.made(missing)).toEqual({ kind: "nothing", text: "Nothing here yet." });
  });

  test("Transitions lists recorded relations and formats all four relation methods", async () => {
    const w = await world();
    const ctx = await context(w, "bridges");
    const relation = { schemaVersion: 1 as const, id: `${AUDIO_ID}~outro`, from: AUDIO_ID, to: "outro", intent: "A change of thought.", relation: "j_cut" as const, overlapSamples: 24_000 };
    const artifact = { revision: { artifactId: `audio-relation/${relation.id}` }, content: relation } as unknown as StudioStageContext["artifacts"][number];
    expect(madeBlocks(await STUDIO_AUDIO_STAGE_MODULES.bridges!.made({ ...ctx, artifacts: [artifact] }))).toEqual([
      { type: "list", items: [`${AUDIO_ID} to outro: the next voice starts 0.5 seconds early. A change of thought.`] },
    ]);
    expect(audioRelationHow({ ...relation, relation: "l_cut" }, 48_000)).toBe("this voice carries 0.5 seconds into the next");
    expect(audioRelationHow({ ...relation, relation: "none", overlapSamples: undefined }, 48_000)).toBe("straight cut");
    expect(audioRelationHow({ ...relation, relation: "continuous_bed", overlapSamples: undefined }, 48_000)).toBe("the music runs under the change");
    expect(await STUDIO_AUDIO_STAGE_MODULES.bridges!.made(ctx)).toEqual({ kind: "nothing", text: "Nothing here yet." });
  });

  test("Listening review and Transitions use the recorded rough, cues and boundary", async () => {
    const w = await world();
    expect(await STUDIO_AUDIO_STAGE_MODULES.screening!.reviewSource!(w.rt, w.address, 1, "screening")).toBeNull();
    expect(STUDIO_AUDIO_STAGE_MODULES.screening!.waitingLine!(await context(w, "screening"))).toBe("Waiting for the listening rough.");
    const media = await w.store.put({ ...w.address, unitId: "intent", operation: "rough-fixture" }, Buffer.from("{}"), "audio/mp4");
    await writeStudioArtifact(w.db, { lineage: { from: "human_input" }, ...w.address, artifactId: "animatic", type: "animatic", baseRevision: null, content: null, digest: media.digest, author: w.person, origin: "human_edit", summary: "Listening rough." }, { clock: AUDIO_CLOCK });
    const reference = { artifactId: "animatic", revision: 1, digest: media.digest };
    const items = [
      { id: "line-1", label: "Line 1", description: "The question.", start: 0, duration: 12, source: { ...reference, start: 0, duration: 12 } },
      { id: `${AUDIO_ID}-place`, label: "Interview", description: null, start: 12, duration: 13, source: { ...reference, start: 12, duration: 13 } },
      { id: "outro-place", label: "Close", description: null, start: 25, duration: 25, source: { ...reference, start: 25, duration: 25 } },
    ];
    const source = {
      schemaVersion: 1, productionId: w.address.productionId, stageId: "screening", version: 1, label: "Version 1", title: "The listening rough",
      rate: 25, frames: 50, programs: [{ key: "DEFAULT_MEDIA", digest: media.digest, mediaType: "audio/mp4" }],
      tracks: [{ id: "A1", kind: "Audio", label: "Voices", items }, { id: "A2", kind: "Audio", label: "Music", items: [{ id: "score", label: "Music", description: null, start: 0, duration: 50, source: null }] }],
      markers: [
        { kind: "line" as const, id: "line-1", label: "Line 1", text: "The question.", start: 0, duration: 12 },
        { kind: "line" as const, id: `${AUDIO_ID}-place`, label: "Line 2", text: "Here the guests speak.", start: 12, duration: 13 },
        { kind: "line" as const, id: "outro-place", label: "Line 3", text: "Here Ben speaks.", start: 25, duration: 25 },
      ],
      joins: [{ at: 25, before: AUDIO_ID, after: "outro", label: `${AUDIO_ID} to outro: straight cut` }],
    };
    const measurement = {
      format: "studio-animatic-measurement-v1", animatic: reference, plan: { revision: 1, digest: digest("plan"), frames: 50, fps: 25 },
      frames: 50, fps: 25, endGapFrames: 0, integratedLufs: -16, truePeakDbtp: -1,
      lines: [{ lineId: "line-1", startFrame: 0, endFrame: 12, meanVolumeDb: -20 }],
      bundleDigest: media.digest, commands: [{ id: "rough", line: "ffmpeg", inputs: ["fixture"], outputSha256: media.digest }],
    };
    await w.db.transaction(async (tx) => tx.set(studioAnimaticEvidencePath(w.address, 1), {
      format: "studio-animatic-evidence-v1", planRevision: 1, measurement, timeline: "{}", media: {},
      render: { renderId: `render_${"a".repeat(32)}`, program: { digest: media.digest, bytes: media.bytes, mediaType: "audio/mp4" } },
      audio: {
        cueSheet: {
          rate: 48_000, totalSamples: 96_000,
        lines: [{ lineId: "line-1", recordingId: AUDIO_ID, startSample: 0, endSample: 23_040 }],
        relations: [{ from: AUDIO_ID, to: "outro", relation: "none", overlapSamples: 0, atSample: 48_000 }],
        }, reviewSource: source
      },
    }));
    expect(STUDIO_AUDIO_STAGE_MODULES.screening!.waitingLine!(await context(w, "screening"))).toBeNull();
    const screening = await STUDIO_AUDIO_STAGE_MODULES.screening!.made(await context(w, "screening"));
    expect(screening.kind).toBe("player");
    if (screening.kind !== "player") throw new Error("listening player missing");
    expect(screening.player).toMatchObject({ stageId: "screening", title: "The listening rough", focus: "screening", current: 1 });
    const projected = await STUDIO_AUDIO_STAGE_MODULES.screening!.reviewSource!(w.rt, w.address, 1, "screening");
    expect(projected?.tracks[0]?.items).toEqual(items);
    expect(projected?.markers).toEqual(source.markers);
    expect(projected?.joins).toEqual(source.joins);
    expect(validateReviewSource(projected).valid).toBe(true);
    const bridges = await STUDIO_AUDIO_STAGE_MODULES.bridges!.made(await context(w, "bridges"));
    expect(bridges.kind).toBe("player");
    if (bridges.kind !== "player") throw new Error("transitions player missing");
    expect(bridges.player).toMatchObject({ stageId: "bridges", title: "The listening rough", focus: "sound", current: 1 });
    expect(await STUDIO_AUDIO_STAGE_MODULES.bridges!.reviewSource!(w.rt, w.address, 1, "bridges")).toMatchObject({ stageId: "bridges", joins: source.joins });
  });

  test("recording and listening reviews bind their own audio without an edit decision", async () => {
    const w = await world();
    const brief = await readStudioArtifact(w.db, { ...w.address, artifactId: "brief" });
    if (!brief || !brief.content || typeof brief.content !== "object" || Array.isArray(brief.content)) throw new Error("brief missing");
    await writeStudioArtifact(w.db, { lineage: { from: "human_input" },
      ...w.address, artifactId: "brief", type: "brief", baseRevision: brief.revision.revision,
      content: { ...brief.content, form: "podcast" }, author: w.person, origin: "human_edit", summary: "Audio brief."
    }, { clock: AUDIO_CLOCK });
    await w.grant("person-a"); await w.grant("person-b");
    const added = await addStudioRecording(w.rt, w.address, w.input);
    // The intake fixture needs only a locked station; the agent view evaluates the full workflow.
    const head = await readStudioHead(w.db, w.address);
    if (!head) throw new Error("studio head missing");
    const run = await loadStudioRun(w.db, w.address, head);
    const pipeline = studioPipelineFor("audio");
    const at = new Date(AUDIO_CLOCK()).toISOString();
    const stations = pipeline.stations.map((station, index) => ({
      slug: station.slug, status: index === 0 ? "locked" : "pending", lockedAt: index === 0 ? at : null, units: [],
    }));
    const runRef = await publishJsonValue(w.db, studioProductionScope(w.address.accountId, w.address.productionId), "studio-run",
      { ...run, run: { schemaVersion: 1, id: `run-${w.address.productionId}`, pipelineId: pipeline.id, status: "active", activeStationIndex: 1, stations, createdAt: at, updatedAt: at } } as unknown as Json);
    await w.db.transaction(async (tx) => tx.set(studioHeadPath(w.address.accountId, w.address.productionId), { ...head, runRef }));
    const set = await readStudioArtifact(w.db, { ...w.address, artifactId: "recording-set" });
    if (!set || !w.rt.media) throw new Error("recording set or media missing");
    const rt: StudioReviewRuntime = { ...w.rt, media: w.rt.media };
    const assertReady = async (stageId: "voice" | "screening", subject: ArtifactRef, source: StudioReviewSource) => {
      const requested = await requestStudioReviewMedia(rt, w.address, source, null);
      const copy = await w.store.put({ ...w.address, unitId: `review-media/${stageId}`, operation: requested.id }, Buffer.from(`review ${stageId}`), "audio/mp4");
      const state: ReviewMediaState = {
        schemaVersion: 1, state: "finished", attempt: 1, runner: null, leaseUntil: null, updatedAt: new Date(AUDIO_CLOCK()).toISOString(), failure: null,
        outputs: {
          rate: 30, frames: 30, timeline: { digest: copy.digest, bytes: copy.bytes },
          proxies: [{ key: "DEFAULT_MEDIA", digest: copy.digest, bytes: copy.bytes, mediaType: "audio/mp4", frames: 30, width: null, height: null, audio: true, keyframeInterval: null, bFrames: 0, moovFirst: true }],
          windows: [], tool: { name: "ffmpeg", version: "fixture" }, preview: null, strip: null
        },
      };
      await w.db.transaction(async (tx) => tx.set(`${hostedProductionPath(w.address.accountId, w.address.productionId)}/reviewMedia/${requested.id}/state/current`, state));
      const input = { stageId, subject: { kind: "revision" as const, ...subject }, version: null };
      const expected = { kind: "ready" as const, version: source.version, reviewMediaId: requested.id, sourceDigest: studioDigest(source) };
      expect(await readStudioAgentReviewSource(rt, w.address, input, "state")).toEqual(expected);
      expect(await readStudioAgentReviewSource(rt, w.address, input, "execution")).toEqual(expected);
      return input;
    };
    const recording = await STUDIO_AUDIO_STAGE_MODULES.voice!.reviewSource!(rt, w.address, added.setRevision, "voice");
    if (!recording) throw new Error("recording source missing");
    const recordingInput = await assertReady("voice", { artifactId: "recording-set", revision: set.revision.revision, digest: set.revision.digest }, recording);

    const rough = await w.store.put({ ...w.address, unitId: "intent", operation: "rough-review" }, Buffer.from("{}"), "audio/mp4");
    const animatic = await writeStudioArtifact(w.db, { lineage: { from: "human_input" },
      ...w.address, artifactId: "animatic", type: "animatic", baseRevision: null,
      content: null, digest: rough.digest, author: w.person, origin: "human_edit", summary: "Listening rough."
    }, { clock: AUDIO_CLOCK });
    const ref = { artifactId: "animatic", revision: animatic.revision, digest: animatic.digest };
    const listening: StudioReviewSource = {
      schemaVersion: 1, productionId: w.address.productionId, stageId: "screening", version: ref.revision, label: "Version 1", title: "The listening rough",
      rate: 25, frames: 50, programs: [{ key: "DEFAULT_MEDIA", digest: rough.digest, mediaType: "audio/mp4" }],
      tracks: [{ id: "A1", kind: "Audio", label: "Voices", items: [{ id: "line", label: "Line", description: null, start: 0, duration: 50, source: { ...ref, start: 0, duration: 50 } }] }],
      markers: [], joins: null,
    };
    const measurement = {
      format: "studio-animatic-measurement-v1", animatic: ref, plan: { revision: 1, digest: digest("plan"), frames: 50, fps: 25 },
      frames: 50, fps: 25, endGapFrames: 0, integratedLufs: -16, truePeakDbtp: -1, lines: [],
      bundleDigest: rough.digest, commands: [{ id: "rough", line: "ffmpeg", inputs: ["fixture"], outputSha256: rough.digest }],
    };
    await w.db.transaction(async (tx) => tx.set(studioAnimaticEvidencePath(w.address, ref.revision), {
      format: "studio-animatic-evidence-v1", planRevision: 1, measurement, timeline: "{}", media: {},
      render: { renderId: `render_${"a".repeat(32)}`, program: { digest: rough.digest, bytes: rough.bytes, mediaType: "audio/mp4" } },
      audio: { cueSheet: { rate: 48_000, totalSamples: 96_000, lines: [], relations: [] }, reviewSource: listening },
    }));
    const projected = await STUDIO_AUDIO_STAGE_MODULES.screening!.reviewSource!(rt, w.address, ref.revision, "screening");
    if (!projected) throw new Error("listening source missing");
    await assertReady("screening", ref, projected);
    expect(await readStudioArtifact(w.db, { ...w.address, artifactId: "edit-decision" })).toBeNull();
    await w.withdraw("person-a");
    expect(await readStudioAgentReviewSource(rt, w.address, recordingInput, "execution")).toEqual({ kind: "waiting" });
  });

  test("Recording offers each planned file and does not hide a missing consent", async () => {
    const w = await world();
    await w.grant("person-a");
    const initial = madeBlocks(await STUDIO_AUDIO_STAGE_MODULES.voice!.made(await context(w, "voice")));
    expect(initial[0]).toEqual({
      type: "table", head: ["Recording", "Who is heard", "Length", "Consent", "Words"], rows: [
      [AUDIO_ID, "Ana Ruiz, Ben Reed", "Not recorded", "Missing", "Writing down the words."],
      ["outro", "Ben Reed", "Not recorded", "Missing", "Writing down the words."],
      ]
    });
    expect(initial[1]).toEqual({
      type: "uploads", items: [
      { id: AUDIO_ID, label: `${AUDIO_ID}: Ana Ruiz, Ben Reed`, line: "Waiting for the file.", action: "add", path: `/api/studio/productions/${w.address.productionId}/recordings/${AUDIO_ID}/files/sha256/`, accept: STUDIO_RECORDING_MEDIA_TYPES },
      { id: "outro", label: "outro: Ben Reed", line: "Waiting for the file.", action: "add", path: `/api/studio/productions/${w.address.productionId}/recordings/outro/files/sha256/`, accept: STUDIO_RECORDING_MEDIA_TYPES },
      ]
    });
    await w.grant("person-b");
    const covered = madeBlocks(await STUDIO_AUDIO_STAGE_MODULES.voice!.made(await context(w, "voice")));
    expect(table(covered[0]).rows[0]![3]).toBe("On record: Commercial use allowed, Commercial use allowed");
    const other = await context(w, "voice");
    const member = madeBlocks(await STUDIO_AUDIO_STAGE_MODULES.voice!.made({ ...other, person: { kind: "person", accountId: "member" } }));
    expect(uploads(member[1]).items.every((item) => item.action === null)).toBe(true);
  });

  test("Recording immediately shows why transcription is held when speech is unavailable", async () => {
    const w = await world();
    await w.grant("person-a"); await w.grant("person-b");
    await addStudioRecording(w.rt, w.address, w.input);
    const made = await STUDIO_AUDIO_STAGE_MODULES.voice!.made(await context(w, "voice"));
    expect(table(madeBlocks(made)[0]).rows[0]![4]).toBe("The speech tool is unavailable. The words cannot be written down yet.");
  });

  test("a saved two-speaker recording is held when one speaker has no recorded use", async () => {
    const w = await world();
    await w.grant("person-a"); await w.grant("person-b");
    const file = await addFile(w, AUDIO_ID, 1, "two voices");
    await setRecordings(w, [{ recordingId: AUDIO_ID, file }]);
    expect(await STUDIO_AUDIO_STAGE_MODULES.voice!.reviewSource!(w.rt, w.address, 1, "voice")).toBeNull();
    expect(await readStudioTranscripts(w.db, w.address, AUDIO_CLOCK)).toEqual([{ recordingId: AUDIO_ID, withheld: "rights_missing" }]);
    await cite(w, AUDIO_ID, 1, "guest-a", "person-a");
    expect(await STUDIO_AUDIO_STAGE_MODULES.voice!.reviewSource!(w.rt, w.address, 1, "voice")).toBeNull();
    expect(table(madeBlocks(await STUDIO_AUDIO_STAGE_MODULES.voice!.made(await context(w, "voice")))[0]).rows[0]![3]).toBe("Missing");
    expect(await readStudioTranscripts(w.db, w.address, AUDIO_CLOCK)).toEqual([{ recordingId: AUDIO_ID, withheld: "rights_missing" }]);
  });
  test("withdrawal while resolving a recording prevents its attachment to a review source", async () => {
    const w = await world();
    await w.grant("person-a"); await w.grant("person-b");
    const file = await addFile(w, AUDIO_ID, 1, "private recording");
    await cite(w, AUDIO_ID, 1, "guest-a", "person-a"); await cite(w, AUDIO_ID, 1, "guest-b", "person-b");
    await setRecordings(w, [{ recordingId: AUDIO_ID, file }]);
    const source = await STUDIO_AUDIO_STAGE_MODULES.voice!.reviewSource!(w.rt, w.address, 1, "voice", async (address, digest) => {
      const stored = await w.store.stat(address, digest);
      await w.withdraw("person-a");
      return stored;
    });
    expect(source).toBeNull();
  });

  test("withdrawal while reading a review copy prevents attaching its record", async () => {
    const w = await world();
    await w.grant("person-a"); await w.grant("person-b");
    const file = await addFile(w, AUDIO_ID, 1, "private review audio");
    await cite(w, AUDIO_ID, 1, "guest-a", "person-a"); await cite(w, AUDIO_ID, 1, "guest-b", "person-b");
    await setRecordings(w, [{ recordingId: AUDIO_ID, file }]);
    const source = await STUDIO_AUDIO_STAGE_MODULES.voice!.reviewSource!(w.rt, w.address, 1, "voice");
    if (source === null || !w.rt.media) throw new Error("recording review source missing");
    const rt: StudioReviewRuntime = { ...w.rt, media: w.rt.media };
    await requestStudioReviewMedia(rt, w.address, source, null);
    let withdrawn = false;
    const db: StateDatabase = {
      get: w.db.get.bind(w.db), listActions: w.db.listActions.bind(w.db),
      async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
        let readReview = false;
        const result = await w.db.transaction((tx) => body({
          ...tx,
          async get<V>(path: string): Promise<V | null> {
            if (path.includes("/reviewMediaIndex/")) readReview = true;
            return tx.get<V>(path);
          },
        }));
        if (readReview && !withdrawn) {
          withdrawn = true;
          await w.withdraw("person-a");
        }
        return result;
      },
    };
    studioRecordingsThrough(db, w.db);
    const held = await studioPlayerMade({ ...rt, db }, w.address, { stageId: "voice", madeBy: maker, title: "The recordings", focus: "sound", versions: [1] });
    expect(withdrawn).toBe(true);
    expect(held.player.records).toEqual([]);
    expect(held.player.timelines).toEqual([]);
  });


  test("withdrawn consent withholds recorded words and review media on every read", async () => {
    const w = await world();
    await w.grant("person-a"); await w.grant("person-b");
    const file = await addFile(w, AUDIO_ID, 1, "private recording");
    await cite(w, AUDIO_ID, 1, "guest-a", "person-a"); await cite(w, AUDIO_ID, 1, "guest-b", "person-b");
    await setRecordings(w, [{ recordingId: AUDIO_ID, file }]);
    const transcript = { schemaVersion: 1 as const, recordingId: AUDIO_ID, recording: file, words: [{ text: "Private", startMs: 0, endMs: 300 }], text: "Private words" };
    await writeStudioArtifact(w.db, { lineage: { from: "sources", refs: [file] }, ...w.address, artifactId: `transcript/${AUDIO_ID}/1`, type: "transcript", baseRevision: null, content: transcript, author: { kind: "system", component: "studio.transcribe" }, origin: "transform", summary: "Transcribed.", inputs: [file], inputDigest: studioDigest([file]) }, { clock: AUDIO_CLOCK });
    expect(await STUDIO_AUDIO_STAGE_MODULES.voice!.reviewSource!(w.rt, w.address, 1, "voice")).not.toBeNull();
    expect(await readStudioTranscripts(w.db, w.address)).toEqual([transcript]);
    await w.withdraw("person-a");
    expect(await STUDIO_AUDIO_STAGE_MODULES.voice!.reviewSource!(w.rt, w.address, 1, "voice")).toBeNull();
    const made = await STUDIO_AUDIO_STAGE_MODULES.voice!.made(await context(w, "voice"));
    expect(made.kind).toBe("document");
    expect(table(madeBlocks(made)[0]).rows[0]![3]).toBe("Withdrawn on 16 November");
    expect(await readStudioTranscripts(w.db, w.address)).toEqual([{ recordingId: AUDIO_ID, withheld: "rights_withdrawn" }]);
    const pages = madeBlocks(await STUDIO_AUDIO_STAGE_MODULES.pages!.made(await context(w, "pages")));
    expect(JSON.stringify(pages)).not.toContain("Private words");
    expect(JSON.stringify(pages)).toContain("Words withheld");
  });

  test("closed recording holds the current take: the consent cell reads Held, the words and the upload are withheld, and a withdrawal still wins", async () => {
    const w = await world();
    await w.grant("person-a"); await w.grant("person-b");
    const file = await addFile(w, AUDIO_ID, 1, "private recording");
    await cite(w, AUDIO_ID, 1, "guest-a", "person-a"); await cite(w, AUDIO_ID, 1, "guest-b", "person-b");
    await setRecordings(w, [{ recordingId: AUDIO_ID, file }]);
    const transcript = { schemaVersion: 1 as const, recordingId: AUDIO_ID, recording: file, words: [{ text: "Private", startMs: 0, endMs: 300 }], text: "Private words" };
    await writeStudioArtifact(w.db, { ...w.address, artifactId: `transcript/${AUDIO_ID}/1`, type: "transcript", baseRevision: null, content: transcript, author: { kind: "system", component: "studio.transcribe" }, origin: "transform", summary: "Transcribed.", inputs: [file], inputDigest: file.digest, lineage: { from: "sources", refs: [file] } }, { clock: AUDIO_CLOCK });
    const open = await STUDIO_AUDIO_STAGE_MODULES.voice!.made(await context(w, "voice"));
    expect(table(madeBlocks(open)[0]).rows[0]![3]).toMatch(/^On record/);
    expect(madeBlocks(open).some((block) => block.type === "read" && block.text === STUDIO_RECORDINGS_CLOSED_LINE)).toBe(false);

    const at = new Date(AUDIO_NOW).toISOString();
    expect(studioRecordingConsent(await ledgerRights(w.db, w.address), AUDIO_ID, file, at, audioPlan(), true)).toEqual({ covered: true });
    expect(studioRecordingConsent(await ledgerRights(w.db, w.address), AUDIO_ID, file, at, audioPlan(), false)).toEqual({ covered: false, reason: "recordings_closed", withdrawnAt: null });

    closeStudioRecordingsForTest(w.db);
    expect(await STUDIO_AUDIO_STAGE_MODULES.voice!.reviewSource!(w.rt, w.address, 1, "voice")).toBeNull();
    const made = await STUDIO_AUDIO_STAGE_MODULES.voice!.made(await context(w, "voice"));
    const blocks = madeBlocks(made);
    expect(blocks[0]).toEqual({ type: "read", text: STUDIO_RECORDINGS_CLOSED_LINE });
    expect(table(blocks[1]).rows[0]![3]).toBe("Held");
    expect(table(blocks[1]).rows[0]![4]).toBe(STUDIO_RECORDINGS_CLOSED_WORDS);
    const uploads = blocks.find((block) => block.type === "uploads");
    expect(uploads?.type === "uploads" && uploads.items.length > 0 && uploads.items.every((item) => item.action === null)).toBe(true);
    expect(await readStudioTranscripts(w.db, w.address)).toEqual([{ recordingId: AUDIO_ID, withheld: "recordings_closed" }]);
    const pages = madeBlocks(await STUDIO_AUDIO_STAGE_MODULES.pages!.made(await context(w, "pages")));
    expect(JSON.stringify(pages)).not.toContain("Private words");
    expect(JSON.stringify(pages)).toContain(STUDIO_RECORDINGS_CLOSED_WORDS);

    await w.withdraw("person-a");
    expect(studioRecordingConsent(await ledgerRights(w.db, w.address), AUDIO_ID, file, at, audioPlan(), false)).toMatchObject({ covered: false, reason: "rights_withdrawn" });
    expect(table(madeBlocks(await STUDIO_AUDIO_STAGE_MODULES.voice!.made(await context(w, "voice")))[1]).rows[0]![3]).toBe("Withdrawn on 16 November");
    openStudioRecordingsForTest(w.db);
  });

  test("a removed speaker's withdrawal holds the current take, words, and review", async () => {
    const w = await world();
    await w.grant("person-a"); await w.grant("person-b");
    const added = await addStudioRecording(w.rt, w.address, w.input);
    const file = { artifactId: added.artifactId, revision: added.revision, digest: `sha256:${w.input.hex}` };
    const transcript = { schemaVersion: 1 as const, recordingId: AUDIO_ID, recording: file, words: [{ text: "Private", startMs: 0, endMs: 300 }], text: "Private words" };
    await writeStudioArtifact(w.db, { lineage: { from: "sources", refs: [file] }, ...w.address, artifactId: `transcript/${AUDIO_ID}/1`, type: "transcript", baseRevision: null, content: transcript, author: { kind: "system", component: "studio.transcribe" }, origin: "transform", summary: "Transcribed.", inputs: [file], inputDigest: studioDigest([file]) }, { clock: AUDIO_CLOCK });
    const source = await STUDIO_AUDIO_STAGE_MODULES.voice!.reviewSource!(w.rt, w.address, added.setRevision, "voice");
    if (!source || !w.rt.media) throw new Error("recording review source missing");
    const rt: StudioReviewRuntime = { ...w.rt, media: w.rt.media };
    const requested = await requestStudioReviewMedia(rt, w.address, source, null);
    const recordingPlan = await readStudioArtifact(w.db, { ...w.address, artifactId: "recording-plan" });
    const set = await readStudioArtifact(w.db, { ...w.address, artifactId: "recording-set" });
    if (!recordingPlan || !set) throw new Error("recording or plan missing");
    await writeStudioArtifact(w.db, { lineage: { from: "human_input" },
      ...w.address, artifactId: "recording-plan", type: "recording-plan", baseRevision: recordingPlan.pointer.revision,
      content: {
        schemaVersion: 1, recordings: [
        { id: AUDIO_ID, order: 1, segmentId: STUDIO_STARTER.sceneId, where: "Studio", speakerIds: ["guest-a"], lineIds: [STUDIO_STARTER.beatId], targetSeconds: 30 },
        { id: "outro", order: 2, segmentId: STUDIO_STARTER.sceneId, where: "Remote", speakerIds: ["guest-b"], lineIds: [], targetSeconds: 90 },
        ]
      }, author: w.person, origin: "human_edit", summary: "Removed a speaker from the plan."
    }, { clock: AUDIO_CLOCK });
    expect((await readStudioArtifact(w.db, { ...w.address, artifactId: "recording-set" }))?.pointer).toEqual(set.pointer);
    expect(await STUDIO_AUDIO_STAGE_MODULES.voice!.reviewSource!(rt, w.address, added.setRevision, "voice")).not.toBeNull();
    expect(await readStudioTranscripts(w.db, w.address, AUDIO_CLOCK)).toEqual([transcript]);
    await w.withdraw("person-b");
    expect(await STUDIO_AUDIO_STAGE_MODULES.voice!.reviewSource!(rt, w.address, added.setRevision, "voice")).toBeNull();
    expect(await readStudioTranscripts(w.db, w.address, AUDIO_CLOCK)).toEqual([{ recordingId: AUDIO_ID, withheld: "rights_withdrawn" }]);
    const ctx = await context(w, "voice");
    const plan = audioPlan();
    plan.recordings.find((item) => item.id === AUDIO_ID)!.speakerIds = ["guest-a"];
    const made = await STUDIO_AUDIO_STAGE_MODULES.voice!.made({ ...ctx, binding: { ...ctx.binding, audioPlan: { ok: true, digest: digest("edited-plan"), plan } } });
    expect(made.kind).toBe("document");
    expect(table(madeBlocks(made)[0]).rows[0]).toEqual([AUDIO_ID, "Ana Ruiz", "0:02", "Withdrawn on 16 November", "Words withheld."]);
    const pages = madeBlocks(await STUDIO_AUDIO_STAGE_MODULES.pages!.made(await context(w, "pages")));
    expect(JSON.stringify(pages)).not.toContain("Private words");
    expect(JSON.stringify(pages)).toContain("Words withheld");
    expect((await studioPlayerMade(rt, w.address, { stageId: "voice", madeBy: maker, title: "The recordings", focus: "sound", versions: [added.setRevision] })).player.records).not.toContain(requested.id);
    await expect(requestStudioReviewMedia(rt, w.address, source, null)).rejects.toMatchObject({
      name: "StudioConsentHeld", reason: "rights_withdrawn", withdrawnAt: new Date(AUDIO_NOW - 1000).toISOString(),
    });
  });

  test("an older take also requires speakers added to the current plan", async () => {
    const w = await world();
    await w.grant("person-a"); await w.grant("person-b");
    const existing = await readStudioArtifact(w.db, { ...w.address, artifactId: "recording-plan" });
    if (!existing) throw new Error("recording plan missing");
    const oneSpeaker = {
      schemaVersion: 1, recordings: [
      { id: AUDIO_ID, order: 1, segmentId: STUDIO_STARTER.sceneId, where: "Studio", speakerIds: ["guest-a"], lineIds: [STUDIO_STARTER.beatId], targetSeconds: 30 },
      { id: "outro", order: 2, segmentId: STUDIO_STARTER.sceneId, where: "Remote", speakerIds: ["guest-b"], lineIds: [], targetSeconds: 90 },
      ]
    };
    const edited = await writeStudioArtifact(w.db, { lineage: { from: "human_input" },
      ...w.address, artifactId: "recording-plan", type: "recording-plan", baseRevision: existing.pointer.revision,
      content: oneSpeaker, author: w.person, origin: "human_edit", summary: "One planned speaker."
    }, { clock: AUDIO_CLOCK });
    const first = await addFile(w, AUDIO_ID, 1, "first recording");
    await cite(w, AUDIO_ID, 1, "guest-a", "person-a");
    await setRecordings(w, [{ recordingId: AUDIO_ID, file: first }]);
    const second = await addFile(w, AUDIO_ID, 2, "second recording");
    await cite(w, AUDIO_ID, 2, "guest-a", "person-a");
    await setRecordings(w, [{ recordingId: AUDIO_ID, file: second }]);
    expect(await STUDIO_AUDIO_STAGE_MODULES.voice!.reviewSource!(w.rt, w.address, 1, "voice")).not.toBeNull();
    await writeStudioArtifact(w.db, { lineage: { from: "human_input" },
      ...w.address, artifactId: "recording-plan", type: "recording-plan", baseRevision: edited.revision,
      content: { ...oneSpeaker, recordings: [{ ...oneSpeaker.recordings[0]!, speakerIds: ["guest-a", "guest-b"] }, oneSpeaker.recordings[1]!] },
      author: w.person, origin: "human_edit", summary: "Added a planned speaker."
    }, { clock: AUDIO_CLOCK });
    expect(await STUDIO_AUDIO_STAGE_MODULES.voice!.reviewSource!(w.rt, w.address, 1, "voice")).toBeNull();
    expect(await STUDIO_AUDIO_STAGE_MODULES.voice!.reviewSource!(w.rt, w.address, 2, "voice")).toBeNull();
    await cite(w, AUDIO_ID, 1, "guest-b", "person-b");
    expect(await STUDIO_AUDIO_STAGE_MODULES.voice!.reviewSource!(w.rt, w.address, 1, "voice")).not.toBeNull();
    expect(await STUDIO_AUDIO_STAGE_MODULES.voice!.reviewSource!(w.rt, w.address, 2, "voice")).toBeNull();
  });

  test("an inconsistent current recording-set pointer holds recorded review inputs", async () => {
    const w = await world();
    await w.grant("person-a"); await w.grant("person-b");
    const added = await addStudioRecording(w.rt, w.address, w.input);
    const file = { artifactId: added.artifactId, revision: added.revision, digest: `sha256:${w.input.hex}` };
    const set = await readStudioArtifact(w.db, { ...w.address, artifactId: "recording-set" });
    if (!set) throw new Error("recording set missing");
    const at = new Date(AUDIO_NOW).toISOString();
    const scope = { refs: [file], digests: [] };
    expect(await studioAudioConsentHold(w.db, w.address, at, audioPlan(), scope, [], true)).toEqual({ covered: true });
    await w.db.transaction(async (tx) => tx.set(studioArtifactPointerPath(w.address.accountId, w.address.productionId, "recording-set"),
      { ...set.pointer, digest: digest("wrong-recording-set") }));
    expect(await studioAudioConsentHold(w.db, w.address, at, audioPlan(), scope, [], true)).toEqual({ covered: false, reason: "rights_missing", withdrawnAt: null });
  });

  test("a renamed speaker's replacement use covers the original recorded use", async () => {
    const w = await world();
    await w.grant("person-a");
    const originalGrant = await w.grant("person-b");
    const added = await addStudioRecording(w.rt, w.address, w.input);
    const file = { artifactId: added.artifactId, revision: added.revision, digest: `sha256:${w.input.hex}` };
    const renewedGrant = { ...originalGrant, useId: "grant-renewed-person-b" };
    await recordStudioRights(w.db, w.address.accountId, { kind: "project", projectId: "own" }, renewedGrant);
    await recordStudioRights(w.db, w.address.accountId, { kind: "production", productionId: w.address.productionId }, {
      ...renewedGrant, useId: `consent-${AUDIO_ID}-1-renamed-b`, scope: "cue", scopeId: AUDIO_ID,
      cites: renewedGrant.useId, replaces: `consent-${AUDIO_ID}-1-guest-b`,
    });
    const plan = audioPlan();
    plan.cast.push({ role: "known_person", id: "renamed-b", name: "Ben Reed", personId: "person-b" });
    plan.recordings.find((item) => item.id === AUDIO_ID)!.speakerIds = ["guest-a", "renamed-b"];
    const at = new Date(AUDIO_NOW).toISOString();
    expect(studioRecordingConsent(await ledgerRights(w.db, w.address), AUDIO_ID, file, at, plan, true)).toEqual({ covered: true });
    await w.withdraw("person-b");
    expect(studioRecordingConsent(await ledgerRights(w.db, w.address), AUDIO_ID, file, at, plan, true)).toEqual({ covered: true });
  });

  test("an expired superseded take does not hold the current recording set or its review copy", async () => {
    const w = await supersededRecording(await world());
    expect(await STUDIO_AUDIO_STAGE_MODULES.voice!.reviewSource!(w.rt, w.address, 1, "voice")).toBeNull();
    const source = await STUDIO_AUDIO_STAGE_MODULES.voice!.reviewSource!(w.rt, w.address, 2, "voice");
    expect(source?.programs).toEqual([{ key: "DEFAULT_MEDIA", digest: w.current.digest, mediaType: "audio/wav" }]);
    if (!source || !w.rt.media) throw new Error("current recording review source missing");
    const rt: StudioReviewRuntime = { ...w.rt, media: w.rt.media };
    const requested = await requestStudioReviewMedia(rt, w.address, source, null);
    expect((await studioPlayerMade(rt, w.address, { stageId: "voice", madeBy: maker, title: "The recordings", focus: "sound", versions: [2] })).player.records).toContain(requested.id);
    await w.withdraw("person-a");
    expect((await studioPlayerMade(rt, w.address, { stageId: "voice", madeBy: maker, title: "The recordings", focus: "sound", versions: [2] })).player.records).toEqual([]);
    await expect(requestStudioReviewMedia(rt, w.address, source, null)).rejects.toMatchObject({
      name: "StudioConsentHeld", reason: "rights_withdrawn", withdrawnAt: new Date(AUDIO_NOW - 1000).toISOString(),
    });
  });

  test("an expired superseded take does not hold a synthetic listening rough review copy", async () => {
    const w = await supersededRecording(await world());
    const media = await w.store.put({ ...w.address, unitId: "intent", operation: "synthetic-rough" }, Buffer.from("synthetic listening rough"), "audio/mp4");
    await writeStudioArtifact(w.db, { lineage: { from: "human_input" }, ...w.address, artifactId: "animatic", type: "animatic", baseRevision: null, content: null, digest: media.digest, author: w.person, origin: "human_edit", summary: "Synthetic listening rough.", inputs: [] }, { clock: AUDIO_CLOCK });
    const source = {
      schemaVersion: 1 as const, productionId: w.address.productionId, stageId: "screening" as const, version: 1,
      label: "Version 1", title: "The listening rough", rate: 25, frames: 50,
      programs: [{ key: "DEFAULT_MEDIA" as const, digest: media.digest, mediaType: "audio/mp4" }],
      tracks: [{
        id: "A1", kind: "Audio" as const, label: "Voices", items: [{
        id: "line", label: "Line", description: null, start: 0, duration: 50,
        source: { artifactId: "animatic", revision: 1, digest: media.digest, start: 0, duration: 50 },
        }]
      }], markers: [], joins: null,
    };
    if (!w.rt.media) throw new Error("media unavailable");
    const rt: StudioReviewRuntime = { ...w.rt, media: w.rt.media };
    const requested = await requestStudioReviewMedia(rt, w.address, source, null);
    expect((await studioPlayerMade(rt, w.address, { stageId: "screening", madeBy: maker, title: "The listening rough", focus: "screening", versions: [1] })).player.records).toContain(requested.id);
  });

  test("recorded revision inputs and raw review program parts each require live consent", async () => {
    const w = await world();
    await w.grant("person-a"); await w.grant("person-b");
    const file = await addFile(w, AUDIO_ID, 1, "private recorded input");
    await cite(w, AUDIO_ID, 1, "guest-a", "person-a"); await cite(w, AUDIO_ID, 1, "guest-b", "person-b");
    await setRecordings(w, [{ recordingId: AUDIO_ID, file }]);
    const first = await w.store.put({ ...w.address, unitId: "intent", operation: "rough-with-voice" }, Buffer.from("rough with recorded voice"), "audio/mp4");
    const second = await w.store.put({ ...w.address, unitId: "intent", operation: "rough-with-parts" }, Buffer.from("rough with separate parts"), "audio/mp4");
    await writeStudioArtifact(w.db, { lineage: { from: "sources", refs: [file] },
      ...w.address, artifactId: "animatic", type: "animatic", baseRevision: null, content: null, digest: first.digest,
      author: w.person, origin: "human_edit", summary: "Rough with voice.", inputs: [file]
    }, { clock: AUDIO_CLOCK });
    await writeStudioArtifact(w.db, { lineage: { from: "human_input" },
      ...w.address, artifactId: "animatic", type: "animatic", baseRevision: 1, content: null, digest: second.digest,
      author: w.person, origin: "human_edit", summary: "Rough with parts.", inputs: []
    }, { clock: AUDIO_CLOCK });
    const source = (version: number, digest: string) => ({
      schemaVersion: 1 as const, productionId: w.address.productionId, stageId: "screening" as const, version,
      label: `Version ${version}`, title: "The listening rough", rate: 25, frames: 50,
      programs: [{ key: "DEFAULT_MEDIA" as const, digest, mediaType: "audio/mp4" }],
      tracks: [{
        id: "A1", kind: "Audio" as const, label: "Voices", items: [{
        id: "line", label: "Line", description: null, start: 0, duration: 50,
        source: { artifactId: "animatic", revision: version, digest, start: 0, duration: 50 },
        }]
      }], markers: [], joins: null,
    });
    const fromInput = source(1, first.digest);
    const fromPart = {
      ...source(2, second.digest), programs: [{
        key: "DEFAULT_MEDIA" as const, mediaType: "audio/mp4" as const,
        parts: [{ digest: second.digest, mediaType: "audio/mp4" as const }, { digest: file.digest, mediaType: "audio/wav" as const }]
      }]
    };
    if (!w.rt.media) throw new Error("media unavailable");
    const rt: StudioReviewRuntime = { ...w.rt, media: w.rt.media };
    await requestStudioReviewMedia(rt, w.address, fromInput, null);
    await requestStudioReviewMedia(rt, w.address, fromPart, null);
    await w.withdraw("person-a");
    const held = { name: "StudioConsentHeld", reason: "rights_withdrawn", withdrawnAt: new Date(AUDIO_NOW - 1000).toISOString() };
    await expect(requestStudioReviewMedia(rt, w.address, fromInput, null)).rejects.toMatchObject(held);
    await expect(requestStudioReviewMedia(rt, w.address, fromPart, null)).rejects.toMatchObject(held);
  });

  test("withdrawal prevents review copies and removes previously queued player records", async () => {
    const w = await world();
    await w.grant("person-a"); await w.grant("person-b");
    const file = await addFile(w, AUDIO_ID, 1, "private review audio");
    await cite(w, AUDIO_ID, 1, "guest-a", "person-a"); await cite(w, AUDIO_ID, 1, "guest-b", "person-b");
    await setRecordings(w, [{ recordingId: AUDIO_ID, file }]);
    const source = await STUDIO_AUDIO_STAGE_MODULES.voice!.reviewSource!(w.rt, w.address, 1, "voice");
    if (source === null || !w.rt.media) throw new Error("recording review source missing");
    const rt: StudioReviewRuntime = { ...w.rt, media: w.rt.media };
    const requested = await requestStudioReviewMedia(rt, w.address, source, null);
    expect((await studioPlayerMade(rt, w.address, { stageId: "voice", madeBy: maker, title: "The recordings", focus: "sound", versions: [1] })).player.records).toContain(requested.id);
    await w.withdraw("person-a");
    const held = await studioPlayerMade(rt, w.address, { stageId: "voice", madeBy: maker, title: "The recordings", focus: "sound", versions: [1] });
    expect(held.player.records).toEqual([]);
    expect(held.player.timelines).toEqual([]);
    await expect(requestStudioReviewMedia(rt, w.address, source, null)).rejects.toMatchObject({
      name: "StudioConsentHeld", reason: "rights_withdrawn", withdrawnAt: new Date(AUDIO_NOW - 1000).toISOString(),
    });
  });

  test("Recording versions are sets; transcripts and cited consent follow the selected files", async () => {
    const w = await world();
    await w.grant("person-a"); await w.grant("person-b");
    const first = await addFile(w, AUDIO_ID, 1, "recording one");
    await cite(w, AUDIO_ID, 1, "guest-a", "person-a"); await cite(w, AUDIO_ID, 1, "guest-b", "person-b");
    await setRecordings(w, [{ recordingId: AUDIO_ID, file: first }, { recordingId: "outro", file: null }]);
    const set1 = await readStudioArtifact(w.db, { ...w.address, artifactId: "recording-set" });
    if (set1 === null) throw new Error("recording set missing");
    const transcript = { schemaVersion: 1 as const, recordingId: AUDIO_ID, recording: first, words: [{ text: "Hello", startMs: 0, endMs: 300 }], text: "Hello" };
    await writeStudioArtifact(w.db, { lineage: { from: "sources", refs: [first] }, ...w.address, artifactId: `transcript/${AUDIO_ID}/1`, type: "transcript", baseRevision: null, content: transcript, author: { kind: "system", component: "studio.transcribe" }, origin: "transform", summary: "Transcribed.", inputs: [first], inputDigest: studioDigest([first]) }, { clock: AUDIO_CLOCK });
    const made = await STUDIO_AUDIO_STAGE_MODULES.voice!.made(await context(w, "voice"));
    expect(made.kind).toBe("player");
    if (made.kind !== "player") throw new Error("recordings player missing");
    expect(made.player).toMatchObject({ stageId: "voice", title: "The recordings", focus: "sound", current: 1 });
    const blocks = madeBlocks(made);
    expect(table(blocks[0]).rows[0]).toEqual([AUDIO_ID, "Ana Ruiz, Ben Reed", "0:02", "On record: Commercial use allowed, Commercial use allowed", "Written down"]);
    expect(uploads(blocks[1]).items[0]).toMatchObject({ action: "replace", line: "Version 1, added 16 November." });
    const one = await STUDIO_AUDIO_STAGE_MODULES.voice!.reviewSource!(w.rt, w.address, 1, "voice");
    expect(one?.programs).toEqual([{ key: "DEFAULT_MEDIA", digest: first.digest, mediaType: "audio/wav" }]);
    expect(one?.tracks[0]?.items[0]?.source).toMatchObject({ artifactId: "recording-set", revision: 1, digest: set1.revision.digest });
    expect(validateReviewSource(one).valid).toBe(true);
    expect(await STUDIO_AUDIO_STAGE_MODULES.voice!.reviewSource!(w.rt, w.address, 1, "voice", async () => null)).toBeNull();
    const second = await addFile(w, "outro", 1, "recording two");
    await cite(w, "outro", 1, "guest-b", "person-b");
    await setRecordings(w, [{ recordingId: AUDIO_ID, file: first }, { recordingId: "outro", file: second }]);
    const two = await STUDIO_AUDIO_STAGE_MODULES.voice!.reviewSource!(w.rt, w.address, 2, "voice");
    expect(two?.programs).toEqual([{
      key: "DEFAULT_MEDIA", mediaType: "audio/mp4", parts: [
      { digest: first.digest, mediaType: "audio/wav" }, { digest: second.digest, mediaType: "audio/wav" },
      ]
    }]);
    expect(validateReviewSource(two).valid).toBe(true);
    expect(await STUDIO_AUDIO_STAGE_MODULES.voice!.reviewSource!(w.rt, w.address, 1, "pages")).toBeNull();
    const malformed = await context(w, "voice");
    const snapshot = malformed.binding.artifacts.get("recording-set")!;
    const changed = new Map(malformed.binding.artifacts);
    changed.set("recording-set", { ...snapshot, content: { schemaVersion: 1, items: [{ recordingId: AUDIO_ID, file: second }] } });
    await expect(STUDIO_AUDIO_STAGE_MODULES.voice!.made({ ...malformed, binding: { ...malformed.binding, artifacts: changed } })).rejects.toThrow("the recording set names an invalid recording");
    const pages = madeBlocks(await STUDIO_AUDIO_STAGE_MODULES.pages!.made(await context(w, "pages")));
    expect(pages.slice(-2)).toEqual([{ type: "heading", text: `As it was spoken: ${AUDIO_ID}` }, { type: "read", text: "Hello" }]);
    const replacement = await addFile(w, AUDIO_ID, 2, "replacement recording");
    await cite(w, AUDIO_ID, 2, "guest-a", "person-a"); await cite(w, AUDIO_ID, 2, "guest-b", "person-b");
    await setRecordings(w, [{ recordingId: AUDIO_ID, file: replacement }, { recordingId: "outro", file: second }]);
    expect(madeBlocks(await STUDIO_AUDIO_STAGE_MODULES.pages!.made(await context(w, "pages"))).some((block) => block.type === "heading" && block.text.startsWith("As it was spoken:"))).toBe(false);
    expect(table(madeBlocks(await STUDIO_AUDIO_STAGE_MODULES.voice!.made(await context(w, "voice")))[0]).rows[0]![4]).toBe("Writing down the words.");
    await w.withdraw("person-a");
    expect(table(madeBlocks(await STUDIO_AUDIO_STAGE_MODULES.voice!.made(await context(w, "voice")))[0]).rows[0]![3]).toBe("Withdrawn on 16 November");
    const sourceFile = await w.store.put({ ...w.address, unitId: "audio", operation: "source-fixture" }, Buffer.from("source file"), "audio/wav");
    await writeStudioArtifact(w.db, { lineage: { from: "human_input" }, ...w.address, artifactId: "source/interview", type: "source", baseRevision: null, content: null, digest: sourceFile.digest, author: w.person, origin: "human_edit", summary: "Source." }, { clock: AUDIO_CLOCK });
    const sources = madeBlocks(await STUDIO_AUDIO_STAGE_MODULES.sources!.made(await context(w, "sources")));
    expect(table(sources[0]).head).toEqual(["File", "What", "Added by", "Size", "SHA-256"]);
    expect(table(sources[0]).rows).toEqual(expect.arrayContaining([[first.artifactId, "Recording", "you", "13 bytes", first.digest]]));
    expect(table(sources[0]).rows).toEqual(expect.arrayContaining([["source/interview", "Source file", "you", "11 bytes", sourceFile.digest]]));
    expect(table(sources[1]).head).toEqual(["Who", "Consent", "Given", "Covers"]);
    expect(table(sources[1]).rows).toEqual(expect.arrayContaining([["Ana Ruiz", "Withdrawn", "16 November", "project: own, Commercial use allowed, worldwide"]]));
  });

  test("stage uploads use the existing responsive rules and keep the app stylesheet budget", async () => {
    const [blocks, css, buildTest] = await Promise.all([
      readFile(new URL("../../../../apps/studio/web/stage/blocks.ts", import.meta.url), "utf8"),
      readFile(new URL("../../../../apps/studio/web/styles/30-stage.css", import.meta.url), "utf8"),
      readFile(new URL("../../../../apps/studio/test/build.test.ts", import.meta.url), "utf8"),
    ]);
    expect(blocks).toContain('case "uploads":');
    expect(blocks).toContain('return h("div", { class: "rules" }');
    expect(css).toContain(".stage-page .rule {");
    expect(css).toContain(".stage-page .rule { grid-template-columns: minmax(0, 1fr); gap: 4px; }");
    expect(buildTest).toContain("size <= 80_000");
  });
});
