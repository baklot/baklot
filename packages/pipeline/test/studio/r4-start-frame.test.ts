import { describe, expect, test } from "bun:test";
import type { ArtifactRef } from "../../../core/src/studio/common.ts";
import { grantTestSpend, withSpendGrant } from "../../../core/src/spend-authority.ts";
import { validateShotContract } from "../../../core/src/studio/documents/shot-contract.ts";
import { OPERATION_CLASSES } from "../../../core/src/operation-classes.ts";
import { selectProvider } from "../../../core/src/provider-selection.ts";
import { createStudioVideoTransport } from "../../../cli/src/studio/video-transport.ts";
import { BudgetRepository } from "../../src/hosted/budget-state.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, OperationRepository, operationInputDigest, type OperationAuthority } from "../../src/hosted/operation-state.ts";
import { hostedActionPath, ProductionRepository, type Action, type Json } from "../../src/hosted/production-state.ts";
import { loadProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { readStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { createStudioOperationAuthority, prepareStudioAdmission, studioGenerationRequest, studioStepInputs, type PreparedStudioAdmission, type StudioAdmissionContext } from "../../src/hosted/studio/admission.ts";
import { loadStudioBindingState } from "../../src/hosted/studio/controller.ts";
import { loadStudioRun, readStudioHead } from "../../src/hosted/studio/controller-core.ts";
import { shotUnit, studioArtifactIndexPath, studioArtifactPointerPath, studioDigest, studioGenerationInputDigest, studioReviewHeadPath, type StudioArtifactSnapshot, type StudioBindingState, type StudioGenerateActionPayload, type StudioMediaTransport, type StudioQuoteSource, type StudioStillRenderer } from "../../src/hosted/studio/contract.ts";
import { beginStudioGeneration, executeStudioGeneration, loadStudioGenerationContext } from "../../src/hosted/studio/generation.ts";
import { enqueueFundedGeneration as enqueueStudioGeneration, fundBudget } from "./funding.ts";
import { studioArtifactInputDigest } from "../../src/hosted/studio/graph.ts";
import { STUDIO_ARTIFACT_INDEX_FORMAT, STUDIO_GENERATE_ACTION_FORMAT, STUDIO_GENERATE_ACTION_KIND } from "../../src/hosted/studio/kind.ts";
import { enqueueStudioMediaJob } from "../../src/hosted/studio/media-jobs.ts";
import { loadStudioReviewState } from "../../src/hosted/studio/review.ts";
import { interposed, seedF3 } from "./fixtures/produce-production.ts";
import { claimAction, generate, judgeStillGate, lockIntent, reviewStills, runtimeOf, seedWorld, type Spend } from "./fixtures/produce-flow.ts";

const ACCOUNT = "f3-account";
const PRODUCTION = "f3-produce";
const ADDRESS = { accountId: ACCOUNT, productionId: PRODUCTION };
const SHOT = "SH02";
const STILL = `shot-still/${SHOT}/1`;
const DIGEST = `sha256:${"a".repeat(64)}`;
const OTHER_DIGEST = `sha256:${"b".repeat(64)}`;
const NOW = Date.UTC(2026, 10, 12, 9);
const clock = () => NOW;
const frame = { artifactId: STILL, revision: 1, digest: DIGEST };

async function rig() {
  const db = new MemoryStateDatabase();
  const seeded = await seedF3(db, { clock, takeFrames: 120 });
  const loaded = await loadStudioBindingState(db, ADDRESS, seeded.release);
  const head = await readStudioHead(db, ADDRESS);
  if (head === null) throw new Error("fixture has no controller head");
  const run = await loadStudioRun(db, ADDRESS, head);
  const review = await loadStudioReviewState(db, ADDRESS);
  const still: StudioArtifactSnapshot = { ...frame, type: "shot-still", content: null, inputDigest: null };
  const artifacts = new Map(loaded.artifacts);
  artifacts.set(STILL, still);
  const state: StudioBindingState = { ...loaded, artifacts, qualified: new Map([["approved", new Map([[shotUnit(SHOT).id, { artifactId: STILL, digest: DIGEST }]])]]) };
  await db.transaction(async (tx) => {
    tx.set(studioArtifactPointerPath(ACCOUNT, PRODUCTION, STILL), { schemaVersion: 1, ...frame, type: "shot-still" });
    tx.set(studioArtifactIndexPath(ACCOUNT, PRODUCTION, "shot-still"), { format: STUDIO_ARTIFACT_INDEX_FORMAT, type: "shot-still", entries: { [STILL]: { revision: 1, digest: DIGEST } } });
  });
  const context: StudioAdmissionContext = { state, run, review };
  const input = studioArtifactInputDigest(state, `take/${SHOT}/1`);
  if (!input.ok) throw new Error(input.reasons.join(", "));
  const counts = { preparations: 0, publications: 0, quotes: 0, sends: 0 };
  const transport: StudioMediaTransport = {
    prepare: async (request) => {
      counts.preparations++;
      counts.publications++;
      return { operationClass: request.operationClass, transport: { endpointId: "fake.generate", url: "https://fake.invalid/generate", method: "POST", bodyDigest: operationInputDigest(request as unknown as Json) }, handle: request };
    },
    send: async () => { counts.sends++; throw new Error("this test sends nothing"); },
  };
  const quotes: StudioQuoteSource = { quote: async ({ candidate }) => {
    counts.quotes++;
    return { provider: candidate.provider, model: candidate.model, ref: `${candidate.provider}/${candidate.model}`, accountId: ACCOUNT, maximumMicroUsd: 100, source: "provider_facts", current: true };
  } };
  const base: StudioGenerateActionPayload = {
    format: STUDIO_GENERATE_ACTION_FORMAT, unitId: shotUnit(SHOT).id, shotId: SHOT, artifact: "take", mode: "generation",
    operationClass: "shot-video", attempt: 1, logicalStepId: `shot/${SHOT}/take/1`, expectedOrdinal: 0,
    inputDigest: input.digest, planRevision: head.planRevision, planDigest: head.planDigest, startFrame: frame, steering: [], technique: null,
  };
  const repository = new ProductionRepository(db, ACCOUNT, { clock, maxClockSkewMs: 0 });
  async function enqueue(payload: StudioGenerateActionPayload) {
    const production = await repository.getProduction(PRODUCTION);
    if (production === null) throw new Error("fixture production missing");
    const queued = await repository.enqueue({ productionId: PRODUCTION, expectedRevision: production.revision, nextStatus: "active", nextState: production.state,
      action: { id: "take-test", kind: STUDIO_GENERATE_ACTION_KIND, paid: false, payload: payload as unknown as Json, spendBudgetId: await fundBudget(db, ADDRESS) } });
    await db.transaction(async (tx) => { tx.set(hostedActionOperationIndexPath(ACCOUNT, "take-test"), emptyActionOperationIndex(PRODUCTION, "take-test")); });
    const lease = await repository.claim(PRODUCTION, "take-test", queued.production.revision, "worker", "claim", 60_000);
    if (lease === null) throw new Error("claim failed");
    return { lease, expectedRevision: queued.production.revision };
  }
  async function prepare(actionId: string, current: StudioAdmissionContext = context): Promise<PreparedStudioAdmission> {
    return prepareStudioAdmission({ db, accountId: ACCOUNT, productionId: PRODUCTION, actionId, context: async () => current, transport, quotes, clock });
  }
  async function reserved(): Promise<number> { return (await new BudgetRepository(db, ACCOUNT).getProductionBudget(PRODUCTION))!.reservedMicros; }
  return { db, state, context, base, counts, transport, quotes, enqueue, prepare, reserved };
}

const shotContract = {
  schemaVersion: 1, id: "S1", sceneId: "scene", ordinal: 1, narrativePurpose: "Show the room.", prompt: "A room.",
  targetFrames: 48, handleFrames: 0, requiredVisible: [], prohibitions: [], canonKeys: [], requiredDepartments: [], waivedDepartments: [], permittedSubstitutions: [],
  performance: { source: { kind: "generated" }, characters: { kind: "none" }, audio: { mode: "none" } }, requirements: { capabilities: [], startFrame: "required" },
};

describe("approved still guards", () => {
  test("the authored generated shot requires a start frame", () => {
    expect(validateShotContract(shotContract).valid).toBe(true);
    expect(validateShotContract({ ...shotContract, requirements: { capabilities: [], startFrame: "none" } }).valid).toBe(false);
  });

  test("a hand-built request carries the approved still and refuses a missing one", async () => {
    const r = await rig();
    const model = { provider: "kie", model: "kling-3.0/video" };
    const request = { state: r.state, shotId: SHOT, operationClass: "shot-video" as const, model, steering: [] };
    expect(() => studioGenerationRequest({ ...request, startFrame: null })).toThrow("requires its approved still");
    expect(studioGenerationRequest({ ...request, startFrame: frame }).startFrame).toEqual(frame);
  });

  for (const variant of [
    { name: "digest", value: { ...frame, digest: OTHER_DIGEST } },
    { name: "shot", value: { ...frame, artifactId: "shot-still/SH03/1" } },
    { name: "revision", value: { ...frame, revision: 2 } },
  ] as const) {
    test(`a hand-built request refuses a mismatched still ${variant.name}`, async () => {
      const r = await rig();
      expect(() => studioGenerationRequest({ state: r.state, shotId: SHOT, operationClass: "shot-video", model: { provider: "kie", model: "kling-3.0/video" }, steering: [], startFrame: variant.value })).toThrow("requires its approved still");
      expect(r.counts).toEqual({ preparations: 0, publications: 0, quotes: 0, sends: 0 });
      expect(await r.reserved()).toBe(0);
    });
  }

  test("a generated take refuses a plan that does not require a still", async () => {
    const r = await rig();
    if (!r.state.plan.ok) throw new Error("no plan");
    const plan = { ...r.state.plan.plan, shots: r.state.plan.plan.shots.map((shot) => shot.id === SHOT ? { ...shot, requirements: { ...shot.requirements, startFrame: "none" as const } } : shot) };
    const changedState: StudioBindingState = { ...r.state, plan: { ok: true, digest: r.state.plan.digest, plan } };
    expect(() => studioGenerationRequest({ state: changedState, shotId: SHOT, operationClass: "shot-video", model: { provider: "kie", model: "kling-3.0/video" }, steering: [], startFrame: frame })).toThrow("requires its approved still");
    expect(await r.reserved()).toBe(0);
  });

  test("an approved take carries its explicit steering into the provider request", async () => {
    const r = await rig();
    const steering = ["Size: It is 1024 by 576; the plan asks for 1920 by 1080."];
    const inputs = studioStepInputs(r.context, { ...r.base, steering, contextDigest: r.base.inputDigest, inputDigest: studioGenerationInputDigest(r.base.inputDigest, steering, null) });
    expect(inputs.steering).toEqual(steering);
    expect(studioGenerationRequest({ state: r.state, shotId: SHOT, operationClass: "shot-video", model: { provider: "kie", model: "kling-3.0/video" }, ...inputs }).steering).toEqual(steering);
  });

  for (const path of ["hand request", "missing binding", "replay", "repair", "substitution", "bridge target"] as const) {
    test(`${path} constructed payload refuses before preparation, publication, quoting or reservation`, async () => {
      const r = await rig();
      const repair = ["Size: It is 1024 by 576; the plan asks for 1920 by 1080."];
      const { startFrame: _startFrame, ...unbound } = r.base;
      const { steering: _steering, technique: _technique, ...legacy } = unbound;
      const payload: StudioGenerateActionPayload = path === "hand request" ? { ...r.base, startFrame: null }
        : path === "missing binding" ? unbound
        : path === "replay" ? legacy
        : path === "repair" ? { ...r.base, steering: repair, contextDigest: r.base.inputDigest, inputDigest: studioDigest({ contextDigest: r.base.inputDigest, steering: repair, technique: null, endFrame: null }) }
        : path === "substitution" ? { ...r.base, startFrame: { ...frame, artifactId: "shot-still/SH03/1" } }
        : { ...r.base, endFrame: { ...frame, artifactId: "shot-still/SH03/1" } };
      const claim = await r.enqueue(payload);
      const unavailable = path === "replay" || path === "repair" ? { ...r.context, state: { ...r.state, qualified: new Map() } } : r.context;
      await expect(r.prepare(claim.lease.actionId, unavailable)).rejects.toThrow();
      expect(r.counts).toEqual({ preparations: 0, publications: 0, quotes: 0, sends: 0 });
      expect(await r.reserved()).toBe(0);
    });
  }

  test("the video transport refuses a null frame before publishing it", async () => {
    const r = await rig();
    const valid = studioGenerationRequest({ state: r.state, shotId: SHOT, operationClass: "shot-video", model: { provider: "kie", model: "kling-3.0/video" }, startFrame: frame, steering: [] });
    let publications = 0;
    const transport = createStudioVideoTransport({ kie: {}, publishStartFrame: async () => { publications++; return { url: "https://fake.invalid/frame" }; } });
    await expect(transport.prepare({ ...valid, startFrame: null })).rejects.toThrow("names none");
    expect(publications).toBe(0);
  });

  test("the hosted KIE request sends the approved still as its first image", async () => {
    const r = await rig();
    const request = studioGenerationRequest({ state: r.state, shotId: SHOT, operationClass: "shot-video", model: { provider: "kie", model: "kling-3.0/video" }, startFrame: frame, steering: [] });
    const published: unknown[] = [];
    const transport = createStudioVideoTransport({
      kie: {},
      publishStartFrame: async (startFrame) => {
        published.push(startFrame);
        return { url: "https://fake.invalid/approved-still" };
      },
    });
    const prepared = await transport.prepare(request);
    const handle = prepared.handle as { body: string };
    const body = JSON.parse(handle.body) as { input: { image_urls: string[] } };
    expect(published).toEqual([frame]);
    expect(body.input.image_urls).toEqual(["https://fake.invalid/approved-still"]);
  });

  test("the media job entry point refuses a shot-video class before creating an action", async () => {
    const db = new MemoryStateDatabase();
    await expect(enqueueStudioMediaJob(db, ADDRESS, { operationClass: "shot-video", unit: { kind: "shot", id: SHOT }, stationId: "takes", scope: null,
      draft: { kind: "image", prompt: "room", steering: [], width: 320, height: 180, aspect: "16:9" }, technique: null, pin: null, attempt: 1,
      result: { artifactId: "take/SH02/1", type: "take", summary: "take", inputs: [] } })).rejects.toThrow("does not match a media job");
    expect(await db.get(hostedActionPath(ACCOUNT, "take-test"))).toBeNull();
  });

  test("text-to-video capability cannot substitute for image-to-video", () => {
    const catalog = loadProviderCatalog();
    const original = catalog.forClass("shot-video").find((entry) => entry.capabilities.startFrame && "value" in entry.capabilities.startFrame && entry.capabilities.startFrame.value);
    if (original === undefined) throw new Error("a start-frame model is required");
    const entry = { ...original, capabilities: { ...original.capabilities, imageToVideo: { unknown: true as const }, textToVideo: original.capabilities.startFrame } };
    const model = { provider: entry.provider, model: entry.model };
    const result = selectProvider({ accountId: ACCOUNT, candidates: [model], rule: { mode: "cheapest_eligible", permitted: [model], fallback: false, estimates: false },
      requirements: { generatorProhibited: false, capabilities: OPERATION_CLASSES["shot-video"].requiredCapabilities, limits: {}, commercialUse: false },
      catalog: { kind: "consulted", revision: catalog.revision, entries: [entry], nowDate: "2026-11-12" }, credentials: [{ provider: entry.provider, state: "active" }],
      quotes: [{ ...model, ref: "q", accountId: ACCOUNT, maximumMicroUsd: 1, source: "provider_facts", current: true }], maxOperationMicroUsd: 10, budgets: { kind: "not_consulted" } });
    expect(result.status).not.toBe("selected");
    if (result.status !== "refused") expect(result.considered[0]?.excluded?.code).toBe("capability_unknown");
  });

  test("a still superseded while loading admission context is refused before any quote or publication", async () => {
    const r = await rig();
    const claim = await r.enqueue(r.base);
    await expect(prepareStudioAdmission({
      db: r.db, accountId: ACCOUNT, productionId: PRODUCTION, actionId: claim.lease.actionId, transport: r.transport, quotes: r.quotes, clock,
      context: async () => {
        await r.db.transaction(async (tx) => {
          tx.set(studioArtifactPointerPath(ACCOUNT, PRODUCTION, STILL), { schemaVersion: 1, ...frame, revision: 2, digest: OTHER_DIGEST, type: "shot-still" });
          tx.set(studioArtifactIndexPath(ACCOUNT, PRODUCTION, "shot-still"), { format: STUDIO_ARTIFACT_INDEX_FORMAT, type: "shot-still", entries: { [STILL]: { revision: 2, digest: OTHER_DIGEST } } });
        });
        return r.context;
      },
    })).rejects.toThrow("moved");
    expect(r.counts).toEqual({ preparations: 0, publications: 0, quotes: 0, sends: 0 });
    expect(await r.reserved()).toBe(0);
  });

  for (const change of ["superseded", "sent back"] as const) {
    test(`${change} between preparation and the reservation transaction writes no reservation`, async () => {
      const r = await rig();
      const claim = await r.enqueue(r.base);
      const prepared = await r.prepare(claim.lease.actionId);
      expect(prepared.request.startFrame).toEqual(frame);
      const wrapped = interposed(r.db);
      wrapped.arm(async () => r.db.transaction(async (tx) => {
        if (change === "superseded") {
          tx.set(studioArtifactPointerPath(ACCOUNT, PRODUCTION, STILL), { schemaVersion: 1, ...frame, revision: 2, digest: OTHER_DIGEST, type: "shot-still" });
          tx.set(studioArtifactIndexPath(ACCOUNT, PRODUCTION, "shot-still"), { format: STUDIO_ARTIFACT_INDEX_FORMAT, type: "shot-still", entries: { [STILL]: { revision: 2, digest: OTHER_DIGEST } } });
        } else {
          const path = studioReviewHeadPath(ACCOUNT, PRODUCTION);
          const before = await tx.get<{ sequence: number }>(path);
          tx.set(path, { ...(before ?? {}), sequence: (before?.sequence ?? 0) + 1 });
        }
      }));
      const base = createStudioOperationAuthority({ db: wrapped.db, accountId: ACCOUNT, transport: r.transport, quotes: r.quotes, context: async () => r.context, clock });
      const authority: OperationAuthority = { ...base, prepare: async () => prepared };
      const operations = new OperationRepository(wrapped.db, ACCOUNT, { clock, maxClockSkewMs: 0, authority });
      await expect(operations.beginOperation({ productionId: PRODUCTION, expectedRevision: claim.expectedRevision, lease: claim.lease, logicalStepId: r.base.logicalStepId, inputBindingDigest: prepared.requestDigest })).rejects.toThrow();
      expect(await r.reserved()).toBe(0);
      expect(r.counts.sends).toBe(0);
    });
  }

  test("reservation rechecks the bound still pointer inside the transaction", async () => {
    const r = await rig();
    const claim = await r.enqueue(r.base);
    const prepared = await r.prepare(claim.lease.actionId);
    const wrapped = interposed(r.db);
    wrapped.arm(async () => r.db.transaction(async (tx) => {
      // A stale pointer with an unchanged index isolates the direct pointer fence from the existing index fence.
      tx.set(studioArtifactPointerPath(ACCOUNT, PRODUCTION, STILL), { schemaVersion: 1, ...frame, revision: 2, digest: OTHER_DIGEST, type: "shot-still" });
    }));
    const base = createStudioOperationAuthority({ db: wrapped.db, accountId: ACCOUNT, transport: r.transport, quotes: r.quotes, context: async () => r.context, clock });
    const authority: OperationAuthority = { ...base, prepare: async () => prepared };
    const operations = new OperationRepository(wrapped.db, ACCOUNT, { clock, maxClockSkewMs: 0, authority });
    await expect(operations.beginOperation({ productionId: PRODUCTION, expectedRevision: claim.expectedRevision, lease: claim.lease, logicalStepId: r.base.logicalStepId, inputBindingDigest: prepared.requestDigest })).rejects.toThrow("bound approved still moved");
    expect(await r.reserved()).toBe(0);
  });

  test("an approval changed after permit issue is checked again before consuming it", async () => {
    const r = await rig();
    const claim = await r.enqueue(r.base);
    const prepared = await r.prepare(claim.lease.actionId);
    const base = createStudioOperationAuthority({ db: r.db, accountId: ACCOUNT, transport: r.transport, quotes: r.quotes, context: async () => r.context, clock });
    const authority: OperationAuthority = { ...base, prepare: async () => prepared };
    const operations = new OperationRepository(r.db, ACCOUNT, { clock, maxClockSkewMs: 0, authority });
    const begun = await operations.beginOperation({ productionId: PRODUCTION, expectedRevision: claim.expectedRevision, lease: claim.lease, logicalStepId: r.base.logicalStepId, inputBindingDigest: prepared.requestDigest });
    const permit = await operations.authorizeDispatch({ productionId: PRODUCTION, operationId: begun.operation.id, ...claim });
    await r.db.transaction(async (tx) => {
      const path = studioReviewHeadPath(ACCOUNT, PRODUCTION);
      const before = await tx.get<{ sequence: number }>(path);
      tx.set(path, { ...(before ?? {}), sequence: (before?.sequence ?? 0) + 1 });
    });
    await expect(operations.consumeDispatch({ productionId: PRODUCTION, permit, transport: prepared.transport, ...claim })).rejects.toThrow("moved");
    expect(r.counts.sends).toBe(0);
    expect((await operations.getOperation(begun.operation.id))?.dispatchConsumed).toBe(false);
  });
});

async function mechanicalRig(shotId: "SH01" | "SH02" = "SH01") {
  const { db, release } = await seedWorld();
  const spend: Spend = (run) => withSpendGrant(grantTestSpend(), run);
  await lockIntent(db, release);
  const runtime = runtimeOf(release, spend);
  await generate(db, runtime, shotId, "shot-still");
  await judgeStillGate(db, runtime, release, shotId);
  await reviewStills(db, release, [shotId], { [shotId]: "approve" });
  const still = await readStudioArtifact(db, { ...ADDRESS, artifactId: `shot-still/${shotId}/1` });
  expect(still).not.toBeNull();
  if (still === null) throw new Error("the independently read still is missing");
  const current = await loadStudioGenerationContext(db, ADDRESS, release);
  expect(current.state.qualified?.get("approved")?.get(shotUnit(shotId).id)).toEqual({ artifactId: still.pointer.artifactId, digest: still.pointer.digest });
  const approved = { artifactId: still.pointer.artifactId, revision: still.pointer.revision, digest: still.pointer.digest };
  const enqueued = await enqueueStudioGeneration(db, ADDRESS, { shotId, artifact: "take" }, { release, clock });
  const lease = await claimAction(db, enqueued.actionId, enqueued.production.revision);
  return { db, release, runtime, enqueued, approved, claim: { lease, expectedRevision: enqueued.production.revision } };
}

describe("mechanical takes", () => {
  for (const attestation of ["missing", "different"] as const) {
    test(`a renderer with ${attestation} frame attestation writes no take`, async () => {
      const w = await mechanicalRig();
      const frame = w.approved;
      const observed: Array<ArtifactRef | null> = [];
      const renderer: StudioStillRenderer = {
        render: async ({ startFrame }) => {
          observed.push(startFrame);
          return { bytes: new Uint8Array([1, 2, 3]), mediaType: "image/png",
            ...(attestation === "different" && startFrame !== null ? { usedStartFrame: { ...startFrame, digest: OTHER_DIGEST } } : {}) };
        },
      };
      await expect(executeStudioGeneration(w.db, ADDRESS, w.claim, { ...w.runtime, renderer })).rejects.toThrow("did not attest");
      expect(observed).toEqual([frame]);
      expect(await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "take/SH01/1" })).toBeNull();
    });
  }

  test("an attested renderer receives the approved still and the output records its exact reference", async () => {
    const w = await mechanicalRig();
    expect(w.enqueued.payload.startFrame).toBeDefined();
    expect(w.enqueued.payload.startFrame).toEqual(w.approved);
    const seen: Array<ArtifactRef | null> = [];
    const base = w.runtime.renderer;
    if (base === undefined) throw new Error("the world has a renderer");
    const renderer: StudioStillRenderer = { render: async (input) => { seen.push(input.startFrame); return base.render(input); } };
    const result = await executeStudioGeneration(w.db, ADDRESS, w.claim, { ...w.runtime, renderer });
    expect(result.outcome.outcome).toBe("result");
    expect(seen).toEqual([w.approved]);
    const take = await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "take/SH01/1" });
    expect(take?.revision.inputs?.find((item) => item.artifactId === w.approved.artifactId)).toEqual(w.approved);
  });

  test("a mechanical renderer receives the independently approved still", async () => {
    const w = await mechanicalRig();
    const seen: Array<ArtifactRef | null> = [];
    const base = w.runtime.renderer;
    if (base === undefined) throw new Error("the world has a renderer");
    const renderer: StudioStillRenderer = { render: async (input) => { seen.push(input.startFrame); return base.render(input); } };
    await executeStudioGeneration(w.db, ADDRESS, w.claim, { ...w.runtime, renderer });
    expect(seen).toEqual([w.approved]);
  });

  test("a mechanical take records the independently approved still as provenance", async () => {
    const w = await mechanicalRig();
    await executeStudioGeneration(w.db, ADDRESS, w.claim, w.runtime);
    const take = await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "take/SH01/1" });
    expect(take?.revision.inputs?.find((item) => item.artifactId === w.approved.artifactId)).toEqual(w.approved);
  });

  test("a hand-built mechanical bridge payload is refused before rendering or publication", async () => {
    const w = await mechanicalRig();
    await w.db.transaction(async (tx) => {
      const path = hostedActionPath(ACCOUNT, w.enqueued.actionId);
      const action = await tx.get<Action>(path);
      if (action === null || action.payload === null || typeof action.payload !== "object" || Array.isArray(action.payload)) throw new Error("the action is missing");
      tx.set(path, { ...action, payload: { ...action.payload, endFrame: { ...w.approved, artifactId: "shot-still/SH02/1" } } });
    });
    let renders = 0;
    const renderer: StudioStillRenderer = {
      render: async ({ startFrame }) => {
        renders++;
        return { bytes: new Uint8Array([1]), mediaType: "image/png", ...(startFrame == null ? {} : { usedStartFrame: startFrame }) };
      },
    };
    await expect(executeStudioGeneration(w.db, ADDRESS, w.claim, { ...w.runtime, renderer })).rejects.toThrow("bridge take is unavailable");
    expect(renders).toBe(0);
    expect(await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "take/SH01/1" })).toBeNull();
  });

  for (const variant of [
    { name: "steering", target: { steering: ["Keep the camera still."] } },
    { name: "technique", target: { technique: "still-before-video" } },
  ] as const) {
    test(`${variant.name} changes an actually enqueued take's input digest`, async () => {
      const plain = await mechanicalRig("SH02");
      const { db, release } = await seedWorld();
      const spend: Spend = (run) => withSpendGrant(grantTestSpend(), run);
      await lockIntent(db, release);
      const runtime = runtimeOf(release, spend);
      await generate(db, runtime, "SH02", "shot-still");
      await judgeStillGate(db, runtime, release, "SH02");
      await reviewStills(db, release, ["SH02"], { SH02: "approve" });
      const varied = await enqueueStudioGeneration(db, ADDRESS, { shotId: "SH02", artifact: "take", ...variant.target }, { release, clock });
      expect(varied.payload.inputDigest).not.toBe(plain.enqueued.payload.inputDigest);
      expect(varied.payload.contextDigest).toBe(plain.enqueued.payload.inputDigest);
    });
  }

  for (const state of ["fresh", "reserved", "dispatching", "acknowledged", "unknown", "result_ready"] as const) {
    test(`a bridge payload is refused before paid ${state} execution reaches a transport`, async () => {
      const w = await mechanicalRig("SH02");
      if (state !== "fresh") {
        const begun = await beginStudioGeneration(w.db, ADDRESS, w.claim, w.runtime);
        if (state !== "reserved") {
          const authority = createStudioOperationAuthority({
            db: w.db, accountId: ACCOUNT, transport: w.runtime.transport, quotes: w.runtime.quotes, pricing: w.runtime.pricing, clock,
            context: async () => {
              const context = await loadStudioGenerationContext(w.db, ADDRESS, w.release);
              return { state: context.state, run: context.run, review: context.review };
            },
          });
          const operations = new OperationRepository(w.db, ACCOUNT, { clock, maxClockSkewMs: 0, authority });
          const permit = await operations.authorizeDispatch({ operationId: begun.operation.id, productionId: PRODUCTION, ...w.claim });
          if (state !== "dispatching") {
            await operations.consumeDispatch({ permit, productionId: PRODUCTION, transport: begun.prepared.transport, ...w.claim });
            if (state === "unknown") await operations.markUnknown(permit);
            else {
              await operations.recordAcknowledgement(permit, "bridge-test-job", operationInputDigest({ job: "bridge-test-job" }));
              if (state === "result_ready") await operations.recordResultPendingCost(permit, OTHER_DIGEST);
            }
          }
        }
      }
      await w.db.transaction(async (tx) => {
        const path = hostedActionPath(ACCOUNT, w.enqueued.actionId);
        const action = await tx.get<Action>(path);
        if (action === null || action.payload === null || typeof action.payload !== "object" || Array.isArray(action.payload)) throw new Error("the action is missing");
        tx.set(path, { ...action, payload: { ...action.payload, endFrame: { ...w.approved, artifactId: "shot-still/SH03/1" } } });
      });
      const calls = { prepare: 0, send: 0, poll: 0 };
      const transport: StudioMediaTransport = {
        prepare: async (request) => { calls.prepare++; return w.runtime.transport.prepare(request); },
        send: async (prepared, context) => { calls.send++; return w.runtime.transport.send(prepared, context); },
        poll: async () => { calls.poll++; throw new Error("poll must not run"); },
      };
      if (state === "fresh") await expect(beginStudioGeneration(w.db, ADDRESS, w.claim, { ...w.runtime, transport })).rejects.toThrow("bridge take is unavailable");
      await expect(executeStudioGeneration(w.db, ADDRESS, w.claim, { ...w.runtime, transport })).rejects.toThrow("bridge take is unavailable");
      expect(calls).toEqual({ prepare: 0, send: 0, poll: 0 });
      expect(await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "take/SH02/1" })).toBeNull();
    });
  }

  test("a still sent back after enqueue is refused before a mechanical renderer runs", async () => {
    const w = await mechanicalRig();
    await reviewStills(w.db, w.release, ["SH01"], { SH01: "reject" });
    let renders = 0;
    const renderer: StudioStillRenderer = { render: async () => { renders++; return { bytes: new Uint8Array([1]), mediaType: "image/png" }; } };
    await expect(executeStudioGeneration(w.db, ADDRESS, w.claim, { ...w.runtime, renderer })).rejects.toThrow("needs its approved still");
    expect(renders).toBe(0);
    expect(await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "take/SH01/1" })).toBeNull();
  });

  test("a still sent back while rendering prevents publication", async () => {
    const w = await mechanicalRig();
    const renderer: StudioStillRenderer = {
      render: async ({ startFrame }) => {
        if (startFrame === null) throw new Error("the take has no frame");
        await reviewStills(w.db, w.release, ["SH01"], { SH01: "reject" });
        return { bytes: new Uint8Array([1]), mediaType: "image/png", usedStartFrame: startFrame };
      },
    };
    await expect(executeStudioGeneration(w.db, ADDRESS, w.claim, { ...w.runtime, renderer })).rejects.toThrow("moved");
    expect(await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "take/SH01/1" })).toBeNull();
  });

  test("the take revision transaction rechecks approval after the rendered bytes are stored", async () => {
    const w = await mechanicalRig();
    const underlying = w.runtime.artifacts;
    const artifacts = {
      get: underlying.get.bind(underlying),
      verify: underlying.verify.bind(underlying),
      put: async (source: Uint8Array | string, mediaType: string) => {
        const stored = await underlying.put(source, mediaType);
        await reviewStills(w.db, w.release, ["SH01"], { SH01: "reject" });
        return stored;
      },
    };
    await expect(executeStudioGeneration(w.db, ADDRESS, w.claim, { ...w.runtime, artifacts })).rejects.toThrow("moved");
    expect(await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "take/SH01/1" })).toBeNull();
  });

  test("the take revision transaction rechecks the review head on its own, with the production revision, the indexes and the still pointer unmoved", async () => {
    const w = await mechanicalRig();
    const underlying = w.runtime.artifacts;
    const artifacts = {
      get: underlying.get.bind(underlying),
      verify: underlying.verify.bind(underlying),
      put: async (source: Uint8Array | string, mediaType: string) => {
        const stored = await underlying.put(source, mediaType);
        // A review write moves neither the production revision nor an artifact index nor the still's pointer, so only the take's own publication guard sees it.
        await w.db.transaction(async (tx) => {
          const path = studioReviewHeadPath(ACCOUNT, PRODUCTION);
          const before = await tx.get<{ sequence: number }>(path);
          tx.set(path, { ...(before ?? {}), sequence: (before?.sequence ?? 0) + 1 });
        });
        return stored;
      },
    };
    await expect(executeStudioGeneration(w.db, ADDRESS, w.claim, { ...w.runtime, artifacts })).rejects.toThrow("moved");
    expect(await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "take/SH01/1" })).toBeNull();
  });
});
