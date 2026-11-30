import { createHash } from "node:crypto";
import { hostedArtifactPath, hostedArtifactProductionGrantPath } from "../../../src/hosted/artifact-grants.ts";
import { MemoryStateDatabase } from "../../../src/hosted/memory-state.ts";
import type { Json } from "../../../src/hosted/production-state.ts";
import type { StudioRenderJob, StudioToolOutputOwner } from "../../../src/hosted/studio/agent-ports.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../../src/hosted/studio/artifact-store.ts";
import { loadStudioBindingState, recompileStudioPlan } from "../../../src/hosted/studio/controller.ts";
import { studioDigest, type StudioRuntime } from "../../../src/hosted/studio/contract.ts";
import { studioArtifactInputDigest } from "../../../src/hosted/studio/graph.ts";
import type { StudioMediaStore, StudioStoredMedia } from "../../../src/hosted/studio/media-ports.ts";
import { loadStudioToolRegistry, studioToolArgvTemplate } from "../../../src/hosted/studio/tools.ts";
import type { ArtifactType } from "../../../../core/src/studio/common.ts";
import { fixedAgentReadiness } from "./readiness-port.ts";
import { seedF3 } from "./produce-production.ts";

export async function reelWorld(count: number) {
  const db = new MemoryStateDatabase();
  const clock = () => Date.UTC(2026, 10, 19);
  const seeded = await seedF3(db, { clock });
  const address = seeded.address;
  const document = async (artifactId: string, type: ArtifactType, content: Json) => {
    const previous = await readStudioArtifact(db, { ...address, artifactId });
    await writeStudioArtifact(db, { lineage: { from: "human_input" },
      ...address, artifactId, type, baseRevision: previous?.revision.revision ?? null, content,
      author: { kind: "person", accountId: "f3-owner" }, origin: "human_edit", summary: `Fixture ${artifactId}`,
    }, { clock });
  };
  const beats = Array.from({ length: Math.max(count, 4) }, (_, index) => ({
    id: `b${index + 1}`, order: index + 1, purpose: `Beat ${index + 1}`,
  }));
  await document("beats", "beats", { schemaVersion: 1, beats });
  await document("script", "script", {
    schemaVersion: 1,
    scenes: [
      { id: "s1", heading: "Scene one", argumentPurpose: "Set the room.", beatIds: ["b1", "b2"] },
      { id: "s2", heading: "Scene two", argumentPurpose: "Move the light.", beatIds: beats.slice(2).map((beat) => beat.id) },
    ],
    lines: Array.from({ length: count }, (_, index) => ({ id: `l${index + 1}`, beatId: `b${index + 1}`, text: `Line ${index + 1}.` })),
  });
  await document("voice-direction", "voice-direction", {
    schemaVersion: 1, lines: Array.from({ length: count }, (_, index) => ({ lineId: `l${index + 1}`, speakerId: "narrator", delivery: "Calm." })),
  });
  await document("cast", "cast", {
    schemaVersion: 1, members: [
      { role: "narrator", id: "narrator", name: "Narrator", voiceId: "narrator-voice-1" },
      { role: "character", id: "speaker", name: "Speaker", visualIdentity: "A person in the room." },
    ]
  });
  const template = (await readStudioArtifact(db, { ...address, artifactId: "shot-contract/SH03" }))?.content;
  if (!template || typeof template !== "object" || Array.isArray(template)) throw new Error("the F3 shot template is missing");
  for (let number = 1; number <= Math.max(count, 4); number++) {
    const id = `SH${String(number).padStart(2, "0")}`;
    const shot: Record<string, Json> = {
      ...template, id, sceneId: number <= 2 ? "s1" : "s2", ordinal: number <= 2 ? number : number - 2,
    };
    if (number <= count) shot.narration = { start: { beatId: `b${number}`, anchor: "start", offsetMs: number === 1 ? 400 : 0 }, end: "programEnd" };
    if (number === 4) shot.performance = {
      source: { kind: "generated" }, characters: { kind: "present", ids: ["speaker"] },
      audio: { mode: "native_joint", sceneIntent: "A person speaks.", dialogue: [{ id: "d1", speakerId: "speaker", text: "Hello.", language: "en" }] },
    };
    await document(`shot-contract/${id}`, "shot-contract", shot);
  }
  const compiled = await recompileStudioPlan(db, address, { clock });
  if (compiled.failures.length) throw new Error(`fixture plan did not compile: ${JSON.stringify(compiled.failures)}`);
  const files = new Map<string, StudioStoredMedia>();
  const payloads = new Map<string, Uint8Array>();
  const own = async (digest: string, mediaType: string, bytes: number) => {
    await db.transaction(async (tx) => {
      const owned = hostedArtifactPath(address.accountId, digest);
      const grant = hostedArtifactProductionGrantPath(address.accountId, digest, address.productionId);
      const [existingOwned, existingGrant] = await Promise.all([tx.get(owned), tx.get(grant)]);
      if (existingOwned === null) tx.create(owned, { digest, mediaType, bytes, verifiedAtMs: clock() });
      if (existingGrant === null) tx.create(grant, { digest, productionId: address.productionId });
    });
  };
  const state = await loadStudioBindingState(db, address, seeded.release);
  for (const id of [...Array.from({ length: count }, (_, index) => `l${index + 1}`), "d1"]) {
    const artifactId = `voice-take/${id}/1`;
    const input = studioArtifactInputDigest(state, artifactId);
    if (!input.ok) throw new Error(`${artifactId}: ${input.reasons.join("; ")}`);
    const mediaType = id === "l2" ? "audio/mpeg" : "audio/wav";
    const fileDigest = studioDigest({ voiceFixture: id });
    const current = await readStudioArtifact(db, { ...address, artifactId });
    await own(fileDigest, mediaType, 4096);
    files.set(fileDigest, { digest: fileDigest, bytes: 4096, mediaType, durationSeconds: 0.5 });
    await writeStudioArtifact(db, { lineage: { from: "no_recording_content" },
      ...address, artifactId, type: "voice-take", baseRevision: current?.revision.revision ?? null, content: null,
      digest: fileDigest, inputDigest: input.digest, inputs: [], author: { kind: "system", component: "fixture" },
      origin: "transform", summary: `Voice ${id}`,
    }, { clock });
  }
  const store: StudioMediaStore = {
    async stat(_address, digest) { return files.get(digest) ?? null; },
    async readRange(_address, digest, range) { return payloads.get(digest)?.slice(range.start, range.end + 1) ?? null; },
    async put(_owner, bytes, mediaType) {
      const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
      const stored = { digest, bytes: bytes.byteLength, mediaType, durationSeconds: null };
      files.set(digest, stored);
      payloads.set(digest, bytes);
      return stored;
    },
    async putLayer() { throw new Error("unexpected layer media write"); },
    async statLayer() { throw new Error("unexpected layer media read"); },
    async readRangeLayer() { throw new Error("unexpected layer media read"); },
    staging: {
      async stageSource(_owner, bytes, mediaType) {
        const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
        payloads.set(digest, bytes);
        return { digest, bytes: bytes.byteLength, mediaType, generation: 1 };
      },
      async commitSource() { },
      async remove() { throw new Error("unexpected review staging remove"); },
      async stored() { throw new Error("unexpected review staging read"); },
      async storedMetadata() { throw new Error("unexpected review staging read"); },
      async source() { throw new Error("unexpected review staging read"); },
      async promote() { throw new Error("unexpected review promotion"); },
    },
    artifactStore() { throw new Error("unexpected artifact store"); },
  };
  const jobs: { job: StudioRenderJob; owner: StudioToolOutputOwner; expectedEpoch: string | null }[] = [];
  let onRun: (() => Promise<void>) | null = null;
  const rt: StudioRuntime = {
    db, clock, leaseMs: 30000, maxClockSkewMs: 1000, interpreter: null, isProven: () => false,
    agentReadiness: fixedAgentReadiness(), release: seeded.release,
    media: { store, tool: null, jobs: { async start() { return true; } }, async notify() { } },
    tools: {
      async run(_address, job, owner, expectedEpoch) {
        jobs.push({ job, owner, expectedEpoch });
        const registry = loadStudioToolRegistry();
        const command = registry.commandsById[job.command];
        if (!command) throw new Error(`missing command ${job.command}`);
        const template = studioToolArgvTemplate(command, job.inputs.map((input) => input.mediaType));
        const argv = template.map((part) => {
          if (typeof part === "string") return part;
          if (part.param === "input") return `/tmp/reel/${job.inputs[part.file ?? 0]!.name}`;
          if (part.param === "output") return `/tmp/reel/${String(job.params.output)}`;
          return String(job.params[part.param]);
        });
        const output = String(job.params.output);
        const mediaType = output.endsWith(".mp4") ? "video/mp4" : "audio/mp4";
        const fileDigest = studioDigest({ reelFixture: job.jobId });
        await own(fileDigest, mediaType, 128);
        files.set(fileDigest, { digest: fileDigest, bytes: 128, mediaType, durationSeconds: 60 });
        if (onRun) await onRun();
        return {
          schemaVersion: 1, jobId: job.jobId, status: "ok", reason: null,
          outputs: [{ name: output, digest: fileDigest, bytes: 128, mediaType }], values: {},
          tool: { id: command.tool, version: registry.byId[command.tool]!.version! }, argv, wallMs: 1,
        };
      },
    },
  };
  return { db, rt, address, files, payloads, jobs, document, setRunHook: (hook: (() => Promise<void>) | null) => { onRun = hook; } };
}
