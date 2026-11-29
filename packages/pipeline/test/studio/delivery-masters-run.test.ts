import { expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import type { StudioRuntime, StudioArtifactSnapshot } from "../../src/hosted/studio/contract.ts";
import type { DeliveryWork } from "../../../core/src/studio/delivery-work.ts";
import * as actualGraph from "../../src/hosted/studio/graph.ts";
import * as actualEvaluation from "../../src/hosted/studio/evaluation.ts";
import * as actualController from "../../src/hosted/studio/controller.ts";
import * as actualCalls from "../../src/hosted/studio/stage-calls.ts";
import * as actualRegistry from "../../src/hosted/studio/stage-registry.ts";
import * as actualArtifacts from "../../src/hosted/studio/artifact-store.ts";
import { studioArtifactPointerPath } from "../../src/hosted/studio/contract.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import type { Json, StateDatabase, StateTransaction } from "../../src/hosted/production-state.ts";
import { MasterError } from "../../../bridge/src/inspection/master.ts";

const digest = (n: string) => `sha256:${n.repeat(64)}`;
const artifact = (artifactId: string, type: string, content: unknown, n: string): StudioArtifactSnapshot => ({ artifactId, type, revision: 1, digest: digest(n), content, inputDigest: digest("f") } as StudioArtifactSnapshot);
const map = new Map<string, StudioArtifactSnapshot>([
  ["deliverables", artifact("deliverables", "deliverables", { schemaVersion: 1, outputs: { "master/16x9": { kind: "picture", aspect: "16:9", resolution: { width: 1920, height: 1080 }, fps: 24 } } }, "1")],
  ["finished-cut", artifact("finished-cut", "finished-cut", null, "2")],
  ["captions", artifact("captions", "captions", { schemaVersion: 1, timingSource: "narration_cues", cues: [{ cueId: "line", text: "A line", fromFrame: 0, toFrame: 24 }] }, "3")],
  ["script", artifact("script", "script", { schemaVersion: 1, scenes: [{ id: "scene", heading: "Scene", argumentPurpose: "Purpose", beatIds: ["beat"] }], lines: [{ id: "line", beatId: "beat", text: "A line" }] }, "4")],
  ["brief", artifact("brief", "brief", { schemaVersion: 1, title: "Title", purpose: "Purpose", subject: "Subject", reason: "Reason", decision: "Decision", scope: "Scope", form: "film", story: "documentary/interview", container: "standalone" }, "7")],
  ["edit-decision", artifact("edit-decision", "edit-decision", { schemaVersion: 2, takes: [{ digest: digest("a"), inFrame: 0, outFrame: 100 }], transitions: [], placements: [], intentionalSilences: [], duckRampFrames: 1, captionTimingSource: { source: "narration_cues", digest: `sha256:${createHash("sha256").update("[]").digest("hex")}` } }, "8")],
  ["timeline", artifact("timeline", "timeline", { schemaVersion: 1, fps: 24, items: [{ kind: "take", shotId: "shot", take: { artifactId: "take/shot/1", revision: 1, digest: digest("a") }, inFrame: 0, outFrame: 100 }], transitions: [] }, "9")],
  ["master-spec/16x9", artifact("master-spec/16x9", "master-spec", { schemaVersion: 1, deliverableId: "16x9", kind: "picture", container: "mp4", codec: "h264", colour: "bt709", raster: { width: 1920, height: 1080 }, fps: 24, audio: { codec: "aac", sampleRate: 48000, channels: 2 }, captionFormat: "none", loudness: { targetLufs: -16, toleranceLu: 1, maxLoudnessRangeLu: 10, maxTruePeakDbfs: -1 } }, "5")],
]);
const written: { artifactId: string; digest: string; revision: number; inputs: unknown; inputDigest: string; origin: string }[] = [];
mock.module("../../src/hosted/studio/artifact-store.ts", () => ({
  ...actualArtifacts,
  readStudioArtifact: async (_db: unknown, address: { artifactId: string }) => {
    const item = written.findLast((entry) => entry.artifactId === address.artifactId);
    return item ? { pointer: { revision: item.revision, digest: item.digest }, revision: item } : null;
  },
  writeStudioArtifact: async (db: StateDatabase, write: typeof written[number], options: { guard: (tx: StateTransaction) => Promise<void> }) => {
    await db.transaction(options.guard);
    const revision = { ...write, revision: written.filter((item) => item.artifactId === write.artifactId).length + 1 };
    written.push(revision);
    return revision;
  },
}));
mock.module("../../src/hosted/studio/controller.ts", () => ({ ...actualController, loadStudioBindingState: async () => ({ artifacts: map }), assertStudioArtifactDerivable: () => digest("e") }));
mock.module("../../src/hosted/studio/evaluation.ts", () => ({ ...actualEvaluation, graphStateOf: (x: unknown) => x }));
mock.module("../../src/hosted/studio/graph.ts", () => ({ ...actualGraph, studioArtifactCurrency: (_: unknown, id: string) => ({ current: !id.startsWith("master/") }) }));
mock.module("../../src/hosted/studio/stage-calls.ts", () => ({ ...actualCalls, readStageBinding: async () => ({ binding: { digest: digest("a") } }), readStageCallsHead: async () => null, readStageCalls: async () => [], stageCallState: () => ({ call: "accept", actor: { kind: "person" } }) }));
mock.module("../../src/hosted/studio/stage-registry.ts", () => ({ ...actualRegistry, loadStudioStageRegistry: () => ({ byId: { "master-spec": {} } }) }));
mock.module("../../src/hosted/studio/delivery/package.ts", () => ({ studioPackageStart: async () => null, runStudioPackageWork: async () => { throw new Error("unexpected"); } }));
// This import must follow the module mocks, which isolate the graph and stage dependencies.
const { studioMastersStart, runStudioMastersWork } = await import("../../src/hosted/studio/delivery/masters.ts");
const { StudioDeliverySuperseded } = await import("../../src/hosted/studio/delivery/work.ts");

test("changed input supersedes before the tool runs", async () => {
  const rt = { db: {}, release: {} } as unknown as StudioRuntime;
  const address = { accountId: "account", productionId: "production" };
  const started = await studioMastersStart(rt, address);
  expect(started).not.toBeNull();
  const old = map.get("finished-cut")!;
  map.set("finished-cut", { ...old, revision: 2, digest: digest("6") });
  await expect(runStudioMastersWork(rt, address, { inputDigest: started!.inputDigest } as DeliveryWork, { renew: async () => {}, assertHeld: async () => {} })).rejects.toBeInstanceOf(StudioDeliverySuperseded);
  map.set("finished-cut", old);
});

test("missing final program is refused with its deliverable", async () => {
  const rt = { db: {}, release: {} } as unknown as StudioRuntime;
  const old = map.get("finished-cut")!;
  map.delete("finished-cut");
  expect(await studioMastersStart(rt, { accountId: "account", productionId: "production" })).toBeNull();
  await expect(runStudioMastersWork(rt, { accountId: "account", productionId: "production" }, { inputDigest: digest("f") } as DeliveryWork,
    { renew: async () => {}, assertHeld: async () => {} })).rejects.toMatchObject({ code: "program_missing", deliverableId: "16x9" });
  map.set("finished-cut", old);
});

test("unavailable worker fails against the requested deliverable", async () => {
  const rt = { db: {}, release: {} } as unknown as StudioRuntime;
  const address = { accountId: "account", productionId: "production" };
  const started = await studioMastersStart(rt, address);
  await expect(runStudioMastersWork(rt, address, { inputDigest: started!.inputDigest } as DeliveryWork,
    { renew: async () => {}, assertHeld: async () => {} })).rejects.toMatchObject({ code: "worker_unavailable", deliverableId: "16x9" });
});

test("master runner writes input provenance and deduplicates identical output", async () => {
  written.length = 0;
  const address = { accountId: "account", productionId: "production" };
  const db = new MemoryStateDatabase();
  await db.transaction(async (tx) => {
    for (const item of map.values()) tx.set(studioArtifactPointerPath(address.accountId, address.productionId, item.artifactId), { revision: item.revision, digest: item.digest });
  });
  const bytes = new TextEncoder().encode("encoded master");
  const outputDigest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  const stored = { digest: outputDigest, bytes: bytes.length, mediaType: "video/mp4", durationSeconds: null };
  const source = { digest: digest("2"), bytes: 50, mediaType: "video/mp4", durationSeconds: null };
  const sourceFacts = { container: "mp4", videoCodec: "h264", audioCodec: "aac", width: 1920, height: 1080, fps: 24, frames: 100,
    sampleRate: 48000, channels: 2, sampleCount: 200000, integratedLufs: -18, loudnessRangeLu: 5, truePeakDbfs: -4 };
  const outputFacts = { ...sourceFacts, integratedLufs: -16, truePeakDbfs: -2 };
  let persisted = false;
  const store = {
    stat: async (_address: unknown, d: string) => d === source.digest ? source : d === outputDigest && persisted ? stored : null,
    artifactStore: (_owner: unknown, guard: (tx: StateTransaction) => Promise<void>) => ({
      put: async () => { await db.transaction(guard); persisted = true; return stored; },
      verify: async (d: string) => persisted && d === outputDigest,
    }),
  };
  const tool = { master: async (_request: unknown, out: { put: (value: Uint8Array, mediaType: string) => Promise<unknown> }) => {
    await out.put(bytes, "video/mp4");
    return { kind: "master", gainDb: 2, probe: sourceFacts, loudness: { integratedLufs: -18, loudnessRangeLu: 5, truePeakDbfs: -4 },
      output: { digest: outputDigest, bytes: bytes.length, facts: outputFacts, loudness: { integratedLufs: -16, loudnessRangeLu: 5, truePeakDbfs: -2 } },
      commands: { encode: "encode", probe: "probe", loudness: "loudness" }, tool: { name: "ffmpeg", version: "1" } };
  } };
  const rt = { db, release: {}, media: { store }, delivery: { tool } } as unknown as StudioRuntime;
  const started = await studioMastersStart(rt, address);
  const record = { inputDigest: started!.inputDigest, workId: "work" } as DeliveryWork;
  const lease = { renew: async () => {}, assertHeld: async () => {} };
  const result = await runStudioMastersWork(rt, address, record, lease);
  expect(result.masters[0]?.master.digest).toBe(outputDigest);
  expect(written).toHaveLength(1);
  expect(written[0]).toMatchObject({ artifactId: "master/16x9", origin: "transform", inputDigest: digest("e"),
    inputs: [expect.objectContaining({ artifactId: "finished-cut" }), expect.objectContaining({ artifactId: "master-spec/16x9" }),
      expect.objectContaining({ artifactId: "captions" }), expect.objectContaining({ artifactId: "script" })] });
  await runStudioMastersWork(rt, address, record, lease);
  expect(written).toHaveLength(1);
  written.length = 0;
  const originalDeliverables = map.get("deliverables")!;
  const originalSpec = map.get("master-spec/16x9")!;
  const deliverables = originalDeliverables.content as { schemaVersion: number; outputs: Record<string, Json> };
  map.set("deliverables", { ...originalDeliverables, revision: 2, digest: digest("b"), content: { ...deliverables, outputs: { ...deliverables.outputs, "master/second": deliverables.outputs["master/16x9"]! } } });
  map.set("master-spec/second", { ...originalSpec, artifactId: "master-spec/second", digest: digest("c"), content: { ...(originalSpec.content as object), deliverableId: "second" } });
  await db.transaction(async (tx) => {
    for (const id of ["deliverables", "master-spec/second"]) {
      const item = map.get(id)!;
      tx.set(studioArtifactPointerPath(address.accountId, address.productionId, id), { revision: item.revision, digest: item.digest });
    }
  });
  let calls = 0;
  const secondTool = { master: async (request: unknown, out: Parameters<typeof tool.master>[1]) => {
    if (++calls === 2) throw new MasterError("true_peak", "Its loudest peak is 0 dB; the format allows -1 dB.");
    return tool.master(request, out);
  } };
  const secondRt = { db, release: {}, media: { store }, delivery: { tool: secondTool } } as unknown as StudioRuntime;
  const next = await studioMastersStart(secondRt, address);
  await expect(runStudioMastersWork(secondRt, address, { ...record, inputDigest: next!.inputDigest }, lease))
    .rejects.toMatchObject({ code: "true_peak", deliverableId: "second" });
  expect(written).toHaveLength(1);
  expect(written[0]!.artifactId).toBe("master/16x9");
  map.set("deliverables", originalDeliverables);
  map.delete("master-spec/second");
});