import { afterEach, describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { writeStudioArtifact } from "../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { recompileStudioPlan, replanStudioProduction } from "../../../packages/pipeline/src/hosted/studio/controller.ts";
import { outstandingStudioActions, StudioQuotedTargetMoved } from "../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { requestStudioChange } from "../../../packages/pipeline/src/hosted/studio/change.ts";
import { sendStudioChange } from "../../../packages/pipeline/src/hosted/studio/change-quote.ts";
import { STUDIO_STARTER } from "../../../packages/pipeline/src/hosted/studio/starter.ts";
import { loadStudioStageRegistry } from "../../../packages/pipeline/src/hosted/studio/stage-registry.ts";
import type { StudioStageChangeScope } from "../../../packages/core/src/studio/stage.ts";
import { studioMoney, type StudioStageView } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import type { StudioChangeRequestView } from "../../../packages/pipeline/src/hosted/studio/change-quote.ts";
import { STUDIO_CHANGE_SEND_READINESS_FORMAT, studioChangeSendReadinessPath } from "../../../packages/pipeline/src/hosted/studio/change-send-index.ts";
import { studioChangeSendPath, type StudioChangeInterpreter, type StudioChangeSendMarker } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { STUDIO_INTERPRET_ACTION_KIND } from "../../../packages/pipeline/src/hosted/studio/kind.ts";
import { ownerActConsumedPath } from "../../../packages/pipeline/src/hosted/studio/owner-act-paths.ts";
import { hostedOperationId } from "../../../packages/pipeline/src/hosted/operation-state.ts";
import { hostedProductionPath, ProductionRepository, StateConflict, type Json, type StateDatabase, type StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { STUDIO_RESUME_HOLD_FORMAT, studioResumeHoldPath } from "../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import { literalReplace, scriptedInterpreter } from "../../../packages/pipeline/test/studio/fixtures/scripted-interpreter.ts";
import type { FetchHandler } from "../../../packages/providers/test/wire-fakes/kit.ts";
import { fakesWith, requestCounts } from "../../../packages/pipeline/test/studio/fixtures/interpretation-harness.ts";
import { GEMINI_HOST } from "../../../packages/providers/test/wire-fakes/gemini.ts";
import { OPENAI_HOST } from "../../../packages/providers/test/wire-fakes/openai.ts";
import { studioRuntimeOf } from "../server/app.ts";
import { startStudioLocalStack, type StudioLocalStack } from "../server/local-stack.ts";
import { testBundleDirectory } from "./bundle.ts";
import { createProduction, enrollPasskey, jsonOf, LISTED, LITERAL_TEXT, OTHER_LISTED, pagesOf, readyProduction, send, signIn, textOf, type Session } from "./integration-change-support.ts";
import type { SoftwareAuthenticator } from "./software-authenticator.ts";
import { completePlanAssessment } from "../../../packages/pipeline/test/studio/fixtures/plan-agent.ts";

const started: StudioLocalStack[] = [];
afterEach(async () => { for (const stack of started.splice(0)) await stack.close(); });
function tracking(memory: MemoryStateDatabase) {
 let count = 0;
 let failMarker = false;
 let reservations = 0;
 let markers = 0;
 let completedMarkers = 0;
 const hooks: { afterActionIndex?: () => Promise<void>; afterActionList?: () => Promise<void>; afterReservation?: () => Promise<void> } = {};
 const markerWrite = (path: string, value: unknown): void => {
  if (!path.endsWith("/sent/current") || typeof value !== "object" || value === null || !("result" in value)) return;
  if (failMarker) {
   failMarker = false;
   throw new Error("injected marker write failure");
  }
  completedMarkers += 1;
 };
 // The starter guard takes only a MemoryStateDatabase, so the counting sits on one that forwards every call to `memory`.
 class CountingDatabase extends MemoryStateDatabase {
  override get<T>(path: string): Promise<T | null> {
   return memory.get<T>(path);
  }
  override async listActions(accountKey: string, productionId?: string) {
   const actions = await memory.listActions(accountKey, productionId);
   await hooks.afterActionList?.();
   return actions;
  }
  override async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
   let createdIndex = false;
   let createdReservation = false;
   const result = await memory.transaction((tx) => {
    const wrapped = {
     get: <T>(path: string) => tx.get<T>(path),
     create: <T>(path: string, value: T) => {
      if (path.includes("/actionOperationIndexes/") && !path.includes("/members/")) createdIndex = true;
      markerWrite(path, value);
      if (path.includes("/reservations/")) { reservations += 1; createdReservation = true; }
      if (path.endsWith("/sent/current")) markers += 1;
      count += 1;
      tx.create(path, value);
     },
     set: <T>(path: string, value: T) => { markerWrite(path, value); count += 1; tx.set(path, value); },
     delete: (path: string) => {
      count += 1;
      const remove = (tx as StateTransaction & { delete(path: string): void }).delete;
      remove.call(tx, path);
     },
    };
    return body(wrapped);
   });
   if (createdIndex) await hooks.afterActionIndex?.();
   if (createdReservation) await hooks.afterReservation?.();
   return result;
  }
 }
 const db = new CountingDatabase();
 return { db, hooks, writes: () => count, reservations: () => reservations, markers: () => markers, completedMarkers: () => completedMarkers, failNextMarker: () => { failMarker = true; } };
}


async function world(ready = true, options: { readonly testOnlySimulatedHoldWriterCutover?: boolean } = {}) {
 const memory = new MemoryStateDatabase();
 const counted = tracking(memory);
 const fakes = fakesWith();
 const hooks: { beforeCount?: () => Promise<void> } = {};
 const wrap = (fetch: FetchHandler): FetchHandler => async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  if (url.endsWith("/input_tokens") || url.endsWith(":countTokens")) await hooks.beforeCount?.();
  return fetch(input, init);
 };
 const stack = await startStudioLocalStack({
  db: counted.db, accounts: [LISTED, OTHER_LISTED], bundleDir: await testBundleDirectory(),
  ...(options.testOnlySimulatedHoldWriterCutover === true ? { testOnlySimulatedHoldWriterCutover: async () => true } : {}),
  wireFakes: [{ host: OPENAI_HOST, fetch: wrap(fakes.openai.fetch) }, { host: GEMINI_HOST, fetch: wrap(fakes.gemini.fetch) }]
 });
 started.push(stack);
 const session = await signIn(stack, LISTED);
 let productionId: string;
 let auth: SoftwareAuthenticator | null = null;
 if (ready) {
  auth = await enrollPasskey(stack, session);
  productionId = await readyProduction(stack, session, auth, `quote-${crypto.randomUUID()}`);
 } else productionId = await createProduction(stack, session, `quote-${crypto.randomUUID()}`);
 return { memory, counted, fakes, hooks, stack, session, productionId, auth };
}
const changesPath = (id: string) => `/api/studio/productions/${id}/changes`;
const requestPath = (id: string, requestId: string) => `/api/studio/productions/${id}/requests/${requestId}`;
const body = { stageId: "pages", artifactId: "script", baseRevision: 1, text: LITERAL_TEXT };

async function quote(stack: StudioLocalStack, session: Session, productionId: string) {
 const reply = await send(stack, "POST", changesPath(productionId), { ...session, json: body });
 expect(reply.status).toBe(200);
 expect(Reflect.get(jsonOf(reply) as object, "kind")).toBe("quoted");
 const requestId = textOf(reply, "requestId");
 const read = await send(stack, "GET", requestPath(productionId, requestId), { cookie: session.cookie });
 expect(read.status).toBe(200);
 return { requestId, view: jsonOf(read) as StudioChangeRequestView };
}
async function sendQuote(stack: StudioLocalStack, session: Session, productionId: string, requestId: string) {
 return send(stack, "POST", `${requestPath(productionId, requestId)}/send`, { ...session, json: {} });
}
async function writeScript(memory: MemoryStateDatabase, session: Session, productionId: string, artifactId: string, baseRevision: number | null) {
 const source = STUDIO_STARTER.documents.find((item) => item.artifactId === "script");
 if (source === undefined) throw new Error("starter has no script");
 const content = JSON.parse(JSON.stringify(source.content).replace("Morning reaches the harbor.", "Evening reaches the harbor.")) as Json;
 await writeStudioArtifact(memory, { lineage: { from: "human_input" },
  accountId: session.accountId, productionId, artifactId, type: "script", baseRevision,
  content, author: { kind: "person", accountId: session.accountId }, origin: "change_request", proposalId: "prop_fixture", summary: "A revised script"
 });
}

function proposalPaths(memory: MemoryStateDatabase, address: { readonly accountId: string; readonly productionId: string }): string[] {
 const documents: unknown = Reflect.get(memory, "documents");
 if (!(documents instanceof Map)) throw new Error("no document map");
 const prefix = `${hostedProductionPath(address.accountId, address.productionId)}/proposals/`;
 return [...documents.keys()].filter((path): path is string => typeof path === "string" && path.startsWith(prefix)).sort();
}

/** What the Stop waiting helpers read from a world. */
interface LossWorld {
 readonly memory: MemoryStateDatabase;
 readonly counted: { readonly db: StateDatabase };
 readonly stack: StudioLocalStack;
 readonly session: Session;
 readonly productionId: string;
 readonly auth: SoftwareAuthenticator | null;
}

/**
 * A request whose paid answer was not saved, as a send from before answers were saved leaves one: its process stops after
 * the paid action finished and before its proposal, the answer it saved is removed, and its claim's lease is run out (the
 * stack's clock is real and its lease 30 seconds, so this stands in for the wait).
 */
async function lostRequest(w: LossWorld): Promise<string> {
 const { requestId } = await quote(w.stack, w.session, w.productionId);
 const address = { accountId: w.session.accountId, productionId: w.productionId };
 let stopped = false;
 const halt = (): void => { if (stopped) throw new Error("process stopped"); };
 const finished = (path: string, value: unknown): boolean => path.includes("/actions/") && typeof value === "object" && value !== null
  && Reflect.get(value, "kind") === STUDIO_INTERPRET_ACTION_KIND && Reflect.get(value, "status") === "succeeded";
 const crashing: StateDatabase = {
  get: <T>(path: string) => { halt(); return w.counted.db.get<T>(path); },
  listActions: (account, production) => { halt(); return w.counted.db.listActions(account, production); },
  transaction: async <T>(work: (tx: StateTransaction) => Promise<T>) => {
   halt();
   let done = false;
   const result = await w.counted.db.transaction((tx) => work({
    get: <V>(path: string) => tx.get<V>(path),
    create: <V>(path: string, value: V) => { done ||= finished(path, value); tx.create(path, value); },
    set: <V>(path: string, value: V) => { done ||= finished(path, value); tx.set(path, value); },
    delete: (path: string) => tx.delete(path),
   }));
   if (done) { stopped = true; throw new Error("process stopped"); }
   return result;
  },
 };
 await expect(sendStudioChange(studioRuntimeOf({ ...w.stack.deps, db: crashing }), address, { person: { kind: "person", accountId: address.accountId }, requestId }))
  .rejects.toThrow("process stopped");
 const operationId = hostedOperationId(w.productionId, `interpret/${requestId}`, 0);
 const answerPath = `${hostedProductionPath(address.accountId, address.productionId)}/changeAnswers/${Buffer.from(operationId).toString("base64url")}`;
 const markerPath = studioChangeSendPath(address.accountId, address.productionId, requestId);
 const marker = await w.memory.get<StudioChangeSendMarker>(markerPath);
 if (marker === null || "result" in marker || marker.state !== "sending") throw new Error("the stopped send left no claim");
 expect(await w.memory.get(answerPath)).not.toBeNull();
 await w.memory.transaction(async (tx) => {
  tx.delete(answerPath);
  tx.set(markerPath, { ...marker, expiresAtMs: Date.now() - 60_000 });
 });
 return requestId;
}

/** Local v2 coverage fixture only, not a writer-cutover or rollback authority. */
async function archiveReady(w: LossWorld): Promise<void> {
 await w.memory.transaction(async (tx) => {
  tx.set(studioChangeSendReadinessPath({ accountId: w.session.accountId, productionId: w.productionId }), {
   format: STUDIO_CHANGE_SEND_READINESS_FORMAT, sourceRevision: "a".repeat(40), verifiedAt: "2026-11-18T00:00:00.000Z",
   coverage: { changeSends: true, reviewMedia: true },
   evidence: { kind: "legacy_inventory", writerDrain: "test-only-drain", inventory: "test-only-inventory" },
  });
 });
}

/** The owner's passkey over a step's challenge, on the stack's origin; `userVerified: false` is a passkey that did not verify the person. */
function signed(w: LossWorld, challenge: string, userVerified = true) {
 if (w.auth === null) throw new Error("no passkey is enrolled");
 return w.auth.assert({ challenge, rpId: w.stack.deps.config.relyingPartyId, origin: w.stack.origin, userVerified });
}

describe("change quote routes", () => {
 test("the stage's target quotes without spending, and send and replay return the same bounded proposal", async () => {
  const w = await world();
  const before = await pagesOf(w.stack, w.session, w.productionId);
  expect(before.change?.target.artifactId).toBe("script");
  const quoted = await quote(w.stack, w.session, w.productionId);
  expect(quoted.view.stageId).toBe("pages");
  expect(quoted.view.target.artifactId).toBe("script");
  expect(quoted.view.text).toBe(LITERAL_TEXT);
  expect(quoted.view.maximumLine).toBe(`At most ${studioMoney(quoted.view.quote.maximumMicros)}`);
  expect(quoted.view.capLine).toBe(`Under the change-interpretation cap of ${studioMoney(quoted.view.quote.capMicros)}`);
  expect(requestCounts(w.fakes).paid).toBe(0);
  const response = await sendQuote(w.stack, w.session, w.productionId, quoted.requestId);
  expect(response.status).toBe(200);
  expect(Reflect.get(jsonOf(response) as object, "kind")).toBe("proposal");
  const proposalId = textOf(response, "proposalId");
  const replay = await sendQuote(w.stack, w.session, w.productionId, quoted.requestId);
  expect(jsonOf(replay)).toEqual({ kind: "proposal", proposalId });
  expect(requestCounts(w.fakes).paid).toBe(1);
  const proposal = await send(w.stack, "GET", `/api/studio/productions/${w.productionId}/proposals/${proposalId}`, { cookie: w.session.cookie });
  expect(proposal.status).toBe(200);
  const details = Reflect.get(jsonOf(proposal) as object, "interpreter") as { reservedMaximumMicros: number; settledMicros: number | null };
  expect(jsonOf(proposal)).toMatchObject({ stageId: "pages", revisionLine: "script revision 1", stageLink: { text: "Script revision 1", path: `/studio/${w.productionId}/pages` } });
  expect(details.reservedMaximumMicros).toBeLessThanOrEqual(quoted.view.quote.maximumMicros);
  expect(details.settledMicros).not.toBeNull();
  expect(details.settledMicros!).toBeLessThanOrEqual(quoted.view.quote.maximumMicros);
  const after = await pagesOf(w.stack, w.session, w.productionId);
  expect(after.spend.spentMicros - before.spend.spentMicros + after.spend.reservedMicros - before.spend.reservedMicros).toBeLessThanOrEqual(quoted.view.quote.maximumMicros);
 });

 test("concurrent sends share one claimed request and one paid proposal", async () => {
  const w = await world();
  const quoted = await quote(w.stack, w.session, w.productionId);
  const entered = Promise.withResolvers<void>();
  const secondCount = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let counts = 0;
  w.hooks.beforeCount = async () => {
   counts += 1;
   if (counts === 1) entered.resolve();
   if (counts === 2) secondCount.resolve();
   await release.promise;
  };
  const first = sendQuote(w.stack, w.session, w.productionId, quoted.requestId);
  await entered.promise;
  const during = await send(w.stack, "GET", requestPath(w.productionId, quoted.requestId), { cookie: w.session.cookie });
  expect((jsonOf(during) as StudioChangeRequestView).inProgress).toEqual({ kind: "in_progress", line: "This request is being interpreted.", links: [] });
  const second = sendQuote(w.stack, w.session, w.productionId, quoted.requestId);
  const winner = await Promise.race([second.then(() => "response" as const), secondCount.promise.then(() => "second_count" as const)]);
  release.resolve();
  const [firstReply, secondReply] = await Promise.all([first, second]);
  expect(winner).toBe("response");
  expect(secondReply.status).toBe(200);
  expect(jsonOf(secondReply)).toEqual({ kind: "in_progress", line: "This request is being interpreted.", links: [] });
  expect(firstReply.status).toBe(200);
  const proposalId = textOf(firstReply, "proposalId");
  expect(requestCounts(w.fakes).paid).toBe(1);
  expect(w.counted.markers()).toBe(1);
  expect(w.counted.completedMarkers()).toBe(1);
  const reread = await send(w.stack, "GET", requestPath(w.productionId, quoted.requestId), { cookie: w.session.cookie });
  expect((jsonOf(reread) as StudioChangeRequestView).sent).toEqual({ kind: "proposal", proposalId });
  expect((jsonOf(reread) as StudioChangeRequestView).inProgress).toBeNull();
  expect(jsonOf(await sendQuote(w.stack, w.session, w.productionId, quoted.requestId))).toEqual({ kind: "proposal", proposalId });
  expect(requestCounts(w.fakes).paid).toBe(1);
 });

 test("an expired unsent claim is reclaimed and its old worker cannot make a paid call", async () => {
  const w = await world();
  const quoted = await quote(w.stack, w.session, w.productionId);
  const person = { kind: "person" as const, accountId: w.session.accountId };
  const address = { accountId: w.session.accountId, productionId: w.productionId };
  const runtime = studioRuntimeOf(w.stack.deps);
  const interpreter = runtime.interpreter;
  if (interpreter === null) throw new Error("expected the hosted interpreter");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const blocked: StudioChangeInterpreter = {
   ...interpreter,
   async interpret(input) {
    entered.resolve();
    await release.promise;
    return interpreter.interpret(input);
   },
  };
  let now = w.stack.deps.clock.now();
  const clock = () => now;
  const first = sendStudioChange({ ...runtime, clock, interpreter: blocked }, address, { person, requestId: quoted.requestId })
   .then((result) => ({ result }), (error: unknown) => ({ error }));
  await entered.promise;
  now += runtime.leaseMs + runtime.maxClockSkewMs + 1;
  let second;
  try {
   second = await sendStudioChange({ ...runtime, clock }, address, { person, requestId: quoted.requestId });
  } finally {
   release.resolve();
  }
  const stale = await first;
  expect(second.kind).toBe("proposal");
  expect("error" in stale).toBe(true);
  expect(requestCounts(w.fakes).paid).toBe(1);
  if (second.kind !== "proposal") throw new Error("expected a proposal");
  expect(jsonOf(await sendQuote(w.stack, w.session, w.productionId, quoted.requestId))).toEqual(second);
  expect(requestCounts(w.fakes).paid).toBe(1);
 });

 test("takeover retires an enqueued unreserved action and leaves replanning unblocked", async () => {
  const w = await world();
  await completePlanAssessment(w.counted.db, { accountId: w.session.accountId, productionId: w.productionId }, "takeover-plan-client", w.stack.deps.clock.now());
  const quoted = await quote(w.stack, w.session, w.productionId);
  const person = { kind: "person" as const, accountId: w.session.accountId };
  const address = { accountId: w.session.accountId, productionId: w.productionId };
  expect(await outstandingStudioActions(w.counted.db, address)).toEqual([]);
  const runtime = studioRuntimeOf(w.stack.deps);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let pause = true;
  w.counted.hooks.afterActionIndex = async () => {
   if (!pause) return;
   pause = false;
   entered.resolve();
   await release.promise;
  };
  let now = w.stack.deps.clock.now();
  const clock = () => now;
  const first = sendStudioChange({ ...runtime, clock }, address, { person, requestId: quoted.requestId })
   .then((result) => ({ result }), (error: unknown) => ({ error }));
  await entered.promise;
  const before = await outstandingStudioActions(w.counted.db, address);
  expect(before.filter((action) => action.kind === "studio.interpret")).toHaveLength(1);
  expect(requestCounts(w.fakes).paid).toBe(0);
  expect(w.counted.reservations()).toBe(0);
  now += runtime.leaseMs + runtime.maxClockSkewMs + 1;
  let second;
  try {
   second = await sendStudioChange({ ...runtime, clock }, address, { person, requestId: quoted.requestId });
  } finally {
   release.resolve();
  }
  const stale = await first;
  expect(second.kind).toBe("proposal");
  expect("error" in stale).toBe(true);
  expect(requestCounts(w.fakes).paid).toBe(1);
  expect(await outstandingStudioActions(w.counted.db, address)).toEqual([]);
  await writeScript(w.memory, w.session, w.productionId, "script", 1);
  const compiled = await recompileStudioPlan(w.counted.db, address, { clock });
  expect(compiled.failures).toEqual([]);
  expect((await replanStudioProduction(w.counted.db, address, { clock })).replanned).toBe(true);
 });

 test("takeover leaves a reserved operation and its running action intact", async () => {
  const w = await world();
  const quoted = await quote(w.stack, w.session, w.productionId);
  const person = { kind: "person" as const, accountId: w.session.accountId };
  const address = { accountId: w.session.accountId, productionId: w.productionId };
  const runtime = studioRuntimeOf(w.stack.deps);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  w.counted.hooks.afterReservation = async () => { entered.resolve(); await release.promise; };
  let now = w.stack.deps.clock.now();
  const clock = () => now;
  const first = sendStudioChange({ ...runtime, clock }, address, { person, requestId: quoted.requestId });
  await entered.promise;
  now += runtime.leaseMs + runtime.maxClockSkewMs + 1;
  let second;
  let statuses: string[] = [];
  let reserved = 0;
  let paid = 0;
  try {
   second = await sendStudioChange({ ...runtime, clock }, address, { person, requestId: quoted.requestId });
   const actions = await outstandingStudioActions(w.counted.db, address);
   statuses = actions.filter((action) => action.kind === "studio.interpret").map((action) => action.status);
   reserved = w.counted.reservations();
   paid = requestCounts(w.fakes).paid;
  } finally {
   release.resolve();
  }
  const result = await first;
  expect(second.kind).toBe("held");
  expect(statuses).toEqual(["running"]);
  expect(reserved).toBe(1);
  expect(paid).toBe(0);
  expect(result.kind).toBe("proposal");
  expect(requestCounts(w.fakes).paid).toBe(1);
  expect(jsonOf(await sendQuote(w.stack, w.session, w.productionId, quoted.requestId))).toEqual(result);
 });

 test("a production change during the action snapshot asks for a retry without claiming or sending", async () => {
  const w = await world();
  const quoted = await quote(w.stack, w.session, w.productionId);
  const address = { accountId: w.session.accountId, productionId: w.productionId };
  const repo = new ProductionRepository(w.memory, address.accountId, { maxClockSkewMs: 0 });
  // The claim reads the production's outstanding actions before anything else of the send (a recovered answer needs no
  // stage read), so the send's first action snapshot is the claim's own: inject a production change on it.
  let moved = false;
  w.counted.hooks.afterActionList = async () => {
   if (moved) return;
   moved = true;
   const production = await repo.getProduction(address.productionId);
   if (production === null) throw new Error("missing production");
   const enqueued = await repo.enqueue({
    productionId: address.productionId, expectedRevision: production.revision,
    nextStatus: "active", nextState: production.state, action: { id: "competing-test-action", kind: "test", paid: false, payload: {} }
   });
   const lease = await repo.claim(address.productionId, enqueued.action.id, enqueued.production.revision, "test", "test-claim", 5000);
   if (lease === null) throw new Error("missing test lease");
   await repo.finish({
    productionId: address.productionId, expectedRevision: enqueued.production.revision, lease,
    outcome: "succeeded", result: {}, nextStatus: "active", nextState: enqueued.production.state
   });
  };
  const first = await sendQuote(w.stack, w.session, w.productionId, quoted.requestId);
  expect(moved).toBe(true);
  expect(jsonOf(first)).toEqual({ kind: "in_progress", line: "The production changed. Send again.", links: [] });
  expect(w.counted.markers()).toBe(0);
  expect(requestCounts(w.fakes).paid).toBe(0);
  const second = await sendQuote(w.stack, w.session, w.productionId, quoted.requestId);
  expect(Reflect.get(jsonOf(second) as object, "kind")).toBe("proposal");
  expect(requestCounts(w.fakes).paid).toBe(1);
 });

 test("an accepted proposal between target check and admission expires the request before reservation", async () => {
  const w = await world();
  const source = STUDIO_STARTER.documents.find((item) => item.artifactId === "script");
  if (source === undefined) throw new Error("starter has no script");
  const person = { kind: "person" as const, accountId: w.session.accountId };
  const address = { accountId: w.session.accountId, productionId: w.productionId };
  const runtime = studioRuntimeOf(w.stack.deps);
  const fake = scriptedInterpreter(() => literalReplace(LITERAL_TEXT, source.content));
  const earlier = await requestStudioChange({ ...runtime, interpreter: fake }, address, { person, artifactId: "script", baseRevision: 1, text: LITERAL_TEXT });
  if (earlier.kind !== "proposal") throw new Error("expected an earlier proposal");
  const quoted = await quote(w.stack, w.session, w.productionId);
  const interpreter = runtime.interpreter;
  if (interpreter === null) throw new Error("expected the hosted interpreter");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const blocked: StudioChangeInterpreter = {
   ...interpreter,
   async interpret(input) {
    entered.resolve();
    await release.promise;
    return interpreter.interpret(input);
   },
  };
  const reservations = w.counted.reservations();
  const pending = sendStudioChange({ ...runtime, interpreter: blocked }, address, { person, requestId: quoted.requestId });
  await entered.promise;
  let accepted;
  try {
   accepted = await send(w.stack, "POST", `/api/studio/productions/${w.productionId}/proposals/${earlier.proposalId}/accept`, { ...w.session, json: {} });
  } finally {
   release.resolve();
  }
  const result = await pending;
  expect(accepted.status).toBe(200);
  expect((await pagesOf(w.stack, w.session, w.productionId)).change?.target.baseRevision).toBe(2);
  expect(result.kind).toBe("proposal");
  if (result.kind !== "proposal") throw new Error("expected an expired proposal");
  const proposal = await send(w.stack, "GET", `/api/studio/productions/${w.productionId}/proposals/${result.proposalId}`, { cookie: w.session.cookie });
  expect(Reflect.get(jsonOf(proposal) as object, "status")).toBe("expired");
  expect(w.counted.reservations()).toBe(reservations);
  expect(requestCounts(w.fakes).paid).toBe(0);
 });

 test("an unrelated conflict or a moved-target error with an unchanged target never records an expired proposal", async () => {
  for (const failure of [new StateConflict("unrelated conflict"), new StudioQuotedTargetMoved()]) {
   const w = await world();
   const quoted = await quote(w.stack, w.session, w.productionId);
   const person = { kind: "person" as const, accountId: w.session.accountId };
   const address = { accountId: w.session.accountId, productionId: w.productionId };
   const runtime = studioRuntimeOf(w.stack.deps);
   if (runtime.interpreter === null) throw new Error("expected the hosted interpreter");
   const before = proposalPaths(w.memory, address);
   const reservations = w.counted.reservations();
   const interpreter: StudioChangeInterpreter = { ...runtime.interpreter, async interpret() { throw failure; } };
   await expect(sendStudioChange({ ...runtime, interpreter }, address, { person, requestId: quoted.requestId })).rejects.toBe(failure);
   expect(proposalPaths(w.memory, address)).toEqual(before);
   expect(w.counted.reservations()).toBe(reservations);
   expect(requestCounts(w.fakes).paid).toBe(0);
  }
 });

 test("a replaced claim or a paused epoch after a moved-target error cannot commit an expired proposal", async () => {
  for (const boundary of ["claim", "pause"] as const) {
   const w = await world();
   const quoted = await quote(w.stack, w.session, w.productionId);
   const person = { kind: "person" as const, accountId: w.session.accountId };
   const address = { accountId: w.session.accountId, productionId: w.productionId };
   const runtime = studioRuntimeOf(w.stack.deps);
   const upstream = runtime.interpreter;
   if (upstream === null) throw new Error("expected the hosted interpreter");
   const markerPath = studioChangeSendPath(address.accountId, address.productionId, quoted.requestId);
   const before = proposalPaths(w.memory, address);
   const reservations = w.counted.reservations();
   let injected = false;
   const interpreter: StudioChangeInterpreter = {
    ...upstream,
    async interpret(input) {
     await writeScript(w.memory, w.session, w.productionId, "script", 1);
     let error: unknown;
     try { await upstream.interpret(input); } catch (caught) { error = caught; }
     if (!(error instanceof StudioQuotedTargetMoved)) throw new Error("expected the actual moved-target error");
     await w.memory.transaction(async (tx) => {
      const marker = await tx.get<StudioChangeSendMarker>(markerPath);
      if (marker === null || "result" in marker || marker.state !== "sending") throw new Error("missing send claim");
      if (boundary === "claim") tx.set(markerPath, { ...marker, claimId: "replacement-claim" });
      else tx.set(studioResumeHoldPath(address), {
       format: STUDIO_RESUME_HOLD_FORMAT, holdId: "12345678-1234-4123-8123-123456789abc",
       archivedAt: new Date().toISOString(), archivedBy: person, source: { kind: "legacy_archive_entry" }, state: "held",
      });
     });
     injected = true;
     throw error;
    },
   };
   const pending = sendStudioChange({ ...runtime, interpreter }, address, { person, requestId: quoted.requestId });
   if (boundary === "claim") expect(await pending).toMatchObject({ kind: "in_progress" });
   else await expect(pending).rejects.toThrow("production_paused");
   expect(injected).toBe(true);
   const marker = await w.memory.get<StudioChangeSendMarker>(markerPath);
   expect(marker).toMatchObject(boundary === "claim" ? { state: "sending", claimId: "replacement-claim" } : { state: "sending" });
   expect(marker).not.toHaveProperty("result");
   expect(proposalPaths(w.memory, address)).toEqual(before);
   expect(w.counted.reservations()).toBe(reservations);
   expect(requestCounts(w.fakes).paid).toBe(0);
  }
 });

 test("a held quote writes nothing and never sends", async () => {
  const w = await world(false);
  const writes = w.counted.writes();
  const response = await send(w.stack, "POST", changesPath(w.productionId), { ...w.session, json: body });
  expect(response.status).toBe(200);
  const held = jsonOf(response) as { kind: string; reason: string; detail: string; line: string; links: unknown };
  expect(held).toMatchObject({ kind: "held", reason: "spend_refused", line: "This would go over a spending limit.", links: [{ text: "spending limit", path: "/account/limits" }] });
  expect(held.line).not.toContain(held.detail);
  expect(w.counted.writes()).toBe(writes);
  expect(requestCounts(w.fakes).paid).toBe(0);
 });

 test("a held send keeps the quote and sends nothing", async () => {
  const w = await world();
  const quoted = await quote(w.stack, w.session, w.productionId);
  for (let i = 0; i < 20; i += 1) {
   w.fakes.openai.inject("openai.input-tokens", { kind: "status", status: 401 });
   w.fakes.gemini.inject("gemini.count-tokens", { kind: "status", status: 401 });
  }
  const reservations = w.counted.reservations();
  const response = await sendQuote(w.stack, w.session, w.productionId, quoted.requestId);
  expect(response.status).toBe(200);
  const held = jsonOf(response) as { kind: string; reason: string; detail: string; line: string; links: unknown };
  expect(held).toMatchObject({ kind: "held", reason: "credential_unavailable", line: "A key this needs is missing or was changed.", links: [{ text: "key", path: "/account/keys" }] });
  expect(held.line).not.toContain(held.detail);
  expect(w.counted.reservations()).toBe(reservations);
  const view = await send(w.stack, "GET", requestPath(w.productionId, quoted.requestId), { cookie: w.session.cookie });
  expect((jsonOf(view) as StudioChangeRequestView).sent).toBeNull();
  expect((jsonOf(view) as StudioChangeRequestView).inProgress).toBeNull();
  expect(requestCounts(w.fakes).paid).toBe(0);
 });

 test("a moved target is refused before a quote and produces an expired proposal after a quote", async () => {
  const w = await world();
  const quoted = await quote(w.stack, w.session, w.productionId);
  await writeScript(w.memory, w.session, w.productionId, "script", 1);
  expect((await pagesOf(w.stack, w.session, w.productionId)).change?.target.baseRevision).toBe(2);
  const writes = w.counted.writes();
  const old = await send(w.stack, "POST", changesPath(w.productionId), { ...w.session, json: body });
  expect(old.status).toBe(409);
  expect(jsonOf(old)).toEqual({ error: "expired" });
  expect(w.counted.writes()).toBe(writes);
  const response = await sendQuote(w.stack, w.session, w.productionId, quoted.requestId);
  expect(response.status).toBe(200);
  const proposalId = textOf(response, "proposalId");
  const proposal = await send(w.stack, "GET", `/api/studio/productions/${w.productionId}/proposals/${proposalId}`, { cookie: w.session.cookie });
  expect(Reflect.get(jsonOf(proposal) as object, "status")).toBe("expired");
  expect(jsonOf(await sendQuote(w.stack, w.session, w.productionId, quoted.requestId))).toEqual({ kind: "proposal", proposalId });
  expect(requestCounts(w.fakes).paid).toBe(0);
 });

 test("an increased price produces a new quote instead of a paid send", async () => {
  const w = await world();
  const initial = await quote(w.stack, w.session, w.productionId);
  for (let i = 0; i < 20; i += 1) {
   w.fakes.openai.inject("openai.input-tokens", { kind: "status", status: 200, body: { object: "response.input_tokens", input_tokens: 50_000 } });
   w.fakes.gemini.inject("gemini.count-tokens", { kind: "status", status: 200, body: { totalTokens: 50_000 } });
  }
  const response = await sendQuote(w.stack, w.session, w.productionId, initial.requestId);
  expect(response.status).toBe(200);
  expect(Reflect.get(jsonOf(response) as object, "kind")).toBe("requoted");
  const requestId = textOf(response, "requestId");
  expect(requestId).not.toBe(initial.requestId);
  const view = jsonOf(await send(w.stack, "GET", requestPath(w.productionId, requestId), { cookie: w.session.cookie })) as StudioChangeRequestView;
  expect(view.quote.maximumMicros).toBeGreaterThan(initial.view.quote.maximumMicros);
  expect(view.requoteLine).toBe("The price changed since the last quote.");
  expect(jsonOf(await sendQuote(w.stack, w.session, w.productionId, initial.requestId))).toEqual({ kind: "requoted", requestId });
  expect(requestCounts(w.fakes).paid).toBe(0);
 });

 test("an unknown send is refused on replay and never reaches the provider again", async () => {
  const w = await world();
  const quoted = await quote(w.stack, w.session, w.productionId);
  w.fakes.openai.inject("openai.responses", { kind: "network_after_accept" });
  w.fakes.gemini.inject("gemini.generate-content", { kind: "network_after_accept" });
  const first = await sendQuote(w.stack, w.session, w.productionId, quoted.requestId);
  expect(first.status).toBe(409);
  expect(Reflect.get(jsonOf(first) as object, "error")).toBe("submission_unknown");
  expect(requestCounts(w.fakes).paid).toBe(1);
  const reservations = w.counted.reservations();
  expect(reservations).toBe(1);
  const reservedMicros = (await pagesOf(w.stack, w.session, w.productionId)).spend.reservedMicros;
  expect(reservedMicros).toBeGreaterThan(0);
  const second = await sendQuote(w.stack, w.session, w.productionId, quoted.requestId);
  expect(second.status).toBe(409);
  expect(Reflect.get(jsonOf(second) as object, "error")).toBe("submission_unknown");
  expect(requestCounts(w.fakes).paid).toBe(1);
  expect(w.counted.reservations()).toBe(reservations);
  expect((await pagesOf(w.stack, w.session, w.productionId)).spend.reservedMicros).toBe(reservedMicros);
 });

 test("a failed proposal marker after a paid result is not submitted a second time: Send recovers the saved answer", async () => {
  const w = await world();
  const quoted = await quote(w.stack, w.session, w.productionId);
  w.counted.failNextMarker();
  const first = await sendQuote(w.stack, w.session, w.productionId, quoted.requestId);
  expect(first.status).toBe(500);
  expect(requestCounts(w.fakes).paid).toBe(1);
  const second = await sendQuote(w.stack, w.session, w.productionId, quoted.requestId);
  expect(second.status).toBe(200);
  expect(Reflect.get(jsonOf(second) as object, "kind")).toBe("proposal");
  expect(jsonOf(await sendQuote(w.stack, w.session, w.productionId, quoted.requestId))).toEqual(jsonOf(second));
  expect(requestCounts(w.fakes).paid).toBe(1);
 });

 test("another stage and another artifact of the same type are refused before a quote or write", async () => {
  const w = await world();
  await writeScript(w.memory, w.session, w.productionId, "foreign-script", null);
  const writes = w.counted.writes();
  const before = requestCounts(w.fakes);
  for (const changed of [{ ...body, stageId: "brief" }, { ...body, artifactId: "foreign-script" }]) {
   const response = await send(w.stack, "POST", changesPath(w.productionId), { ...w.session, json: changed });
   expect(response.status).toBe(409);
   expect(jsonOf(response)).toEqual({ error: "out_of_scope" });
  }
  expect(w.counted.writes()).toBe(writes);
  expect(requestCounts(w.fakes)).toEqual(before);
  const own = await quote(w.stack, w.session, w.productionId);
  expect(own.view.target.artifactId).toBe("script");
 });
 test("shot list exposes each current shot as a labeled change target", async () => {
  const w = await world();
  const stage = loadStudioStageRegistry().byId["shot-plan"] as unknown as { change: StudioStageChangeScope | null };
  const previous = stage.change;
  stage.change = { artifactType: "shot-contract", editablePaths: ["/narrativePurpose"], maxOperations: 8, maxChangedBytes: 2000, context: [] };
  try {
   const source = STUDIO_STARTER.documents.find((item) => item.artifactId === `shot-contract/${STUDIO_STARTER.shotId}`);
   if (source === undefined || typeof source.content !== "object" || source.content === null || Array.isArray(source.content)) throw new Error("starter has no shot contract");
   const copy: Json = { ...source.content, id: "EXTRA-SHOT", narrativePurpose: "A second shot", subjectAction: "A second action" };
   await writeStudioArtifact(w.memory, { lineage: { from: "human_input" },
    accountId: w.session.accountId, productionId: w.productionId, artifactId: "shot-contract/EXTRA-SHOT",
    type: "shot-contract", baseRevision: null, content: copy, author: { kind: "person", accountId: w.session.accountId },
    origin: "change_request", proposalId: "prop_fixture", summary: "A second shot"
   });
   const response = await send(w.stack, "GET", `/api/studio/productions/${w.productionId}/stages/shot-plan`, { cookie: w.session.cookie });
   expect(response.status).toBe(200);
   const view = jsonOf(response) as StudioStageView;
   expect(view.change?.targets).toHaveLength(2);
   expect(view.change?.targets.find((item) => item.artifactId === "shot-contract/EXTRA-SHOT")).toEqual({
    artifactId: "shot-contract/EXTRA-SHOT", baseRevision: 1, label: "EXTRA-SHOT: A second action",
   });
   expect(view.change?.target).toEqual(view.change?.targets[0]);
  } finally {
   stage.change = previous;
  }
 });


 test("bearer, foreign-origin and wrong-CSRF requests cannot write either change route", async () => {
  const w = await world();
  const quoted = await quote(w.stack, w.session, w.productionId);
  const routes = [
   { path: changesPath(w.productionId), json: body },
   { path: `${requestPath(w.productionId, quoted.requestId)}/send`, json: {} },
  ];
  const writes = w.counted.writes();
  const before = requestCounts(w.fakes);
  for (const route of routes) {
   const bearer = await send(w.stack, "POST", route.path, { ...w.session, json: route.json, authorization: "Bearer denied" });
   expect(bearer.status).toBe(401);
   const origin = await send(w.stack, "POST", route.path, { ...w.session, json: route.json, origin: "https://foreign.example" });
   expect(origin.status).toBe(403);
   const csrf = await send(w.stack, "POST", route.path, { ...w.session, json: route.json, csrf: "wrong" });
   expect(csrf.status).toBe(403);
  }
  const get = await send(w.stack, "GET", requestPath(w.productionId, quoted.requestId), { cookie: w.session.cookie, authorization: "Bearer denied" });
  expect(get.status).toBe(401);
  expect(w.counted.writes()).toBe(writes);
  expect(requestCounts(w.fakes)).toEqual(before);
 });
});

describe("Stop waiting on a request whose paid answer was not saved", () => {
 const acknowledged = { acknowledgeLostAnswer: true };

 test("the request reads lost, refuses Send and holds archive with a link to it until its owner stops waiting with a passkey", async () => {
  const w = await world(true, { testOnlySimulatedHoldWriterCutover: true });
  const other = await signIn(w.stack, OTHER_LISTED);
  const requestId = await lostRequest(w);
  await archiveReady(w);
  expect(requestCounts(w.fakes).paid).toBe(1);
  const root = `/api/studio/productions/${w.productionId}`;
  const stop = `${requestPath(w.productionId, requestId)}/stop-waiting`;
  const view = jsonOf(await send(w.stack, "GET", requestPath(w.productionId, requestId), { cookie: w.session.cookie })) as StudioChangeRequestView;
  expect(view).toMatchObject({
   answerUnavailable: true, canCloseLoss: true, sent: null, inProgress: null,
   lossWarning: "The original worker may still hold the answer. Stopping prevents it from saving that answer. The request will not be sent again.",
  });
  expect(view.readyLine.startsWith("The provider response was not saved. The original worker may still finish. The recorded amount is $")).toBe(true);
  const resend = await sendQuote(w.stack, w.session, w.productionId, requestId);
  expect({ status: resend.status, body: jsonOf(resend) }).toEqual({ status: 409, body: { error: "submission_unknown" } });
  const busy = await send(w.stack, "POST", `${root}/archive`, { ...w.session, json: {} });
  expect({ status: busy.status, body: jsonOf(busy) }).toEqual({
   status: 409,
   body: { error: "busy", message: "A request has a missing answer. Open the request to review it.", links: [{ text: "Open the request", path: `/studio/${w.productionId}/pages/requests/${requestId}` }] },
  });

  // Each refused preparation is answered before anything is written.
  const writes = w.counted.writes();
  for (const json of [{}, { acknowledgeLostAnswer: false }, { acknowledgeLostAnswer: "true" }, { ...acknowledged, extra: true }, [], "yes"]) {
   const refused = await send(w.stack, "POST", `${stop}/options`, { ...w.session, json });
   expect({ json, status: refused.status, body: jsonOf(refused) }).toEqual({ json, status: 400, body: { error: "invalid_body" } });
  }
  expect((await send(w.stack, "POST", `${stop}/options`, { cookie: w.session.cookie, json: acknowledged })).status).toBe(403);
  expect((await send(w.stack, "POST", `${stop}/options`, { ...w.session, origin: "https://foreign.example", json: acknowledged })).status).toBe(403);
  expect((await send(w.stack, "POST", `${stop}/options`, { ...w.session, authorization: "Bearer denied", json: acknowledged })).status).toBe(401);
  const foreign = await send(w.stack, "POST", `${stop}/options`, { ...other, json: acknowledged });
  expect({ status: foreign.status, body: jsonOf(foreign) }).toEqual({ status: 404, body: { error: "not_found" } });
  const missing = await send(w.stack, "POST", `${requestPath(w.productionId, "req_missing")}/stop-waiting/options`, { ...w.session, json: acknowledged });
  expect({ status: missing.status, body: jsonOf(missing) }).toEqual({ status: 404, body: { error: "not_found" } });
  expect(w.counted.writes()).toBe(writes);

  const prepared = await send(w.stack, "POST", `${stop}/options`, { ...w.session, json: acknowledged });
  expect(prepared.status).toBe(200);
  const step = jsonOf(prepared) as { challengeId: string; webAuthnChallenge: string; expiresAt: number };
  expect(Object.keys(step).sort()).toEqual(["challengeId", "expiresAt", "webAuthnChallenge"]);
  const writesPrepared = w.counted.writes();
  // A step posted to another request's path, a malformed step, a passkey that did not verify the person, and a passkey over
  // another challenge each record nothing.
  const elsewhere = await send(w.stack, "POST", `${requestPath(w.productionId, "req_elsewhere")}/stop-waiting`, { ...w.session, json: { challengeId: step.challengeId, response: signed(w, step.webAuthnChallenge) } });
  expect({ status: elsewhere.status, body: jsonOf(elsewhere) }).toEqual({ status: 404, body: { error: "not_found" } });
  for (const json of [{ challengeId: step.challengeId }, { challengeId: "", response: {} }, { challengeId: step.challengeId, response: {}, extra: true }]) {
   const refused = await send(w.stack, "POST", stop, { ...w.session, json });
   expect({ status: refused.status, body: jsonOf(refused) }).toEqual({ status: 400, body: { error: "invalid_body" } });
  }
  const unverified = await send(w.stack, "POST", stop, { ...w.session, json: { challengeId: step.challengeId, response: signed(w, step.webAuthnChallenge, false) } });
  expect({ status: unverified.status, body: jsonOf(unverified) }).toEqual({ status: 403, body: { error: "verifier_refused" } });
  const another = await send(w.stack, "POST", stop, { ...w.session, json: { challengeId: step.challengeId, response: signed(w, Buffer.from("another challenge").toString("base64url")) } });
  expect({ status: another.status, body: jsonOf(another) }).toEqual({ status: 403, body: { error: "verifier_refused" } });
  expect(await w.memory.get(ownerActConsumedPath(w.session.accountId, step.challengeId))).toBeNull();
  expect(w.counted.writes()).toBe(writesPrepared);

  const proof = { challengeId: step.challengeId, response: signed(w, step.webAuthnChallenge) };
  const closed = await send(w.stack, "POST", stop, { ...w.session, json: proof });
  expect({ status: closed.status, body: jsonOf(closed) }).toEqual({ status: 200, body: { kind: "closed" } });
  const replay = await send(w.stack, "POST", stop, { ...w.session, json: { ...proof, response: signed(w, step.webAuthnChallenge) } });
  expect({ status: replay.status, body: jsonOf(replay) }).toEqual({ status: 409, body: { error: "consumed" } });
  const again = await send(w.stack, "POST", `${stop}/options`, { ...w.session, json: acknowledged });
  expect({ status: again.status, body: jsonOf(again) }).toEqual({ status: 409, body: { error: "moved" } });

  const after = jsonOf(await send(w.stack, "GET", requestPath(w.productionId, requestId), { cookie: w.session.cookie })) as StudioChangeRequestView;
  expect(after).toMatchObject({ answerUnavailable: true, canCloseLoss: false, lossWarning: null });
  expect(after.readyLine.startsWith("The response was not saved. You stopped waiting. The recorded amount is $")).toBe(true);
  expect((await sendQuote(w.stack, w.session, w.productionId, requestId)).status).toBe(409);
  const archived = await send(w.stack, "POST", `${root}/archive`, { ...w.session, json: {} });
  expect({ status: archived.status, body: jsonOf(archived) }).toEqual({ status: 200, body: { productionId: w.productionId, archived: true } });
  const restored = await send(w.stack, "POST", `${root}/restore`, { ...w.session, json: {} });
  expect({ status: restored.status, body: jsonOf(restored) }).toEqual({ status: 200, body: { productionId: w.productionId, archived: false } });
  const paused = await sendQuote(w.stack, w.session, w.productionId, requestId);
  expect({ status: paused.status, body: jsonOf(paused) }).toEqual({
   status: 409, body: {
    error: "production_paused", message: "This production is paused. Nothing new starts until it is resumed.",
    links: [{ text: "Review waiting work", path: `/studio/${w.productionId}/resume` }],
   },
  });
  const preview = await send(w.stack, "GET", `${root}/resume`, { cookie: w.session.cookie });
  expect(preview.status).toBe(200);
  const review = jsonOf(preview) as { holdId: string; previewDigest: string; refusal: unknown };
  expect(review.refusal).toBeNull();
  const resumed = await send(w.stack, "POST", `${root}/resume`, {
   ...w.session, json: { holdId: review.holdId, previewDigest: review.previewDigest },
  });
  expect({ status: resumed.status, body: jsonOf(resumed) }).toEqual({
   status: 200, body: { productionId: w.productionId, holdId: review.holdId, changed: true },
  });
  const resent = await sendQuote(w.stack, w.session, w.productionId, requestId);
  expect({ status: resent.status, body: jsonOf(resent) }).toEqual({ status: 409, body: { error: "submission_unknown" } });
  expect(requestCounts(w.fakes).paid).toBe(1);
 });

 test("a running original send cannot be closed: Stop waiting refuses while it runs and after it records its proposal", async () => {
  const w = await world();
  const quoted = await quote(w.stack, w.session, w.productionId);
  const stop = `${requestPath(w.productionId, quoted.requestId)}/stop-waiting`;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  w.hooks.beforeCount = async () => {
   entered.resolve();
   await release.promise;
  };
  const sending = sendQuote(w.stack, w.session, w.productionId, quoted.requestId);
  await entered.promise;
  const writes = w.counted.writes();
  const live = await send(w.stack, "POST", `${stop}/options`, { ...w.session, json: acknowledged });
  expect({ status: live.status, body: jsonOf(live) }).toEqual({ status: 409, body: { error: "moved" } });
  expect(w.counted.writes()).toBe(writes);
  delete w.hooks.beforeCount;
  release.resolve();
  const reply = await sending;
  expect({ status: reply.status, kind: Reflect.get(jsonOf(reply) as object, "kind") }).toEqual({ status: 200, kind: "proposal" });
  const recorded = await send(w.stack, "POST", `${stop}/options`, { ...w.session, json: acknowledged });
  expect({ status: recorded.status, body: jsonOf(recorded) }).toEqual({ status: 409, body: { error: "moved" } });
  // A quote that was never sent has nothing to stop waiting on.
  const unsent = await quote(w.stack, w.session, w.productionId);
  const never = await send(w.stack, "POST", `${requestPath(w.productionId, unsent.requestId)}/stop-waiting/options`, { ...w.session, json: acknowledged });
  expect({ status: never.status, body: jsonOf(never) }).toEqual({ status: 409, body: { error: "moved" } });
  expect(requestCounts(w.fakes).paid).toBe(1);
 });
});
