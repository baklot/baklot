import { studioGateControlsDir } from '../../src/hosted/studio/pack/load.ts';
import { fixedAgentReadiness } from "./fixtures/readiness-port.ts";
import { expect, test } from "bun:test";
import { createIsProvenFromRegistry, loadControlsRegistry } from "../../../core/src/measurability.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { ProductionRepository } from "../../src/hosted/production-state.ts";
import { INTENT_UNIT, studioDigest, type StudioBindingState } from "../../src/hosted/studio/contract.ts";
import { enqueueStudioGateAction, loadStudioBindingState, readStudioProductionView } from "../../src/hosted/studio/controller.ts";
import { loadStudioRun, readStudioHead } from "../../src/hosted/studio/controller-core.ts";
import { studioGateBinding } from "../../src/hosted/studio/graph.ts";
import { STUDIO_INSTRUMENTS, type StudioInstrumentEntry } from "../../src/hosted/studio/instruments/index.ts";
import type { StudioMeasurePort } from "../../src/hosted/studio/instruments/media/port.ts";
import { advanceStudio, refreshStudioChecks, runStudioGate } from "../../src/hosted/studio/loop.ts";
import { completeStudioPlanAssessment, readStudioPlanBound } from "../../src/hosted/studio/plan-assessment.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { commissionStudioProduction, readStudioPolicy } from "../../src/hosted/studio/production.ts";
import { f1Policy, confirmedProduceRelease, f1Release } from "./fixtures/synthetic-production.ts";
import { fixtureCheckRun } from "./fixtures/check-run.ts";
import { validateStudioPolicySnapshot } from "../../../core/src/studio/policy.ts";
import { seedStudioStarter } from "../../src/hosted/studio/starter.ts";
import { readStudioStageView } from "../../src/hosted/studio/stage-view.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
const address = { accountId: "authority-owner", productionId: "authority-production" };
const person = { kind: "person" as const, accountId: address.accountId };
const principal = { kind: "agent" as const, clientId: "reader", onBehalfOf: address.accountId };
const clock = () => Date.UTC(2026, 10, 16);
const runtime = { isProven: createIsProvenFromRegistry(loadControlsRegistry(studioGateControlsDir())), clock, leaseMs: 60_000, maxClockSkewMs: 1_000 };
const release = STUDIO_GATE_RELEASE();
const bind = (state: StudioBindingState, authority?: "instrument" | "agent" | "human") => {
 const result = studioGateBinding(state, INTENT_UNIT, "plan", authority);
 if (!result.ok) throw new Error(result.reasons.join("; "));
 return result.binding;
};
test("release slots are isolated by authority while inputs and policy remain shared", async () => {
 const db = new MemoryStateDatabase();
 await seedStudioStarter(db, address, person, { clock });
 await advanceStudio(db, address, runtime);
 const state = await loadStudioBindingState(db, address, release);
 const base = { instrument: bind(state, "instrument"), agent: bind(state, "agent"), human: bind(state, "human"), aggregate: bind(state) };
 const free = release.instruments["plan-preflight"]!;
 const instrumentRelease = { ...release, instruments: { ...release.instruments, "plan-preflight": { ...free, implementationDigest: studioDigest("new free code") } } };
 const changedFree = { ...state, release: instrumentRelease };
 expect(bind(changedFree, "instrument")).not.toEqual(base.instrument);
 expect(bind(changedFree, "agent")).toEqual(base.agent);
 expect(bind(changedFree, "human")).toEqual(base.human);
 const controlsChanged = { ...release, instruments: { ...release.instruments, "plan-preflight": { ...free, controls: { ...free.controls, document: studioDigest("new free controls") } } } };
 expect(bind({ ...state, release: controlsChanged }, "instrument")).not.toEqual(base.instrument);
 expect(bind({ ...state, release: controlsChanged }, "agent")).toEqual(base.agent);
 expect(bind({ ...state, release: controlsChanged }, "human")).toEqual(base.human);
 expect(base.aggregate).not.toEqual(base.instrument);
 expect(base.aggregate).not.toEqual(base.agent);
 const agentId = "source-capture-citation-assessment";
 const agent = release.instruments[agentId]!;
 const agentRelease = { ...release, instruments: { ...release.instruments, [agentId]: { ...agent, controls: { ...agent.controls, document: studioDigest("new agent controls") } } } };
 expect(bind({ ...state, release: agentRelease }, "agent")).not.toEqual(base.agent);
 expect(bind({ ...state, release: agentRelease }, "instrument")).toEqual(base.instrument);
 const policy = { ...state.policy, gates: state.policy.gates.map((gate) => gate.unitKind === "intent" && gate.gate === "plan" ? { ...gate, configDigest: studioDigest("new config") } : gate) };
 for (const authority of ["instrument", "agent", "human"] as const) expect(bind({ ...state, policy }, authority).configDigest).not.toBe(base[authority].configDigest);
 if (!state.plan.ok) throw new Error("plan does not compile");
 const plan = { ...state.plan, digest: studioDigest("changed shared plan") };
 for (const authority of ["instrument", "agent", "human"] as const) expect(bind({ ...state, plan }, authority).inputDigest).not.toBe(base[authority].inputDigest);
});

test("a queued agent read remains bound when a free instrument release changes", async () => {
 const db = new MemoryStateDatabase();
 await seedStudioStarter(db, address, person, { clock });
 await advanceStudio(db, address, runtime);
 const before = await readStudioPlanBound(db, address, { productionId: address.productionId, principal });
 const free = release.instruments["plan-preflight"]!;
 const changed = { ...release, instruments: { ...release.instruments, "plan-preflight": { ...free, implementationDigest: studioDigest("new free implementation") } } };
 const after = await readStudioPlanBound(db, address, { productionId: address.productionId, principal }, { release: changed });
 expect(after.actionId).toBe(before.actionId);
 expect(after.binding).toEqual(before.binding);
 const refreshed = await refreshStudioChecks(db, address, { ...runtime, release: changed });
 expect(refreshed.actions.some((action) => action.authority === "agent")).toBe(false);
 expect((await readStudioPlanBound(db, address, { productionId: address.productionId, principal }, { release: changed })).actionId).toBe(before.actionId);
});

test("free refresh runs while an optional agent read is pending", async () => {
 const db = new MemoryStateDatabase();
 await seedStudioStarter(db, address, person, { clock });
 await advanceStudio(db, address, runtime);
 const before = await readStudioPlanBound(db, address, { productionId: address.productionId, principal });
 const board = release.instruments["board-index"]!;
 const changed = { ...release, instruments: { ...release.instruments, "board-index": { ...board, implementationDigest: studioDigest("new board code") } } };
 const refreshed = await refreshStudioChecks(db, address, { ...runtime, release: changed });
 expect(refreshed.actions.map((action) => `${action.gate}:${action.authority}:${action.step}`)).toEqual(["board:instrument:enqueued", "board:instrument:finished"]);
 expect((await readStudioPlanBound(db, address, { productionId: address.productionId, principal }, { release: changed })).actionId).toBe(before.actionId);
 expect((await refreshStudioChecks(db, address, { ...runtime, release: changed })).actions).toEqual([]);
 const completed = await completeStudioPlanAssessment(db, address, { productionId: address.productionId, principal, actionId: before.actionId,
  challengeId: before.challengeId, outcome: "pass", summary: "Read the plan.", evidence: [{ id: "plan", digest: studioDigest(before.binding) }] },
  { ...runtime, release: changed });
 expect(completed.result).toBe("pass");
});

test("a running action blocks refresh until it is pending again", async () => {
 const db = new MemoryStateDatabase();
 await seedStudioStarter(db, address, person, { clock });
 await advanceStudio(db, address, runtime);
 const read = await readStudioPlanBound(db, address, { productionId: address.productionId, principal });
 const repository = new ProductionRepository(db, address.accountId, { clock, maxClockSkewMs: runtime.maxClockSkewMs });
 const production = await repository.getProduction(address.productionId);
 if (production === null) throw new Error("missing production");
 const lease = await repository.claim(address.productionId, read.actionId, production.revision, "test", "running", runtime.leaseMs);
 if (lease === null) throw new Error("claim refused");
 const board = release.instruments["board-index"]!;
 const changed = { ...release, instruments: { ...release.instruments, "board-index": { ...board, implementationDigest: studioDigest("new board code") } } };
 expect((await refreshStudioChecks(db, address, { ...runtime, release: changed })).actions).toEqual([]);
 await repository.release(address.productionId, production.revision, lease);
 expect((await refreshStudioChecks(db, address, { ...runtime, release: changed })).actions.map((item) => item.step)).toEqual(["enqueued", "finished"]);
});

test("a pending free instrument action excludes a duplicate cost group", async () => {
 const db = new MemoryStateDatabase();
 await seedStudioStarter(db, address, person, { clock });
 await advanceStudio(db, address, runtime);
 const board = release.instruments["board-index"]!;
 const changed = { ...release, instruments: { ...release.instruments, "board-index": { ...board, implementationDigest: studioDigest("duplicate-check") } } };
 const request = { unit: INTENT_UNIT, gate: "board" as const, authority: "instrument" as const, cost: "free" as const };
 await enqueueStudioGateAction(db, address, request, { ...runtime, release: changed });
 await expect(enqueueStudioGateAction(db, address, request, { ...runtime, release: changed })).rejects.toThrow("an action is outstanding");
});

test("an assistant finishing during free execution leaves both results recorded after retry", async () => {
 const db = new MemoryStateDatabase();
 await seedStudioStarter(db, address, person, { clock });
 await advanceStudio(db, address, runtime);
 const agent = await readStudioPlanBound(db, address, { productionId: address.productionId, principal });
 const old = release.instruments["plan-preflight"]!;
 const changed = { ...release, instruments: { ...release.instruments, "plan-preflight": { ...old, implementationDigest: studioDigest("concurrent-free") } } };
 const registry = STUDIO_INSTRUMENTS() as Record<string, StudioInstrumentEntry>;
 const original = registry["plan-preflight"]!;
 registry["plan-preflight"] = { kind: "media", name: "Fixture", labels: { shape: "Shape" }, judged: [],
  subject: () => ({ subjects: [{ medium: "document", files: [], input: null, documents: [] }] }),
  operation: (subject, run) => run.measure.measure({ operation: "fixture", subject, checks: run.checks, judge: run.judge }) };
 const entered = Promise.withResolvers<void>();
 const resume = Promise.withResolvers<void>();
 let first = true;
 const measure: StudioMeasurePort = { async measure() {
  if (first) { first = false; entered.resolve(); await resume.promise; }
  return { checks: [{ check: "shape", result: "pass", reasons: [], measured: { command: ["fixture"], input: [], sha256: studioDigest("input"),
   values: {}, ran: "2026-11-16T00:00:00.000Z", tool: "fixture", toolVersion: "1", read: null } }] };
 } };
 try {
  const running = refreshStudioChecks(db, address, { ...runtime, release: changed, measure });
  await Promise.race([entered.promise, running.then(() => { throw new Error("refresh returned before the instrument entered"); })]);
  await completeStudioPlanAssessment(db, address, { productionId: address.productionId, principal, actionId: agent.actionId,
   challengeId: agent.challengeId, outcome: "pass", summary: "Read.", evidence: [{ id: "plan", digest: studioDigest(agent.binding) }] },
   { ...runtime, release: changed });
  resume.resolve();
  const firstResult = await Promise.allSettled([running]);
  expect(firstResult[0]?.status).toBe("rejected");
  const retry = await refreshStudioChecks(db, address, { ...runtime, release: changed, measure });
  expect(retry.actions.map((item) => item.step)).toEqual(["finished"]);
  const view = await readStudioProductionView(db, address, changed);
  expect(view.run!.evidence.filter((item) => item.gate === "plan" && item.authority === "agent")).toHaveLength(1);
  expect(view.run!.evidence.filter((item) => item.gate === "plan" && item.authority === "instrument" && item.binding.implementationDigest
   === view.evaluation!.units.find((unit) => unit.unit.id === "intent")!.instrumentBindings.plan!.free!.implementationDigest)).toHaveLength(1);
 } finally {
  resume.resolve();
  registry["plan-preflight"] = original;
 }
}, 300_000);

test("arming a later release does not rewrite either commissioned authority policy", async () => {
 const base = f1Policy();
 const armed = confirmedProduceRelease(f1Release());
 for (const authority of ["human", "agent"] as const) {
  const gates = base.gates.map((gate) => gate.unitKind === "shot" && gate.gate === "review"
   ? authority === "human" ? { ...gate, authorities: ["human"], humanStage: "take", minimumHumanApprovals: 1, instruments: [] }
    : { ...gate, authorities: ["agent"], instruments: [] } : gate);
  const parsed = validateStudioPolicySnapshot({ ...base, gates });
  if (!parsed.valid) throw new Error(JSON.stringify(parsed.failures));
  const db = new MemoryStateDatabase();
  const address = { accountId: "f1-owner", productionId: base.productionId };
  await commissionStudioProduction(db, { ...address, budgetLimitMicros: 0, policy: parsed.value }, { clock });
  const before = await readStudioPolicy(db, address);
  await refreshStudioChecks(db, address, { ...runtime, release: armed.release });
  expect(await readStudioPolicy(db, address)).toEqual(before);
  expect(before.gates.find((gate) => gate.unitKind === "shot" && gate.gate === "review")?.authorities).toEqual([authority]);
 }
});

test("a mixed gate refresh reruns free nodes without running or replacing its judged record", async () => {
 const db = new MemoryStateDatabase();
 await seedStudioStarter(db, address, person, { clock });
 await db.transaction(async (tx) => { tx.set(studioTitlePath(address.accountId, address.productionId), { format: STUDIO_TITLE_FORMAT, title: "Mixed gate" }); });
 const instrument = "plan-preflight";
 const medium = "document";
 const entry = release.instruments[instrument]!;
 const manifestDigest = entry.controls[medium]!;
const runId = "mixed-set";
const checks = ["sight"];
const judge = { model: { provider: "openai", model: "fixture" }, identity: null, instructionsDigest: studioDigest("instructions") };
const run = fixtureCheckRun(instrument, medium, manifestDigest, runId, checks, judge);
const runDigest = run.head.runDigest;
const recordDigest = studioDigest({ schema: "studio-check-confirmation-v1", instrument, medium, manifestDigest, runId, runDigest, checks, judge });
const callId = `check-call-${studioDigest("mixed-call")}`;
const armed = { ...release, instruments: { ...release.instruments, [instrument]: { ...entry,
  armed: { document: { confirmation: { callId, recordDigest }, checks, judge } } } } };
await db.transaction(async (tx) => {
  tx.set(`studioChecks/${instrument}~${medium}/calls/${Buffer.from(callId).toString("base64url")}`,
    { format: "studio-check-call-v1", callId, call: "accept", instrument, medium, manifestDigest, runId, runDigest, checks, judge, recordDigest });
  for (const item of run.withCall(callId)) tx.set(item.path, item.value);
});
 const registry = STUDIO_INSTRUMENTS() as Record<string, StudioInstrumentEntry>;
 const original = registry[instrument]!;
 registry[instrument] = { kind: "media", name: "Fixture", labels: { sight: "Sight" }, judged: ["sight"],
  subject: () => ({ subjects: [{ medium, files: [], input: null, documents: [] }] }),
  operation: (subject, run) => run.measure.measure({ operation: "fixture", subject, checks: run.checks, judge: run.judge }) };
 let paidCalls = 0;
 const measure: StudioMeasurePort = { async measure(request) {
  if (request.judge !== null) paidCalls++;
  return { checks: request.checks.map((check) => ({ check, result: "pass" as const, reasons: [],
   measured: { command: ["fixture"], input: [], sha256: studioDigest("input"), values: {}, ran: "2026-11-16T00:00:00.000Z",
    tool: "fixture", toolVersion: "1", read: request.judge === null ? null : { model: request.judge.model, instructionsDigest: request.judge.instructionsDigest } } })) };
 } };
 try {
  await advanceStudio(db, address, { ...runtime, release: armed, measure });
  const pending = await readStudioPlanBound(db, address, { productionId: address.productionId, principal }, { release: armed });
  await completeStudioPlanAssessment(db, address, { productionId: address.productionId, principal, actionId: pending.actionId, challengeId: pending.challengeId,
   outcome: "pass", summary: "Read the plan.", evidence: [{ id: "plan", digest: studioDigest(pending.binding) }] }, { ...runtime, release: armed });
  const before = await readStudioProductionView(db, address, armed);
  const records = before.run!.evidence.filter((item) => item.gate === "plan" && item.authority === "instrument");
  expect(records).toHaveLength(2);
  const judged = records.find((item) => "cost" in item && item.cost === "judged");
  expect(judged).toBeDefined();
  const free = release.instruments["plan-preflight-new-checks"]!;
  const changed = { ...armed, instruments: { ...armed.instruments, "plan-preflight-new-checks": { ...free, implementationDigest: studioDigest("changed free code") } } };
  const paidBefore = paidCalls;
  const refreshed = await refreshStudioChecks(db, address, { ...runtime, release: changed, measure });
  expect(refreshed.actions.filter((item) => item.gate === "plan").map((item) => item.step)).toEqual(["enqueued", "finished"]);
  expect(paidCalls).toBe(paidBefore);
  const after = await readStudioProductionView(db, address, changed);
  expect(after.run!.evidence.find((item) => item.evidenceId === judged!.evidenceId)).toEqual(judged);
  expect((await refreshStudioChecks(db, address, { ...runtime, release: changed, measure })).actions).toEqual([]);
  const judgedEntry = armed.instruments[instrument]!;
  const judgedChanged = { ...changed, instruments: { ...changed.instruments, [instrument]: { ...judgedEntry, implementationDigest: studioDigest("changed judged code") } } };
  const view = await readStudioProductionView(db, address, judgedChanged);
  const unit = view.evaluation!.units.find((item) => item.unit.id === "intent")!;
  expect(unit.instrumentBindings.plan!.free).toEqual(after.evaluation!.units.find((item) => item.unit.id === "intent")!.instrumentBindings.plan!.free);
  expect(unit.instrumentBindings.plan!.judged).not.toEqual(judged!.binding);
  const page = await readStudioStageView({ db, agentReadiness: fixedAgentReadiness(), interpreter: null, ...runtime, measure }, address, person, "shot-plan",
   { reads: { release: judgedChanged, agentGrants: [] }, hasPasskey: false, timeZone: "UTC" });
  const stale = page.tools.find((item) => item.detail.record.instrument === instrument);
  expect(stale?.status).toBe("pending");
  expect(stale?.value).toBe("Out of date. This check needs to run again.");
  expect((await refreshStudioChecks(db, address, { ...runtime, release: judgedChanged, measure })).actions).toEqual([]);
  expect(paidCalls).toBe(paidBefore);
 } finally {
  registry[instrument] = original;
 }
});

test("a claimed instrument action is not invalidated by an agent release change", async () => {
 const db = new MemoryStateDatabase();
 await seedStudioStarter(db, address, person, { clock });
 await advanceStudio(db, address, runtime);
 const read = await readStudioPlanBound(db, address, { productionId: address.productionId, principal });
 await completeStudioPlanAssessment(db, address, { productionId: address.productionId, principal, actionId: read.actionId, challengeId: read.challengeId,
  outcome: "pass", summary: "Read the plan.", evidence: [{ id: "plan", digest: studioDigest(read.binding) }] }, runtime);
 const free = release.instruments["plan-preflight"]!;
 const changedFree = { ...release, instruments: { ...release.instruments, "plan-preflight": { ...free, implementationDigest: studioDigest("new instrument") } } };
 const action = await enqueueStudioGateAction(db, address, { unit: INTENT_UNIT, gate: "plan", authority: "instrument" }, { ...runtime, release: changedFree });
 const repository = new ProductionRepository(db, address.accountId, { clock, maxClockSkewMs: runtime.maxClockSkewMs });
 const lease = await repository.claim(address.productionId, action.action.id, action.production.revision, "test", "claim", runtime.leaseMs);
 if (lease === null) throw new Error("claim refused");
 const agentId = "source-capture-citation-assessment";
 const agent = release.instruments[agentId]!;
 const changedAgent = { ...changedFree, instruments: { ...changedFree.instruments, [agentId]: { ...agent, controls: { ...agent.controls, document: studioDigest("new read") } } } };
 const finished = await runStudioGate(db, address, lease, action.production.revision, { ...runtime, release: changedAgent });
 expect(finished.evidence.result).toBe("pass");
 expect(finished.evidence.binding).toEqual(action.binding);
});

test("free refresh preserves the read in the action and stage projections and does no paid work", async () => {
 const db = new MemoryStateDatabase();
 await seedStudioStarter(db, address, person, { clock });
 await db.transaction(async (tx) => { tx.set(studioTitlePath(address.accountId, address.productionId), { format: STUDIO_TITLE_FORMAT, title: "Authority test" }); });
 await advanceStudio(db, address, runtime);
 const pending = await readStudioPlanBound(db, address, { productionId: address.productionId, principal });
 await completeStudioPlanAssessment(db, address, { productionId: address.productionId, principal, actionId: pending.actionId, challengeId: pending.challengeId,
  outcome: "pass", summary: "Read the plan.", evidence: [{ id: "plan", digest: studioDigest(pending.binding) }] }, runtime);
 const before = await readStudioProductionView(db, address, release);
 const agentEvidence = before.run!.evidence.find((item) => item.gate === "plan" && item.authority === "agent")!;
 const free = release.instruments["plan-preflight"]!;
 const changed = { ...release, instruments: { ...release.instruments, "plan-preflight": { ...free, implementationDigest: studioDigest("changed free implementation") } } };
 const result = await refreshStudioChecks(db, address, { ...runtime, release: changed });
 expect(result.actions.filter((action) => action.gate === "plan").map((action) => `${action.authority}:${action.step}`)).toEqual(["instrument:enqueued", "instrument:finished"]);
 expect(result.actions.some((action) => action.authority === "agent")).toBe(false);
 const after = await readStudioProductionView(db, address, changed);
 expect(after.run!.evidence.find((item) => item.evidenceId === agentEvidence.evidenceId)).toEqual(agentEvidence);
 expect(after.evaluation!.units.find((unit) => unit.unit.id === "intent")!.authorityBindings.plan!.agent).toEqual(agentEvidence.binding);
 const page = await readStudioStageView({ db, agentReadiness: fixedAgentReadiness(), interpreter: null, ...runtime }, address, person, "script-review",
  { reads: { release: changed, agentGrants: [] }, hasPasskey: false, timeZone: "UTC" });
 expect(page.agents[0]?.read).toContain("No concerns.");
 const agentId = "source-capture-citation-assessment";
 const agentEntry = release.instruments[agentId]!;
 const changedRead = { ...changed, instruments: { ...changed.instruments, [agentId]: { ...agentEntry,
  controls: { ...agentEntry.controls, document: studioDigest("new read controls") } } } };
 const stalePage = await readStudioStageView({ db, agentReadiness: fixedAgentReadiness(), interpreter: null, ...runtime }, address, person, "script-review",
  { reads: { release: changedRead, agentGrants: [] }, hasPasskey: false, timeZone: "UTC" });
 expect(stalePage.agents.some((row) => row.read.includes("No concerns."))).toBe(false);
 const staleView = await readStudioProductionView(db, address, changedRead);
 expect(staleView.evaluation!.units.find((unit) => unit.unit.id === "intent")!.authorityBindings.plan!.agent).not.toEqual(agentEvidence.binding);
 const head = await readStudioHead(db, address);
 const again = await refreshStudioChecks(db, address, { ...runtime, release: changed });
 expect(again.actions).toEqual([]);
 expect(await readStudioHead(db, address)).toEqual(head);
 expect((await loadStudioRun(db, address, head!)).evidence.filter((item) => item.authority === "agent")).toHaveLength(1);
}, 300_000);
