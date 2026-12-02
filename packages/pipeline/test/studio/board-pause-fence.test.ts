import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultClassRoutingRecords } from "../../../core/src/default-class-routing.ts";
import { MemoryGcsStorageDriver } from "../../../core/src/gcs-driver.ts";
import { MODEL_CAPABILITIES, type CatalogEntry } from "../../../core/src/provider-catalog-entry.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { hostedArtifactPath, hostedArtifactProductionGrantPath } from "../../src/hosted/artifact-grants.ts";
import type { ProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { deriveStudioBoard } from "../../src/hosted/studio/board.ts";
import type { StudioRuntime } from "../../src/hosted/studio/contract.ts";
import type { StudioMediaStore } from "../../src/hosted/studio/media-ports.ts";
import { recompileStudioPlan } from "../../src/hosted/studio/controller.ts";
import { makeStudioStudies } from "../../src/hosted/studio/intent-generation.ts";
import { createStudioMediaStore } from "../../src/hosted/studio/media-store.ts";
import { ensureStudioIndexEntry } from "../../src/hosted/studio/commission.ts";
import { STUDIO_CHANGE_SEND_READINESS_FORMAT, studioChangeSendReadinessPath } from "../../src/hosted/studio/change-send-index.ts";
import { STUDIO_STAGE_CALL_HEAD_FORMAT } from "../../src/hosted/studio/kind.ts";
import { pauseStudioProduction } from "../../src/hosted/studio/production-archive.ts";
import { readStudioResumeView, resumeStudioProduction } from "../../src/hosted/studio/production-resume.ts";
import { commissionStudioProduction } from "../../src/hosted/studio/production.ts";
import { placeStudioProduction } from "../../src/hosted/studio/projects.ts";
import { readStudioWorkFence, StudioWorkStopped } from "../../src/hosted/studio/resume-hold.ts";
import { readStageBinding, studioStageCallPath, studioStageCallsHeadPath } from "../../src/hosted/studio/stage-calls.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import { runtimeOver } from "./fixtures/change-harness.ts";
import { withSimulatedHoldWriterCutover } from "./fixtures/hold-cutover-simulation.ts";
import { F3_ACCOUNT_ID, F3_PRODUCTION_ID, f3Documents, f3Policy, f3Release } from "./fixtures/produce-production.ts";

// Board fence controls. The world and accepted shot plan follow study-hold.test.ts. The media store is wrapped so that the
// owner's real Pause (pauseStudioProduction, as the owner runs it) commits inside put: after the derive's own check and
// before the real store's writes. The wrapper forwards every argument it receives.

const BUCKET = "board-pause-fence";
const address = { accountId: F3_ACCOUNT_ID, productionId: F3_PRODUCTION_ID };
const person = { kind: "person", accountId: address.accountId } as const;
const UNKNOWN = { unknown: true } as const;
const measured = { kind: "measurement" as const, observedAt: "2026-11-16T00:00:00Z" };
const entry: CatalogEntry = {
  schemaVersion: 1, provider: "fal", model: "fal-ai/flux/dev", name: "Test image", identity: UNKNOWN, quoteRate: UNKNOWN,
  operationClasses: ["poc-study", "board-study"], capabilities: Object.fromEntries(MODEL_CAPABILITIES.map((key) => [key, { value: true, source: measured }])) as CatalogEntry["capabilities"],
  limits: { durationSeconds: UNKNOWN, aspectRatios: UNKNOWN, resolutions: UNKNOWN, inputBytes: UNKNOWN, promptChars: UNKNOWN },
  outputHosts: UNKNOWN, rate: { requestsPerMinute: UNKNOWN, concurrentJobs: UNKNOWN }, region: UNKNOWN,
  licence: { commercialUse: { value: "allowed" as const, source: measured } }, deprecation: UNKNOWN, listPrice: UNKNOWN, revision: `sha256:${"2".repeat(64)}`,
};
const catalog: ProviderCatalog = { revision: `sha256:${"3".repeat(64)}`, entries: [entry], entry: (provider, model) => provider === entry.provider && model === entry.model ? entry : undefined, forClass: (operationClass) => entry.operationClasses.includes(operationClass) ? [entry] : [] };
let dir: string | undefined;
afterEach(async () => { if (dir) await rm(dir, { recursive: true, force: true }); dir = undefined; });

/** The F3 production with its shot contracts and a real media store, as study-hold.test.ts commissions it. */
async function world(): Promise<{ readonly db: MemoryStateDatabase; readonly rt: StudioRuntime; readonly driver: MemoryGcsStorageDriver; readonly clock: () => number }> {
  const db = new MemoryStateDatabase();
  const now = Date.now();
  const clock = () => now;
  const classRouting = defaultClassRoutingRecords({ productionId: address.productionId, catalog: catalog.entries }).records;
  await commissionStudioProduction(db, { ...address, budgetLimitMicros: 100_000, policy: f3Policy(), classRouting }, { clock });
  await ensureStudioIndexEntry(db, address.accountId, address.productionId, new Date(now).toISOString());
  await placeStudioProduction(db, address, person, { client: { projectId: "own" }, part: null }, null, { clock });
  for (const doc of f3Documents()) {
    await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...address, artifactId: doc.artifactId, type: doc.type, baseRevision: null, content: doc.content, author: person, origin: "human_edit", summary: "Test production" }, { clock });
  }
  await db.transaction(async (tx) => {
    tx.create(studioChangeSendReadinessPath(address), { format: STUDIO_CHANGE_SEND_READINESS_FORMAT, sourceRevision: "a".repeat(40), verifiedAt: new Date(now).toISOString(), coverage: { changeSends: true, reviewMedia: true }, evidence: { kind: "post_cutover_create", writerDrain: "board-pause-fence-fixture" } });
  });
  await db.transaction(async (tx) => {
    tx.create(studioTitlePath(address.accountId, address.productionId), { format: STUDIO_TITLE_FORMAT, title: "Board pause fence proof" });
    tx.create(operationClassSettingsPath(address.accountId), { schemaVersion: 1, revision: 1, classes: { "board-study": { maxOperationMicroUsd: 1000 }, "poc-study": { maxOperationMicroUsd: 1000 } } });
  });
  dir = await mkdtemp(join(tmpdir(), "board-pause-fence-"));
  const driver = new MemoryGcsStorageDriver();
  const store = createStudioMediaStore({ db, bucket: BUCKET, driver, cacheDir: dir, probe: async () => { throw new Error("images need no probe"); } });
  const base = runtimeOver(db, null, clock);
  const rt = withSimulatedHoldWriterCutover({ ...base, release: f3Release(), media: { store, tool: null, jobs: { start: async () => true }, notify: async () => { } } } as StudioRuntime);
  return { db, rt, driver, clock };
}

/** Accept the shot plan, as the stage-call commit writes it. */
async function acceptShotPlan(db: MemoryStateDatabase): Promise<void> {
  const binding = (await readStageBinding(db, address, loadStudioStageRegistry().byId["shot-plan"])).binding;
  const id = "call_shot_plan";
  const call = { schemaVersion: 1, id, productionId: address.productionId, stageId: "shot-plan", call: "accept", binding, version: null, noteIds: [], actor: person, createdAt: new Date(0).toISOString() };
  await db.transaction(async (tx) => {
    tx.set(studioStageCallPath(address, "shot-plan", id), call);
    tx.set(studioStageCallsHeadPath(address, "shot-plan"), { format: STUDIO_STAGE_CALL_HEAD_FORMAT, productionId: address.productionId, stageId: "shot-plan", callIds: [id] });
  });
}

describe("board derive fence", () => {
  test("a Pause that commits after the board's check and before the store writes leaves no object, owned-media record, grant or board revision", async () => {
    const w = await world();
    await acceptShotPlan(w.db);
    expect((await recompileStudioPlan(w.db, address, { clock: w.clock })).failures).toEqual([]);

    const real = w.rt.media!.store;
    const seen: { putEntered: boolean; digest: string | null; fenceAtPut: string | null } = { putEntered: false, digest: null, fenceAtPut: null };
    const store: StudioMediaStore = {
      ...real,
      async put(...args) {
        const [, bytes] = args;
        seen.putEntered = true;
        seen.digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
        // The owner's Pause commits here: after the derive's check, before the real store writes.
        await pauseStudioProduction(w.rt, address, person, async () => true);
        seen.fenceAtPut = (await readStudioWorkFence(w.db, address)).state;
        return real.put(...args);
      },
    };
    const rt = { ...w.rt, media: { ...w.rt.media!, store } } as StudioRuntime;

    const outcome = await deriveStudioBoard(rt, address, null).then(() => null, (error: unknown) => error);

    expect(seen.putEntered).toBe(true);
    expect(seen.fenceAtPut).toBe("paused");
    const digest = seen.digest!;
    const hex = digest.slice("sha256:".length);
    expect(await w.driver.stat(BUCKET, `store-v2/sha256/${hex.slice(0, 2)}/${hex}`)).toBeNull();
    expect(await w.db.get(hostedArtifactPath(address.accountId, digest))).toBeNull();
    expect(await w.db.get(hostedArtifactProductionGrantPath(address.accountId, digest, address.productionId))).toBeNull();
    expect(await readStudioArtifact(w.db, { ...address, artifactId: "board" })).toBeNull();
    expect(outcome).toBeInstanceOf(StudioWorkStopped);
    expect((outcome as StudioWorkStopped).message).toBe("production_paused");
  });

  test("a planner call with no epoch, in an active production that was held (epoch E), refuses the board write with work_epoch_changed and writes nothing", async () => {
    const w = await world();
    await acceptShotPlan(w.db);
    expect((await recompileStudioPlan(w.db, address, { clock: w.clock })).failures).toEqual([]);
    await pauseStudioProduction(w.rt, address, person, async () => true);
    const view = await readStudioResumeView(w.rt, address, person, async () => true);
    await resumeStudioProduction(w.rt, address, person, { holdId: view.holdId, previewDigest: view.previewDigest }, async () => true);
    expect(await readStudioWorkFence(w.db, address)).toEqual({ state: "active", epoch: view.holdId });

    const outcome = await makeStudioStudies(w.rt, address, { stageId: "storyboard" }).then(() => null, (error: unknown) => error);

    expect(await readStudioArtifact(w.db, { ...address, artifactId: "board" })).toBeNull();
    expect(await w.driver.list!(BUCKET, { prefix: "store-v2/", limit: 10 })).toEqual([]);
    expect(outcome).toBeInstanceOf(StudioWorkStopped);
    expect((outcome as StudioWorkStopped).message).toBe("work_epoch_changed");
  });
});
