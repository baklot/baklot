import { expect, test } from "bun:test";
import { verifyTimelineArchive } from "../../../assembly/src/otio/archive.ts";
import { withArtifactScope } from "../../../core/src/gcs-store.ts";
import { localStudioMediaRuntime } from "../../../../apps/studio/server/media-runtime.ts";
import { studioMasterToolOf } from "../../../../apps/studio/server/delivery-jobs.ts";
import type { StudioServerDeps } from "../../../../apps/studio/server/deps.ts";
import type { StudioLocalStack } from "../../../../apps/studio/server/local-stack.ts";
import { acceptDeliveryFixtureStage, seedDeliveryCut, writeDeliveryFixturePrograms, writeDeliveryFixtureSpecifications } from "../../../../apps/studio/proof/fixtures/delivery-production.ts";
import { ADDRESS, OPTIONS, clock, person, runGate, writeNamedDocument, type Seeded } from "./fixtures/produce-flow.ts";
import { studioRuntime } from "./fixtures/l-prod-world.ts";
import { CUT_UNIT, DELIVER_UNIT, studioArtifactIndexPath } from "../../src/hosted/studio/contract.ts";
import { advanceStudioDeliveryWork, readLatestStudioDeliveryWork, runStudioDeliveryWork, StudioDeliveryClaimLost, StudioDeliveryFailure, StudioDeliverySuperseded, type StudioDeliveryLease } from "../../src/hosted/studio/delivery/work.ts";
import { runStudioPackageWork, studioPackageStart } from "../../src/hosted/studio/delivery/package.ts";
import { advanceFinalLock } from "../../src/hosted/studio/editorial/finishing-advance.ts";
import { lockStudioProduce, resolveStudioUnits } from "../../src/hosted/studio/lock.ts";
import { stage as packageStage } from "../../src/hosted/studio/stages/package.ts";
import type { StudioRuntime } from "../../src/hosted/studio/contract.ts";
import type { StudioMeasurePort } from "../../src/hosted/studio/instruments/media/port.ts";
import type { DeliveryWork, PackageOutputs } from "../../../core/src/studio/delivery-work.ts";
import { StateConflict, hostedAccountKey, hostedActionPath, type Action, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { validateReviewSource } from "../../../core/src/studio/review-media.ts";
import { validateScript } from "../../../core/src/studio/documents/script.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { openStudioPackageReview, readStudioProductionView, StudioControllerRefused } from "../../src/hosted/studio/controller.ts";
import { studioPackageCheckPassed } from "../../src/hosted/studio/delivery/package-check.ts";
import type { Json } from "../../src/hosted/production-state.ts";
import { studioReviewMediaFor } from "../../src/hosted/studio/review-media.ts";
import { hostedProductionPath } from "../../src/hosted/production-state.ts";
import { StudioMediaRefused } from "../../src/hosted/studio/media-store.ts";
import { StudioReviewWorkFullError } from "../../src/hosted/studio/review-media-index.ts";
import { STUDIO_RESUME_HOLD_FORMAT, studioResumeHoldPath, type StudioResumeHold } from "../../src/hosted/studio/resume-hold.ts";
import { pinStageNote, readStageNotes } from "../../src/hosted/studio/stage-calls.ts";
import { readStudioStageCallView } from "../../src/hosted/studio/stage-view.ts";

const lease: StudioDeliveryLease = { epoch: null, renew: async () => {}, assertHeld: async () => {} };
const scoped = (run: () => Promise<void>) => withArtifactScope({ untilMs: Date.now() + 300_000 }, run);
const isPackageGate = (action: Action): boolean => action.payload !== null && typeof action.payload === "object" && !Array.isArray(action.payload) && action.payload.gate === "package";

/**
 * The seeded cut with picture, sound and Final checks accepted, and its masters made and locked. Captions run to `captionEnd`:
 * 89 fits the 90-frame cut.
 */
async function packageWorld(captionEnd = 89, observe?: (world: Seeded) => void): Promise<{ world: Seeded; rt: StudioRuntime }> {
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
  observe?.(world);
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
    expect(await advanceStudioDeliveryWork(rt, ADDRESS, { kind: "state", cause: "already-finished" })).toEqual([]);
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

test("archive and content store errors fail the package while a lost delivery claim propagates", async () => {
  await scoped(async () => {
    const { rt } = await packageWorld();
    let fault = "application/zip", lost = false;
    const media = rt.media!;
    const store = new Proxy(media.store, { get(target, key) {
      if (key === "artifactStore") return (...args: Parameters<typeof target.artifactStore>) => {
        const sink = target.artifactStore(...args);
        return new Proxy(sink, { get(artifact, member) {
          if (member === "put") return async (source: Uint8Array | string, mediaType: string) => {
            if (mediaType === fault) throw lost ? new StudioDeliveryClaimLost() : new Error("storage down");
            return artifact.put(source, mediaType);
          };
          const value = Reflect.get(artifact, member, artifact);
          return typeof value === "function" ? value.bind(artifact) : value;
        } });
      };
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    const faulty = { ...rt, media: { ...media, store } };
    const first = await packageRun(faulty);
    expect(first).toMatchObject({ state: "failed", failure: { code: "store_failed" } });
    fault = "application/json";
    const [second] = await advanceStudioDeliveryWork(faulty, ADDRESS, { kind: "again", stageId: "package", person: person(ADDRESS.accountId) });
    const failed = await runStudioDeliveryWork(faulty, ADDRESS, second!, { runner: "content-fault" });
    expect(failed).toMatchObject({ state: "failed", failure: { code: "store_failed" } });
    fault = "application/zip";
    lost = true;
    const [third] = await advanceStudioDeliveryWork(faulty, ADDRESS, { kind: "again", stageId: "package", person: person(ADDRESS.accountId) });
    await expect(runStudioDeliveryWork(faulty, ADDRESS, third!, { runner: "claim-lost" })).rejects.toBeInstanceOf(StudioDeliveryClaimLost);
  });
}, 300_000);

test("a full review queue fails the package instead of leaving it running", async () => {
  await scoped(async () => {
    const { world, rt } = await packageWorld();
    const db: StateDatabase = {
      get: world.db.get.bind(world.db), listActions: world.db.listActions.bind(world.db),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => world.db.transaction((tx) => body({
        ...tx,
        create: (path, value) => {
          if (/\/reviewMedia\/rm_[a-f0-9]+$/.test(path)) throw new StudioReviewWorkFullError();
          tx.create(path, value);
        },
      })),
    };
    const pack = await packageRun({ ...rt, db });
    expect(pack).toMatchObject({ state: "failed", failure: { code: "store_failed", detail: "the handoff review copy could not be made" } });
  });
}, 300_000);

test("review source storage refusal fails the package", async () => {
  await scoped(async () => {
    const { rt } = await packageWorld();
    const media = rt.media!, staging = media.store.staging!;
    const broken = { ...staging, stageSource: async () => { throw new StudioMediaRefused("storage_unavailable"); } };
    const store = new Proxy(media.store, { get(target, key) {
      if (key === "staging") return broken;
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    const pack = await packageRun({ ...rt, media: { ...media, store } });
    expect(pack).toMatchObject({ state: "failed", failure: { code: "store_failed", detail: "the handoff review copy could not be made" } });
  });
}, 300_000);

test("another outstanding action leaves a finished package eligible for a later gate", async () => {
  await scoped(async () => {
    const { world, rt } = await packageWorld();
    let refuse = true;
    const db: StateDatabase = {
      get: world.db.get.bind(world.db), listActions: world.db.listActions.bind(world.db),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => world.db.transaction((tx) => body({
        ...tx,
        create: (path, value) => {
          if (refuse && path.includes("/actions/")) { refuse = false; throw new StateConflict("an action is outstanding"); }
          tx.create(path, value);
        },
      })),
    };
    const packed = await packageRun({ ...rt, db });
    expect(packed).toMatchObject({ state: "finished", outputs: { gate: null } });
    const [retry] = await advanceStudioDeliveryWork(rt, ADDRESS, { kind: "state", cause: "gate-due" });
    expect(retry).toBeDefined();
    expect(retry).not.toBe(packed.workId);
  });
}, 300_000);

test("a raced package gate is reused and run without creating a second action", async () => {
  await scoped(async () => {
    const { world, rt } = await packageWorld();
    let raced = false;
    const db: StateDatabase = {
      get: world.db.get.bind(world.db), listActions: world.db.listActions.bind(world.db),
      transaction: async <T>(body: (tx: StateTransaction) => Promise<T>) => {
        let created = false;
        const result = await world.db.transaction((tx) => body({
          ...tx,
          create: (path, value) => { if (!raced && path.includes("/actions/")) created = true; tx.create(path, value); },
        }));
        if (created) { raced = true; throw new StateConflict("gate created by a racing run"); }
        return result;
      },
    };
    const pack = await packageRun({ ...rt, db, measure: measuring("pass") });
    expect(raced).toBe(true);
    expect(pack).toMatchObject({ state: "finished", outputs: { gate: { result: "pass" } } });
    if (pack.outputs?.kind !== "package" || !pack.outputs.gate) throw new Error("missing package gate");
    expect(await world.db.get<Action>(hostedActionPath(ADDRESS.accountId, pack.outputs.gate.actionId))).toMatchObject({ status: "succeeded", paid: false });
  });
}, 300_000);

test("a failed package gate fails delivery with gate_unavailable", async () => {
  await scoped(async () => {
    const { world, rt } = await packageWorld();
    const first = await packageRun(rt);
    expect(first.state).toBe("finished");
    const gates = (await world.db.listActions(hostedAccountKey(ADDRESS.accountId), ADDRESS.productionId)).filter(isPackageGate);
    expect(gates).toHaveLength(1);
    await world.db.transaction(async (tx) => {
      tx.set(hostedActionPath(ADDRESS.accountId, gates[0]!.id), { ...gates[0]!, status: "failed" });
    });
    const [id] = await advanceStudioDeliveryWork(rt, ADDRESS, { kind: "state", cause: "failed-gate" });
    expect(id).toBeDefined();
    const failed = await runStudioDeliveryWork(rt, ADDRESS, id!, { runner: "failed-gate" });
    expect(failed).toMatchObject({ state: "failed", failure: { code: "gate_unavailable" } });
  });
}, 300_000);

test("gate admission refusal fails delivery with bounded UTF-8 reasons", async () => {
  await scoped(async () => {
    const { world, rt } = await packageWorld();
    const db: StateDatabase = {
      get: world.db.get.bind(world.db), listActions: world.db.listActions.bind(world.db),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => world.db.transaction((tx) => body({
        ...tx,
        create: (path, value) => {
          if (path.includes("/actions/")) throw new StudioControllerRefused("not admitted", ["é".repeat(300)]);
          tx.create(path, value);
        },
      })),
    };
    const failed = await packageRun({ ...rt, db });
    expect(failed).toMatchObject({ state: "failed", failure: { code: "gate_unavailable" } });
    expect(Buffer.byteLength(failed.failure!.detail, "utf8")).toBeLessThanOrEqual(500);
    expect(failed.failure!.detail).toBe("é".repeat(250));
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
    const created: { path: string; value: unknown }[] = [];
    const transaction = world.db.transaction.bind(world.db);
    world.db.transaction = <T>(body: (tx: StateTransaction) => Promise<T>) => {
      const pending: typeof created = [];
      return transaction((tx) => body({ ...tx, create: (path, value) => { pending.push({ path, value }); tx.create(path, value); } }))
        .then((value) => { created.push(...pending); return value; });
    };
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
    if (!before) throw new Error("missing manifest");
    expect(before.revision.revision).toBe(1);
    const owner = person(ADDRESS.accountId);
    const view = await readStudioStageCallView(runtime, ADDRESS, owner, "continuity", {
      reads: { release: world.release, agentGrants: [] }, hasPasskey: false, timeZone: "UTC",
    });
    const note = await pinStageNote(runtime, ADDRESS, {
      person: owner, clientViewDigest: view.viewDigest, view, body: "Continuity note added after publishing.", expectedEpoch: null,
    });
    expect((await readStageNotes(world.db, ADDRESS, "continuity")).some((item) => item.note.id === note.noteId)).toBe(true);
    now += 3_600_000;
    expect(await advanceStudioDeliveryWork(runtime, ADDRESS, { kind: "again", stageId: "package", person: owner }, { expectedEpoch: null, expectedWorkId: id! })).toContain(id!);
    const resumed = await runStudioDeliveryWork(runtime, ADDRESS, id!, { runner: "resumed" });
    expect(resumed.state).toBe("finished");
    expect(resumed.outputs?.kind === "package" && resumed.outputs.gate?.result).toBe("pass");
    const after = await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "delivery-manifest" });
    expect(after?.revision).toEqual(before.revision);
    const media = await studioReviewMediaFor(world.db, ADDRESS, "package", before.revision.revision);
    expect(media).not.toBeNull();
    expect(created.filter(({ path }) => /\/reviewMedia\/rm_[a-f0-9]+$/.test(path))).toHaveLength(1);
    expect(created.filter(({ path, value }) => path.includes("/actions/") && isPackageGate(value as Action))).toHaveLength(1);
  });
}, 300_000);

test("a published handoff that cannot be read fails instead of rebuilding", async () => {
  await scoped(async () => {
    const { world, rt } = await packageWorld();
    const first = await packageRun(rt);
    expect(first.state).toBe("finished");
    const manifest = await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "delivery-manifest" });
    if (!manifest) throw new Error("missing manifest");
    const media = rt.media!;
    const store = new Proxy(media.store, { get(target, key) {
      if (key === "artifactStore") return (...args: Parameters<typeof target.artifactStore>) => ({
        ...target.artifactStore(...args), get: async () => { throw new Error("published store unavailable"); },
      });
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    await expect(runStudioPackageWork({ ...rt, media: { ...media, store } }, ADDRESS, first, lease))
      .rejects.toMatchObject({ code: "store_failed" });
    expect((await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "delivery-manifest" }))?.revision).toEqual(manifest.revision);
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

test("a lost delivery lease cannot write the review source or launch record", async () => {
  await scoped(async () => {
    const { world, rt } = await packageWorld();
    let now = clock(), expired = false;
    const writesAfterExpiry: string[] = [];
    const transaction = world.db.transaction.bind(world.db);
    world.db.transaction = <T>(body: (tx: StateTransaction) => Promise<T>) => {
      const pending: string[] = [];
      return transaction((tx) => body({
        ...tx,
        create: (path, value) => { if (expired) pending.push(path); tx.create(path, value); },
        set: (path, value) => { if (expired) pending.push(path); tx.set(path, value); },
        delete: (path) => { if (expired) pending.push(path); tx.delete(path); },
      })).then((value) => { writesAfterExpiry.push(...pending); return value; });
    };
    const media = rt.media!, staging = media.store.staging!;
    if (!staging.stageSource) throw new Error("missing review source staging");
    const delayed = { ...staging, stageSource: async (...args: Parameters<NonNullable<typeof staging.stageSource>>) => {
      now += 16 * 60_000;
      expired = true;
      return staging.stageSource!(...args);
    } };
    const store = new Proxy(media.store, { get(target, key) {
      if (key === "staging") return delayed;
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    const runtime = { ...rt, clock: () => now, media: { ...media, store } };
    const [id] = await advanceStudioDeliveryWork(runtime, ADDRESS, { kind: "state", cause: "lease-loss" });
    await expect(runStudioDeliveryWork(runtime, ADDRESS, id!, { runner: "expired" })).rejects.toBeInstanceOf(StudioDeliveryClaimLost);
    expect(expired).toBe(true);
    expect(writesAfterExpiry).toEqual([]);
  });
}, 300_000);

test("a Pause and Resume between the review copy and the gate admits no gate under the new epoch", async () => {
  await scoped(async () => {
    const control = await packageWorld();
    const completed = await packageRun(control.rt);
    expect(completed.state).toBe("finished");
    const controlGates = (await control.world.db.listActions(hostedAccountKey(ADDRESS.accountId), ADDRESS.productionId)).filter(isPackageGate);
    expect(controlGates).toHaveLength(1);
    expect(controlGates[0]?.authorizedEpoch ?? null).toBe(completed.epoch ?? null);

    const { world, rt } = await packageWorld();
    const [id] = await advanceStudioDeliveryWork(rt, ADDRESS, { kind: "state", cause: "before-pause" });
    let reviewCommitted = false, moved = false;
    const holdId = "03f16684-cb07-4897-82d8-0dbba29f369c";
    const owner = { kind: "person" as const, accountId: ADDRESS.accountId };
    const hold: StudioResumeHold = {
      format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: new Date(clock()).toISOString(), archivedBy: owner,
      source: { kind: "pause_act", id: "pause" }, state: "released",
      release: { previewDigest: `sha256:${"1".repeat(64)}`, at: new Date(clock()).toISOString(), by: owner }, wake: "done",
    };
    const db: StateDatabase = {
      get: async <T>(path: string): Promise<T | null> => {
        if (reviewCommitted && !moved && path.includes("/actions/")) {
          moved = true;
          await world.db.transaction(async (tx) => tx.set(studioResumeHoldPath(ADDRESS), hold));
        }
        return world.db.get<T>(path);
      },
      listActions: world.db.listActions.bind(world.db),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => world.db.transaction((tx) => body({
        ...tx,
        create: (path, value) => {
          if (/\/reviewMedia\/rm_[a-f0-9]+$/.test(path)) reviewCommitted = true;
          tx.create(path, value);
        },
      })),
    };
    await expect(runStudioDeliveryWork({ ...rt, db }, ADDRESS, id!, { runner: "stale" })).rejects.toThrow("work_epoch_changed");
    expect(moved).toBe(true);
    const gates = (await world.db.listActions(hostedAccountKey(ADDRESS.accountId), ADDRESS.productionId)).filter(isPackageGate);
    expect(gates).toHaveLength(0);
    expect(await readLatestStudioDeliveryWork(world.db, ADDRESS, "package")).toMatchObject({ workId: id, state: "running", epoch: null });
  });
}, 300_000);

test("an expired delivery lease cannot finish its claimed package gate", async () => {
  await scoped(async () => {
    const { world, rt } = await packageWorld();
    let now = clock(), measured = false;
    const passing = measuring("pass");
    const measure: StudioMeasurePort = { measure: async (request) => {
      const result = await passing.measure(request);
      measured = true;
      now += 16 * 60_000;
      return result;
    } };
    const runtime = { ...rt, clock: () => now, measure };
    const [id] = await advanceStudioDeliveryWork(runtime, ADDRESS, { kind: "state", cause: "expiry-during-check" });
    await expect(runStudioDeliveryWork(runtime, ADDRESS, id!, { runner: "expired" })).rejects.toBeInstanceOf(StudioDeliveryClaimLost);
    expect(measured).toBe(true);
    const gates = (await world.db.listActions(hostedAccountKey(ADDRESS.accountId), ADDRESS.productionId)).filter(isPackageGate);
    expect(gates).toHaveLength(1);
    expect(gates[0]).toMatchObject({ status: "running", authorizedEpoch: null, workEpoch: null, result: null });
    expect(await readLatestStudioDeliveryWork(world.db, ADDRESS, "package")).toMatchObject({ workId: id, state: "running" });
  });
}, 300_000);

test("package work stopped after its gate is reclaimed after its lease and reuses the manifest, copy and gate", async () => {
  await scoped(async () => {
    const { world, rt } = await packageWorld();
    let now = clock();
    const runtime = { ...rt, clock: () => now };
    const [id] = await advanceStudioDeliveryWork(runtime, ADDRESS, { kind: "state", cause: "before-crash" });
    if (!id) throw new Error("missing package work");
    let handoff: PackageOutputs["handoff"] | null = null;
    await expect(runStudioDeliveryWork(runtime, ADDRESS, id!, { runner: "crashed", execute: {
      masters: async () => { throw new Error("unexpected masters"); },
      package: async (...args) => { handoff = (await runStudioPackageWork(...args)).handoff; throw new Error("crash after gate"); },
    } })).rejects.toThrow("crash after gate");
    const manifest = await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "delivery-manifest" });
    if (!manifest) throw new Error("missing manifest");
    const media = await studioReviewMediaFor(world.db, ADDRESS, "package", manifest.revision.revision);
    const gates = (await world.db.listActions(hostedAccountKey(ADDRESS.accountId), ADDRESS.productionId)).filter(isPackageGate);
    expect(media).not.toBeNull();
    expect(gates).toHaveLength(1);
    const owner = person(ADDRESS.accountId);
    const view = await readStudioStageCallView(runtime, ADDRESS, owner, "continuity", {
      reads: { release: world.release, agentGrants: [] }, hasPasskey: false, timeZone: "UTC",
    });
    await pinStageNote(runtime, ADDRESS, {
      person: owner, clientViewDigest: view.viewDigest, view, body: "Another Continuity note after the gate.", expectedEpoch: null,
    });
    now += 16 * 60_000;
    expect(await advanceStudioDeliveryWork(runtime, ADDRESS, { kind: "state", cause: "recover" })).toEqual([id]);
    const resumed = await runStudioDeliveryWork({ ...runtime, measure: measuring("pass") }, ADDRESS, id!, { runner: "resumed" });
    expect(resumed.state).toBe("finished");
    expect(resumed.outputs?.kind === "package" && resumed.outputs.gate).toEqual({ actionId: gates[0]!.id, result: "pass" });
    expect(handoff).not.toBeNull();
    expect(resumed.outputs?.kind === "package" && resumed.outputs.handoff).toEqual(handoff!);
    expect((await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "delivery-manifest" }))?.revision).toEqual(manifest.revision);
    expect((await studioReviewMediaFor(world.db, ADDRESS, "package", manifest.revision.revision))?.record.id).toBe(media?.record.id);
    expect(await world.db.get<Action>(hostedActionPath(ADDRESS.accountId, gates[0]!.id))).toMatchObject({ id: gates[0]!.id, status: "succeeded" });
    expect(await advanceStudioDeliveryWork(runtime, ADDRESS, { kind: "state", cause: "already-finished" })).toEqual([]);
  });
}, 300_000);

test("masters and package write no budget, reservation, operation or accounting document and enqueue no paid action", async () => {
  await scoped(async () => {
    const writes: { path: string; value: unknown }[] = [];
    const { rt } = await packageWorld(89, (world) => {
      const transaction = world.db.transaction.bind(world.db);
      world.db.transaction = <T>(body: (tx: StateTransaction) => Promise<T>) => {
        const pending: typeof writes = [];
        return transaction((tx) => body({
          ...tx,
          create: (path, value) => { pending.push({ path, value }); tx.create(path, value); },
          set: (path, value) => { pending.push({ path, value }); tx.set(path, value); },
          delete: (path) => { pending.push({ path, value: null }); tx.delete(path); },
        })).then((value) => { writes.push(...pending); return value; });
      };
    });
    const packed = await packageRun(rt);
    expect(packed.state).toBe("finished");
    expect(writes.some(({ path }) => path.includes("/artifacts/"))).toBe(true);
    expect(writes.filter(({ path }) => /\/[^/]*(?:budget|reservation|operation|accounting)[^/]*(?:\/|$)/i.test(path))).toEqual([]);
    const actions = writes.filter(({ path }) => path.includes("/actions/"));
    expect(actions.length).toBeGreaterThan(0);
    expect(actions.filter(({ value }) => value !== null && typeof value === "object" && "paid" in value && value.paid === true)).toEqual([]);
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
    await writeStudioArtifact(world.db, { lineage: { from: "no_recording_content" },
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
          await writeStudioArtifact(world.db, { lineage: { from: "no_recording_content" },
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
