import { expect, test } from "bun:test";
import { verifyTimelineArchive } from "../../../assembly/src/otio/archive.ts";
import { withArtifactScope } from "../../../core/src/gcs-store.ts";
import { localStudioMediaRuntime } from "../../../../apps/studio/server/media-runtime.ts";
import { studioMasterToolOf } from "../../../../apps/studio/server/delivery-jobs.ts";
import type { StudioServerDeps } from "../../../../apps/studio/server/deps.ts";
import type { StudioLocalStack } from "../../../../apps/studio/server/local-stack.ts";
import { acceptDeliveryFixtureStage, seedDeliveryCut, writeDeliveryFixturePrograms, writeDeliveryFixtureSpecifications } from "../../../../apps/studio/proof/fixtures/delivery-production.ts";
import { ADDRESS, OPTIONS, clock, runGate, writeNamedDocument, type Seeded } from "./fixtures/produce-flow.ts";
import { studioRuntime } from "./fixtures/l-prod-world.ts";
import { CUT_UNIT, DELIVER_UNIT, studioArtifactIndexPath } from "../../src/hosted/studio/contract.ts";
import { advanceStudioDeliveryWork, readLatestStudioDeliveryWork, runStudioDeliveryWork, StudioDeliveryFailure, StudioDeliverySuperseded, type StudioDeliveryLease } from "../../src/hosted/studio/delivery/work.ts";
import { runStudioPackageWork, studioPackageStart } from "../../src/hosted/studio/delivery/package.ts";
import { advanceFinalLock } from "../../src/hosted/studio/editorial/finishing-advance.ts";
import { lockStudioProduce, resolveStudioUnits } from "../../src/hosted/studio/lock.ts";
import { stage as packageStage } from "../../src/hosted/studio/stages/package.ts";
import type { StudioRuntime } from "../../src/hosted/studio/contract.ts";
import type { StudioMeasurePort } from "../../src/hosted/studio/instruments/media/port.ts";
import type { DeliveryWork } from "../../../core/src/studio/delivery-work.ts";
import { StateConflict } from "../../src/hosted/production-state.ts";
import { validateReviewSource } from "../../../core/src/studio/review-media.ts";
import { validateScript } from "../../../core/src/studio/documents/script.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { openStudioPackageReview, readStudioProductionView } from "../../src/hosted/studio/controller.ts";
import { studioPackageCheckPassed } from "../../src/hosted/studio/delivery/package-check.ts";
import type { Json } from "../../src/hosted/production-state.ts";
import { studioReviewMediaFor } from "../../src/hosted/studio/review-media.ts";
import { hostedProductionPath } from "../../src/hosted/production-state.ts";

const lease: StudioDeliveryLease = { epoch: null, renew: async () => {}, assertHeld: async () => {} };
const scoped = (run: () => Promise<void>) => withArtifactScope({ untilMs: Date.now() + 300_000 }, run);

/**
 * The seeded cut with picture, sound and Final checks accepted, and its masters made and locked. Captions run to `captionEnd`:
 * 89 fits the 90-frame cut.
 */
async function packageWorld(captionEnd = 89): Promise<{ world: Seeded; rt: StudioRuntime }> {
  const world = await seedDeliveryCut();
  const sourceScript = validateScript((await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "script" }))?.content);
  if (!sourceScript.valid) throw new Error("invalid script fixture");
  await writeNamedDocument(world.db, "captions", { schemaVersion: 1, timingSource: "narration_cues", cues: sourceScript.value.lines.map((line) => ({ cueId: line.id, text: line.text, fromFrame: 0, toFrame: captionEnd })) });
  const deps = { db: world.db, clock: { now: clock }, vaultMaster: Buffer.alloc(32, 1), catalog: [] } as unknown as StudioServerDeps;
  const media = localStudioMediaRuntime(deps);
  const local = { deps: { media } } as unknown as StudioLocalStack;
  for (const id of ["picture", "mix", "titles-captions"] as const) await acceptDeliveryFixtureStage(world, id);
  await writeDeliveryFixturePrograms(world, local);
  for (const unit of ["instrument", "agent"] as const) await runGate(world.db, world.release, CUT_UNIT, "assembly", unit);
  await acceptDeliveryFixtureStage(world, "qc");
  const rt: StudioRuntime = { ...studioRuntime(world.db, world.release), media, delivery: { tool: studioMasterToolOf(media), signer: null, jobs: { start: async () => true } } };
  await advanceFinalLock(rt, ADDRESS);
  await writeDeliveryFixtureSpecifications(world);
  await acceptDeliveryFixtureStage(world, "master-spec");
  const [mastersId] = await advanceStudioDeliveryWork(rt, ADDRESS, { kind: "state", cause: "masters" });
  const masters = await runStudioDeliveryWork(rt, ADDRESS, mastersId!, { runner: "test" });
  expect(masters.state, JSON.stringify(masters.failure)).toBe("finished");
  await resolveStudioUnits(world.db, ADDRESS, { ...OPTIONS, release: world.release });
  await lockStudioProduce(world.db, ADDRESS, { ...OPTIONS, release: world.release });
  return { world, rt };
}

/** A new captions revision: the cut's unit bindings move, so the produce lock goes stale. */
async function reviseCaptions(world: Seeded): Promise<void> {
  const current = validateScript((await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "script" }))?.content);
  if (!current.valid) throw new Error("invalid script fixture");
  await writeNamedDocument(world.db, "captions", { schemaVersion: 1, timingSource: "narration_cues", cues: current.value.lines.map((line) => ({ cueId: line.id, text: `${line.text} revised`, fromFrame: 0, toFrame: 89 })) });
}

/** Queues the package and runs it to its settled record. */
async function packageRun(rt: StudioRuntime) {
  const [packageId] = await advanceStudioDeliveryWork(rt, ADDRESS, { kind: "state", cause: "package" });
  if (packageId === undefined) throw new Error("the package was not queued");
  return runStudioDeliveryWork(rt, ADDRESS, packageId, { runner: "test" });
}

const MEASURED = { command: [], input: [], sha256: `sha256:${"0".repeat(64)}`, values: {}, ran: new Date(clock()).toISOString(), tool: "fake", toolVersion: "1", read: null };
/** A measure port that answers every requested check with one result. */
function measuring(result: "pass" | "fail"): StudioMeasurePort {
  return { measure: async (request) => ({ checks: request.checks.map((check) => ({ check, result, reasons: result === "fail" ? ["the fake check failed"] : [], measured: MEASURED })) }) };
}

test("a locked cut packs a handoff, its review source validates, and the gate has no port", async () => {
  await scoped(async () => {
    const { world, rt } = await packageWorld();
    const pack = await packageRun(rt);
    expect(pack.state, JSON.stringify(pack.failure)).toBe("finished");
    expect(await studioPackageStart(rt, ADDRESS)).toBeNull();
    if (pack.outputs?.kind !== "package") throw new Error("missing package outputs");
    expect(pack.outputs.gate).toBeNull();
    const manifest = await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "delivery-manifest" });
    if (manifest === null) throw new Error("no manifest written");
    const source = await packageStage.reviewSource!(rt, ADDRESS, manifest.revision.revision, "package");
    expect(validateReviewSource(source)).toMatchObject({ valid: true });
  });
}, 300_000);

test("the package gate records pass, fail, or held from its measure port", async () => {
  await scoped(async () => {
    const outcomes = [
      { port: measuring("pass"), result: "pass" },
      { port: measuring("fail"), result: "fail" },
      { port: { measure: async () => ({ unavailable: "the inspection worker did not answer" }) }, result: "held" },
    ] as const;
    for (const outcome of outcomes) {
      const { rt } = await packageWorld();
      const pack = await packageRun({ ...rt, measure: outcome.port });
      expect(pack.state, JSON.stringify(pack.failure)).toBe("finished");
      if (pack.outputs?.kind !== "package") throw new Error("missing package outputs");
      expect(pack.outputs.gate?.result).toBe(outcome.result);
    }
  });
}, 600_000);

test("studioPackageStart is null while the produce lock is stale", async () => {
  await scoped(async () => {
    const { world, rt } = await packageWorld();
    expect(await studioPackageStart(rt, ADDRESS)).not.toBeNull();
    await reviseCaptions(world);
    expect(await studioPackageStart(rt, ADDRESS)).toBeNull();
  });
}, 300_000);
test("package start refuses a lock that goes stale after its inputs are read", async () => {
  await scoped(async () => {
    const { world, rt } = await packageWorld();
    let reads = 0;
    const start = await studioPackageStart(rt, ADDRESS, { readLockView: async (...args) => {
      reads++;
      await reviseCaptions(world);
      return readStudioProductionView(...args);
    } });
    expect(reads).toBe(1);
    expect(start).toBeNull();
  });
}, 300_000);

test("package work fails produce_not_locked when the lock goes stale after its inputs are read", async () => {
  await scoped(async () => {
    const { world, rt } = await packageWorld();
    const start = await studioPackageStart(rt, ADDRESS);
    if (start === null) throw new Error("the package is not startable");
    let reads = 0;
    const attempt = runStudioPackageWork(rt, ADDRESS, { inputDigest: start.inputDigest, workId: "work" } as DeliveryWork, lease, {
      readLockView: async (...args) => {
        reads++;
        await reviseCaptions(world);
        return readStudioProductionView(...args);
      },
    });
    await expect(attempt).rejects.toMatchObject({ code: "produce_not_locked" });
    expect(reads).toBe(1);
    expect(await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "delivery-manifest" })).toBeNull();
  });
}, 300_000);


test("a package run whose inputs move before it starts is superseded and writes nothing", async () => {
  await scoped(async () => {
    const { world, rt } = await packageWorld();
    const start = await studioPackageStart(rt, ADDRESS);
    if (start === null) throw new Error("the package is not startable");
    await reviseCaptions(world);
    await expect(runStudioPackageWork(rt, ADDRESS, { inputDigest: start.inputDigest, workId: "work" } as DeliveryWork, lease))
      .rejects.toBeInstanceOf(StudioDeliverySuperseded);
    expect(await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "delivery-manifest" })).toBeNull();
  });
}, 300_000);

test("an archive that fails verification writes no manifest and fails handoff_invalid", async () => {
  await scoped(async () => {
    const { world, rt } = await packageWorld();
    const start = await studioPackageStart(rt, ADDRESS);
    if (start === null) throw new Error("the package is not startable");
    const attempt = runStudioPackageWork(rt, ADDRESS, { inputDigest: start.inputDigest, workId: "work" } as DeliveryWork, lease, {
      verifyArchive: async (path) => ({ ...await verifyTimelineArchive(path), valid: false, errors: ["stored entry digest mismatch"] }),
    });
    await expect(attempt).rejects.toBeInstanceOf(StudioDeliveryFailure);
    await expect(attempt).rejects.toMatchObject({ code: "handoff_invalid" });
    expect(await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "delivery-manifest" })).toBeNull();
  });
}, 300_000);

test("a caption cue past the program end fails handoff_invalid and writes no manifest", async () => {
  await scoped(async () => {
    const { world, rt } = await packageWorld(200);
    const pack = await packageRun(rt);
    expect(pack).toMatchObject({ state: "failed", failure: { code: "handoff_invalid" } });
    expect(await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "delivery-manifest" })).toBeNull();
  });
}, 300_000);

test("a rerun over unchanged inputs keeps the current manifest revision", async () => {
  await scoped(async () => {
    const { world, rt } = await packageWorld();
    const settled = { ...rt, measure: measuring("pass") };
    const pack = await packageRun(settled);
    expect(pack.state, JSON.stringify(pack.failure)).toBe("finished");
    const first = await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "delivery-manifest" });
    const record = await readLatestStudioDeliveryWork(world.db, ADDRESS, "package");
    if (first === null || record === null) throw new Error("the package record is missing");
    const rerun = await runStudioPackageWork(settled, ADDRESS, { ...record, workId: "rerun" } as DeliveryWork, lease);
    expect(rerun.gate).toMatchObject({ result: "pass" });
    const after = await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "delivery-manifest" });
    expect(after?.revision).toEqual(first.revision);
  });
}, 300_000);

test("a replayed package act queues one record", async () => {
  await scoped(async () => {
    const { rt } = await packageWorld();
    const first = await advanceStudioDeliveryWork(rt, ADDRESS, { kind: "state", cause: "package" });
    expect(first).toHaveLength(1);
    expect(await advanceStudioDeliveryWork(rt, ADDRESS, { kind: "state", cause: "package" })).toEqual([]);
  });
}, 300_000);

test("a crashed package resumes after its manifest without making a new revision", async () => {
  await scoped(async () => {
    const { world, rt } = await packageWorld();
    let now = clock();
    const store = rt.media!.store;
    let crash = true;
    const failingStore = new Proxy(store, { get(target, key) {
      if (key === "readRange") return async (...args: Parameters<typeof store.readRange>) => {
        if (crash) { crash = false; throw new Error("crash after manifest"); }
        return store.readRange(...args);
      };
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    const runtime = { ...rt, clock: () => now, measure: measuring("pass"), media: { ...rt.media!, store: failingStore } };
    const [id] = await advanceStudioDeliveryWork(runtime, ADDRESS, { kind: "state", cause: "interrupted-package" });
    await expect(runStudioDeliveryWork(runtime, ADDRESS, id!, { runner: "crashed" })).rejects.toThrow("crash after manifest");
    const before = await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "delivery-manifest" });
    expect(before).not.toBeNull();
    now += 3_600_000;
    expect(await advanceStudioDeliveryWork(runtime, ADDRESS, { kind: "state", cause: "resume-package" })).toContain(id!);
    const resumed = await runStudioDeliveryWork(runtime, ADDRESS, id!, { runner: "resumed" });
    expect(resumed.state).toBe("finished");
    expect(resumed.outputs?.kind === "package" && resumed.outputs.gate?.result).toBe("pass");
    const after = await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "delivery-manifest" });
    expect(after?.revision).toEqual(before?.revision);
  });
}, 300_000);

test("a package resumes when review media exists but the gate was not enqueued", async () => {
  await scoped(async () => {
    const { world, rt } = await packageWorld();
    let now = clock();
    const runtime = { ...rt, clock: () => now, measure: measuring("pass") };
    const [id] = await advanceStudioDeliveryWork(runtime, ADDRESS, { kind: "state", cause: "before-gate" });
    let crash = true;
    const db = {
      get: world.db.get.bind(world.db),
      listActions: world.db.listActions.bind(world.db),
      transaction: <T>(body: Parameters<typeof world.db.transaction<T>>[0]) => world.db.transaction((tx) => body({
        ...tx,
        create: (path, value) => {
          if (crash && path.startsWith("hostedAccounts/") && path.includes("/actions/")) {
            crash = false;
            throw new Error("crash before gate enqueue");
          }
          tx.create(path, value);
        },
      })),
    };
    await expect(runStudioDeliveryWork({ ...runtime, db }, ADDRESS, id!, { runner: "crashed" })).rejects.toThrow("crash before gate enqueue");
    const manifest = await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "delivery-manifest" });
    if (!manifest) throw new Error("missing manifest");
    expect(await studioReviewMediaFor(world.db, ADDRESS, "package", manifest.revision.revision)).not.toBeNull();
    now += 3_600_000;
    expect(await advanceStudioDeliveryWork(runtime, ADDRESS, { kind: "state", cause: "resume-gate" })).toContain(id!);
    const resumed = await runStudioDeliveryWork(runtime, ADDRESS, id!, { runner: "resumed" });
    expect(resumed.state).toBe("finished");
    expect(resumed.outputs?.kind === "package" && resumed.outputs.gate?.result).toBe("pass");
    expect((await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "delivery-manifest" }))?.revision).toEqual(manifest.revision);
  });
}, 300_000);

for (const outcome of ["unchecked", "fail", "pass"] as const) {
  test(`package review ${outcome === "pass" ? "opens after pass" : `refuses ${outcome} check`}`, async () => {
    await scoped(async () => {
      const { world, rt } = await packageWorld();
      const pack = await packageRun(outcome === "unchecked" ? rt : { ...rt, measure: measuring(outcome) });
      expect(pack.state).toBe("finished");
      const input = { release: world.release, eligibleReviewersByRole: {}, viewingDigests: [], workingDocumentsShown: [] };
      const open = () => openStudioPackageReview(world.db, ADDRESS, input, OPTIONS);
      if (outcome === "pass") expect((await open()).stage).toBe("package");
      else await expect(open()).rejects.toMatchObject({ name: "StudioControllerRefused" });
    });
  }, 300_000);
}

test("package review refuses a newer package after a passing precheck", async () => {
  await scoped(async () => {
    const { world, rt } = await packageWorld();
    const pack = await packageRun({ ...rt, measure: measuring("pass") });
    expect(pack.state).toBe("finished");
    expect(studioPackageCheckPassed(await readStudioProductionView(world.db, ADDRESS, world.release))).toBe(true);
    const manifest = await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "delivery-manifest" });
    if (!manifest || !manifest.content || typeof manifest.content !== "object" || Array.isArray(manifest.content)) throw new Error("missing manifest");
    const handoff = manifest.content.handoff as { [key: string]: Json };
    await writeStudioArtifact(world.db, {
      ...ADDRESS, artifactId: "delivery-manifest", type: "delivery-manifest", baseRevision: manifest.revision.revision,
      content: { ...manifest.content, handoff: { ...handoff, name: "replacement.otioz" } },
      author: { kind: "system", component: "master" }, origin: "transform",
      ...(manifest.revision.inputDigest ? { inputs: manifest.revision.inputs ?? [], inputDigest: manifest.revision.inputDigest } : {}), summary: "Replace the handoff."
    }, OPTIONS);
    const input = { release: world.release, eligibleReviewersByRole: {}, viewingDigests: [], workingDocumentsShown: [] };
    await expect(openStudioPackageReview(world.db, ADDRESS, input, OPTIONS)).rejects.toMatchObject({ name: "StudioControllerRefused" });
  });
}, 300_000);

test("a finished package retries when its review media failed", async () => {
  await scoped(async () => {
    const { world, rt } = await packageWorld();
    const runtime = { ...rt, measure: measuring("pass") };
    const first = await packageRun(runtime);
    if (first.outputs?.kind !== "package") throw new Error("missing package outputs");
    const media = await studioReviewMediaFor(world.db, ADDRESS, "package", first.outputs.manifest.revision);
    if (!media) throw new Error("missing requested review media");
    await world.db.transaction(async (tx) => {
      tx.set(`${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/reviewMedia/${media.record.id}/state/current`, {
        ...media.state, state: "failed", runner: null, leaseUntil: null, outputs: null,
        failure: { code: "source_missing", detail: "source was unavailable" },
      });
    });
    const [id] = await advanceStudioDeliveryWork(runtime, ADDRESS, { kind: "state", cause: "retry-review-media" });
    expect(id).toBeDefined();
    expect(id).not.toBe(first.workId);
    const retried = await runStudioDeliveryWork(runtime, ADDRESS, id!, { runner: "retry" });
    expect(retried.state).toBe("finished");
    if (retried.outputs?.kind !== "package") throw new Error("missing retried package outputs");
    expect(retried.outputs.manifest).toEqual(first.outputs.manifest);
    expect((await studioReviewMediaFor(world.db, ADDRESS, "package", first.outputs.manifest.revision))?.state.state).toBe("queued");
  });
}, 300_000);

test("package review refuses when its checked binding moves during opening", async () => {
  await scoped(async () => {
    const { world, rt } = await packageWorld();
    expect((await packageRun({ ...rt, measure: measuring("pass") })).state).toBe("finished");
    const manifest = await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "delivery-manifest" });
    if (!manifest || !manifest.content || typeof manifest.content !== "object" || Array.isArray(manifest.content)) throw new Error("missing manifest");
    const handoff = manifest.content.handoff as { [key: string]: Json };
    const indexPath = studioArtifactIndexPath(ADDRESS.accountId, ADDRESS.productionId, "delivery-manifest");
    let indexReads = 0;
    const db = {
      get: async <T>(path: string): Promise<T | null> => {
        if (path === indexPath && ++indexReads === 3) {
          await writeStudioArtifact(world.db, {
            ...ADDRESS, artifactId: "delivery-manifest", type: "delivery-manifest", baseRevision: manifest.revision.revision,
            content: { ...manifest.content as { [key: string]: Json }, handoff: { ...handoff, name: "checked-new.otioz" } },
            author: { kind: "system", component: "master" }, origin: "transform",
            ...(manifest.revision.inputDigest ? { inputs: manifest.revision.inputs ?? [], inputDigest: manifest.revision.inputDigest } : {}), summary: "Replace the handoff."
          }, OPTIONS);
          await runGate(world.db, world.release, DELIVER_UNIT, "package", "instrument");
        }
        return world.db.get<T>(path);
      },
      transaction: world.db.transaction.bind(world.db),
      listActions: world.db.listActions.bind(world.db),
    };
    const input = { release: world.release, eligibleReviewersByRole: {}, viewingDigests: [], workingDocumentsShown: [] };
    await expect(openStudioPackageReview(db, ADDRESS, input, OPTIONS)).rejects.toMatchObject({
      name: "StudioControllerRefused", reasons: ["the package changed while opening the review"],
    });
    expect(indexReads).toBeGreaterThanOrEqual(3);
  });
}, 300_000);
