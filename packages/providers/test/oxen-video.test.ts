import { describe, expect, it } from "bun:test";
import type { ArtifactDigest, SceneId, ShotContract, ShotId } from "../../core/src/domain.ts";
import type { GenerationRequest } from "../../core/src/ports.ts";
import { grantTestSpend, withSpendGrant } from "../../core/src/spend-authority.ts";
import type { HostedProviderOperation } from "../src/kie.ts";
import { OxenError } from "../src/oxen-client.ts";
import {
  createOxenVideoDescriptor,
  OxenVideoGenerator,
  oxenOperationFolder,
} from "../src/oxen-video.ts";
import { createDefaultRegistry } from "../src/registry.ts";
import { createOxenWireFake, OXEN_FAKE_KEY, type OxenWireFake } from "./wire-fakes/oxen.ts";

const MODEL = "fake-video";
const FACTS = [{ id: MODEL, minSeconds: 4, maxSeconds: 15, resolutions: ["720p", "1080p"], seedParameter: false, costPerSecond: 0.1, costPerSecondByResolution: null }];
const FAKE_FACTS = { [MODEL]: { minimum: 4, maximum: 15, resolutions: ["720p", "1080p"], seedParameter: false } };
const OXEN_VIDEO_DESCRIPTOR = createOxenVideoDescriptor(FACTS);
const START_FRAME = "sha256:startframe" as ArtifactDigest;
const START_URL = "https://assets.example/start.png";
const TARGET_REPO = "backlot-studio";
const OPERATION_ID = "op-shot-001-take-1";

function shot(): ShotContract {
  return {
    id: "S01" as ShotId, sceneId: "scene" as SceneId, ordinal: 1, narrativePurpose: "test",
    requiredVisible: [], prohibited: [], canonRefs: [], targetFrames: 120, handleFrames: 0,
    requiredDepartments: [], waivedDepartments: [], permittedSubstitutions: [], narrationCueId: null,
  };
}

function request(overrides: Partial<GenerationRequest> = {}): GenerationRequest {
  return {
    shot: shot(), prompt: "a lantern swings in the wind", negativePrompt: null,
    referenceImages: [START_FRAME], frames: 120, fps: 24, width: 1280, height: 720, seed: null,
    settings: { resolution: "720p" }, ...overrides,
  };
}

function generator(wire: OxenWireFake, operation?: HostedProviderOperation): OxenVideoGenerator {
  return new OxenVideoGenerator({
    facts: FACTS,
    apiKey: OXEN_FAKE_KEY,
    targetRepo: TARGET_REPO,
    fetchFn: wire.fetch,
    resolveAssetUrl: async (digest) => `${START_URL}?digest=${digest}`,
    operation,
  });
}

function granted<T>(run: () => Promise<T>): Promise<T> {
  return withSpendGrant(grantTestSpend(), run);
}

/** Drives a submission to ready through the real poll path, the way a caller does between polls. */
async function runToReady(adapter: OxenVideoGenerator, providerJobId: string) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const result = await adapter.poll(providerJobId);
    if (result.kind !== "pending") return result;
  }
  throw new Error("generation did not finish");
}

describe("OxenVideoGenerator", () => {
  it("completes submit, poll to ready, and download against the fake for one documented image-to-video model, sending the start frame as input_image and a target_directory derived from the operation id", async () => {
    const wire = createOxenWireFake({ facts: FAKE_FACTS });
    const adapter = generator(wire);
    const submission = await granted(() => adapter.submit(MODEL, request(), OPERATION_ID));
    const generation = wire.generations[0];
    expect(generation?.modelName).toBe(MODEL);
    expect(generation?.targetDirectory).toBe(oxenOperationFolder(OPERATION_ID));
    expect(generation?.targetRepo).toBe(TARGET_REPO);
    expect(generation?.parameters["input_image"]).toBe(`${START_URL}?digest=${START_FRAME}`);
    expect(generation?.parameters["duration"]).toBe(5);
    expect(generation?.parameters["resolution"]).toBe("720p");
    expect(generation?.parameters["num_generations"]).toBe(1);
    expect(submission.providerJobId).toBe(wire.generations[0]?.generationId ?? "missing");
    expect(submission.maxCents).toBeNull();

    const ready = await runToReady(adapter, submission.providerJobId);
    expect(ready.kind).toBe("ready");
    if (ready.kind !== "ready") return;
    expect(ready.mediaType).toBe("video/mp4");
    expect(ready.bytes.length).toBeGreaterThan(0);
    expect(ready.costCents).toBeNull();
    expect(ready.costSource).toBe("not_reported_by_vendor");
  });

  it("refuses a submission without a start frame before any request reaches the fake", async () => {
    const wire = createOxenWireFake({ facts: FAKE_FACTS });
    const adapter = generator(wire);
    const error = await granted(() => adapter.submit(MODEL, request({ referenceImages: [] }), OPERATION_ID)).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OxenError);
    expect((error as OxenError).code).toBe("MISSING_START_FRAME");
    expect(wire.requests.length).toBe(0);
    expect(wire.generations.length).toBe(0);
  });

  it("refuses a model with no documented first-frame input, before any request", async () => {
    const wire = createOxenWireFake({ facts: FAKE_FACTS });
    const adapter = generator(wire);
    const error = await granted(() => adapter.submit("wan-v2-7-reference-to-video", request(), OPERATION_ID)).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OxenError);
    expect((error as OxenError).code).toBe("NO_FIRST_FRAME_INPUT");
    expect(wire.requests.length).toBe(0);
  });

  it("refuses a duration outside the model's documented bounds, before any request", async () => {
    const wire = createOxenWireFake({ facts: FAKE_FACTS });
    const adapter = generator(wire);
    const tooShort = await granted(() => adapter.submit(MODEL, request({ frames: 24 }), OPERATION_ID)).catch((caught: unknown) => caught);
    expect((tooShort as OxenError).code).toBe("UNSUPPORTED_DURATION");
    const tooLong = await granted(() => adapter.submit(MODEL, request({ frames: 24 * 16 }), OPERATION_ID)).catch((caught: unknown) => caught);
    expect((tooLong as OxenError).code).toBe("UNSUPPORTED_DURATION");
    expect(wire.requests.length).toBe(0);
  });

  it("refuses a resolution the model does not document, before any request", async () => {
    const wire = createOxenWireFake({ facts: FAKE_FACTS });
    const adapter = generator(wire);
    const error = await granted(() => adapter.submit(MODEL, request({ settings: { resolution: "8k" } }), OPERATION_ID)).catch((caught: unknown) => caught);
    expect((error as OxenError).code).toBe("UNSUPPORTED_RESOLUTION");
    expect(wire.requests.length).toBe(0);
  });

  it("network_after_accept on enqueue throws, the fake shows one generation, and reconciliation by folder adopts it without a second enqueue", async () => {
    const wire = createOxenWireFake({ facts: FAKE_FACTS });
    wire.inject("enqueue", { kind: "network_after_accept" });
    const adapter = generator(wire);
    const error = await granted(() => adapter.submit(MODEL, request(), OPERATION_ID)).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TypeError);
    expect(wire.generations.length).toBe(1);
    const enqueues = wire.requests.filter((r) => r.method === "POST" && r.url.endsWith("/api/ai/queue")).length;
    expect(enqueues).toBe(1);

    const reconciled = await granted(() => adapter.reconcileOperation(OPERATION_ID));
    expect(reconciled).toEqual({ kind: "adopted", providerJobId: wire.generations[0]!.generationId });
    expect(wire.generations.length).toBe(1);
    expect(wire.requests.filter((r) => r.method === "POST" && r.url.endsWith("/api/ai/queue")).length).toBe(1);
  });

  it("a retried submit for an operation whose generation exists adopts it and does not enqueue again", async () => {
    const wire = createOxenWireFake({ facts: FAKE_FACTS });
    wire.inject("enqueue", { kind: "network_after_accept" });
    const adapter = generator(wire);
    await granted(() => adapter.submit(MODEL, request(), OPERATION_ID)).catch(() => undefined);
    const again = await granted(() => adapter.submit(MODEL, request(), OPERATION_ID));
    expect(again.providerJobId).toBe(wire.generations[0]!.generationId);
    expect(wire.generations.length).toBe(1);
  });

  it("two generations in one operation folder is a hard failure naming both ids", async () => {
    const wire = createOxenWireFake({ facts: FAKE_FACTS });
    const adapter = generator(wire);
    const first = await granted(() => adapter.submit(MODEL, request(), OPERATION_ID));
    const folder = oxenOperationFolder(OPERATION_ID);
    await wire.fetch(`https://hub.oxen.ai/api/ai/queue`, {
      method: "POST",
      headers: { authorization: `Bearer ${OXEN_FAKE_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ model: MODEL, prompt: "second", duration: 5, input_image: START_URL, num_generations: 1, target_repo: TARGET_REPO, target_directory: folder }),
    });
    const ids = wire.generations.map((g) => g.generationId);
    expect(ids.length).toBe(2);
    const error = await granted(() => adapter.reconcileOperation(OPERATION_ID)).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OxenError);
    expect((error as OxenError).code).toBe("DUPLICATE_OPERATION_GENERATIONS");
    expect((error as OxenError).message).toContain(ids[0]!);
    expect((error as OxenError).message).toContain(ids[1]!);
    expect(first.providerJobId).toBe(ids[0] ?? "missing");
  });

  it("a generation that fails at run time with a parameter error is terminal and carries the vendor's error_message, and is not resubmitted", async () => {
    const wire = createOxenWireFake({ facts: FAKE_FACTS });
    wire.failNextRun("resolution 8k is not one of 480p, 720p, 1080p, 4k");
    const adapter = generator(wire);
    const submission = await granted(() => adapter.submit(MODEL, request(), OPERATION_ID));
    const outcome = await adapter.poll(submission.providerJobId);
    const again = await adapter.poll(submission.providerJobId);
    const failed = again.kind === "failed" ? again : outcome;
    expect(failed.kind).toBe("failed");
    if (failed.kind !== "failed") return;
    expect(failed.reason).toContain("resolution 8k is not one of");
    expect(failed.retryable).toBe(false);
    expect(wire.generations.length).toBe(1);
  });

  it("cancel sends DELETE for the generation and reports a failed cancel instead of swallowing it", async () => {
    const wire = createOxenWireFake({ facts: FAKE_FACTS });
    const adapter = generator(wire);
    const submission = await granted(() => adapter.submit(MODEL, request(), OPERATION_ID));
    await granted(() => adapter.cancel(submission.providerJobId));
    const deletes = wire.requests.filter((r) => r.method === "DELETE");
    expect(deletes.length).toBe(1);
    expect(deletes[0]!.url).toContain(submission.providerJobId);
    expect(wire.generations[0]!.status).toBe("cancelled");

    const unknown = await granted(() => adapter.cancel("00000000-0000-0000-0000-000000000000")).catch((caught: unknown) => caught);
    expect(unknown).toBeInstanceOf(OxenError);
    expect((unknown as OxenError).code).toBe("resource_not_found");
  });

  it("a request without the credential is refused by the fake and surfaces as an authentication error from the adapter", async () => {
    const wire = createOxenWireFake({ facts: FAKE_FACTS });
    const adapter = new OxenVideoGenerator({
      facts: FACTS,
      apiKey: "wrong-key",
      targetRepo: TARGET_REPO,
      fetchFn: wire.fetch,
      resolveAssetUrl: async () => START_URL,
    });
    const error = await granted(() => adapter.submit(MODEL, request(), OPERATION_ID)).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OxenError);
    expect((error as OxenError).code).toBe("OXEN_AUTHENTICATION_FAILED");
    expect((error as OxenError).status).toBe(401);
    expect(wire.generations.length).toBe(0);
  });

  it("the descriptor offers only the documented first-frame models, and every row matches the facts file's model count", () => {
    expect(OXEN_VIDEO_DESCRIPTOR.models.length).toBe(FACTS.length);
    expect(OXEN_VIDEO_DESCRIPTOR.models).toContain(MODEL);
    expect(OXEN_VIDEO_DESCRIPTOR.models).not.toContain("wan-v2-7-reference-to-video");
    expect(OXEN_VIDEO_DESCRIPTOR.credential).toEqual({ envVar: "OXEN_API_KEY", required: true });
  });

  it("the registry lists the Oxen descriptor and resolves its models", () => {
    const registry = createDefaultRegistry({ oxenFacts: FACTS });
    expect(registry.getProvider("oxen-video")).toEqual(OXEN_VIDEO_DESCRIPTOR);
    expect(registry.getProviderForModel(MODEL)?.id).toBe("oxen-video");
    expect(registry.getProviderForModel("wan-v2-7-reference-to-video")).toBeUndefined();
  });

  it("refuses a submission that would be unsafe under preparation-only mode, before any request", async () => {
    const wire = createOxenWireFake({ facts: FAKE_FACTS });
    const prepared = new OxenVideoGenerator({ facts: FACTS, credentialMode: "prepare", targetRepo: TARGET_REPO, resolveAssetUrl: async () => START_URL });
    const error = await granted(() => prepared.submit(MODEL, request(), OPERATION_ID)).catch((caught: unknown) => caught);
    expect((error as OxenError).code).toBe("PREPARATION_ONLY");
    expect(wire.requests.length).toBe(0);
  });
});
