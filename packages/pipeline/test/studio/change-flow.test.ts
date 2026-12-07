import { studioGateControlsDir } from '../../src/hosted/studio/pack/load.ts';
import { describe, expect, test } from "bun:test";
import { StudioChangeRefused, requestStudioChange, studioProposalPreview } from "../../src/hosted/studio/change.ts";
import { studioAcceptProposal, studioProposalView } from "../../src/hosted/studio/front-door.ts";
import { studioArtifactRevisionPath, studioProposalDecisionPath, studioProposalPath, type StudioChangeInterpreter, type StudioInterpretation, type StudioProposalRecord } from "../../src/hosted/studio/contract.ts";
import { StudioInterpretationRefused } from "../../src/hosted/studio/interpretation.ts";
import { hostedOperationPath, type OperationAccounting } from "../../src/hosted/operation-state.ts";
import type { Json, StateDatabase, StateTransaction } from "../../src/hosted/production-state.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { deliverStudioJournalAct } from "../../src/hosted/studio/act-journal.ts";
import { readStudioActJournal } from "../../src/hosted/studio/act-journal-store.ts";
import { STUDIO_AFTER_ACT_STEPS } from "../../src/hosted/studio/after-act.ts";
import type { StudioAct } from "../../src/hosted/studio/act.ts";
import { loadStudioRun, outstandingStudioActions, readStudioHead } from "../../src/hosted/studio/controller-core.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { createIsProvenFromRegistry, loadControlsRegistry } from "../../../core/src/measurability.ts";
import { ACCOUNT, ADDRESS, OWNER, PRODUCTION, clock, releaseForTests, runtimeOver, STARTER_SCRIPT, countingWrites, startedProduction } from "./fixtures/change-harness.ts";
import { literalReplace, prose, scriptedInterpreter } from "./fixtures/scripted-interpreter.ts";
import { seedStarterFixture } from "./fixtures/starter-production.ts";

/**
 * Phase D slice B7 seam and B10/B11 at milestone M2. The interpreter's unresolved send is refused by name, and nothing is
 * written or resent. The proposal view reads its interpreter line from the proposal's operations.
 */

const OLD = "Energy storage";
const NEW = "Battery storage";
const TEXT = `Replace "${OLD}" with "${NEW}"`;
const REQUEST = { person: OWNER, artifactId: "script", baseRevision: 1, text: TEXT };

/** An interpreter whose every call throws the given error; it counts the calls it receives. */
function failingInterpreter(error: Error): StudioChangeInterpreter & { readonly sent: () => number } {
 let sent = 0;
 return {
  id: "failing",
  contextLimitBytes: 65_536,
  quote: async () => ({ kind: "held", reason: "quote_unavailable", detail: "not priced by this fixture" }),
  interpret: async () => {
   sent += 1;
   throw error;
  },
  sent: () => sent,
 };
}

/** The same answer with the operations it names recorded on the proposal. A held answer is returned unchanged. */
function withOperations(answer: StudioInterpretation, operationIds: readonly string[]): StudioInterpretation {
 return answer.kind === "proposal" ? { ...answer, operationIds } : answer;
}

describe("an unresolved send is refused by name, never resent, and writes nothing", () => {
 test("submission_unknown names the operation, is a StudioChangeRefused, and is not sent again", async () => {
  const counted = countingWrites(await startedProduction());
  const interpreter = failingInterpreter(new StudioInterpretationRefused("submission_unknown", "operation op_sent was sent and its result is not recorded", "op_sent"));
  const error = await requestStudioChange(runtimeOver(counted.db, interpreter), ADDRESS, REQUEST).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(StudioChangeRefused);
  expect(error).toMatchObject({ code: "submission_unknown", operationId: "op_sent", message: expect.stringContaining("op_sent") });
  expect(interpreter.sent()).toBe(1);
  expect(counted.writes()).toBe(0);
 });

 test("any other interpreter error passes through unchanged", async () => {
  const counted = countingWrites(await startedProduction());
  const interpreter = failingInterpreter(new Error("the network dropped before the send"));
  const error = await requestStudioChange(runtimeOver(counted.db, interpreter), ADDRESS, REQUEST).catch((caught: unknown) => caught);
  expect(error).not.toBeInstanceOf(StudioChangeRefused);
  expect(error).toMatchObject({ message: "the network dropped before the send" });
  expect(counted.writes()).toBe(0);
 });
});

test("accepting an alternate script id uses its type's stage and replay does not duplicate its continuation", async () => {
 const db = await startedProduction();
 await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...ADDRESS, artifactId: "script-alt", type: "script", baseRevision: null, content: STARTER_SCRIPT, author: OWNER, origin: "human_edit", summary: "Alternate script" }, { clock });
 const rt = runtimeOver(db, scriptedInterpreter(() => literalReplace(TEXT, STARTER_SCRIPT)));
 const request = await requestStudioChange(rt, ADDRESS, { ...REQUEST, artifactId: "script-alt" });
 if (request.kind !== "proposal") throw new Error("expected a proposal");
 expect(await readStudioHead(db, ADDRESS)).toBeNull();
 let committed = false;
 const proposalPath = studioProposalPath(ACCOUNT, PRODUCTION, request.proposalId);
 const decisionPath = studioProposalDecisionPath(ACCOUNT, PRODUCTION, request.proposalId);
 const guarded: StateDatabase = {
  get: <T>(path: string) => {
   if (committed && path === proposalPath) throw new Error("proposal metadata was read after acceptance");
   return db.get<T>(path);
  },
  listActions: db.listActions.bind(db),
  transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction((tx) => body({
   get: tx.get.bind(tx),
   create: <V>(path: string, value: V) => {
    tx.create(path, value);
    if (path === decisionPath) committed = true;
   },
   set: tx.set.bind(tx),
   delete: tx.delete.bind(tx),
  })),
 };
 const acceptanceRuntime = { ...rt, db: guarded };
 const acts: StudioAct[] = [];
 const steps = STUDIO_AFTER_ACT_STEPS as unknown as Array<(typeof STUDIO_AFTER_ACT_STEPS)[number]>;
 steps.push({ name: "agent", run: async (_rt, _address, act) => { acts.push(act); } });
 try {
  expect(await studioAcceptProposal(acceptanceRuntime, ADDRESS, { person: OWNER, proposalId: request.proposalId })).toEqual({ revision: 2 });
  expect((await readStudioArtifact(db, { ...ADDRESS, artifactId: "script-alt" }))?.revision.revision).toBe(2);
  expect(await readStudioHead(db, ADDRESS)).not.toBeNull();
  expect(acts).toEqual([{ kind: "version", stageId: "pages", artifactId: "script-alt", revision: 2 }]);
  const journal = await readStudioActJournal(db, ADDRESS);
  committed = false;
  expect(await studioAcceptProposal(acceptanceRuntime, ADDRESS, { person: OWNER, proposalId: request.proposalId })).toEqual({ revision: 2 });
  expect(acts).toEqual([
   { kind: "version", stageId: "pages", artifactId: "script-alt", revision: 2 },
  ]);
  expect(await readStudioActJournal(db, ADDRESS)).toEqual(journal);
 } finally {
  steps.pop();
 }
});

test("a failed accepted-change continuation keeps its recorded stage when the historical base cannot be read", async () => {
 const db = await startedProduction();
 await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...ADDRESS, artifactId: "script-alt", type: "script", baseRevision: null, content: STARTER_SCRIPT, author: OWNER, origin: "human_edit", summary: "Alternate script" }, { clock });
 const rt = runtimeOver(db, scriptedInterpreter(() => literalReplace(TEXT, STARTER_SCRIPT)));
 const request = await requestStudioChange(rt, ADDRESS, { ...REQUEST, artifactId: "script-alt" });
 if (request.kind !== "proposal") throw new Error("expected a proposal");
 const acts: StudioAct[] = [];
 const steps = STUDIO_AFTER_ACT_STEPS as unknown as Array<(typeof STUDIO_AFTER_ACT_STEPS)[number]>;
 let failOnce = true;
 steps.push({
  name: "agent", run: async (_rt, _address, act) => {
   acts.push(act);
   if (failOnce) { failOnce = false; throw new Error("injected continuation failure"); }
  }
 });
 try {
  const first = await studioAcceptProposal(rt, ADDRESS, { person: OWNER, proposalId: request.proposalId });
  expect(first).toEqual({ revision: 2 });
  const journal = await readStudioActJournal(db, ADDRESS);
  const pending = Object.values(journal?.entries ?? {});
  expect(pending.map((entry) => entry.act)).toEqual([{ kind: "version", stageId: "pages", artifactId: "script-alt", revision: 2 }]);
  const basePath = studioArtifactRevisionPath(ACCOUNT, PRODUCTION, "script-alt", 1);
  let baseReads = 0;
  const unreadable: StateDatabase = {
   get: <T>(path: string) => {
    if (path === basePath) {
     baseReads++;
     throw new Error("artifact revision record missing");
    }
    return db.get<T>(path);
   },
   listActions: db.listActions.bind(db),
   transaction: db.transaction.bind(db),
  };
  expect(await studioAcceptProposal({ ...rt, db: unreadable }, ADDRESS, { person: OWNER, proposalId: request.proposalId })).toEqual(first);
  expect(baseReads).toBe(0);
  expect(acts).toEqual([
   { kind: "version", stageId: "pages", artifactId: "script-alt", revision: 2 },
  ]);
  expect(await readStudioActJournal(db, ADDRESS)).toEqual(journal);
  expect(await deliverStudioJournalAct({ ...rt, db: unreadable, clock: () => clock() + 60_001 }, ADDRESS, pending[0]!, null)).toBe("delivered");
  expect(acts).toEqual([
   { kind: "version", stageId: "pages", artifactId: "script-alt", revision: 2 },
   { kind: "version", stageId: "pages", artifactId: "script-alt", revision: 2 },
  ]);
  expect(baseReads).toBe(0);
 } finally {
  steps.pop();
 }
});

test("an accepted proposal without a resolvable stage wakes the loop without an agent work event", async () => {
 const db = await startedProduction();
 const rt = runtimeOver(db, scriptedInterpreter(() => literalReplace(TEXT, STARTER_SCRIPT)));
 const request = await requestStudioChange(rt, ADDRESS, REQUEST);
 if (request.kind !== "proposal") throw new Error("expected a proposal");
 const path = studioProposalPath(ACCOUNT, PRODUCTION, request.proposalId);
 const proposal = await db.get<StudioProposalRecord>(path);
 if (proposal === null) throw new Error("proposal missing");
 await db.transaction(async (tx) => tx.set(path, { ...proposal, context: { ...proposal.context, items: proposal.context.items.filter((item) => item.kind !== "station-scope") } }));
 const decisionPath = studioProposalDecisionPath(ACCOUNT, PRODUCTION, request.proposalId);
 const stage = loadStudioStageRegistry().byId.pages;
 const previousScope = stage.change;
 let hideScope = true;
 const withoutStage: StateDatabase = {
  get: db.get.bind(db),
  listActions: db.listActions.bind(db),
  transaction: (body) => db.transaction((tx) => body({
   ...tx,
   get: async <T>(key: string) => {
    const value = await tx.get<T>(key);
    if (key === decisionPath && hideScope) { hideScope = false; stage.change = null; }
    return value;
   },
  })),
 };
 const acts: StudioAct[] = [];
 const agentActs: StudioAct[] = [];
 const steps = STUDIO_AFTER_ACT_STEPS as unknown as Array<(typeof STUDIO_AFTER_ACT_STEPS)[number]>;
 steps.push({ name: "agent", run: async (_rt, _address, act) => { agentActs.push(act); } });
 steps.push({ name: "production", run: async (_rt, _address, act) => { acts.push(act); } });
 try {
  const accepted = await studioAcceptProposal({ ...rt, db: withoutStage }, ADDRESS, { person: OWNER, proposalId: request.proposalId });
  expect(accepted).toEqual({ revision: 2 });
  expect(hideScope).toBe(false);
  stage.change = previousScope;
  expect(acts).toEqual([{ kind: "proposal_accepted", proposalId: request.proposalId }]);
  expect(agentActs).toEqual([]);
  expect(await readStudioHead(db, ADDRESS)).not.toBeNull();
  const outstanding = await outstandingStudioActions(db, ADDRESS);
  expect(outstanding.length).toBeGreaterThan(0);
  const journal = await readStudioActJournal(db, ADDRESS);
  expect(await studioAcceptProposal({ ...rt, db: withoutStage }, ADDRESS, { person: OWNER, proposalId: request.proposalId })).toEqual(accepted);
  expect(await outstandingStudioActions(db, ADDRESS)).toEqual(outstanding);
  expect(acts).toEqual([
   { kind: "proposal_accepted", proposalId: request.proposalId },
  ]);
  expect(await readStudioActJournal(db, ADDRESS)).toEqual(journal);
  expect(agentActs).toEqual([]);
 } finally {
  stage.change = previousScope;
  steps.pop();
  steps.pop();
 }
});

describe("the proposal view (screen 8) reads its interpreter line from the proposal's operations", () => {
 test("the line names the provider, model and settled cost; the view holds exactly screen 8's fields", async () => {
  const db = await startedProduction();
  const answered = scriptedInterpreter(() => withOperations(literalReplace(TEXT, STARTER_SCRIPT), ["change-op-1"]));
  await seedSettledOperation(db, "change-op-1", 3_700, 4_000);
  const result = await requestStudioChange(runtimeOver(db, answered), ADDRESS, REQUEST);
  if (result.kind !== "proposal") throw new Error("expected a proposal");
  const view = await studioProposalView(runtimeOver(db, answered), ADDRESS, { person: OWNER, proposalId: result.proposalId, release: releaseForTests() });
  expect(Object.keys(view).sort()).toEqual(["clarification", "decision", "diff", "goesOutOfDate", "interpreter", "interpreterLine", "paidRegeneration", "preflight", "proposalId", "refusal", "request", "status"]);
  expect(view.interpreterLine).toBe("Hosted · openai gpt-5.4-mini · cost $0.0037");
  expect(view.interpreter).toEqual({
   operationId: "change-op-1",
   provider: "openai",
   model: "gpt-5.4-mini",
   reservedMaximumMicros: 4_000,
   settledMicros: 3_700,
   provisional: false,
   operationCount: 1,
  });
  expect(view.request).toEqual({ text: TEXT, baseRevision: 1 });
  expect(view.refusal).toBeNull();
  expect(view.clarification).toBeNull();
  const preview = await studioProposalPreview(runtimeOver(db, answered), ADDRESS, { person: OWNER, proposalId: result.proposalId, release: releaseForTests() });
  expect(preview.stale).toEqual([]);
  expect(view.goesOutOfDate).toEqual(["Nothing goes out of date."]);
  expect(view.paidRegeneration).toBe("none");
  expect(view.decision).toBeNull();
 });

 test("the displayed interpreter line distinguishes metered, billed and pending accounting", async () => {
  const cases: readonly { accounting: OperationAccounting; actualMicros: number | null; provisional: boolean; line: string }[] = [
   { accounting: { schema: 1, basis: "metered_list_price", provisionalMicros: 3_700 }, actualMicros: null, provisional: true, line: "Hosted · openai gpt-5.4-mini · cost $0.0037 (provisional, from the listed rate)" },
   { accounting: { schema: 1, basis: "provider_billed", priorMetered: null }, actualMicros: 3_700, provisional: false, line: "Hosted · openai gpt-5.4-mini · cost $0.0037" },
   { accounting: { schema: 1, basis: "pending" }, actualMicros: null, provisional: false, line: "Hosted · openai gpt-5.4-mini · reserved up to $0.0040" },
  ];
  for (const scenario of cases) {
   const db = await startedProduction();
   const id = `change-${scenario.accounting.basis}`;
   await seedSettledOperation(db, id, scenario.actualMicros, 4_000, undefined, scenario.accounting);
   const answered = scriptedInterpreter(() => withOperations(literalReplace(TEXT, STARTER_SCRIPT), [id]));
   const result = await requestStudioChange(runtimeOver(db, answered), ADDRESS, REQUEST);
   if (result.kind !== "proposal") throw new Error("expected a proposal");
   const view = await studioProposalView(runtimeOver(db, answered), ADDRESS, { person: OWNER, proposalId: result.proposalId, release: releaseForTests() });
   expect(view.interpreter?.provisional).toBe(scenario.provisional);
   expect(view.interpreter?.settledMicros).toBe(scenario.accounting.basis === "pending" ? null : 3_700);
   expect(view.interpreterLine).toBe(scenario.line);
  }
 });

 test("clarification readings show each operation's before and after values", async () => {
  const db = await startedProduction();
  const text = 'Replace "storage" with "capacity"';
  const answered = scriptedInterpreter(() => literalReplace(text, STARTER_SCRIPT));
  const result = await requestStudioChange(runtimeOver(db, answered), ADDRESS, { ...REQUEST, text });
  if (result.kind !== "proposal") throw new Error("expected a proposal");
  const view = await studioProposalView(runtimeOver(db, answered), ADDRESS, { person: OWNER, proposalId: result.proposalId, release: releaseForTests() });
  const script = STARTER_SCRIPT as unknown as { scenes: { argumentPurpose: string }[]; lines: { text: string }[] };
  const purpose = script.scenes[0]!.argumentPurpose;
  const line = script.lines[0]!.text;
  const last = line.lastIndexOf("storage");
  expect(view.status).toBe("needs_clarification");
  expect(view.clarification).toEqual({
   question: 'Which occurrence of "storage" should change?',
   readings: [
    { id: "r1", summary: "/scenes/0/argumentPurpose", operations: [{ op: "set", path: "/scenes/0/argumentPurpose", before: purpose, after: purpose.replace("storage", "capacity") }] },
    { id: "r2", summary: "/lines/0/text", operations: [{ op: "set", path: "/lines/0/text", before: line, after: line.replace("storage", "capacity") }] },
    { id: "r3", summary: "/lines/0/text", operations: [{ op: "set", path: "/lines/0/text", before: line, after: `${line.slice(0, last)}capacity${line.slice(last + "storage".length)}` }] },
   ],
  });
  expect(view.diff).toEqual([]);
  expect(view.goesOutOfDate).toEqual(["Nothing goes out of date."]);
  expect(view.paidRegeneration).toBe("none");
  expect(view.decision).toBeNull();
 });

 test("a starter proposal without gate evidence says nothing goes out of date", async () => {
  const db = await startedProduction();
  const answered = scriptedInterpreter(() => literalReplace(TEXT, STARTER_SCRIPT));
  expect(await readStudioHead(db, ADDRESS)).toBeNull();
  const result = await requestStudioChange(runtimeOver(db, answered), ADDRESS, REQUEST);
  if (result.kind !== "proposal") throw new Error("expected a proposal");
  const view = await studioProposalView(runtimeOver(db, answered), ADDRESS, { person: OWNER, proposalId: result.proposalId, release: releaseForTests() });
  expect(view.goesOutOfDate).toEqual(["Nothing goes out of date."]);
 });

 test("a starter proposal after plan checks passed lists current plan evidence first", async () => {
  const db = new MemoryStateDatabase();
  const answered = scriptedInterpreter(() => literalReplace(TEXT, STARTER_SCRIPT));
  const rt = { ...runtimeOver(db, answered), isProven: createIsProvenFromRegistry(loadControlsRegistry(studioGateControlsDir())) };
  const productionId = await seedStarterFixture(rt, ACCOUNT, "Starter", "preview-evidence");
  const address = { accountId: ACCOUNT, productionId };
  const head = await readStudioHead(db, address);
  if (head === null) throw new Error("expected an intent run");
  const run = await loadStudioRun(db, address, head);
  expect(run.evidence.some((item) => item.unitId === "intent" && item.gate === "plan" && item.authority === "instrument" && item.result === "pass")).toBe(true);
  const result = await requestStudioChange(rt, address, REQUEST);
  if (result.kind !== "proposal") throw new Error("expected a proposal");
  const view = await studioProposalView(rt, address, { person: OWNER, proposalId: result.proposalId, release: null });
  expect(view.goesOutOfDate[0]).toBe(`plan gate evidence on plan revision ${head.planRevision}`);
  expect(view.goesOutOfDate).not.toContain("Nothing goes out of date.");
  const preview = await studioProposalPreview(rt, address, { person: OWNER, proposalId: result.proposalId, release: STUDIO_GATE_RELEASE() });
  expect(view.goesOutOfDate).toEqual(preview.stale.map((item) => item.name));
 });

 test("a proposal with no recorded operation has no interpreter line", async () => {
  const db = await startedProduction();
  const answered = scriptedInterpreter(() => literalReplace(TEXT, STARTER_SCRIPT));
  const result = await requestStudioChange(runtimeOver(db, answered), ADDRESS, REQUEST);
  if (result.kind !== "proposal") throw new Error("expected a proposal");
  const view = await studioProposalView(runtimeOver(db, answered), ADDRESS, { person: OWNER, proposalId: result.proposalId, release: releaseForTests() });
  expect(view.interpreterLine).toBeNull();
  expect(view.interpreter).toBeNull();
 });

 test("with a recorded quote count, the line reads cheapest of n quoted", async () => {
  const db = await startedProduction();
  const answered = scriptedInterpreter(() => withOperations(literalReplace(TEXT, STARTER_SCRIPT), ["change-op-2"]));
  await seedSettledOperation(db, "change-op-2", 3_700, 4_000, 2);
  const result = await requestStudioChange(runtimeOver(db, answered), ADDRESS, REQUEST);
  if (result.kind !== "proposal") throw new Error("expected a proposal");
  const view = await studioProposalView(runtimeOver(db, answered), ADDRESS, { person: OWNER, proposalId: result.proposalId, release: releaseForTests() });
  expect(view.interpreterLine).toBe("Hosted · openai gpt-5.4-mini · cheapest of 2 quoted · cost $0.0037");
  expect(view.interpreter).toMatchObject({ operationId: "change-op-2", settledMicros: 3_700, quotedCandidates: 2 });
 });

 test("a refused proposal shows its status refused, with the refusal's code and a message", async () => {
  const db = await startedProduction();
  const answered = scriptedInterpreter(() => prose());
  const result = await requestStudioChange(runtimeOver(db, answered), ADDRESS, REQUEST);
  if (result.kind !== "proposal") throw new Error("expected a proposal");
  const view = await studioProposalView(runtimeOver(db, answered), ADDRESS, { person: OWNER, proposalId: result.proposalId, release: releaseForTests() });
  expect(view.status).toBe("refused");
  expect(view.refusal).toMatchObject({ code: "unsupported", message: expect.stringContaining("typed proposal") });
  expect(view.diff).toEqual([]);
 });
});

/** An operation of the proposal's account, for the interpreter line. */
async function seedSettledOperation(db: StateDatabase, id: string, actualMicros: number | null, maximumMicros: number, quotedCandidates?: number, accounting?: OperationAccounting): Promise<void> {
 const operation: Json = {
  id,
  productionId: PRODUCTION,
  parentActionId: "action-change",
  logicalStepId: "interpret/change",
  inputBindingDigest: `sha256:${id}-input`,
  state: accounting?.basis === "pending" ? "result_ready" : "settled",
  dispatchNonce: null,
  providerJobId: null,
  acknowledgementDigest: null,
  resultDigest: null,
  costEvidenceDigest: accounting === undefined || accounting.basis === "pending" ? null : `sha256:${id}-cost`,
  actualMicros,
  ...(accounting === undefined ? {} : { accounting }),
  provider: "openai",
  model: "gpt-5.4-mini",
  credentialRevision: 1,
  requestDigest: `sha256:${id}-request`,
  ...(quotedCandidates === undefined ? {} : { quotedCandidates }),
  transportDigest: `sha256:${id}-transport`,
  quoteDigest: `sha256:${id}-quote`,
  quoteKind: "bounded",
  quoteSource: "provider_facts",
  endpointId: "openai.responses",
  maximumMicros,
 };
 await db.transaction(async (tx) => tx.create(hostedOperationPath(ACCOUNT, id), operation));
}