/**
 * The world the production lane's tests start from: F3 with the intent gates passed, the image vendors answering as fakes, and the
 * free checks stood in. The driver (advanceStudioProduction) locks it and makes whatever is due, one action at a time.
 */
import { randomUUID } from "node:crypto";
import { createStudioStillTransport } from "../../../../cli/src/studio/still-transport.ts";
import type { FetchFn } from "../../../../providers/src/atlas-client.ts";
import { createAtlasWireFake } from "../../../../providers/test/wire-fakes/atlas.ts";
import { createFalWireFake } from "../../../../providers/test/wire-fakes/fal.ts";
import { syntheticPng } from "../../../../providers/test/wire-fakes/png.ts";
import type { StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import { operationClassSettingsPath } from "../../../src/hosted/operation-class-settings.ts";
import { hostedActionPath, type Action, type Json, type StateDatabase } from "../../../src/hosted/production-state.ts";
import { loadProviderCatalog } from "../../../src/hosted/provider-catalog.ts";
import { studioCallBudgetId } from "../../../src/hosted/studio/call-budget.ts";
import { fundedCallBudget, FUNDED_CEILING_MICROS } from "../funding.ts";
import { INTENT_UNIT, studioDigest, type StudioGenerateActionPayload, type StudioInstrumentCheck, type StudioRuntime } from "../../../src/hosted/studio/contract.ts";
import { finishStudioGateAction, openStudioIntentReview, type StudioProductionView } from "../../../src/hosted/studio/controller.ts";
import { outstandingStudioActions, studioProduction, type StudioAddress } from "../../../src/hosted/studio/controller-core.ts";
import { executeStudioGeneration } from "../../../src/hosted/studio/generation.ts";
import { STUDIO_GATE_ACTION_FORMAT, STUDIO_GATE_ACTION_KIND, STUDIO_STAGE_CALL_HEAD_FORMAT, STUDIO_STAGE_NOTE_HEAD_FORMAT } from "../../../src/hosted/studio/kind.ts";
import type { StudioProductionAct, StudioProductionStepResult } from "../../../src/hosted/studio/production-ports.ts";
import { advanceStudioProduction, createStudioProductionPort, type StudioProductionDeps } from "../../../src/hosted/studio/production-work.ts";
import { STUDIO_RESUME_HOLD_FORMAT, studioResumeActPath, studioResumeHoldPath, type StudioResumeGate } from "../../../src/hosted/studio/resume-hold.ts";
import { readStudioStageView } from "../../../src/hosted/studio/stage-view.ts";
import { readStageBinding, studioStageCallPath, studioStageCallsHeadPath, studioStageNotePath, studioStageNotesHeadPath } from "../../../src/hosted/studio/stage-calls.ts";
import { loadStudioStageRegistry } from "../../../src/hosted/studio/stage-registry.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../../src/hosted/studio/title.ts";
import { spend } from "./l-prod-spend-setup.ts";
import { F3_SHOT_IDS, type F3Substitutions } from "./produce-production.ts";
import { fixedAgentReadiness } from "./readiness-port.ts";
import {
  ACCOUNT, ADDRESS, APPROVER, LEASE_MS, OPTIONS, OWNER, RoutedTransport, SCREENER, SKEW_MS, claimAction, clock, decide, latestVersion, nextFixtureActTime, opening, person, runGate, runtimeOf, seedWorld, type Runtime, type StillFakes,
} from "./produce-flow.ts";

/** A still send needs a spend grant. It is made in l-prod-spend-setup.ts, the setup file that paid-endpoints Rule f lets make a test grant, and re-exported here for the tests and the lane. */
export { spend };

/** The image vendors answer each request with a different picture, as a vendor does: a remade still is new bytes. */
export function variedStills(): StillFakes {
  let issued = 0;
  const varied = (width: number, height: number): Uint8Array => {
    const picture = syntheticPng(width, height, "gradient");
    return Uint8Array.of(...picture, ++issued % 256, Math.floor(issued / 256));
  };
  const fal = createFalWireFake({ apiKey: "fake-fal", imageBytes: (_path: string, width: number, height: number) => varied(width, height) });
  const atlas = createAtlasWireFake({ imageBytes: (_path: string, width: number, height: number) => varied(width, height) });
  const priced: FetchFn = async (input, init) => input.toString().endsWith("/api/v1/model/calculate")
    ? Response.json({ code: 200, msg: "succeed", data: { price: "0.012", origin_price: "0.012", discount: "100" } }) : atlas.fetch(input, init);
  const transport = createStudioStillTransport({ fal: { apiKey: "fake-fal", fetch: fal.fetch }, atlas: { apiKey: "fake-atlas", fetch: priced, pollIntervalMs: 0 } });
  return { fal, atlas, transport };
}

export const WORK = { kind: "work_finished" } as const;

export function studioRuntime(db: StateDatabase, release: StudioGateRelease): StudioRuntime {
  return {
    db, clock, leaseMs: LEASE_MS, maxClockSkewMs: SKEW_MS, isProven: () => false, interpreter: null, agentReadiness: fixedAgentReadiness(), release,
    media: { notify: async () => { }, store: { stat: async () => null } } as unknown as NonNullable<StudioRuntime["media"]>,
  };
}

/** The intent gates, their approvals and nothing else: the lock is the driver's step. */
export async function passIntentGates(db: StateDatabase, release: StudioGateRelease, owner: ReturnType<typeof person> = OWNER): Promise<void> {
  await runGate(db, release, INTENT_UNIT, "plan", "instrument");
  await runGate(db, release, INTENT_UNIT, "plan", "agent");
  await runGate(db, release, INTENT_UNIT, "board", "instrument");
  await runGate(db, release, INTENT_UNIT, "animatic", "instrument");
  await runGate(db, release, INTENT_UNIT, "greenlight", "instrument");
  const board = await openStudioIntentReview(db, ADDRESS, "board", opening(release, owner), OPTIONS);
  await decide(db, release, APPROVER, board.version, { decision: { value: "approve" } });
  await runGate(db, release, INTENT_UNIT, "screening", "instrument");
  const screening = await openStudioIntentReview(db, ADDRESS, "screening", { ...opening(release, owner), eligibleReviewersByRole: { screener: [SCREENER] } }, OPTIONS);
  await decide(db, release, SCREENER, screening.version, { decision: { value: "approve" } });
}

/** A person's accept of an authoring stage on its current binding. A call is appended to the stage's calls. */
export async function acceptStage(db: StateDatabase, stageId: "references" | "shot-plan" | "takes" | "sources" | "voice" | "score" | "sound" | "direction-book" | "pages", release?: StudioGateRelease, address: StudioAddress = ADDRESS, actor = OWNER, options: { readonly unpriced?: boolean } = {}): Promise<void> {
  const { binding } = await readStageBinding(db, address, loadStudioStageRegistry().byId[stageId], release);
  const id = `call_${stageId}`;
  const budget = fundedCallBudget(address, studioCallBudgetId("stage_call", id), FUNDED_CEILING_MICROS);
  const createdAt = new Date(nextFixtureActTime(db)).toISOString();
  await db.transaction(async (tx) => {
    const head = await tx.get<{ readonly callIds: readonly string[] }>(studioStageCallsHeadPath(address, stageId));
    const previousBudget = await tx.get(budget.path);
    tx.set(studioStageCallPath(address, stageId, id), { schemaVersion: 1, id, productionId: address.productionId, stageId, call: "accept", binding, version: 1, noteIds: [], actor, createdAt });
    tx.set(studioStageCallsHeadPath(address, stageId), { format: STUDIO_STAGE_CALL_HEAD_FORMAT, productionId: address.productionId, stageId, callIds: [...new Set([...(head?.callIds ?? []), id])] });
    if (options.unpriced) {
      if (previousBudget !== null) tx.delete(budget.path);
    } else if (previousBudget === null) tx.create(budget.path, budget.value);
  });
}

/** A person's send back of a stage with a note pinned to each of these shots. Returns the call's id. */
export async function sendBackStage(db: StateDatabase, stageId: "sources" | "takes" | "shot-review", shotIds: readonly string[], release?: StudioGateRelease, options: { readonly unpriced?: boolean } = {}): Promise<string> {
  const { binding } = await readStageBinding(db, ADDRESS, loadStudioStageRegistry().byId[stageId], release);
  const id = `call_${stageId}_back`;
  const noteIds = shotIds.map((shotId) => `note_${stageId}_${shotId}`);
  const createdAt = new Date(nextFixtureActTime(db)).toISOString();
  const budget = fundedCallBudget(ADDRESS, studioCallBudgetId("stage_call", id), FUNDED_CEILING_MICROS);
  await db.transaction(async (tx) => {
    const head = await tx.get<{ readonly callIds: readonly string[] }>(studioStageCallsHeadPath(ADDRESS, stageId));
    const previousBudget = await tx.get(budget.path);
    for (const [index, shotId] of shotIds.entries()) {
      tx.set(studioStageNotePath(ADDRESS, stageId, noteIds[index]!), {
        schemaVersion: 1, id: noteIds[index]!, productionId: ADDRESS.productionId, stageId, madeOn: { version: 1, bindingDigest: binding.digest },
        anchor: { kind: "object", objectId: shotId, digest: studioDigest({ picture: shotId }) }, author: OWNER, body: `Change ${shotId}.`, createdAt,
      });
    }
    tx.set(studioStageNotesHeadPath(ADDRESS, stageId), { format: STUDIO_STAGE_NOTE_HEAD_FORMAT, productionId: ADDRESS.productionId, stageId, notes: noteIds.map((noteId) => ({ id: noteId, answer: false, withdrawal: false })) });
    tx.set(studioStageCallPath(ADDRESS, stageId, id), { schemaVersion: 1, id, productionId: ADDRESS.productionId, stageId, call: "send_back", binding, version: 1, noteIds, actor: OWNER, createdAt });
    tx.set(studioStageCallsHeadPath(ADDRESS, stageId), { format: STUDIO_STAGE_CALL_HEAD_FORMAT, productionId: ADDRESS.productionId, stageId, callIds: [...new Set([...(head?.callIds ?? []), id])] });
    if (options.unpriced) {
      if (previousBudget !== null) tx.delete(budget.path);
    } else if (previousBudget === null) tx.create(budget.path, budget.value);
  });
  return id;
}

/** The checks the registry will hold once the measure lane merges, stood in: each outstanding free gate action passes. */
export const passGates: NonNullable<StudioProductionDeps["runGates"]> = async (rt, address) => {
  for (const action of await outstandingStudioActions(rt.db, address)) {
    if (action.kind !== STUDIO_GATE_ACTION_KIND) continue;
    const production = await studioProduction(rt.db, address);
    const lease = await claimAction(rt.db, action.id, production.revision, address);
    await finishStudioGateAction(rt.db, address, { lease, expectedRevision: production.revision, outcome: { result: "pass", evidenceId: action.id, instrumentAvailable: true, detail: "stood in" } }, OPTIONS);
  }
};
export const DEPS: StudioProductionDeps = { runGates: passGates };

/** What the sweep does with one enqueued generation: claim it, execute it, poll an acknowledged job to its end. */
export async function runAction(db: StateDatabase, runtime: Runtime, actionId: string, address: StudioAddress = ADDRESS) {
  const production = await studioProduction(db, address);
  const lease = await claimAction(db, actionId, production.revision, address);
  let finished = await executeStudioGeneration(db, address, { lease, expectedRevision: production.revision }, runtime);
  for (let resume = 0; resume < 5 && finished.outcome.outcome === "waiting_provider"; resume += 1) {
    const again = await claimAction(db, actionId, finished.production.revision, address);
    finished = await executeStudioGeneration(db, address, { lease: again, expectedRevision: finished.production.revision }, runtime);
  }
  return finished;
}

export async function payloadOf(db: StateDatabase, actionId: string, address: StudioAddress = ADDRESS): Promise<StudioGenerateActionPayload> {
  const action = await db.get<Action>(hostedActionPath(address.accountId, actionId));
  return action!.payload as unknown as StudioGenerateActionPayload;
}

/** `address` is the production the world lives in: F3's own unless a lane seeds the production under another account. */
export interface World { readonly db: StateDatabase; readonly release: StudioGateRelease; readonly rt: StudioRuntime; readonly runtime: Runtime; readonly address?: StudioAddress }

/** The production a world lives in. */
export const addressOf = (world: Pick<World, "address">): StudioAddress => world.address ?? ADDRESS;

/** The world every test starts from: F3 with the intent gates passed. The driver locks it. */
export async function acceptedWorld(options: { readonly ownerAccountId?: string; readonly substitutions?: F3Substitutions } = {}): Promise<World> {
  const { db, release } = await seedWorld(options);
  await passIntentGates(db, release, options.ownerAccountId === undefined ? OWNER : person(options.ownerAccountId));
  return { db, release, rt: studioRuntime(db, release), runtime: runtimeOf(release, spend, new RoutedTransport(spend, variedStills())) };
}

/** One call of the driver, then the one action it enqueued run to its end, the way finished work brings the next call. */
export async function makeNext(world: World): Promise<{ readonly shotId: string; readonly artifact: string } | null> {
  const stepped = await driveStudioProduction(world, DEPS);
  if (stepped.enqueued.length === 0) return null;
  const payload = await payloadOf(world.db, stepped.enqueued[0]!, addressOf(world));
  const finished = await runAction(world.db, world.runtime, stepped.enqueued[0]!, addressOf(world));
  if (finished.outcome.outcome !== "result") throw new Error(`the action of ${payload.shotId} ended ${finished.outcome.outcome}`);
  return { shotId: payload.shotId, artifact: payload.artifact };
}

/** Makes whatever is due, one action per call, until the driver enqueues nothing. Returns the payloads in the order they were made. */
export async function makeAll(world: World, deps: StudioProductionDeps): Promise<readonly StudioGenerateActionPayload[]> {
  const made: StudioGenerateActionPayload[] = [];
  for (let turn = 0; turn < 16; turn += 1) {
    const stepped = await driveStudioProduction(world, deps);
    if (stepped.enqueued.length === 0) break;
    const finished = await runAction(world.db, world.runtime, stepped.enqueued[0]!, addressOf(world));
    if (finished.outcome.outcome !== "result") throw new Error(`an action ended ${finished.outcome.outcome}`);
    made.push(await payloadOf(world.db, stepped.enqueued[0]!, addressOf(world)));
  }
  return made;
}

/** The review versions of the still stage: the intent reviews of the world are not rounds. */
export function stillRounds(view: StudioProductionView) {
  return view.review.versions.filter((record) => record.version.stage === "still");
}

/** Every still made, one round opened over all of them: the point the still decision starts from. */
export async function stillRoundOpen(world: World): Promise<void> {
  await acceptStage(world.db, "references");
  await acceptStage(world.db, "shot-plan");
  for (let turn = 0; turn < F3_SHOT_IDS.length; turn += 1) await makeNext(world);
  await driveStudioProduction(world, DEPS);
}

/** Every still made and approved by one vector, then every take made, repairs included: the point the take round starts from. */
export async function takesMade(world: World, deps: StudioProductionDeps): Promise<readonly StudioGenerateActionPayload[]> {
  await acceptStage(world.db, "references");
  await acceptStage(world.db, "shot-plan");
  const stills = (await makeAll(world, deps)).map((payload) => `${payload.artifact}:${payload.shotId}`);
  const expected = F3_SHOT_IDS.map((shotId) => `shot-still:${shotId}`);
  if (JSON.stringify(stills) !== JSON.stringify(expected)) throw new Error(`the stills were made as ${stills.join(",")}`);
  await decide(world.db, world.release, APPROVER, await latestVersion(world.db), { vector: F3_SHOT_IDS.map((shotId) => ({ shotId, decision: "approve" as const })) });
  return makeAll(world, deps);
}

/** A deciding size failure with its measurement: the words of a repair come only from a measured failure. */
export const SIZE_CHECK: StudioInstrumentCheck = {
  instrument: "container-facts-ffprobe", check: "size", result: "fail", reasons: ["wrong_size"],
  measured: { command: ["ffprobe"], input: ["take/SH02/1"], sha256: `sha256:${"a".repeat(64)}`, values: { w: 1024, h: 576, W: 1920, H: 1080 }, ran: "2026-11-12T00:00:00.000Z", tool: "ffprobe", toolVersion: "1", read: null },
};
export const SIZE_LINE = "Size: It is 1024 by 576; the plan asks for 1920 by 1080.";

/** The same measured size failure on a still, as the still instrument reports it. */
export const STILL_SIZE_CHECK: StudioInstrumentCheck = {
  instrument: "still-decode-dimensions", check: "size", result: "fail", reasons: ["wrong_size"],
  measured: { command: ["ffprobe"], input: ["shot-still/SH02/1"], sha256: `sha256:${"b".repeat(64)}`, values: { w: 1024, h: 576, W: 1920, H: 1080 }, ran: "2026-11-12T00:00:00.000Z", tool: "ffprobe", toolVersion: "1", read: null },
};

/** The free checks stood in, with one shot's first `times` checks of one gate failing on a measured size. */
function failingChecks(gate: "still" | "technical", check: StudioInstrumentCheck, shotId: string, times: number): NonNullable<StudioProductionDeps["runGates"]> {
  let failures = 0;
  return async (rt, address) => {
    for (const action of await outstandingStudioActions(rt.db, address)) {
      if (action.kind !== STUDIO_GATE_ACTION_KIND) continue;
      const payload = action.payload;
      if (payload === null || typeof payload !== "object" || Array.isArray(payload)) continue;
      const failing = failures < times && payload["unitId"] === `shot/${shotId}` && payload["gate"] === gate;
      if (failing) failures += 1;
      const production = await studioProduction(rt.db, address);
      const lease = await claimAction(rt.db, action.id, production.revision, address);
      await finishStudioGateAction(rt.db, address, {
        lease, expectedRevision: production.revision, outcome: failing
          ? { result: "fail", evidenceId: action.id, instrumentAvailable: true, detail: "wrong_size", checks: [check] }
          : { result: "pass", evidenceId: action.id, instrumentAvailable: true, detail: "stood in" }
      }, OPTIONS);
    }
  };
}

/** One shot's first `times` technical checks fail on a measured size. */
export const failTechnical = (shotId: string, times: number) => failingChecks("technical", SIZE_CHECK, shotId, times);

/** One shot's first `times` still checks fail on a measured size. */
export const failStill = (shotId: string, times: number) => failingChecks("still", STILL_SIZE_CHECK, shotId, times);

/** The class caps of the world, written again: how a test moves a cap after something was pinned or held. */
export async function setOperationCaps(db: StateDatabase, caps: Readonly<Record<string, number>>, revision: number): Promise<void> {
  await db.transaction(async (tx) => {
    tx.set(operationClassSettingsPath(ACCOUNT), { schemaVersion: 1, revision, classes: Object.fromEntries(Object.entries(caps).map(([key, cap]) => [key, { maxOperationMicroUsd: cap }])) });
  });
}

/** F3 with every still made, one sent back twice: its budget of four is used, so the call is on Shot review. The owner is a person of the account. */
export async function exhaustedStillWorld() {
  const world = await acceptedWorld({ ownerAccountId: ACCOUNT });
  const owner = person(ACCOUNT);
  await world.db.transaction(async (tx) => {
    tx.create(`studioAccounts/${ACCOUNT}`, { format: "studio-account-v1", email: "owner@example.test" });
    tx.set(studioTitlePath(ACCOUNT, ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: "The escalation" });
  });
  // The catalog's unknown identities stood in, so a model of another family can be offered beside the failed one.
  const identity = (id: string) => ({ value: { id, name: id }, source: { kind: "price_index" as const, observedAt: "2026-11-11" } });
  const entries = loadProviderCatalog().entries.map((entry) => ({ ...entry, identity: "value" in entry.identity ? entry.identity : identity(`${entry.provider}:${entry.model}`) }));
  const rt: StudioRuntime = { ...world.rt, catalog: entries };
  const reads = { release: world.release, agentGrants: [] };
  await acceptStage(world.db, "references");
  await acceptStage(world.db, "shot-plan");
  await makeAll(world, DEPS);
  await decide(world.db, world.release, APPROVER, await latestVersion(world.db), { vector: F3_SHOT_IDS.map((shotId) => shotId === "SH03" ? { shotId, decision: "reject" as const, reason: "The hand is wrong." } : { shotId, decision: "approve" as const }) });
  const made = (await makeAll(world, DEPS)).map((payload) => `${payload.artifact}:${payload.shotId}`);
  if (JSON.stringify(made) !== JSON.stringify(["take:SH01", "take:SH02", "take:SH04", "shot-still:SH03"])) throw new Error(`the production made ${made.join(",")}`);
  await decide(world.db, world.release, APPROVER, await latestVersion(world.db), { vector: [{ shotId: "SH03", decision: "reject", reason: "The light is wrong." }] });
  return { world, owner, rt, reads };
}

/**
 * One delivery of the driver the way the production port makes it. A call that ran a check ends there (K19: it stops at its first
 * outbox write), and the finished check is delivered under the same act as the next call, so this calls again until a generation is
 * queued or nothing is due. It returns the last call's result.
 */
export async function driveStudioProduction(world: World, deps: StudioProductionDeps, act: StudioProductionAct = WORK): Promise<StudioProductionStepResult> {
  for (let call = 0; call < 16; call += 1) {
    const stepped = await advanceStudioProduction(world.rt, addressOf(world), act, deps);
    if (stepped.enqueued.length > 0 || !stepped.opened.some((item) => item.startsWith("gate:"))) return stepped;
  }
  throw new Error("the driver kept running checks");
}

/** What each shot's generation ended as and the act it ran under, one call of the driver and one run of its action at a time. */
export async function runCalls(world: World, first: StudioProductionAct, calls: number) {
  const ended: Record<string, string> = {};
  const under: Record<string, unknown> = {};
  for (let call = 0; call < calls; call += 1) {
    const stepped = await advanceStudioProduction(world.rt, addressOf(world), call === 0 ? first : WORK, DEPS);
    if (stepped.enqueued.length === 0) {
      // A call that ran a check ends there; the finished check brings the next call.
      if (stepped.opened.some((item) => item.startsWith("gate:"))) continue;
      break;
    }
    const payload = await payloadOf(world.db, stepped.enqueued[0]!, addressOf(world));
    under[`${payload.artifact}:${payload.shotId}`] = payload.authority;
    ended[`${payload.artifact}:${payload.shotId}`] = (await runAction(world.db, world.runtime, stepped.enqueued[0]!, addressOf(world))).outcome.outcome;
  }
  return { ended, under };
}

/** F3 owned by the account's own person, with the account and the title its pages name. */
export async function ownedWorld(): Promise<World & { readonly owner: ReturnType<typeof person> }> {
  const world = await acceptedWorld({ ownerAccountId: ACCOUNT });
  await world.db.transaction(async (tx) => {
    tx.create(`studioAccounts/${ACCOUNT}`, { format: "studio-account-v1", email: "owner@example.test" });
    tx.set(studioTitlePath(ACCOUNT, ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: "The held step" });
  });
  return { ...world, owner: person(ACCOUNT) };
}

/**
 * F3 with the still cap taken away: SH01's still is made from the board and costs nothing, the generated shots' are held. `first` is what
 * the first calls ended as. The cap is put back unless `restore` is false.
 */
export async function stillsHeldWorld(options: { readonly restore?: boolean } = {}) {
  const world = await ownedWorld();
  await acceptStage(world.db, "references");
  await setOperationCaps(world.db, { "shot-video": 8_000_000 }, 2);
  const accepted = { kind: "stage_call", stageId: "references", callId: "call_references" } as const;
  const first = await runCalls(world, accepted, 12);
  if (options.restore !== false) await setOperationCaps(world.db, { "shot-still": 1_000_000, "shot-video": 8_000_000 }, 3);
  return { world, first, accepted };
}

/** F3 with every still approved and the take cap taken away: SH01's take is a composite and costs nothing, the generated shots' are held. */
export async function takesHeldWorld(options: { readonly restore?: boolean } = {}) {
  const world = await ownedWorld();
  await acceptStage(world.db, "references");
  await acceptStage(world.db, "shot-plan");
  await makeAll(world, DEPS);
  await decide(world.db, world.release, APPROVER, await latestVersion(world.db), { vector: F3_SHOT_IDS.map((shotId) => ({ shotId, decision: "approve" as const })) });
  await setOperationCaps(world.db, { "shot-still": 1_000_000 }, 2);
  const first = await runCalls(world, WORK, 12);
  if (options.restore !== false) await setOperationCaps(world.db, { "shot-still": 1_000_000, "shot-video": 8_000_000 }, 3);
  return { world, first };
}

/** The world's runtime with the production port installed, as the server's is. */
export const served = (world: World, deps: StudioProductionDeps = DEPS): StudioRuntime => ({ ...world.rt, production: createStudioProductionPort(deps) });

/** The Sources cards the owner of the world is shown, by shot: the Try again on a held step is read from the page's own view. */
export async function sourcesCards(world: World & { readonly owner: ReturnType<typeof person> }) {
  const view = await readStudioStageView(world.rt, ADDRESS, world.owner, "sources", { reads: { release: world.release, agentGrants: [] }, hasPasskey: true, timeZone: "UTC" });
  const block = view.made.kind === "table" ? view.made.blocks.find((item) => item.type === "stills") : undefined;
  if (block === undefined || block.type !== "stills") throw new Error("Sources shows no stills");
  return new Map(block.cards.map((card) => [card.shotId, card] as const));
}

/**
 * A hold the owner released with a Resume that names only `named`, as a Resume without the plan update names nothing: the production is
 * active under the new hold, and work made before it is held for a later Resume.
 */
export async function releaseHold(world: World, named: readonly StudioResumeGate[] = []): Promise<string> {
  const holdId = randomUUID();
  const previewDigest = studioDigest(`release ${holdId}`);
  const at = new Date(clock()).toISOString();
  const by = { kind: "person" as const, accountId: ADDRESS.accountId };
  await world.db.transaction(async (tx) => {
    tx.set(studioResumeHoldPath(ADDRESS), {
      format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: at, archivedBy: by, source: { kind: "archive_act", id: `archive-${holdId}` },
      state: "released", wake: "done", release: { previewDigest, at, by },
    });
    tx.create(studioResumeActPath(ADDRESS, holdId), {
      format: "studio-resume-act-v2", act: "resume", holdId, previewDigest, at, by, approvedHeadroomMicros: 0,
      journal: [], afterWork: [], rendererWaits: [], agentWork: [], instrumentGates: named,
    });
  });
  return holdId;
}

/**
 * A gate of one shot's still, written before any hold and never run: pending, unclaimed and unpaid, and made under no hold, so a hold
 * released afterwards that does not name it leaves it held for a later Resume. Its payload reads as one the driver writes: a free
 * instrument check, or (`authority: "agent"`) an agent's read, which the driver does not own and does not wait for.
 */
export async function leaveHeldCheck(world: World, shotId = "SH01", authority: "instrument" | "agent" = "instrument"): Promise<Action> {
  const digest = studioDigest("left by a Resume");
  const id = authority === "instrument" ? `left-by-a-resume-${shotId}` : `left-by-an-agent-${shotId}`;
  const action: Action = {
    id, productionId: ADDRESS.productionId, kind: STUDIO_GATE_ACTION_KIND, paid: false,
    payload: {
      format: STUDIO_GATE_ACTION_FORMAT, unitId: `shot/${shotId}`, unitKind: "shot", gate: "still", authority, ...(authority === "instrument" ? { cost: "free" } : {}),
      binding: { artifactDigest: digest, inputDigest: digest, rubricDigest: digest, configDigest: digest, controlDigest: digest, implementationDigest: digest },
      planRevision: 1, planDigest: digest,
    } as Json,
    fingerprint: id, status: "pending", epoch: 0, owner: null, claimId: null, expiresAtMs: null, createdAtMs: clock(), updatedAtMs: clock(), result: null,
  };
  await world.db.transaction(async (tx) => { tx.set(hostedActionPath(ACCOUNT, action.id), action); });
  return action;
}
