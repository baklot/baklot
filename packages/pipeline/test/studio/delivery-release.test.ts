import { beforeAll, afterAll, describe } from "bun:test";
import { startStudioLocalStack, type StudioLocalStack } from "../../../../apps/studio/server/local-stack.ts";
import { studioRuntimeOf } from "../../../../apps/studio/server/app.ts";
import { seedDeliveryCut, acceptDeliveryFixtureStage, writeDeliveryFixturePrograms, writeDeliveryFixtureSpecifications, reviseDeliveryMasterSpec } from "../../../../apps/studio/proof/fixtures/delivery-production.ts";
import { writeIdentity } from "../../../../apps/studio/server/identity.ts";
import type { StudioGateRelease } from "../../../core/src/studio/gate-release.ts";
import type { PreparedStudioDecision } from "../../src/hosted/studio/review.ts";
import { advanceFinalLock } from "../../src/hosted/studio/editorial/finishing-advance.ts";
import { advanceStudioDeliveryWork, readLatestStudioDeliveryWork } from "../../src/hosted/studio/delivery/work.ts";
import { studioPrepareStageDecision, studioRecordStageDecision, studioStageView, studioPinStageNote } from "../../src/hosted/studio/front-door.ts";
import { loadStudioLayers } from "../../src/hosted/studio/effective.ts";
import { readStudioLayerArtifact, sharedLayerTypes, studioLayerArtifactIndexPath, studioLayerArtifactPointerPath, writeStudioLayerArtifacts } from "../../src/hosted/studio/scope-store.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { studioSharedFreezePath } from "../../src/hosted/studio/shared-freeze-path.ts";
import { readCurrentStudioSharedFreeze } from "../../src/hosted/studio/shared-freeze.ts";
import { studioStageNotesHeadPath } from "../../src/hosted/studio/stage-calls.ts";
import { readStudioRelease } from "../../src/hosted/studio/delivery/release.ts";
import { ensureStudioSpeakerVoiceUse } from "../../src/hosted/studio/production-rights.ts";
import { recordStudioRights, studioRightsHistoryPath, studioRightsPath } from "../../src/hosted/studio/rights-ledger.ts";
import { CUT_UNIT } from "../../src/hosted/studio/contract.ts";
import { ACCOUNT, person, runGate } from "./fixtures/produce-flow.ts";
import { passkeyResponse } from "./fixtures/greenlight-passkey.ts";
import { loadStudioReviewState } from "../../src/hosted/studio/review.ts";
import type { Json, StateDatabase } from "../../src/hosted/production-state.ts";
import type { StudioRuntime } from "../../src/hosted/studio/contract.ts";
import type { RightsRecord } from "../../../core/src/studio/rights.ts";
import { expect, test } from "bun:test";
import "../../src/hosted/studio/stages/index.ts";
import { buildStudioBindingState } from "../../src/hosted/studio/binding-state.ts";
import { DELIVER_UNIT, studioDigest, studioReviewConsumedPath, studioReviewChallengePath } from "../../src/hosted/studio/contract.ts";
import { studioDecisionBinding, studioGateBinding } from "../../src/hosted/studio/graph.ts";
import { HUMAN_CURRENCY_KEYS } from "../../src/hosted/studio/human-currency.ts";
import { releaseDecision, studioReleaseReadiness } from "../../src/hosted/studio/delivery/release.ts";
import { ensureStudioTitle } from "../../src/hosted/studio/commission.ts";
import { studioRuntime } from "./fixtures/l-prod-world.ts";
import { ADDRESS, seedWorld } from "./fixtures/produce-flow.ts";
import { f1Policy } from "./fixtures/synthetic-production.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { testPasskeyVerifier } from "./fixtures/greenlight-passkey.ts";
import { loadStudioRun, readStudioHead } from "../../src/hosted/studio/controller-core.ts";
import { publishJsonValue } from "../../src/hosted/state-values.ts";
import { studioHeadPath, studioProductionScope } from "../../src/hosted/studio/contract.ts";

test("release module can be imported before the stage registry", () => {
 const module = new URL("../../src/hosted/studio/delivery/release.ts", import.meta.url).pathname;
 const result = Bun.spawnSync([process.execPath, "-e", `await import(${JSON.stringify(module)})`], { stdout: "pipe", stderr: "pipe" });
 expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toEqual({ exitCode: 0, stderr: "" });
});

test("a consumed release challenge is refused before readiness is rechecked", async () => {
 const { db, release } = await seedWorld();
 const challengeId = "consumed-release";
 await db.transaction(async (tx) => {
  tx.set(studioReviewChallengePath(ADDRESS.accountId, ADDRESS.productionId, challengeId), { challenge: { decision: "approve" } });
  tx.set(studioReviewConsumedPath(ADDRESS.accountId, ADDRESS.productionId, challengeId), { consumed: true });
 });
 const rt = studioRuntime(db, release);
 await expect(releaseDecision.record(rt, ADDRESS, {
  person: { kind: "person", accountId: ADDRESS.accountId }, challengeId, response: {},
 }, { verifier: testPasskeyVerifier })).rejects.toMatchObject({ code: "challenge_consumed", message: "the challenge was already consumed" });
}, 120_000);

test("package decision and package gate have distinct human currency", () => {
 const artifacts = [
  { artifactId: "delivery-manifest", type: "delivery-manifest" as const, revision: 1, digest: studioDigest("manifest"), content: null, inputDigest: null },
  { artifactId: "master/16x9", type: "master" as const, revision: 1, digest: studioDigest("master"), content: null, inputDigest: null },
  { artifactId: "master-spec/16x9", type: "master-spec" as const, revision: 1, digest: studioDigest("spec"), content: null, inputDigest: null },
  { artifactId: "edit-decision", type: "edit-decision" as const, revision: 1, digest: studioDigest("edit"), content: null, inputDigest: null },
 ];
 const base = buildStudioBindingState({ productionId: "f1", artifacts, policy: f1Policy(), release: STUDIO_GATE_RELEASE });
 const state = { ...base, qualified: new Map([["locked" as const, new Map([["cut", { artifactId: "edit-decision", digest: studioDigest("edit") }]])]]) };
 const gate = studioGateBinding(state, DELIVER_UNIT, "package", "human");
 const decision = studioDecisionBinding(state, "package", { kind: "production" });
 expect(gate.ok).toBe(true);
 expect(decision.ok).toBe(true);
 if (!gate.ok || !decision.ok) throw new Error(JSON.stringify({ gate, decision }));
 expect(HUMAN_CURRENCY_KEYS.filter((key) => gate.binding[key] !== decision.binding[key])).toContain("artifactDigest");
 expect(HUMAN_CURRENCY_KEYS.filter((key) => gate.binding[key] !== decision.binding[key])).toContain("inputDigest");
});

test("release waits for the unmet prerequisites", async () => {
 const { db, release } = await seedWorld();
 await ensureStudioTitle(db, ADDRESS, "Release fixture");
 const readiness = await studioReleaseReadiness(studioRuntime(db, release), ADDRESS, { kind: "person", accountId: ADDRESS.accountId }, { release, agentGrants: [] });
 expect(readiness.ready).toBe(false);
 expect(readiness.why).toBe("Release waits for picture lock, the mix, the final checks, the handoff and the master format.");
}, 120_000);

for (const missing of ["placement", "package check"] as const) {
 test(`release refuses a missing ${missing}`, async () => {
  const base = new URL("../../src/hosted/studio/", import.meta.url).href;
  // Isolate Bun's module mocks; release must load after its dependencies are replaced.
  const script = `
   import { mock } from "bun:test";
   const base = ${JSON.stringify(base)};
   const frame = await import(base + "stage-view.ts");
   const projects = await import(base + "projects.ts");
   const rights = await import(base + "production-rights.ts");
   const controller = await import(base + "controller.ts");
   const registry = await import(base + "stage-registry.ts");
   await import(base + "stages/index.ts");
   const ids = Object.keys(registry.loadStudioStageRegistry().byId);
   mock.module(base + "stage-view.ts", () => ({ ...frame, readStudioProductionFrame: async () => ({
    phases: [{ stages: ids.map((id) => ({ id, stamp: "passed" })) }]
   }) }));
   mock.module(base + "production-rights.ts", () => ({ ...rights, readStudioRightsHold: async () => null }));
   let placed = true;
   mock.module(base + "projects.ts", () => ({ ...projects, readStudioPlacement: async () => placed ? {} : null }));
   const binding = { test: "current" };
   let passed = true;
   mock.module(base + "controller.ts", () => ({ ...controller, readStudioProductionView: async () => ({
    evaluation: { units: [{ unit: { id: "deliver" }, instrumentBindings: {}, bindings: { package: binding }, authorityBindings: {} }] },
    run: { evidence: passed ? [{ unitId: "deliver", gate: "package", authority: "instrument", binding, result: "pass" }] : [] }
   }) }));
   const { DELIVER_UNIT } = await import(base + "contract.ts");
   if (DELIVER_UNIT.id !== "deliver") throw new Error("fixture delivery unit mismatch");
   const { studioReleaseReadiness } = await import(base + "delivery/release.ts");
   const read = () => studioReleaseReadiness({ db: {} }, {}, {}, { release: {}, agentGrants: [] });
   const baseline = await read();
   if (!baseline.ready) throw new Error("ready baseline: " + JSON.stringify(baseline));
   ${missing === "placement" ? "placed = false;" : "passed = false;"}
   const result = await read();
   if (result.ready || !result.why?.includes(${JSON.stringify(missing === "placement" ? "being moved into its project" : "package check")})) {
    throw new Error("missing ${missing} accepted: " + JSON.stringify(result));
   }
  `;
  const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
  const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
 }, 120_000);
}

describe("release authority against a ready production", () => {
 let local: StudioLocalStack;
 let baseline: Map<string, unknown>;
 let runtime: StudioRuntime;
 let release: StudioGateRelease;
 const owner = person(ACCOUNT);
 const layer = { kind: "production" as const, productionId: ADDRESS.productionId };
 const grant: RightsRecord = { schemaVersion: 1, useId: "delivery-voice-grant", kind: "voice", subject: "narrator", scope: "cue", scopeId: "l1",
  evidenceDigest: `sha256:${"a".repeat(64)}`, terms: { commercialUse: "allowed" }, recordedBy: owner, recordedAt: "2026-11-16T00:00:00.000Z",
  status: "active", withdrawnAt: null, withdrawnBy: null, cites: null };
 const options = () => ({ reads: { release, agentGrants: [] }, hasPasskey: true, timeZone: "UTC" });
 const documents = (db: MemoryStateDatabase) => (db as unknown as { documents: Map<string, unknown> }).documents;
 const fresh = () => {
  const db = new MemoryStateDatabase();
  (db as unknown as { documents: Map<string, unknown> }).documents = structuredClone(baseline);
  const { delivery: _delivery, editorial: _editorial, ...base } = runtime;
  return { db, rt: { ...base, db } };
 };
 const view = (rt: StudioRuntime, hasPasskey = true) => studioStageView(rt, ADDRESS, owner, "release", { ...options(), hasPasskey });
 const prepare = async (rt: StudioRuntime, call: "accept" | "send_back" = "accept") =>
  studioPrepareStageDecision(rt, ADDRESS, { person: owner, stageId: "release", call, viewDigest: (await view(rt)).viewDigest }, options());
 const record = (rt: StudioRuntime, prepared: PreparedStudioDecision, response = passkeyResponse(prepared)) =>
  studioRecordStageDecision(rt, ADDRESS, { person: owner, stageId: "release", challengeId: prepared.challengeId, response }, { verifier: testPasskeyVerifier });
 const decisions = async (db: StateDatabase) => (await loadStudioReviewState(db, ADDRESS)).versions.flatMap((v) => v.decisions).filter((d) => d.stage === "package");
 const waitWork = async (kind: "masters" | "package") => {
  for (let i = 0; i < 900; i++) {
   const work = await readLatestStudioDeliveryWork(local.deps.db, ADDRESS, kind);
   if (work?.state === "finished") return work;
   if (work?.state === "failed") throw new Error(`${kind} failed: ${JSON.stringify(work)}`);
   await Bun.sleep(200);
  }
  throw new Error(`${kind} did not finish`);
 };
 beforeAll(async () => {
  const world = await seedDeliveryCut();
  await world.db.transaction(async (tx) => writeIdentity(tx, "delivery-owner@baklot.test", ACCOUNT, Date.now()));
  release = world.release;
  local = await startStudioLocalStack({ db: world.db, release });
  runtime = { ...studioRuntimeOf(local.deps), release };
  for (const id of ["picture", "mix", "titles-captions"] as const) await acceptDeliveryFixtureStage(world, id);
  await writeDeliveryFixturePrograms(world, local);
  await writeDeliveryFixtureSpecifications(world);
  await runGate(world.db, release, CUT_UNIT, "assembly", "instrument");
  await runGate(world.db, release, CUT_UNIT, "assembly", "agent");
  await acceptDeliveryFixtureStage(world, "master-spec");
  await advanceStudioDeliveryWork(runtime, ADDRESS, { kind: "state", cause: "release-test-masters" });
  await waitWork("masters");
  await advanceFinalLock(runtime, ADDRESS);
  await acceptDeliveryFixtureStage(world, "qc");
  await advanceStudioDeliveryWork(runtime, ADDRESS, { kind: "state", cause: "release-test-package" });
  const packed = await waitWork("package");
  expect(packed.outputs?.kind === "package" && packed.outputs.gate?.result).toBe("pass");
  await acceptDeliveryFixtureStage(world, "package");
  await recordStudioRights(world.db, ACCOUNT, layer, grant);
  expect(await ensureStudioSpeakerVoiceUse(world.db, ADDRESS, { speakerId: "narrator", commercial: false, lineId: "l1" }, new Date().toISOString())).toBeNull();
  const readiness = await studioReleaseReadiness(runtime, ADDRESS, owner, options().reads);
  if (!readiness.ready) throw new Error(`fixture not ready: ${JSON.stringify(readiness)}`);
  baseline = structuredClone(documents(world.db));
 }, 240_000);
 afterAll(async () => {
  if (local) { await local.close(); await local.deps.media?.store.dispose?.(); }
 });

 test("approve records one decision and one freeze; another prepare is refused", async () => {
  const { db, rt } = fresh();
  const prepared = await prepare(rt);
  const result = await record(rt, prepared);
  expect(result.decisionIds).toHaveLength(1);
  expect((await decisions(db)).map((d) => d.decision)).toEqual(["approve"]);
  const freeze = await db.get<{ decisionId: string }>(studioSharedFreezePath(ADDRESS));
  expect(freeze?.decisionId).toBe(result.decisionIds[0]);
  expect(await readStudioRelease(db, ADDRESS, release)).not.toBeNull();
  expect((await view(rt)).status.word).toBe("Accepted");
  await expect(prepare(rt)).rejects.toMatchObject({ code: "not_ready", message: "This version is already released." });
 }, 240_000);

 test("master format change immediately voids release and shared freeze", async () => {
  const { db, rt } = fresh();
  await record(rt, await prepare(rt));
  expect(await readStudioRelease(db, ADDRESS, release)).not.toBeNull();
  expect(await readCurrentStudioSharedFreeze(db, ADDRESS)).not.toBeNull();
  await reviseDeliveryMasterSpec({ db, release } as Parameters<typeof reviseDeliveryMasterSpec>[0], "16x9", (content) => ({
   ...(content as Record<string, Json>), captionFormat: "none",
  }));
  expect(await readStudioRelease(db, ADDRESS, release)).toBeNull();
  expect(await readCurrentStudioSharedFreeze(db, ADDRESS)).toBeNull();
  expect((await view(rt)).status.word).toBe("Out of date");
  const destinations = await studioStageView(rt, ADDRESS, owner, "destinations", options());
  expect(destinations.delivery?.release.current).toBe(false);
 }, 240_000);

 test("master format not accepted refuses preparation on a ready store", async () => {
  const { db, rt } = fresh();
  await reviseDeliveryMasterSpec({ db, release } as Parameters<typeof reviseDeliveryMasterSpec>[0], "16x9", (content) => ({
   ...(content as Record<string, Json>), captionFormat: "none",
  }));
  const readiness = await studioReleaseReadiness(rt, ADDRESS, owner, options().reads);
  expect(readiness.ready).toBe(false);
  expect(readiness.why).toContain("the master format");
  await expect(prepare(rt)).rejects.toMatchObject({ code: "not_ready", message: readiness.why });
  expect(await decisions(db)).toEqual([]);
  expect(await db.get(studioSharedFreezePath(ADDRESS))).toBeNull();
 }, 240_000);

 test("a failed package inspection refuses preparation on a ready store", async () => {
  const { db, rt } = fresh();
  const head = await readStudioHead(db, ADDRESS);
  if (head === null) throw new Error("fixture has no run");
  const run = await loadStudioRun(db, ADDRESS, head);
  const evidence = run.evidence.map((item) => item.unitId === DELIVER_UNIT.id && item.gate === "package" && item.authority === "instrument"
   ? { ...item, result: "fail" as const } : item);
  if (!evidence.some((item) => item.unitId === DELIVER_UNIT.id && item.gate === "package" && item.result === "fail")) throw new Error("fixture has no package inspection");
  const runRef = await publishJsonValue(db, studioProductionScope(ACCOUNT, ADDRESS.productionId), "studio-run", { ...run, evidence } as unknown as Json);
  await db.transaction(async (tx) => tx.set(studioHeadPath(ACCOUNT, ADDRESS.productionId), { ...head, runRef }));
  const readiness = await studioReleaseReadiness(rt, ADDRESS, owner, options().reads);
  expect(readiness.ready).toBe(false);
  await expect(prepare(rt)).rejects.toMatchObject({ code: "not_ready", message: readiness.why });
  expect(await decisions(db)).toEqual([]);
  expect(await db.get(studioSharedFreezePath(ADDRESS))).toBeNull();
 }, 240_000);

 test("a prerequisite note changing after readiness refuses the release transaction", async () => {
  const { db, rt } = fresh();
  const prepared = await prepare(rt);
  let injected = false;
  const wrapped: StateDatabase = {
   listActions: db.listActions.bind(db), transaction: db.transaction.bind(db),
   async get<T>(path: string): Promise<T | null> {
    if (!injected && path === studioReviewChallengePath(ACCOUNT, ADDRESS.productionId, prepared.challengeId)
     && new Error().stack?.includes("recordStudioRoundCall")) {
     injected = true;
     const qc = await studioStageView(rt, ADDRESS, owner, "qc", options());
     await studioPinStageNote(rt, ADDRESS, { person: owner, stageId: "qc", viewDigest: qc.viewDigest, body: "Recheck the finish.", expectedEpoch: null }, options());
    }
    return db.get<T>(path);
   },
  };
  await expect(record({ ...rt, db: wrapped }, prepared)).rejects.toMatchObject({ code: "view_changed" });
  expect(injected).toBe(true);
  expect(await db.get(studioStageNotesHeadPath(ADDRESS, "qc"))).not.toBeNull();
  expect(await decisions(db)).toEqual([]);
  expect(await db.get(studioReviewConsumedPath(ACCOUNT, ADDRESS.productionId, prepared.challengeId))).toBeNull();
  expect(await db.get(studioSharedFreezePath(ADDRESS))).toBeNull();
 }, 240_000);

 test("a freeze pointer conflict in the decision transaction maps to view_changed", async () => {
  const { db, rt } = fresh();
  const project = (await loadStudioLayers(db, ADDRESS)).chain.find((item) => sharedLayerTypes(item.kind).includes("cast"));
  if (!project) throw new Error("fixture has no project layer for cast");
  const layer = { kind: "project" as const, projectId: project.projectId };
  await writeStudioLayerArtifacts(db, ACCOUNT, [{ layer, artifactId: "cast", type: "cast", baseRevision: null,
   content: { schemaVersion: 1, members: [{ role: "character", id: "freeze-pointer", name: "Shared", visualIdentity: "A person." }] }, author: owner, origin: "human_edit", summary: "Shared cast" }]);
  const prepared = await prepare(rt);
  let injected = false;
  const wrapped: StateDatabase = {
   get: db.get.bind(db), listActions: db.listActions.bind(db),
   transaction: (body) => db.transaction((tx) => body({
    ...tx,
    async get<T>(path: string): Promise<T | null> {
     if (!injected && path === studioLayerArtifactPointerPath(ACCOUNT, layer, "cast")
      && new Error().stack?.includes("writeStudioSharedFreeze")) {
      injected = true;
      return null;
     }
     return tx.get<T>(path);
    },
   })),
  };
  await expect(record({ ...rt, db: wrapped }, prepared)).rejects.toMatchObject({ code: "view_changed", message: "the shared assets moved before the release was recorded" });
  expect(injected).toBe(true);
  expect(await decisions(db)).toEqual([]);
  expect(await db.get(studioReviewConsumedPath(ACCOUNT, ADDRESS.productionId, prepared.challengeId))).toBeNull();
  expect(await db.get(studioSharedFreezePath(ADDRESS))).toBeNull();
 }, 240_000);

 test("withdrawal after readiness but before decision transaction rolls back all authority", async () => {
  const { db, rt } = fresh();
  const prepared = await prepare(rt);
  let verified = false, injected = false;
  const verifier = { async verify(input: Parameters<typeof testPasskeyVerifier.verify>[0]) {
   const result = await testPasskeyVerifier.verify(input); verified = true; return result;
  } };
  const wrapped: StateDatabase = {
   get: db.get.bind(db), listActions: db.listActions.bind(db),
   async transaction(body) {
    if (verified && !injected) {
     injected = true;
     await db.transaction(async (tx) => {
      tx.set(studioRightsHistoryPath(ACCOUNT, layer, grant.useId, 1), grant);
      tx.set(studioRightsPath(ACCOUNT, layer, grant.useId), { ...grant, status: "withdrawn", withdrawnAt: new Date().toISOString(), withdrawnBy: owner });
     });
    }
    return db.transaction(body);
   },
  };
  await expect(studioRecordStageDecision({ ...rt, db: wrapped }, ADDRESS, { person: owner, stageId: "release", challengeId: prepared.challengeId, response: passkeyResponse(prepared) }, { verifier })).rejects.toMatchObject({ code: "not_ready", message: expect.stringContaining("withdrawn") });
  expect(injected).toBe(true);
  expect(await decisions(db)).toEqual([]);
  expect(await db.get(studioReviewConsumedPath(ACCOUNT, ADDRESS.productionId, prepared.challengeId))).toBeNull();
  expect(await db.get(studioSharedFreezePath(ADDRESS))).toBeNull();
 }, 240_000);

 test("invalid passkey assertion writes no decision, consumption, or freeze", async () => {
  const { db, rt } = fresh();
  const prepared = await prepare(rt);
  await expect(record(rt, prepared, passkeyResponse(prepared, { credentialId: "unregistered" }))).rejects.toMatchObject({ code: "invalid_assertion" });
  expect(await decisions(db)).toEqual([]);
  expect(await db.get(studioReviewConsumedPath(ACCOUNT, ADDRESS.productionId, prepared.challengeId))).toBeNull();
  expect(await db.get(studioSharedFreezePath(ADDRESS))).toBeNull();
 }, 240_000);

 test("send back with an open note records rejection without freezing", async () => {
  const { db, rt } = fresh();
  const shown = await view(rt);
  await studioPinStageNote(rt, ADDRESS, { person: owner, stageId: "release", viewDigest: shown.viewDigest, body: "Change the handoff.", expectedEpoch: null }, options());
  const prepared = await prepare(rt, "send_back");
  await record(rt, prepared);
  expect((await decisions(db)).map((d) => d.decision)).toEqual(["reject"]);
  expect(await db.get(studioSharedFreezePath(ADDRESS))).toBeNull();
  expect((await view(rt)).status.word).toBe("Sent back");
 }, 240_000);
 test("a shared revision moving during record is refused as view_changed", async () => {
  const { db, rt } = fresh();
  const project = (await loadStudioLayers(db, ADDRESS)).chain.find((item) => sharedLayerTypes(item.kind).includes("cast"));
  if (!project) throw new Error("fixture has no project layer for cast");
  const layer = { kind: "project" as const, projectId: project.projectId };
  const prepared = await prepare(rt);
  let verified = false, injected = false;
  const verifier = { async verify(input: Parameters<typeof testPasskeyVerifier.verify>[0]) {
   const result = await testPasskeyVerifier.verify(input); verified = true; return result;
  } };
  const wrapped: StateDatabase = {
   get: db.get.bind(db), listActions: db.listActions.bind(db),
   async transaction(body) {
    if (verified && !injected) {
     injected = true;
     await writeStudioLayerArtifacts(db, ACCOUNT, [{ layer, artifactId: "cast", type: "cast", baseRevision: null,
      content: { schemaVersion: 1, members: [{ role: "character", id: "fixture-shared", name: "Shared fixture", visualIdentity: "A person." }] }, author: owner, origin: "human_edit", summary: "Shared cast" }]);
     await writeStudioLayerArtifacts(db, ACCOUNT, [{ layer, artifactId: "cast", type: "cast", baseRevision: 1,
      content: { schemaVersion: 1, members: [{ role: "character", id: "fixture-shared", name: "Shared fixture revised", visualIdentity: "A person." }] }, author: owner, origin: "human_edit", summary: "Revise shared artifact" }]);
    }
    return db.transaction(body);
   },
  };
  await expect(studioRecordStageDecision({ ...rt, db: wrapped }, ADDRESS, { person: owner, stageId: "release", challengeId: prepared.challengeId, response: passkeyResponse(prepared) }, { verifier })).rejects.toMatchObject({ code: "view_changed" });
  expect(injected).toBe(true);
  expect((await readStudioLayerArtifact(db, ACCOUNT, layer, "cast"))?.pointer.revision).toBe(2);
  expect(await decisions(db)).toEqual([]);
  expect(await db.get(studioReviewConsumedPath(ACCOUNT, ADDRESS.productionId, prepared.challengeId))).toBeNull();
  expect(await db.get(studioSharedFreezePath(ADDRESS))).toBeNull();
 }, 240_000);
 test("shared change during freeze preparation maps its StateConflict to view_changed", async () => {
  const { db, rt } = fresh();
  const project = (await loadStudioLayers(db, ADDRESS)).chain.find((item) => sharedLayerTypes(item.kind).includes("cast"));
  if (!project) throw new Error("fixture has no project layer for cast");
  const layer = { kind: "project" as const, projectId: project.projectId };
  const prepared = await prepare(rt);
  let injected = false;
  const wrapped: StateDatabase = {
   listActions: db.listActions.bind(db), transaction: db.transaction.bind(db),
   async get<T>(path: string): Promise<T | null> {
    // The freeze has loaded its source layers and is now fencing their indexes.
    const caller = new Error().stack?.split("\n")[2] ?? "";
    if (path === studioLayerArtifactIndexPath(ACCOUNT, layer, "cast") && caller.includes("prepareStudioSharedFreeze") && !injected) {
     injected = true;
     await writeStudioLayerArtifacts(db, ACCOUNT, [{ layer, artifactId: "cast", type: "cast", baseRevision: null,
      content: { schemaVersion: 1, members: [{ role: "character", id: "freeze-race", name: "First", visualIdentity: "A person." }] }, author: owner, origin: "human_edit", summary: "Shared cast" }]);
     await writeStudioLayerArtifacts(db, ACCOUNT, [{ layer, artifactId: "cast", type: "cast", baseRevision: 1,
      content: { schemaVersion: 1, members: [{ role: "character", id: "freeze-race", name: "Second", visualIdentity: "A person." }] }, author: owner, origin: "human_edit", summary: "Revised shared cast" }]);
    }
    return db.get<T>(path);
   },
  };
  await expect(studioRecordStageDecision({ ...rt, db: wrapped }, ADDRESS, { person: owner, stageId: "release", challengeId: prepared.challengeId, response: passkeyResponse(prepared) }, { verifier: testPasskeyVerifier }))
   .rejects.toMatchObject({ code: "view_changed", message: "the shared assets moved before the release was recorded" });
  expect(injected).toBe(true);
  expect((await readStudioLayerArtifact(db, ACCOUNT, layer, "cast"))?.pointer.revision).toBe(2);
  expect(await decisions(db)).toEqual([]);
  expect(await db.get(studioReviewConsumedPath(ACCOUNT, ADDRESS.productionId, prepared.challengeId))).toBeNull();
  expect(await db.get(studioSharedFreezePath(ADDRESS))).toBeNull();
 }, 240_000);
 test("a person without a passkey sees the real disabled call", async () => {
  const { db, rt } = fresh();
  const shown = await view(rt, false);
  expect(shown.call).toMatchObject({ kind: "decide", accept: { enabled: false, why: "Add a passkey", hasPasskey: false }, sendBack: { enabled: false } });
  const noKeyOptions = { ...options(), hasPasskey: false };
  const prepared = await studioPrepareStageDecision(rt, ADDRESS, { person: owner, stageId: "release", call: "accept", viewDigest: shown.viewDigest }, noKeyOptions);
  await expect(record(rt, prepared, passkeyResponse(prepared, { credentialId: "unregistered" }))).rejects.toMatchObject({ code: "invalid_assertion" });
  expect(await db.get(studioReviewConsumedPath(ACCOUNT, ADDRESS.productionId, prepared.challengeId))).toBeNull();
  expect(await decisions(db)).toEqual([]);
  expect(await db.get(studioSharedFreezePath(ADDRESS))).toBeNull();
 }, 240_000);

 test("a stranger cannot prepare a release", async () => {
  const { db, rt } = fresh();
  const shown = await view(rt);
  await expect(studioPrepareStageDecision(rt, ADDRESS, { person: person("stranger"), stageId: "release", call: "accept", viewDigest: shown.viewDigest }, options())).rejects.toMatchObject({ code: "not_found" });
  expect(await decisions(db)).toEqual([]);
  expect(await db.get(studioSharedFreezePath(ADDRESS))).toBeNull();
 }, 240_000);
});
