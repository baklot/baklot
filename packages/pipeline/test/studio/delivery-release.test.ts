import { beforeAll, afterAll, describe } from "bun:test";
import { startStudioLocalStack, type StudioLocalStack } from "../../../../apps/studio/server/local-stack.ts";
import { testBundleDirectory } from "../../../../apps/studio/test/bundle.ts";
import { studioRuntimeOf } from "../../../../apps/studio/server/app.ts";
import { seedDeliveryCut, acceptDeliveryFixtureStage, writeDeliveryFixturePrograms, writeDeliveryFixtureSpecifications, reviseDeliveryMasterSpec } from "../../../../apps/studio/proof/fixtures/delivery-production.ts";
import { writeIdentity } from "../../../../apps/studio/server/identity.ts";
import type { StudioGateRelease } from "../../../core/src/studio/gate-release.ts";
import type { PreparedStudioDecision } from "../../src/hosted/studio/review.ts";
import { advanceFinalLock } from "../../src/hosted/studio/editorial/finishing-advance.ts";
import { advanceStudioDeliveryWork, readLatestStudioDeliveryWork } from "../../src/hosted/studio/delivery/work.ts";
import { studioPrepareStageDecision, studioRecordStageDecision, studioStageCall, studioStageView, studioPinStageNote } from "../../src/hosted/studio/front-door.ts";
import { pinStageNote } from "../../src/hosted/studio/stage-calls.ts";
import { readStudioProductionFrame, readStudioStageCallView, readStudioStageView } from "../../src/hosted/studio/stage-view.ts";
import { loadStudioLayers } from "../../src/hosted/studio/effective.ts";
import { readStudioLayerArtifact, sharedLayerTypes, studioLayerArtifactIndexPath, writeStudioLayerArtifacts } from "../../src/hosted/studio/scope-store.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { studioSharedFreezePath } from "../../src/hosted/studio/shared-freeze-path.ts";
import { currentStudioSharedFreezeFrom, readCurrentStudioSharedFreeze } from "../../src/hosted/studio/shared-freeze.ts";
import type { StudioSharedFreeze } from "../../../core/src/studio/shared-freeze.ts";
import { studioStageCallPath, studioStageCallsHeadPath, studioStageNotePath, studioStageNotesHeadPath } from "../../src/hosted/studio/stage-calls.ts";
import { readStudioRelease, readStudioReleaseState } from "../../src/hosted/studio/delivery/release.ts";
import { ensureStudioSpeakerVoiceUse } from "../../src/hosted/studio/production-rights.ts";
import { recordStudioRights, studioRightsHistoryPath, studioRightsPath } from "../../src/hosted/studio/rights-ledger.ts";
import { studioArtifactPointerPath, studioReviewHeadPath, studioReviewVersionPath, studioSubjectKey, type StudioArtifactIndex } from "../../src/hosted/studio/contract.ts";
import { stage as destinationsStage } from "../../src/hosted/studio/stages/destinations.ts";
import { CUT_UNIT, studioArtifactIndexPath } from "../../src/hosted/studio/contract.ts";
import { ACCOUNT, person, runGate, type Seeded } from "./fixtures/produce-flow.ts";
import { passkeyResponse } from "./fixtures/greenlight-passkey.ts";
import { loadStudioReviewState } from "../../src/hosted/studio/review.ts";
import { hostedActionPath, type Action, type Json, type StateDatabase } from "../../src/hosted/production-state.ts";
import type { StudioRuntime } from "../../src/hosted/studio/contract.ts";
import type { RightsRecord } from "../../../core/src/studio/rights.ts";
import { expect, test } from "bun:test";
import "../../src/hosted/studio/stages/index.ts";
import { buildStudioBindingState } from "../../src/hosted/studio/binding-state.ts";
import { DELIVER_UNIT, studioDigest, studioReviewConsumedPath, studioReviewChallengePath } from "../../src/hosted/studio/contract.ts";
import { studioDecisionBinding, studioGateBinding } from "../../src/hosted/studio/graph.ts";
import { HUMAN_CURRENCY_KEYS } from "../../src/hosted/studio/human-currency.ts";
import { readStudioReleaseAdmission, releaseDecision, studioReleaseReadiness } from "../../src/hosted/studio/delivery/release.ts";
import { readStudioProductionRead } from "../../src/hosted/studio/production-read.ts";
import { ensureStudioTitle } from "../../src/hosted/studio/commission.ts";
import { studioRuntime } from "./fixtures/l-prod-world.ts";
import { ADDRESS, seedWorld } from "./fixtures/produce-flow.ts";
import { f1Policy } from "./fixtures/synthetic-production.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { testPasskeyVerifier } from "./fixtures/greenlight-passkey.ts";
import { loadStudioRun, readStudioHead } from "../../src/hosted/studio/controller-core.ts";
import { publishJsonValue } from "../../src/hosted/state-values.ts";
import { studioHeadPath, studioProductionScope } from "../../src/hosted/studio/contract.ts";
import { runStudioReviewMedia, studioReviewMediaFor, studioViewingDigests } from "../../src/hosted/studio/review-media.ts";
import { inviteToStudioProduction } from "../../src/hosted/studio/invitations.ts";
import { studioAccessOf } from "../../src/hosted/studio/access.ts";
import { readScopedStudioStageView } from "../../src/hosted/studio/scope.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { hostedArtifactPath, hostedArtifactProductionGrantPath } from "../../src/hosted/artifact-grants.ts";
import { hostedProductionPath } from "../../src/hosted/production-state.ts";
import { studioReviewDecisionPath, studioReviewVersionStatePath } from "../../src/hosted/studio/contract.ts";
import { studioCheckRunHeadPath } from "../../src/hosted/studio/control-sets.ts";
import { hostedActionId } from "../../src/hosted/controller.ts";
import { STUDIO_STAGE_NOTE_HEAD_FORMAT } from "../../src/hosted/studio/kind.ts";
import type { StageCall } from "../../../core/src/studio/stage-call.ts";
import { STUDIO_STAGE_CALL_HEAD_FORMAT } from "../../src/hosted/studio/kind.ts";
import { openStudioPackageReview } from "../../src/hosted/studio/controller.ts";
import { openStudioRound } from "../../src/hosted/studio/rounds.ts";
import { RELEASE_ROUND } from "../../src/hosted/studio/delivery/release.ts";
import { studioCheckCallHeadPath, studioCheckCallPath, studioCheckRunPath } from "../../src/hosted/studio/control-sets.ts";
import { studioReviewNoticeSender } from "../../../../apps/studio/server/media-runtime.ts";
import { withReviewNoticeSender } from "../../src/hosted/studio/review-notices.ts";
import { studioReviewNoticePendingPath } from "../../src/hosted/studio/review-notice-record.ts";
import { opening } from "./fixtures/produce-flow.ts";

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
 const base = buildStudioBindingState({ productionId: "f1", artifacts, policy: f1Policy(), release: STUDIO_GATE_RELEASE() });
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

test("release refuses a missing placement", async () => {
 const base = new URL("../../src/hosted/studio/", import.meta.url).href;
 // Isolate Bun's module mocks; release must load after its dependencies are replaced.
 const script = `
   import { mock } from "bun:test";
   const base = ${JSON.stringify(base)};
   const frame = await import(base + "stage-view.ts");
   const projects = await import(base + "projects.ts");
   const rights = await import(base + "production-rights.ts");
   const registry = await import(base + "stage-registry.ts");
   const controller = await import(base + "controller.ts");
   const packageStanding = await import(base + "delivery/package-standing.ts");
   await import(base + "stages/index.ts");
   const ids = Object.keys(registry.loadStudioStageRegistry().byId);
   mock.module(base + "stage-view.ts", () => ({ ...frame, readStudioProductionFrame: async () => ({
    phases: [{ stages: ids.map((id) => ({ id, stamp: "passed" })) }]
   }) }));
   mock.module(base + "production-rights.ts", () => ({ ...rights, readStudioRightsHold: async () => null }));
   let placed = true, passing = true;
   mock.module(base + "projects.ts", () => ({ ...projects, readStudioPlacement: async () => placed ? {} : null }));
   mock.module(base + "controller.ts", () => ({ ...controller, readStudioProductionView: async () => ({}) }));
   mock.module(base + "delivery/package-standing.ts", () => ({ ...packageStanding, studioPackageCheckWithStanding: () => passing }));
   const { studioReleaseReadiness } = await import(base + "delivery/release.ts");
   const read = () => studioReleaseReadiness({ db: { get: async () => null } }, { accountId: "test", productionId: "test" }, {}, { release: {}, agentGrants: [] });
   const baseline = await read();
   if (!baseline.ready) throw new Error("ready baseline: " + JSON.stringify(baseline));
   placed = false;
   const result = await read();
   if (result.ready || !result.why?.includes("being moved into its project")) {
    throw new Error("missing placement accepted: " + JSON.stringify(result));
   }
   placed = true;
   passing = false;
   const unchecked = await read();
   if (unchecked.ready || unchecked.why !== "Release waits for the package check.") {
    throw new Error("missing package check accepted: " + JSON.stringify(unchecked));
   }
  `;
 const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
 const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
 expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
}, 120_000);

describe("release authority against a ready production", () => {
 let local: StudioLocalStack;
 let baseline: Map<string, unknown>;
 let runtime: StudioRuntime;
 let release: StudioGateRelease;
 let world: Seeded;
 const owner = person(ACCOUNT);
 const layer = { kind: "production" as const, productionId: ADDRESS.productionId };
 const grant: RightsRecord = {
  schemaVersion: 1, useId: "delivery-voice-grant", kind: "voice", subject: "narrator", scope: "cue", scopeId: "l1",
  evidenceDigest: `sha256:${"a".repeat(64)}`, terms: { commercialUse: "allowed" }, recordedBy: owner, recordedAt: "2026-11-16T00:00:00.000Z",
  status: "active", withdrawnAt: null, withdrawnBy: null, cites: null
 };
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
 const failPackageInspection = async (db: StateDatabase) => {
  const head = await readStudioHead(db, ADDRESS);
  if (head === null) throw new Error("fixture has no run");
  const run = await loadStudioRun(db, ADDRESS, head);
  const evidence = run.evidence.map((item) => item.unitId === DELIVER_UNIT.id && item.gate === "package" && item.authority === "instrument"
   ? { ...item, result: "fail" as const } : item);
  const failed = evidence.find((item) => item.unitId === DELIVER_UNIT.id && item.gate === "package" && item.authority === "instrument" && item.result === "fail");
  if (!failed) throw new Error("fixture has no package inspection");
  const actionPath = hostedActionPath(ACCOUNT, hostedActionId(ADDRESS.productionId, `gate/${failed.unitId}/${failed.gate}/${failed.authority}`, studioDigest(failed.binding)));
  const action = await db.get<Action>(actionPath);
  if (!action || !action.result || typeof action.result !== "object" || Array.isArray(action.result)) throw new Error("fixture package action is missing");
  const runRef = await publishJsonValue(db, studioProductionScope(ACCOUNT, ADDRESS.productionId), "studio-run", { ...run, evidence } as unknown as Json);
  await db.transaction(async (tx) => {
   tx.set(studioHeadPath(ACCOUNT, ADDRESS.productionId), { ...head, runRef });
   tx.set(actionPath, { ...action, result: { ...action.result as Record<string, Json>, result: "fail" } });
  });
 };
 const waitWork = async (kind: "masters" | "package", afterId?: string) => {
  for (let i = 0; i < 900; i++) {
   const work = await readLatestStudioDeliveryWork(local.deps.db, ADDRESS, kind);
   if (work?.workId !== afterId && work?.state === "finished") return work;
   if (work?.workId !== afterId && work?.state === "failed") throw new Error(`${kind} failed: ${JSON.stringify(work)}`);
   await Bun.sleep(200);
  }
  throw new Error(`${kind} did not finish`);
 };
 beforeAll(async () => {
  world = await seedDeliveryCut();
  await world.db.transaction(async (tx) => writeIdentity(tx, "delivery-owner@baklot.test", ACCOUNT, Date.now()));
  release = world.release;
  local = await startStudioLocalStack({ db: world.db, release, bundleDir: await testBundleDirectory() });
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
  if (packed.outputs?.kind !== "package" || !runtime.media) throw new Error("fixture package media is missing");
  const media = await studioReviewMediaFor(world.db, ADDRESS, "package", packed.outputs.manifest.revision);
  if (media === null) throw new Error("fixture package review copy was not requested");
  const copied = await runStudioReviewMedia({ db: world.db, media: runtime.media }, ADDRESS, media.record.id, { runner: "release-fixture" });
  if (copied.state !== "finished") {
   // The local stack starts a real external review worker, whose completion has no in-process promise here.
   for (let i = 0; i < 900; i++) {
    const current = await studioReviewMediaFor(world.db, ADDRESS, "package", packed.outputs.manifest.revision);
    if (current?.state.state === "finished") break;
    if (current?.state.state === "failed") throw new Error(`fixture package review copy failed: ${JSON.stringify(current.state)}`);
    if (i === 899) throw new Error("fixture package review copy did not finish");
    await Bun.sleep(200);
   }
  }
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

 test("release opener refuses a control rerun after readiness", async () => {
  const { db, rt } = fresh();
  expect((await studioReleaseReadiness(rt, ADDRESS, owner, options().reads)).ready).toBe(true);
  const inspection = release.instruments["package-inspection"]!;
  const armed = inspection.armed?.document;
  const manifest = inspection.controls.document;
  if (!armed || !manifest) throw new Error("fixture has no armed package inspection");
  const path = studioCheckRunHeadPath("package-inspection", "document", manifest, armed.judge);
  const before = (await loadStudioReviewState(db, ADDRESS)).versions.length;
  await db.transaction(async (tx) => {
   const head = await tx.get<Record<string, unknown>>(path);
   if (!head) throw new Error("missing inspection run head");
   tx.set(path, { ...head, runId: "replacement-control-run" });
  });
  await expect(openStudioPackageReview(db, ADDRESS, opening(release, owner))).rejects.toMatchObject({
   name: "StudioControllerRefused", message: "the release waits for the package check",
  });
  expect((await loadStudioReviewState(db, ADDRESS)).versions).toHaveLength(before);
 }, 240_000);

 test("release opener reads the confirmation inside the opening transaction", async () => {
  const inspection = release.instruments["package-inspection"]!;
  const armed = inspection.armed?.document;
  const manifest = inspection.controls.document;
  if (!armed || !manifest) throw new Error("fixture has no armed package inspection");
  const callPath = studioCheckCallPath("package-inspection", "document", armed.confirmation.callId);
  const callHeadPath = studioCheckCallHeadPath("package-inspection", "document", manifest, armed.judge);
  const runHeadPath = studioCheckRunHeadPath("package-inspection", "document", manifest, armed.judge);
  for (const rerun of [false, true]) {
   const { db, rt } = fresh();
   expect((await studioReleaseReadiness(rt, ADDRESS, owner, options().reads)).ready).toBe(true);
   const call = await db.get<{ runId: string }>(callPath);
   if (!call) throw new Error("missing inspection confirmation");
   const runPath = studioCheckRunPath("package-inspection", "document", call.runId);
   const before = (await loadStudioReviewState(db, ADDRESS)).versions.length;
   const reads = new Set<string>();
   let moved = false;
   const wrapped: StateDatabase = {
    get: db.get.bind(db), listActions: db.listActions.bind(db),
    async transaction(body) {
     const openingVersion = new Error().stack?.includes("openStudioReviewVersion") === true;
     if (openingVersion && rerun && !moved) {
      await db.transaction(async (tx) => {
       const head = await tx.get<Record<string, unknown>>(runHeadPath);
       if (!head) throw new Error("missing inspection run head");
       tx.set(runHeadPath, { ...head, runId: "replacement-control-run" });
      });
      moved = true;
     }
     return db.transaction((tx) => body({
      ...tx, async get<T>(path: string): Promise<T | null> {
       if (openingVersion) reads.add(path);
       return tx.get<T>(path);
      }
     }));
    },
   };
   const opened = openStudioPackageReview(wrapped, ADDRESS, opening(release, owner));
   if (rerun) {
    await expect(opened).rejects.toMatchObject({ name: "StudioControllerRefused" });
    expect(moved).toBe(true);
    expect((await loadStudioReviewState(db, ADDRESS)).versions).toHaveLength(before);
   } else {
    expect((await opened).stage).toBe("package");
    for (const path of [callPath, callHeadPath, runHeadPath, runPath]) expect(reads.has(path)).toBe(true);
   }
  }
 }, 240_000);

 test("preparing release sends nothing, while an ordinary opening notifies the reviewer", async () => {
  const { db, rt } = fresh();
  const accountId = "acct_release_notification";
  const email = "release-notification@baklot.test";
  await db.transaction(async (tx) => writeIdentity(tx, email, accountId, Date.now(), 1));
  await inviteToStudioProduction(rt, ADDRESS, { owner, email, role: "approver", mintAccount: async () => accountId });
  if (!rt.media) throw new Error("fixture has no review media");
  const writes: { path: string; value: unknown }[] = [];
  const watched: StateDatabase = {
   get: db.get.bind(db), listActions: db.listActions.bind(db),
   transaction: (body) => {
    const pending: typeof writes = [];
    return db.transaction((tx) => body({
     ...tx,
     create: (path, value) => { pending.push({ path, value }); tx.create(path, value); },
     set: (path, value) => { pending.push({ path, value }); tx.set(path, value); },
     delete: (path) => { pending.push({ path, value: null }); tx.delete(path); },
    })).then((result) => { writes.push(...pending); return result; });
   },
  };
  // The review-open mail is owed through a notice record the opener writes in its own transaction and sends through the media port's sender.
  const send = studioReviewNoticeSender({ ...local.deps, db });
  if (send === null) throw new Error("the local stack has no mail credentials");
  const observed: StudioRuntime = { ...rt, db: watched, media: withReviewNoticeSender({ ...rt.media }, send) };
  const mailBefore = local.resend.requests().length;
  const prepared = await prepare(observed);
  expect(prepared.challengeId).toBeString();
  expect(writes.filter(({ path }) => path.includes("/studioWork/reviewNotice"))).toEqual([]);
  expect(await db.get(studioReviewNoticePendingPath(ADDRESS))).toBeNull();
  expect(local.resend.requests()).toHaveLength(mailBefore);
  expect(writes.some(({ path }) => path.includes("/reviewVersions/"))).toBe(true);
  expect(writes.filter(({ path }) => /\/[^/]*(?:budget|reservation|operation|accounting)[^/]*(?:\/|$)/i.test(path))).toEqual([]);
  expect(writes.filter(({ path, value }) => path.includes("/actions/") && value !== null && typeof value === "object" && "paid" in value && value.paid === true)).toEqual([]);
  await openStudioRound(observed, ADDRESS, RELEASE_ROUND);
  expect(local.resend.requests()).toHaveLength(mailBefore + 1);
  expect(local.resend.messages().at(-1)?.to).toBe(email);
 }, 240_000);

 test("an owed shot escalation makes the package ineligible for release", async () => {
  const { db, rt } = fresh();
  const head = await readStudioHead(db, ADDRESS);
  if (head === null) throw new Error("fixture has no run");
  const run = await loadStudioRun(db, ADDRESS, head);
  const attempt = run.attempts?.find((item) => item.unitId === "shot/SH01" && item.kind === "take" && item.outcome === "result");
  const technical = run.evidence.find((item) => item.unitId === "shot/SH01" && item.gate === "technical" && item.authority === "instrument");
  if (!attempt || !technical) throw new Error("fixture has no take attempt or technical evidence");
  const evidence = run.evidence.map((item) => item === technical ? { ...item, result: "fail" as const } : item);
  const actionPath = hostedActionPath(ACCOUNT, hostedActionId(ADDRESS.productionId, `gate/${technical.unitId}/${technical.gate}/${technical.authority}`, studioDigest(technical.binding)));
  const action = await db.get<Action>(actionPath);
  if (!action || !action.result || typeof action.result !== "object" || Array.isArray(action.result)) throw new Error("fixture has no technical action");
  const attempts = [...(run.attempts ?? []), { ...attempt, n: attempt.n + 1, outcome: "failed" as const, artifactId: null, operationId: null }];
  const runRef = await publishJsonValue(db, studioProductionScope(ACCOUNT, ADDRESS.productionId), "studio-run", { ...run, attempts, evidence } as unknown as Json);
  await db.transaction(async (tx) => {
   tx.set(studioHeadPath(ACCOUNT, ADDRESS.productionId), { ...head, runRef });
   tx.set(actionPath, { ...action, result: { ...action.result as Record<string, Json>, result: "fail" } });
  });
  const production = await readStudioProductionRead(rt, ADDRESS, options().reads);
  expect(production.shots.find((item) => item.shot.id === "SH01")?.attempts?.escalation.required).toBe(true);
  expect(production.view.evaluation?.qualified.get("locked")?.get("cut")).toMatchObject({ unavailable: expect.any(String) });
  const readiness = await studioReleaseReadiness(rt, ADDRESS, owner, options().reads);
  expect(readiness.ready).toBe(false);
  expect(readiness.why).not.toBeNull();
 }, 240_000);

 test("approve records one decision and one freeze; another prepare is refused", async () => {
  const { db, rt } = fresh();
  const prepared = await prepare(rt);
  const admission = await readStudioReleaseAdmission(rt, ADDRESS, owner, options().reads);
  expect(admission.readiness.ready).toBe(true);
  expect(admission.fence.unpinned).toBe(false);
  expect(admission.fence.mediaReads).toEqual([]);
  const review = (await loadStudioReviewState(db, ADDRESS)).versions.find((item) => item.version.stage === "package");
  if (!review) throw new Error("package review was not opened");
  const manifest = review.version.workingDocumentsShown.find((item) => item.artifactId === "delivery-manifest");
  if (!manifest) throw new Error("package review did not bind its manifest");
  const copy = await studioReviewMediaFor(db, ADDRESS, "package", manifest.revision);
  if (!copy) throw new Error("package review copy is missing");
  expect(review.version.viewingDigests).toEqual([...studioViewingDigests(copy)]);
  expect(review.version.viewingDigests.length).toBeGreaterThan(0);
  expect(review.version.workingDocumentsShown.some((item) => item.artifactId.startsWith("master-spec/"))).toBe(true);
  const result = await record(rt, prepared);
  expect(result.decisionIds).toHaveLength(1);
  expect((await decisions(db)).map((d) => d.decision)).toEqual(["approve"]);
  const freeze = await db.get<{ decisionId: string }>(studioSharedFreezePath(ADDRESS));
  expect(freeze?.decisionId).toBe(result.decisionIds[0]);
  expect(await readStudioRelease(db, ADDRESS)).not.toBeNull();
  expect((await view(rt)).status.word).toBe("Accepted");
  await expect(prepare(rt)).rejects.toMatchObject({ code: "not_ready", message: "This version is already released." });
 }, 240_000);

 test("an invited approver is refused Release at the member front door, and nothing is written", async () => {
  const { db, rt } = fresh();
  const accountId = "acct_release_approver";
  const email = "release-approver@baklot.test";
  await db.transaction(async (tx) => writeIdentity(tx, email, accountId, Date.now(), 1));
  await inviteToStudioProduction(rt, ADDRESS, { owner, email, role: "approver", mintAccount: async () => accountId });
  const access = await studioAccessOf(db, { accountId, email }, ADDRESS.productionId);
  const approver = person(accountId);
  const grants = async () => [];
  // The approver still sees the stage; the decision is the owner's alone.
  const shown = await readScopedStudioStageView(rt, access, "release", options(), grants);
  const reviewBefore = (await loadStudioReviewState(db, ADDRESS)).versions.length;
  await expect(studioPrepareStageDecision(rt, ADDRESS, { person: approver, access, ownerAgentGrants: grants, stageId: "release", call: "accept", viewDigest: shown.viewDigest }, options())).rejects.toMatchObject({ code: "not_eligible" });
  expect((await decisions(db)).map((item) => item.actor)).toEqual([]);
  expect(await db.get(studioSharedFreezePath(ADDRESS))).toBeNull();
  expect(await readStudioRelease(db, ADDRESS)).toBeNull();
  expect((await loadStudioReviewState(db, ADDRESS)).versions).toHaveLength(reviewBefore);
 }, 240_000);

 test("the owner releases through the same front door", async () => {
  const { db, rt } = fresh();
  const shown = await view(rt);
  const prepared = await studioPrepareStageDecision(rt, ADDRESS, { person: owner, stageId: "release", call: "accept", viewDigest: shown.viewDigest }, options());
  const result = await studioRecordStageDecision(rt, ADDRESS, { person: owner, stageId: "release", challengeId: prepared.challengeId, response: passkeyResponse(prepared) }, { verifier: testPasskeyVerifier });
  expect(result.decisionIds).toHaveLength(1);
  expect((await decisions(db)).map((item) => item.actor)).toEqual([owner]);
  expect(await db.get(studioSharedFreezePath(ADDRESS))).toMatchObject({ decisionId: result.decisionIds[0] });
  const destination = await studioStageView(rt, ADDRESS, owner, "destinations", options());
  expect(destination.delivery?.release.line).toContain("Released by ");
 }, 240_000);

 test("a released production keeps its existing Transitions: send back is refused", async () => {
  const { db, rt } = fresh();
  const shown = await view(rt);
  const prepared = await studioPrepareStageDecision(rt, ADDRESS, { person: owner, stageId: "release", call: "accept", viewDigest: shown.viewDigest }, options());
  await studioRecordStageDecision(rt, ADDRESS, { person: owner, stageId: "release", challengeId: prepared.challengeId, response: passkeyResponse(prepared) }, { verifier: testPasskeyVerifier });
  // A real, current release as Delivery defines it: the shared freeze reads as current.
  expect(await readStudioRelease(db, ADDRESS)).not.toBeNull();
  expect(await readCurrentStudioSharedFreeze(db, ADDRESS)).not.toBeNull();
  // The fixture's three shots join with plain cuts and no Transitions document, so there is nothing to call on yet. A join document and an accepted Transitions call
  // are not inputs of the package binding, so they leave the release current; the assertion after them proves it.
  await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...ADDRESS, artifactId: "transition-intent/SH01~SH02", type: "transition-intent", baseRevision: null,
   content: { schemaVersion: 1, id: "SH01~SH02", from: "SH01", to: "SH02", intent: "Cut between the shots.", method: "cut", frames: 0, audioRelation: "none" },
   author: owner, origin: "human_edit", summary: "Join" });
  await acceptDeliveryFixtureStage({ ...world, db }, "bridges");
  expect(await readCurrentStudioSharedFreeze(db, ADDRESS)).not.toBeNull();
  let call = await readStudioStageCallView(rt, ADDRESS, owner, "bridges", options());
  await pinStageNote(rt, ADDRESS, { person: owner, clientViewDigest: call.viewDigest, view: call, body: "SH01~SH02: revise it", expectedEpoch: null });
  call = await readStudioStageCallView(rt, ADDRESS, owner, "bridges", options());
  await expect(studioStageCall(rt, ADDRESS, { person: owner, stageId: "bridges", call: "send_back", viewDigest: call.viewDigest, ...(call.startsDigest === undefined ? {} : { startsDigest: call.startsDigest }) }, options()))
   .rejects.toMatchObject({ code: "not_eligible", message: "A released production keeps its existing Transitions." });
 }, 240_000);

 test("master format change immediately voids release and shared freeze", async () => {
  const { db, rt } = fresh();
  await record(rt, await prepare(rt));
  expect(await readStudioRelease(db, ADDRESS)).not.toBeNull();
  expect(await readCurrentStudioSharedFreeze(db, ADDRESS)).not.toBeNull();
  await reviseDeliveryMasterSpec({ ...world, db, release }, "16x9", (content) => ({
   ...(content as Record<string, Json>), captionFormat: "none",
  }));
  expect(await readStudioRelease(db, ADDRESS)).toBeNull();
  expect(await readCurrentStudioSharedFreeze(db, ADDRESS)).toBeNull();
  expect((await view(rt)).status.word).toBe("Out of date");
  const destinations = await studioStageView(rt, ADDRESS, owner, "destinations", options());
  expect(destinations.delivery?.release.current).toBe(false);
 }, 240_000);

 test("a master specification revision committed after the freeze's index read is read as the index it observed, never an integrity error", async () => {
  const { db, rt } = fresh();
  await record(rt, await prepare(rt));
  const stored = await db.get<unknown>(studioSharedFreezePath(ADDRESS));
  expect(stored).not.toBeNull();
  const specIndex = studioArtifactIndexPath(ACCOUNT, ADDRESS.productionId, "master-spec");
  const revisionsOf = (index: StudioArtifactIndex | null) => Object.values(index?.entries ?? {}).map((entry) => entry.revision);
  const revisionsBefore = revisionsOf(await db.get<StudioArtifactIndex>(specIndex));
  let observed = null as number[] | null;
  // A plain database, as the commit-fence readers and the round openers pass: each get is its own read, so a commit can land between two of them.
  const plain = {
   get: async <T,>(path: string): Promise<T | null> => {
    const value = await db.get<T>(path);
    if (path === specIndex && observed === null) {
     observed = revisionsOf(await db.get<StudioArtifactIndex>(path));
     await reviseDeliveryMasterSpec({ ...world, db, release }, "16x9", (content) => ({ ...(content as Record<string, Json>), captionFormat: "none" }));
    }
    return value;
   },
  };
  const during = await currentStudioSharedFreezeFrom(plain, ADDRESS, stored);
  // The index-only read observed exactly the revisions that were approved, and answers from them: that is the freeze as it was, with no error.
  expect(observed).toEqual(revisionsBefore);
  expect(during).toEqual(stored as StudioSharedFreeze);
  // A read taken after the commit, inside one snapshot, agrees the release is void.
  expect(await readCurrentStudioSharedFreeze(db, ADDRESS)).toBeNull();
  expect(await readStudioRelease(db, ADDRESS)).toBeNull();
 }, 240_000);

 test("a persisted index and pointer disagreement fails closed in the release read, the freeze read and Destinations", async () => {
  const { db, rt } = fresh();
  await record(rt, await prepare(rt));
  expect(await readStudioRelease(db, ADDRESS)).not.toBeNull();
  const pointerPath = studioArtifactPointerPath(ACCOUNT, ADDRESS.productionId, "delivery-manifest");
  const pointer = (await db.get<Record<string, unknown>>(pointerPath))!;
  // The index still holds the approved revision; the pointer names another valid revision.
  await db.transaction(async (tx) => tx.set(pointerPath, { ...pointer, revision: Number(pointer.revision) + 1, digest: studioDigest("a-different-manifest") }));
  expect(await readStudioRelease(db, ADDRESS)).toBeNull();
  expect(await readCurrentStudioSharedFreeze(db, ADDRESS)).toBeNull();
  expect((await readStudioReleaseState(db, ADDRESS)).state).toBe("voided");
  // The Destinations stage's own read (stages/destinations.ts details) takes the release from the same transaction read; nothing from the pointer's revision is listed.
  // Only the fields that read uses are supplied; the rest of the context is not read by it.
  const context = { rt, address: ADDRESS, person: owner, reads: { release, agentGrants: [] }, timeZone: "UTC" } as unknown as Parameters<NonNullable<typeof destinationsStage.details>>[0];
  const details = await destinationsStage.details!(context);
  expect(details.delivery?.release.current).toBe(false);
  expect(details.delivery?.files).toEqual([]);
  // The full projection refuses outright on the same persisted disagreement: it shows nothing.
  await expect(studioStageView(rt, ADDRESS, owner, "destinations", options())).rejects.toThrow("out of step");
  // A corrupt release is not an unfrozen one: the shared record stays locked against writes whose own pointer and index agree.
  const cast = await readStudioArtifact(db, { ...ADDRESS, artifactId: "cast" });
  if (!cast || !cast.content || typeof cast.content !== "object" || Array.isArray(cast.content)) throw new Error("fixture has no cast");
  const castContent = structuredClone(cast.content) as Record<string, Json>;
  const members = castContent.members as Record<string, Json>[];
  members[0]!.name = `${members[0]!.name} revised`;
  await expect(writeStudioLayerArtifacts(db, ACCOUNT, [{ lineage: { from: "human_input" },
   layer, artifactId: "cast", type: "cast", baseRevision: cast.pointer.revision,
   content: castContent, author: owner, origin: "human_edit", summary: "Production cast"
  }])).rejects.toMatchObject({ failures: expect.arrayContaining([{ field: "artifact", reason: "A released production keeps its existing documents." }]) });
  // Nor is a corrupt release a reason to skip the production in peer validation: a project write that repeats a local cast member's id is refused, as for any unfrozen production.
  const local = structuredClone((cast.content as Record<string, Json>).members) as Record<string, Json>[];
  await expect(writeStudioLayerArtifacts(db, ACCOUNT, [{ lineage: { from: "human_input" },
   layer: { kind: "project", projectId: "own" }, artifactId: "cast", type: "cast", baseRevision: null,
   content: { schemaVersion: 1, members: [local[0]!] }, author: owner, origin: "human_edit", summary: "Project cast"
  }])).rejects.toBeDefined();
 }, 240_000);

 for (const missing of ["manifest index", "manifest index entry", "current review record"] as const) {
  test(`a live manifest pointer with its ${missing} missing is a mismatch that holds shared writes, not a voided release`, async () => {
   const { db, rt } = fresh();
   await record(rt, await prepare(rt));
   expect(await readStudioRelease(db, ADDRESS)).not.toBeNull();
   const indexPath = studioArtifactIndexPath(ACCOUNT, ADDRESS.productionId, "delivery-manifest");
   await db.transaction(async (tx) => {
    if (missing === "manifest index") tx.delete(indexPath);
    else if (missing === "manifest index entry") {
     const index = (await tx.get<StudioArtifactIndex>(indexPath))!;
     const { "delivery-manifest": _gone, ...entries } = index.entries;
     tx.set(indexPath, { ...index, entries });
    } else {
     const head = (await tx.get<{ current: Record<string, number> }>(studioReviewHeadPath(ACCOUNT, ADDRESS.productionId)))!;
     tx.delete(studioReviewVersionPath(ACCOUNT, ADDRESS.productionId, head.current[studioSubjectKey("package", { kind: "production" })]!));
    }
   });
   expect(await readStudioRelease(db, ADDRESS)).toBeNull();
   const cast = await readStudioArtifact(db, { ...ADDRESS, artifactId: "cast" });
   if (!cast || !cast.content || typeof cast.content !== "object" || Array.isArray(cast.content)) throw new Error("fixture has no cast");
   const castContent = structuredClone(cast.content) as Record<string, Json>;
   const members = castContent.members as Record<string, Json>[];
   members[0]!.name = `${members[0]!.name} revised`;
   await expect(writeStudioLayerArtifacts(db, ACCOUNT, [{ lineage: { from: "human_input" },
    layer, artifactId: "cast", type: "cast", baseRevision: cast.pointer.revision,
    content: castContent, author: owner, origin: "human_edit", summary: "Production cast"
   }])).rejects.toMatchObject({ failures: expect.arrayContaining([{ field: "artifact", reason: "A released production keeps its existing documents." }]) });
  }, 240_000);
 }

 for (const input of ["finished-cut", "program-mix", "captions", "script", "deliverables", "edit-decision"] as const) {
  test(`${input} change voids the release and shared freeze`, async () => {
   const { db, rt } = fresh();
   await record(rt, await prepare(rt));
   expect(await readStudioRelease(db, ADDRESS)).not.toBeNull();
   expect(await readCurrentStudioSharedFreeze(db, ADDRESS)).not.toBeNull();
   const current = await readStudioArtifact(db, { ...ADDRESS, artifactId: input });
   if (!current) throw new Error(`${input} missing`);
   let content = current.content;
   let digest: string | undefined;
   if (input === "finished-cut" || input === "program-mix") {
    digest = studioDigest(`replacement-${input}`);
    await db.transaction(async (tx) => {
     tx.create(hostedArtifactPath(ACCOUNT, digest!), { digest, mediaType: input === "finished-cut" ? "video/mp4" : "audio/wav", bytes: 4096, verifiedAtMs: Date.now() });
     tx.create(hostedArtifactProductionGrantPath(ACCOUNT, digest!, ADDRESS.productionId), { digest, productionId: ADDRESS.productionId });
    });
   } else {
    const doc = structuredClone(content) as Record<string, Json>;
    if (input === "captions") {
     const cues = doc.cues as Record<string, Json>[];
     cues[0]!.text = `${cues[0]!.text} Changed.`;
    } else if (input === "script") {
     const lines = doc.lines as Record<string, Json>[];
     lines[0]!.text = `${lines[0]!.text} Changed.`;
    } else if (input === "deliverables") {
     const outputs = doc.outputs as Record<string, Record<string, Json>>;
     outputs["master/soundtrack"]!.mixTarget = "A revised stereo mix";
    } else {
     doc.duckRampFrames = doc.duckRampFrames === 1 ? 2 : 1;
    }
    content = doc;
   }
   await writeStudioArtifact(db, { lineage: { from: "human_input" },
    ...ADDRESS, artifactId: input, type: input, baseRevision: current.revision.revision, content,
    ...(digest === undefined ? {} : { digest }), author: owner, origin: "human_edit", summary: `Revise ${input}`
   });
   expect(await readStudioRelease(db, ADDRESS)).toBeNull();
   expect(await readCurrentStudioSharedFreeze(db, ADDRESS)).toBeNull();
  }, 240_000);
 }

 test("master format not accepted refuses preparation on a ready store", async () => {
  const { db, rt } = fresh();
  const previous = await db.get<StageCall>(studioStageCallPath(ADDRESS, "master-spec", "call_delivery_fixture_master-spec"));
  if (!previous) throw new Error("fixture has no master format acceptance");
  const noteId = "note_format_return", callId = "call_format_return";
  await db.transaction(async (tx) => {
   const callPath = studioStageCallsHeadPath(ADDRESS, "master-spec");
   const notePath = studioStageNotesHeadPath(ADDRESS, "master-spec");
   const head = await tx.get<{ callIds: readonly string[] }>(callPath);
   const notes = await tx.get<{ notes: readonly { id: string; answer: boolean; withdrawal: boolean }[] }>(notePath);
   tx.set(studioStageNotePath(ADDRESS, "master-spec", noteId), {
    schemaVersion: 1, id: noteId, productionId: ADDRESS.productionId, stageId: "master-spec",
    madeOn: { version: previous.version, bindingDigest: previous.binding.digest }, anchor: null, author: owner, body: "Change the format.", createdAt: new Date().toISOString()
   });
   tx.set(notePath, { format: STUDIO_STAGE_NOTE_HEAD_FORMAT, productionId: ADDRESS.productionId, stageId: "master-spec", notes: [...(notes?.notes ?? []), { id: noteId, answer: false, withdrawal: false }] });
   tx.set(studioStageCallPath(ADDRESS, "master-spec", callId), { ...previous, id: callId, call: "send_back", noteIds: [noteId] });
   tx.set(callPath, { format: STUDIO_STAGE_CALL_HEAD_FORMAT, productionId: ADDRESS.productionId, stageId: "master-spec", callIds: [...(head?.callIds ?? []), callId] });
  });
  const readiness = await studioReleaseReadiness(rt, ADDRESS, owner, options().reads);
  expect(readiness.ready).toBe(false);
  expect(readiness.why).toContain("the master format");
  await expect(prepare(rt)).rejects.toMatchObject({ code: "not_ready", message: readiness.why });
  expect(await decisions(db)).toEqual([]);
  expect(await db.get(studioSharedFreezePath(ADDRESS))).toBeNull();
 }, 240_000);

 test("a failed package inspection refuses preparation on a ready store", async () => {
  const { db, rt } = fresh();
  await failPackageInspection(db);
  const readiness = await studioReleaseReadiness(rt, ADDRESS, owner, options().reads);
  expect(readiness.ready).toBe(false);
  await expect(prepare(rt)).rejects.toMatchObject({ code: "not_ready", message: readiness.why });
  expect(await decisions(db)).toEqual([]);
  expect(await db.get(studioSharedFreezePath(ADDRESS))).toBeNull();
 }, 240_000);

 test("every reader agrees on the release across check, pin and input changes", async () => {
  const before = await studioStageView(fresh().rt, ADDRESS, owner, "destinations", options());
  expect(before.delivery?.release).toEqual({ current: false, line: "Nothing is released yet. Links can be made once Release is accepted." });
  expect(before.delivery?.files).toEqual([]);
  const releaseStages: { scenario: string; word: string }[] = [];
  for (const scenario of ["fresh", "failing check", "changed pin", "master specification", "send back"] as const) {
   const { db, rt } = fresh();
   await record(rt, await prepare(rt));
   let candidateRelease = release;
   if (scenario === "failing check") await failPackageInspection(db);
   if (scenario === "changed pin") {
    const inspection = release.instruments["package-inspection"]!;
    candidateRelease = { ...release, instruments: { ...release.instruments, "package-inspection": { ...inspection, implementationDigest: studioDigest("new package inspection") } } };
   }
   if (scenario === "master specification") await reviseDeliveryMasterSpec({ ...world, db, release }, "16x9", (content) => ({ ...(content as Record<string, Json>), captionFormat: "none" }));
   if (scenario === "send back") {
    const approval = (await decisions(db)).find((item) => item.decision === "approve");
    if (!approval) throw new Error("missing approval");
    const rejected = { ...approval, id: "release_send_back", decision: "reject" as const, reason: "Change the handoff.", committedSequence: approval.committedSequence + 1 };
    await db.transaction(async (tx) => {
     const path = studioReviewVersionStatePath(ACCOUNT, ADDRESS.productionId, approval.version);
     const version = await tx.get<{ decisionIds: string[] }>(path);
     if (!version) throw new Error("missing version state");
     tx.set(studioReviewDecisionPath(ACCOUNT, ADDRESS.productionId, rejected.id), rejected);
     tx.set(path, { ...version, decisionIds: [...version.decisionIds, rejected.id] });
    });
   }
   const current = scenario === "fresh" || scenario === "failing check" || scenario === "changed pin";
   const candidateRt = { ...rt, release: candidateRelease };
   const candidateOptions = { ...options(), reads: { release: candidateRelease, agentGrants: [] } };
   expect({ scenario, release: (await readStudioRelease(db, ADDRESS)) !== null }).toEqual({ scenario, release: current });
   expect({ scenario, freeze: (await readCurrentStudioSharedFreeze(db, ADDRESS)) !== null }).toEqual({ scenario, freeze: current });
   expect({ scenario, layers: (await loadStudioLayers(db, ADDRESS)).freeze !== null }).toEqual({ scenario, layers: current });
   releaseStages.push({ scenario, word: (await studioStageView(candidateRt, ADDRESS, owner, "release", candidateOptions)).status.word });
   const destination = await studioStageView(candidateRt, ADDRESS, owner, "destinations", candidateOptions);
   expect({ scenario, current: destination.delivery?.release.current }).toEqual({ scenario, current });
   expect(destination.delivery?.release.line).toContain(current ? "Released by " : "The last release no longer holds:");
   expect({ scenario, hasFiles: (destination.delivery?.files.length ?? 0) > 0 }).toEqual({ scenario, hasFiles: current });
   const cast = await readStudioArtifact(db, { ...ADDRESS, artifactId: "cast" });
   if (!cast || !cast.content || typeof cast.content !== "object" || Array.isArray(cast.content)) throw new Error("fixture has no cast");
   const castContent = structuredClone(cast.content) as Record<string, Json>;
   const members = castContent.members as Record<string, Json>[];
   members[0]!.name = `${members[0]!.name} revised`;
   const write = () => writeStudioLayerArtifacts(db, ACCOUNT, [{ lineage: { from: "human_input" },
    layer, artifactId: "cast", type: "cast", baseRevision: cast.pointer.revision,
    content: castContent, author: owner, origin: "human_edit", summary: "Production cast"
   }]);
   if (current) await expect(write()).rejects.toMatchObject({ failures: expect.arrayContaining([{ field: "artifact", reason: "A released production keeps its existing documents." }]) });
   else expect(await write()).toHaveLength(1);
  }
  expect(releaseStages).toEqual([
   { scenario: "fresh", word: "Accepted" },
   { scenario: "failing check", word: "Accepted" },
   { scenario: "changed pin", word: "Accepted" },
   { scenario: "master specification", word: "Out of date" },
   { scenario: "send back", word: "Sent back" },
  ]);
 }, 240_000);

 test("a control rerun during verification refuses the release", async () => {
  const { db, rt } = fresh();
  const prepared = await prepare(rt);
  const inspection = release.instruments["package-inspection"]!;
  const armed = inspection.armed?.document;
  const manifest = inspection.controls.document;
  if (!armed || !manifest) throw new Error("fixture has no armed package inspection");
  const path = studioCheckRunHeadPath("package-inspection", "document", manifest, armed.judge);
  let moved = false;
  const verifier = {
   async verify(input: Parameters<typeof testPasskeyVerifier.verify>[0]) {
    const verified = await testPasskeyVerifier.verify(input);
    await db.transaction(async (tx) => {
     const head = await tx.get<Record<string, unknown>>(path);
     if (!head) throw new Error("missing inspection run head");
     tx.set(path, { ...head, runId: "new-control-run" });
    });
    moved = true;
    return verified;
   }
  };
  await expect(studioRecordStageDecision(rt, ADDRESS, { person: owner, stageId: "release", challengeId: prepared.challengeId, response: passkeyResponse(prepared) }, { verifier })).rejects.toMatchObject({ code: "view_changed" });
  expect(moved).toBe(true);
  expect(await decisions(db)).toEqual([]);
  expect(await db.get(studioReviewConsumedPath(ACCOUNT, ADDRESS.productionId, prepared.challengeId))).toBeNull();
  expect(await db.get(studioSharedFreezePath(ADDRESS))).toBeNull();
 }, 240_000);

 test("each recorded document moved refuses the release", async () => {
  for (const target of ["controller head", "delivery work head", "review decision"] as const) {
   const { db, rt } = fresh();
   const prepared = await prepare(rt);
   const existingDecision = (await loadStudioReviewState(db, ADDRESS)).versions.flatMap((version) => version.decisions)[0];
   if (!existingDecision) throw new Error("fixture has no review decision");
   const path = target === "controller head" ? studioHeadPath(ACCOUNT, ADDRESS.productionId)
    : target === "delivery work head" ? `${hostedProductionPath(ACCOUNT, ADDRESS.productionId)}/deliveryWork/head`
     : studioReviewDecisionPath(ACCOUNT, ADDRESS.productionId, existingDecision.id);
   let moved = false;
   const verifier = {
    async verify(input: Parameters<typeof testPasskeyVerifier.verify>[0]) {
     const verified = await testPasskeyVerifier.verify(input);
     await db.transaction(async (tx) => {
      const value = await tx.get<Record<string, unknown>>(path);
      if (!value) throw new Error(`missing ${target}`);
      tx.set(path, target === "review decision" ? { ...value, createdAt: "2026-01-01T00:00:00.000Z" } : { ...value, testMove: true });
     });
     moved = true;
     return verified;
    }
   };
   await expect(studioRecordStageDecision(rt, ADDRESS, { person: owner, stageId: "release", challengeId: prepared.challengeId, response: passkeyResponse(prepared) }, { verifier })).rejects.toMatchObject({ code: "view_changed" });
   expect(moved).toBe(true);
   expect(await decisions(db)).toEqual([]);
   expect(await db.get(studioReviewConsumedPath(ACCOUNT, ADDRESS.productionId, prepared.challengeId))).toBeNull();
   expect(await db.get(studioSharedFreezePath(ADDRESS))).toBeNull();
  }
  const { db, rt } = fresh();
  const result = await record(rt, await prepare(rt));
  expect(result.decisionIds).toHaveLength(1);
  expect(await db.get(studioSharedFreezePath(ADDRESS))).toMatchObject({ decisionId: result.decisionIds[0] });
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
     await db.transaction(async (tx) => {
      const path = studioStageNotesHeadPath(ADDRESS, "qc");
      const head = await tx.get<{ notes: readonly { id: string; answer: boolean; withdrawal: boolean }[] }>(path);
      const id = "note_release_race";
      tx.set(studioStageNotePath(ADDRESS, "qc", id), {
       schemaVersion: 1, id, productionId: ADDRESS.productionId, stageId: "qc",
       madeOn: { version: null, bindingDigest: studioDigest("qc-race") }, anchor: null, author: owner, body: "Recheck the finish.", createdAt: new Date().toISOString()
      });
      tx.set(path, {
       format: STUDIO_STAGE_NOTE_HEAD_FORMAT, productionId: ADDRESS.productionId, stageId: "qc",
       notes: [...(head?.notes ?? []), { id, answer: false, withdrawal: false }]
      });
     });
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

 test("a freeze index conflict in the decision transaction maps to view_changed", async () => {
  const { db, rt } = fresh();
  const project = (await loadStudioLayers(db, ADDRESS)).chain.find((item) => sharedLayerTypes(item.kind).includes("cast"));
  if (!project) throw new Error("fixture has no project layer for cast");
  const layer = { kind: "project" as const, projectId: project.projectId };
  const prepared = await prepare(rt);
  let injected = false;
  const wrapped: StateDatabase = {
   get: db.get.bind(db), listActions: db.listActions.bind(db),
   transaction: (body) => db.transaction((tx) => body({
    ...tx,
    async get<T>(path: string): Promise<T | null> {
     if (!injected && path === studioLayerArtifactIndexPath(ACCOUNT, layer, "cast")
      && new Error().stack?.includes("writeStudioSharedFreeze")) {
      injected = true;
      return { format: "changed-index" } as T;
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
  const verifier = {
   async verify(input: Parameters<typeof testPasskeyVerifier.verify>[0]) {
    const result = await testPasskeyVerifier.verify(input); verified = true; return result;
   }
  };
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
  await expect(studioRecordStageDecision({ ...rt, db: wrapped }, ADDRESS, { person: owner, stageId: "release", challengeId: prepared.challengeId, response: passkeyResponse(prepared) }, { verifier })).rejects.toMatchObject({ code: "view_changed" });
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
  const verifier = {
   async verify(input: Parameters<typeof testPasskeyVerifier.verify>[0]) {
    const result = await testPasskeyVerifier.verify(input); verified = true; return result;
   }
  };
  const wrapped: StateDatabase = {
   get: db.get.bind(db), listActions: db.listActions.bind(db),
   async transaction(body) {
    if (verified && !injected) {
     injected = true;
     await writeStudioLayerArtifacts(db, ACCOUNT, [{ lineage: { from: "human_input" },
      layer, artifactId: "cast", type: "cast", baseRevision: null,
      content: { schemaVersion: 1, members: [{ role: "character", id: "fixture-shared", name: "Shared fixture", visualIdentity: "A person." }] }, author: owner, origin: "human_edit", summary: "Shared cast"
     }]);
     await writeStudioLayerArtifacts(db, ACCOUNT, [{ lineage: { from: "human_input" },
      layer, artifactId: "cast", type: "cast", baseRevision: 1,
      content: { schemaVersion: 1, members: [{ role: "character", id: "fixture-shared", name: "Shared fixture revised", visualIdentity: "A person." }] }, author: owner, origin: "human_edit", summary: "Revise shared artifact"
     }]);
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
     await writeStudioLayerArtifacts(db, ACCOUNT, [{ lineage: { from: "human_input" },
      layer, artifactId: "cast", type: "cast", baseRevision: null,
      content: { schemaVersion: 1, members: [{ role: "character", id: "freeze-race", name: "First", visualIdentity: "A person." }] }, author: owner, origin: "human_edit", summary: "Shared cast"
     }]);
     await writeStudioLayerArtifacts(db, ACCOUNT, [{ lineage: { from: "human_input" },
      layer, artifactId: "cast", type: "cast", baseRevision: 1,
      content: { schemaVersion: 1, members: [{ role: "character", id: "freeze-race", name: "Second", visualIdentity: "A person." }] }, author: owner, origin: "human_edit", summary: "Revised shared cast"
     }]);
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

 test("rebuilding after a format change permits a new release", async () => {
  const db = world.db;
  const oldMasters = await readLatestStudioDeliveryWork(db, ADDRESS, "masters");
  const oldPackage = await readLatestStudioDeliveryWork(db, ADDRESS, "package");
  await record(runtime, await prepare(runtime));
  expect(await readStudioRelease(db, ADDRESS)).not.toBeNull();
  await reviseDeliveryMasterSpec(world, "16x9", (content) => ({ ...(content as Record<string, Json>), captionFormat: "none" }));
  expect(await readStudioRelease(db, ADDRESS)).toBeNull();
  expect(await readCurrentStudioSharedFreeze(db, ADDRESS)).toBeNull();
  await acceptDeliveryFixtureStage(world, "master-spec");
  await advanceStudioDeliveryWork(runtime, ADDRESS, { kind: "state", cause: "rebuild-after-format-change" });
  await waitWork("masters", oldMasters?.workId);
  await advanceFinalLock(runtime, ADDRESS);
  await acceptDeliveryFixtureStage(world, "qc");
  await advanceStudioDeliveryWork(runtime, ADDRESS, { kind: "state", cause: "repackage-after-format-change" });
  const packed = await waitWork("package", oldPackage?.workId);
  if (packed.outputs?.kind !== "package") throw new Error("rebuilt package is missing");
  await acceptDeliveryFixtureStage(world, "package");
  for (let i = 0; i < 900; i++) {
   const copy = await studioReviewMediaFor(db, ADDRESS, "package", packed.outputs.manifest.revision);
   if (copy?.state.state === "finished") break;
   if (copy?.state.state === "failed") throw new Error(`rebuilt review copy failed: ${JSON.stringify(copy.state)}`);
   if (i === 899) throw new Error("rebuilt review copy did not finish");
   await Bun.sleep(200);
  }
  const status = async (rt: StudioRuntime) => {
   const page = await readStudioStageView(rt, ADDRESS, owner, "release", options());
   const frame = await readStudioProductionFrame(rt, ADDRESS, owner, options());
   const stamp = frame.phases.flatMap((phase) => phase.stages).find((stage) => stage.id === "release");
   if (!stamp) throw new Error("frame has no Release stage");
   return { page, frame: { stamp: stamp.stamp, word: stamp.word } };
  };
  const fork = () => {
   const clone = new MemoryStateDatabase();
   // The fixture snapshots the in-memory database just as fresh() does.
   const memory = clone as unknown as { documents: Map<string, unknown> };
   memory.documents = structuredClone(documents(db));
   const { delivery: _delivery, editorial: _editorial, ...base } = runtime;
   return { ...base, db: clone };
  };
  const before = await status(runtime);
  expect({ page: before.page.status.word, frame: before.frame }).toEqual({
   page: "Out of date", frame: { stamp: "stale", word: "Out of date" },
  });
  expect(await db.get(studioSharedFreezePath(ADDRESS))).not.toBeNull();

  // The entry the owner uses: the stage's call state carries the decision although no round is open yet, and the route its button calls prepares it.
  const entryRt = fork();
  const entry = await view(entryRt);
  expect(entry.status.word).toBe("Out of date");
  expect(entry.call).toMatchObject({ kind: "decide", accept: { enabled: true, label: expect.any(String) }, sendBack: { enabled: true } });
  const entryPrepared = await studioPrepareStageDecision(entryRt, ADDRESS, { person: owner, stageId: "release", call: "accept", viewDigest: entry.viewDigest }, options());
  expect(entryPrepared.challengeId).toEqual(expect.any(String));

  const sentRt = fork();
  const message = "Change the new handoff before release.";
  // The note field works on the rebuilt page: the owner pins the note through the same entry the page uses.
  const noteView = await readStudioStageView(sentRt, ADDRESS, owner, "release", options());
  await studioPinStageNote(sentRt, ADDRESS, { person: owner, stageId: "release", viewDigest: noteView.viewDigest, body: message, expectedEpoch: null }, options());
  await record(sentRt, await prepare(sentRt, "send_back"));
  const sent = await status(sentRt);
  expect({ page: { stamp: sent.page.status.stamp, word: sent.page.status.word }, frame: sent.frame }).toEqual({
   page: { stamp: "held", word: "Sent back" }, frame: { stamp: "held", word: "Sent back" },
  });
  expect(sent.page.call).toMatchObject({ kind: "made", outcome: "sent_back" });
  expect(sent.page.notes).toEqual(expect.arrayContaining([expect.objectContaining({ body: message, state: "sent" })]));
  const calls = await decisions(sentRt.db);
  expect(calls.map((call) => call.decision)).toEqual(["approve", "reject"]);
  expect(calls[1]!.version).not.toBe(calls[0]!.version);
  expect(calls[1]!.reason).toBe(message);
  expect(await readStudioRelease(sentRt.db, ADDRESS)).toBeNull();

  const pendingRt = fork();
  await prepare(pendingRt);
  const pending = await status(pendingRt);
  expect({ page: { stamp: pending.page.status.stamp, word: pending.page.status.word }, frame: pending.frame }).toEqual({
   page: { stamp: "waiting_human", word: "Waiting for you" }, frame: { stamp: "waiting_human", word: "Waiting for you" },
  });
  await studioPinStageNote(pendingRt, ADDRESS, {
   person: owner, stageId: "release", viewDigest: pending.page.viewDigest, body: "A note on the open version.", expectedEpoch: null,
  }, options());

  // A prepared review that loses a prerequisite after the rebuild (a required right withdrawn) is blocked, not advertised as waiting for the person.
  const blockedRt = fork();
  await prepare(blockedRt);
  expect((await status(blockedRt)).page.status.word).toBe("Waiting for you");
  await blockedRt.db.transaction(async (tx) => {
   tx.set(studioRightsHistoryPath(ACCOUNT, layer, grant.useId, 1), grant);
   tx.set(studioRightsPath(ACCOUNT, layer, grant.useId), { ...grant, status: "withdrawn", withdrawnAt: new Date().toISOString(), withdrawnBy: owner });
  });
  const blocked = await status(blockedRt);
  const reason = (await releaseDecision.view(blockedRt, ADDRESS, owner, options().reads)).why ?? "";
  expect(reason).toContain("narrator");
  expect({ page: { stamp: blocked.page.status.stamp, word: blocked.page.status.word, line: blocked.page.status.line }, frame: blocked.frame }).toEqual({
   page: { stamp: "held", word: "Held", line: reason }, frame: { stamp: "held", word: "Held" },
  });
  expect(blocked.page.call).toMatchObject({ kind: "waiting", line: reason });

  // A stage Release reads goes stale after prepare while the prepared binding still holds: only assembly instrument pins move (Mix and Final checks
  // read them). Release is Held with readiness's own line on the page and the frame, not Waiting for you.
  const stageRt = fork();
  await prepare(stageRt);
  expect((await status(stageRt)).page.status.word).toBe("Waiting for you");
  const assemblyPins = ["audio-cohesion-rendered-mix", "loudness-measured", "archive-matches-request", "conformance-to-locked-edit", "caption-timing-vs-narration-cues", "text-integrity-titled-windows"];
  const instruments = Object.fromEntries(Object.entries(release.instruments).map(([name, entry]) => [name, assemblyPins.includes(name) ? { ...entry, implementationDigest: studioDigest(`moved-${name}`) } : entry]));
  const moved = { ...options(), reads: { release: { ...release, instruments }, agentGrants: [] } };
  const staleView = await readStudioStageView(stageRt, ADDRESS, owner, "release", moved);
  const staleFrame = (await readStudioProductionFrame(stageRt, ADDRESS, owner, moved)).phases.flatMap((phase) => phase.stages).find((stage) => stage.id === "release");
  const readiness = await studioReleaseReadiness(stageRt, ADDRESS, owner, moved.reads);
  expect(readiness.ready).toBe(false);
  expect({ page: [staleView.status.stamp, staleView.status.word, staleView.status.line], frame: [staleFrame?.stamp, staleFrame?.word] }).toEqual({
   page: ["held", "Held", readiness.why ?? ""], frame: ["held", "Held"],
  });

  await record(runtime, await prepare(runtime));
  expect(await readStudioRelease(db, ADDRESS)).not.toBeNull();
  expect(await readCurrentStudioSharedFreeze(db, ADDRESS)).not.toBeNull();
  const accepted = await status(runtime);
  expect({ page: { stamp: accepted.page.status.stamp, word: accepted.page.status.word }, frame: accepted.frame }).toEqual({
   page: { stamp: "passed", word: "Accepted" }, frame: { stamp: "passed", word: "Accepted" },
  });
 }, 240_000);
});
