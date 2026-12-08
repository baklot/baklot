import { describe, expect, test } from "bun:test";
import { acceptStudioProposal, fillProposal, loadStudioProposal, requestStudioChange } from "../../src/hosted/studio/change.ts";
import { quoteStudioChange, readStudioChangeSendHistory, recoverStudioChangeSend, sendStudioChange, studioChangeRequestView, type StudioChangeRequestRecord } from "../../src/hosted/studio/change-quote.ts";
import { readStudioChangeSendIndex, studioChangeSendIndexPath } from "../../src/hosted/studio/change-send-index.ts";
import { BudgetRepository, productionBudgetPath, reservationPath, type Reservation } from "../../src/hosted/budget-state.ts";
import { studioChangeSendReadinessPath } from "../../src/hosted/studio/change-send-index.ts";
import { archiveStudioProduction, restoreStudioProduction } from "../../src/hosted/studio/production-archive.ts";
import { readStudioResumeHold, studioResumeHoldPath } from "../../src/hosted/studio/resume-hold.ts";
import { nudgeStudioWork, type StudioWorkRuntime } from "../../src/hosted/studio/work-index.ts";
import { personAccountAuthority, prepareOwnerAct, recordOwnerAct } from "../../src/hosted/studio/owner-acts.ts";
import { STUDIO_CHANGE_REQUEST_SENT_FORMAT, STUDIO_INTERPRET_ACTION_FORMAT, STUDIO_INTERPRET_ACTION_KIND } from "../../src/hosted/studio/kind.ts";
import { loadProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { hostedOperationAdmissionPath, hostedOperationId, hostedOperationPath, operationInputDigest, type OperationAdmission, type ProviderOperation } from "../../src/hosted/operation-state.ts";
import { studioChangeSendPath, studioProposalPath, type StudioChangeSendMarker, type StudioInterpretationInput, type StudioProposalRecord } from "../../src/hosted/studio/contract.ts";
import { StudioQuotedTargetMoved } from "../../src/hosted/studio/controller-core.ts";
import { seedStarterFixture } from "./fixtures/starter-production.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { createHostedChangeInterpreter } from "../../src/hosted/studio/interpretation.ts";
import { PAGES_STATION } from "../../src/hosted/studio/interpretation-availability.ts";
import { STUDIO_STARTER } from "../../src/hosted/studio/starter.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { literalReplaceAnswer, type ScenarioAnswer } from "../../../providers/test/wire-fakes/text-scenarios.ts";
import { ADDRESS, MODELS, PERSON, NOW_MS, budgetsOf, changeContext, changeRequest, fakesWith, interpreterFor, newLog, providerPort, requestCounts, seed, storedActions, storedOperations, testKeys } from "./fixtures/interpretation-harness.ts";
import { ADDRESS as CHANGE_ADDRESS, OWNER, STARTER_SCRIPT, runtimeOver, startedProduction } from "./fixtures/change-harness.ts";
import { withSimulatedHoldWriterCutover, wrapSimulatedMemoryDatabase } from "./fixtures/hold-cutover-simulation.ts";
import { answer, literalReplace, scriptedInterpreter } from "./fixtures/scripted-interpreter.ts";
import { hostedAccountKey, hostedActionPath, hostedProductionPath, type Action, type Json, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import type { SpendHoldReason } from "../../../core/src/provider-vocabulary.ts";
import { studioSpendPage } from "../../src/hosted/studio/spend.ts";
import { studioMoney, type StudioLineLink } from "../../src/hosted/studio/stage-view.ts";

const HOLD_CASES: Readonly<Record<SpendHoldReason, { readonly line: string; readonly links: readonly StudioLineLink[] }>> = {
 prohibition: { line: "The contract forbids what was asked for.", links: [] },
 route_unavailable: { line: "No allowed model can do this with the keys saved.", links: [] },
 credential_unavailable: { line: "A key this needs is missing or was changed.", links: [{ text: "key", path: "/account/keys" }] },
 quote_unavailable: { line: "No current price is available for any allowed model.", links: [] },
 spend_refused: { line: "This would go over a spending limit.", links: [{ text: "spending limit", path: "/account/limits" }] },
 budget_breached: { line: "A spending limit was breached. Nothing more is spent until it is cleared.", links: [{ text: "spending limit", path: "/account/limits" }] },
};

function tracking(memory: StateDatabase) {
 let count = 0;
 const db: StateDatabase = {
  get: (path) => memory.get(path),
  listActions: (accountKey, productionId) => memory.listActions(accountKey, productionId),
  transaction: (body) => memory.transaction((tx) => body({
   get: <T>(path: string) => tx.get<T>(path),
   create: <T>(path: string, value: T) => { count += 1; tx.create(path, value); },
   set: <T>(path: string, value: T) => { count += 1; tx.set(path, value); },
   delete: (path: string) => { count += 1; (tx as StateTransaction & { delete(path: string): void }).delete(path); },
  } as StateTransaction & { delete(path: string): void })),
 };
 return { db, writes: () => count };
}

/** Model an owner-released hold in these quote-specific tests; the Resume route has its own coverage. */
async function releaseRestoredHoldFixture(db: StateDatabase, address: { readonly accountId: string; readonly productionId: string }): Promise<string> {
 return db.transaction(async (tx) => {
  const hold = await readStudioResumeHold(tx, address);
  if (hold === null || hold.state !== "held") throw new Error("expected a restored held production");
  tx.set(studioResumeHoldPath(address), {
   ...hold, state: "released", release: { previewDigest: `sha256:${"a".repeat(64)}`, at: hold.archivedAt, by: hold.archivedBy }, wake: "done",
  });
  return hold.holdId;
 });
}

const input = () => ({ address: ADDRESS, stationId: PAGES_STATION, person: PERSON, request: changeRequest(), context: changeContext() });

describe("interpretation quote and ceiling", () => {
 test("quote prices the actual request without an action, operation, reservation or paid send", async () => {
  const db = await seed({ keys: ["openai", "gemini"] });
  const fakes = fakesWith();
  const before = await budgetsOf(db);
  const quote = await interpreterFor(db, fakes).quote(input());
  expect(quote.kind).toBe("quoted");
  if (quote.kind !== "quoted") throw new Error("expected a quote");
  expect(quote.maximumMicros).toBeGreaterThan(0);
  expect(quote.maximumMicros).toBeLessThanOrEqual(quote.capMicros);
  expect(quote.quotedCandidates).toBeGreaterThan(0);
  expect(await budgetsOf(db)).toEqual(before);
  expect(storedOperations(db)).toEqual([]);
  expect(await storedActions(db)).toEqual([]);
  expect(requestCounts(fakes).paid).toBe(0);
 });

 test("a changed price above the person's ceiling refuses before writing or sending", async () => {
  const db = await seed({ keys: ["openai", "gemini"] });
  const fakes = fakesWith();
  const interpreter = interpreterFor(db, fakes);
  const quote = await interpreter.quote(input());
  if (quote.kind !== "quoted") throw new Error("expected a quote");
  const result = await interpreter.interpret({ ...input(), ceilingMicros: quote.maximumMicros - 1 });
  expect(result).toEqual({ kind: "over_quote", maximumMicros: quote.maximumMicros });
  expect(storedOperations(db)).toEqual([]);
  expect(await storedActions(db)).toEqual([]);
  expect(requestCounts(fakes).paid).toBe(0);
 });

 test("a retry cannot reserve more than remains of the quoted maximum", async () => {
  let answers = 0;
  const invalidThenValid = (message: string | null): ScenarioAnswer => {
   answers += 1;
   return answers === 1 ? ({ status: "unknown" } as unknown as ScenarioAnswer) : literalReplaceAnswer(message);
  };
  const db = await seed({ keys: ["openai", "gemini"] });
  const fakes = fakesWith(invalidThenValid);
  const interpreter = interpreterFor(db, fakes);
  const quote = await interpreter.quote(input());
  if (quote.kind !== "quoted") throw new Error("expected a quote");
  const result = await interpreter.interpret({ ...input(), ceilingMicros: quote.maximumMicros });
  expect(result.kind).toBe("proposal");
  const budgets = await budgetsOf(db);
  for (const budget of [budgets.production, budgets.station]) {
   expect((budget?.spentMicros ?? 0) + (budget?.reservedMicros ?? 0)).toBeLessThanOrEqual(quote.maximumMicros);
  }
  expect(requestCounts(fakes).paid).toBe(1);
  expect(storedOperations(db)).toHaveLength(1);
 });

 test("a retry still runs when both its reservation and the first cost fit the ceiling", async () => {
  let answers = 0;
  const db = await seed({ keys: ["openai", "gemini"] });
  const fakes = fakesWith((message) => {
   answers += 1;
   return answers === 1 ? ({ status: "unknown" } as unknown as ScenarioAnswer) : literalReplaceAnswer(message);
  });
  const interpreter = interpreterFor(db, fakes);
  const quote = await interpreter.quote(input());
  if (quote.kind !== "quoted") throw new Error("expected a quote");
  const ceiling = quote.maximumMicros * 3;
  const result = await interpreter.interpret({ ...input(), ceilingMicros: ceiling });
  expect(result.kind).toBe("proposal");
  if (result.kind !== "proposal") throw new Error("expected a proposal");
  expect(result.operationIds).toHaveLength(2);
  expect(requestCounts(fakes).paid).toBe(2);
  const budgets = await budgetsOf(db);
  expect((budgets.production?.spentMicros ?? 0) + (budgets.production?.reservedMicros ?? 0)).toBeLessThanOrEqual(ceiling);
 });

 test("a target that moves while the quote is held is refused expired without a request write", async () => {
  const db = new MemoryStateDatabase();
  const productionId = await seedStarterFixture(runtimeOver(db, null), OWNER.accountId, "Quote", "quote-held-target-moved");
  const address = { accountId: OWNER.accountId, productionId };
  const counted = tracking(db);
  const interpreter = {
   ...scriptedInterpreter(() => ({ kind: "held", reason: "quote_unavailable", detail: "not sent" })),
   quote: async () => {
    const content = JSON.parse(JSON.stringify(STARTER_SCRIPT).replace("Energy storage", "Battery storage")) as Json;
    await writeStudioArtifact(db, { lineage: { from: "human_input" },
     ...address, artifactId: "script", type: "script", baseRevision: 1, content,
     author: OWNER, origin: "change_request", proposalId: "prop_fixture", summary: "A revised script"
    });
    return { kind: "held" as const, reason: "quote_unavailable" as const, detail: "not sent" };
   },
  };
  await expect(quoteStudioChange(runtimeOver(counted.db, interpreter), address, {
   person: OWNER, stageId: "pages", artifactId: "script", baseRevision: 1, text: "Change the script",
  })).rejects.toMatchObject({ code: "expired" });
  expect(counted.writes()).toBe(0);
 });

 test("every held quote carries the reason's server sentence and only its applicable link", async () => {
  const db = new MemoryStateDatabase();
  const productionId = await seedStarterFixture(runtimeOver(db, null), OWNER.accountId, "Quote", "quote-hold-lines");
  const address = { accountId: OWNER.accountId, productionId };
  const counted = tracking(db);
  for (const reason of Object.keys(HOLD_CASES) as SpendHoldReason[]) {
   const detail = `internal-detail-${reason}`;
   const interpreter = { ...scriptedInterpreter(() => ({ kind: "held", reason, detail })), quote: async () => ({ kind: "held" as const, reason, detail }) };
   const result = await quoteStudioChange(runtimeOver(counted.db, interpreter), address, { person: OWNER, stageId: "pages", artifactId: "script", baseRevision: 1, text: "Change the script" });
   expect(result).toEqual({ kind: "held", reason, detail, ...HOLD_CASES[reason] });
   if (result.kind !== "held") throw new Error("expected a hold");
   expect(result.line).not.toContain(detail);
   for (const link of result.links) expect(result.line.split(link.text)).toHaveLength(2);
  }
  expect(counted.writes()).toBe(0);
 });

 test("catalog holds keep their cost sentence and earlier operation references, including an expired target", async () => {
  for (const move of [false, true]) {
   const db = new MemoryStateDatabase();
   const productionId = await seedStarterFixture(runtimeOver(db, null), OWNER.accountId, "Catalog hold", `catalog-hold-${move}`);
   const address = { accountId: OWNER.accountId, productionId };
   const detail = "The price list changed before this was sent. Earlier work cost $0.0004, from the listed rate. Ask again to see the new price.";
   const operationIds = ["op_earlier_fixture"];
   const interpreter = {
    ...scriptedInterpreter(async () => {
     if (move) {
      const content = JSON.parse(JSON.stringify(STARTER_SCRIPT).replace("Energy storage", "Battery storage")) as Json;
      await writeStudioArtifact(db, { lineage: { from: "human_input" },
       ...address, artifactId: "script", type: "script", baseRevision: 1, content,
       author: OWNER, origin: "human_edit", summary: "The target changed during interpretation."
      });
     }
     return { kind: "held", reason: "catalog_changed", detail, operationIds };
    }),
    quote: async () => ({ kind: "quoted" as const, provider: "openai", model: "fixture", maximumMicros: 1, capMicros: 10, quotedCandidates: 1, quoteDigest: "fixture-digest" }),
   };
   const rt = runtimeOver(db, interpreter);
   const quoted = await quoteStudioChange(rt, address, { person: OWNER, stageId: "pages", artifactId: "script", baseRevision: 1, text: "Change the script" });
   if (quoted.kind !== "quoted") throw new Error("expected a quote");
   const result = await sendStudioChange(rt, address, { person: OWNER, requestId: quoted.requestId });
   if (!move) expect(result).toEqual({ kind: "held", reason: "catalog_changed", detail, line: detail, links: [], operationIds });
   else {
    if (result.kind !== "proposal") throw new Error("expected an expired proposal");
    const stored = await db.get<StudioProposalRecord>(studioProposalPath(address.accountId, address.productionId, result.proposalId));
    expect(stored?.proposal.status).toBe("expired");
    expect(stored?.operationIds).toEqual(operationIds);
   }
  }
 });

 test("every held send carries the reason's server sentence and only its applicable link", async () => {
  const db = new MemoryStateDatabase();
  const productionId = await seedStarterFixture(runtimeOver(db, null), OWNER.accountId, "Quote", "send-hold-lines");
  const address = { accountId: OWNER.accountId, productionId };
  for (const reason of Object.keys(HOLD_CASES) as SpendHoldReason[]) {
   const detail = `internal-detail-${reason}`;
   const interpreter = {
    ...scriptedInterpreter(() => ({ kind: "held", reason, detail })),
    quote: async () => ({ kind: "quoted" as const, provider: "openai", model: "fixture", maximumMicros: 1, capMicros: 10, quotedCandidates: 1, quoteDigest: "fixture-digest" }),
   };
   const rt = runtimeOver(db, interpreter);
   const quoted = await quoteStudioChange(rt, address, { person: OWNER, stageId: "pages", artifactId: "script", baseRevision: 1, text: "Change the script" });
   if (quoted.kind !== "quoted") throw new Error("expected a quote");
   const result = await sendStudioChange(rt, address, { person: OWNER, requestId: quoted.requestId });
   expect(result).toEqual({ kind: "held", reason, detail, ...HOLD_CASES[reason] });
   if (result.kind !== "held") throw new Error("expected a hold");
   expect(result.line).not.toContain(detail);
   for (const link of result.links) expect(result.line.split(link.text)).toHaveLength(2);
  }
 });

 test("a held send releases its claim so a later send can produce a proposal", async () => {
  const db = new MemoryStateDatabase();
  const productionId = await seedStarterFixture(runtimeOver(db, null), OWNER.accountId, "Quote", "send-hold-retry");
  const address = { accountId: OWNER.accountId, productionId };
  const text = 'Replace "Energy storage" with "Battery storage"';
  let calls = 0;
  const interpreter = {
   ...scriptedInterpreter(() => {
    calls += 1;
    return calls === 1 ? { kind: "held", reason: "quote_unavailable", detail: "not priced" } : literalReplace(text, STARTER_SCRIPT);
   }),
   quote: async () => ({ kind: "quoted" as const, provider: "openai", model: "fixture", maximumMicros: 1, capMicros: 10, quotedCandidates: 1, quoteDigest: "fixture-digest" }),
  };
  const rt = runtimeOver(db, interpreter);
  const quoted = await quoteStudioChange(rt, address, { person: OWNER, stageId: "pages", artifactId: "script", baseRevision: 1, text });
  if (quoted.kind !== "quoted") throw new Error("expected a quote");
  expect((await sendStudioChange(rt, address, { person: OWNER, requestId: quoted.requestId })).kind).toBe("held");
  expect(await readStudioChangeSendIndex(db, address)).toEqual([]);
  expect((await sendStudioChange(rt, address, { person: OWNER, requestId: quoted.requestId })).kind).toBe("proposal");
  expect(await readStudioChangeSendIndex(db, address)).toEqual([]);
  expect(calls).toBe(2);
 });

 test("a moved-target refusal after a paid answer preserves its history for recovery", async () => {
  const db = await seed({ keys: ["openai", "gemini"] });
  const fakes = fakesWith();
  const upstream = interpreterFor(db, fakes);
  const owner = { kind: "person" as const, accountId: ADDRESS.accountId };
  const base = runtimeOver(db, upstream, () => NOW_MS);
  const productionId = await seedStarterFixture(base, owner.accountId, "Paid target race", "paid-target-race");
  const address = { accountId: owner.accountId, productionId };
  await new BudgetRepository(db, owner.accountId).createStationBudget(productionId, "pages", 1_000_000);
  await db.transaction(async (tx) => {
   tx.set(productionBudgetPath(owner.accountId, productionId), { limitMicros: 1_000_000, reservedMicros: 0, spentMicros: 0, breached: false, revision: 1 });
  });
  const quoted = await quoteStudioChange(base, address, { person: owner, stageId: "pages", artifactId: "script", baseRevision: 1, text: 'Replace "Energy storage" with "Battery storage"' });
  if (quoted.kind !== "quoted") throw new Error("expected a quote");
  const interpreter = {
   ...upstream,
   interpret: async (...args: Parameters<typeof upstream.interpret>) => {
    await upstream.interpret(...args);
    const content = JSON.parse(JSON.stringify(STARTER_SCRIPT).replace("Energy storage", "Battery storage")) as Json;
    await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...address, artifactId: "script", type: "script", baseRevision: 1, content, author: owner, origin: "change_request", proposalId: "prop_fixture", summary: "Moved after the paid answer" });
    throw new StudioQuotedTargetMoved();
   },
  };
  await expect(sendStudioChange({ ...base, interpreter }, address, { person: owner, requestId: quoted.requestId })).rejects.toBeInstanceOf(StudioQuotedTargetMoved);
  const paid = storedOperations(db).filter((operation) => operation.productionId === productionId);
  expect(paid).toHaveLength(1);
  expect(requestCounts(fakes).paid).toBe(1);
  expect(await db.transaction((tx) => readStudioChangeSendHistory(tx, address, quoted.requestId))).toMatchObject({ kind: "answered", operationIds: [paid[0]!.id] });
  const recovered = await sendStudioChange(base, address, { person: owner, requestId: quoted.requestId });
  expect(recovered.kind).toBe("proposal");
  if (recovered.kind !== "proposal") throw new Error("expected recovered proposal");
  expect(await loadStudioProposal(db, address, recovered.proposalId)).toMatchObject({ proposal: { status: "expired" }, operationIds: [paid[0]!.id] });
  expect(requestCounts(fakes).paid).toBe(1);
 });

 test("archive cannot discard a paid proposal while its send is still recording after the lease expires", async () => {
  const db = await seed({ keys: ["openai", "gemini"] });
  const fakes = fakesWith();
  const underlying = interpreterFor(db, fakes);
  const interpreted = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const interpreter = {
   ...underlying,
   interpret: async (...args: Parameters<typeof underlying.interpret>) => {
    const result = await underlying.interpret(...args);
    interpreted.resolve();
    await resume.promise;
    return result;
   },
  };
  let now = NOW_MS;
  const rt = withSimulatedHoldWriterCutover(runtimeOver(db, interpreter, () => now));
  const owner = { kind: "person", accountId: ADDRESS.accountId } as const;
  const productionId = await seedStarterFixture(rt, owner.accountId, "Paid proposal", "archive-paid-proposal-race");
  const address = { accountId: owner.accountId, productionId };
  await new BudgetRepository(db, owner.accountId).createStationBudget(productionId, "pages", 1_000_000);
  await db.transaction(async (tx) => {
   tx.set(productionBudgetPath(owner.accountId, productionId), { limitMicros: 1_000_000, reservedMicros: 0, spentMicros: 0, breached: false, revision: 1 });
   tx.set(studioChangeSendReadinessPath(address), {
    format: "studio-change-send-readiness-v2", sourceRevision: "a".repeat(40),
    verifiedAt: new Date(NOW_MS).toISOString(), coverage: { changeSends: true, reviewMedia: true },
    evidence: { kind: "legacy_inventory", writerDrain: "test-only-drain", inventory: "test-only-inventory" },
   });
  });
  const quoted = await quoteStudioChange(rt, address, {
   person: owner, stageId: "pages", artifactId: "script", baseRevision: 1,
   text: 'Replace "Energy storage" with "Battery storage"',
  });
  if (quoted.kind !== "quoted") throw new Error("expected a quote");
  const sending = sendStudioChange(rt, address, { person: owner, requestId: quoted.requestId });
  void sending.catch(() => undefined);
  try {
   await Promise.race([interpreted.promise, sending.then(() => { throw new Error("send ended before the pause"); })]);
   const operations = storedOperations(db).filter((operation) => operation.productionId === productionId);
   expect(operations).toHaveLength(1);
   expect(operations[0]!.state).toBe("settled");
   const action = await db.get<Action>(hostedActionPath(owner.accountId, operations[0]!.parentActionId));
   expect(action?.status).toBe("succeeded");
   expect(requestCounts(fakes).paid).toBe(1);
   const marker = await db.get<{ state: string; expiresAtMs: number }>(studioChangeSendPath(owner.accountId, productionId, quoted.requestId));
   expect(marker?.state).toBe("sending");
   expect(marker?.expiresAtMs).toBeGreaterThan(now);
   now += rt.leaseMs + rt.maxClockSkewMs + 1;
   expect(await archiveStudioProduction(rt, address, owner)).toEqual({ changed: true });
   expect(await readStudioChangeSendIndex(db, address)).toEqual([]);
  } finally {
   resume.resolve();
  }
  await expect(sending).rejects.toMatchObject({ message: "production_archived" });
  const recoveredMarker = await db.get<StudioChangeSendMarker>(studioChangeSendPath(owner.accountId, productionId, quoted.requestId));
  if (recoveredMarker === null || !("result" in recoveredMarker) || recoveredMarker.result.kind !== "proposal") throw new Error("expected the recovered paid proposal");
  const result = recoveredMarker.result;
  const proposal = await loadStudioProposal(db, address, result.proposalId);
  expect(proposal?.operationIds).toEqual(storedOperations(db).filter((operation) => operation.productionId === productionId).map((operation) => operation.id));
  expect(await readStudioChangeSendIndex(db, address)).toEqual([]);
  expect(await db.get(studioChangeSendPath(owner.accountId, productionId, quoted.requestId))).toMatchObject({ result });
  expect(requestCounts(fakes).paid).toBe(1);
  expect(await archiveStudioProduction(rt, address, owner)).toEqual({ changed: false });
  expect(await restoreStudioProduction(rt, address, owner)).toEqual({ changed: true });
  expect(await loadStudioProposal(db, address, result.proposalId)).toEqual(proposal);
 });

 test("owner write-off closes the uncertain send for archive without allowing a second charge", async () => {
  const db = await seed({ keys: ["openai", "gemini"] });
  const fakes = fakesWith();
  fakes.openai.inject("openai.responses", { kind: "network_after_accept" });
  fakes.gemini.inject("gemini.generate-content", { kind: "network_after_accept" });
  const interpreter = interpreterFor(db, fakes);
  const rt = withSimulatedHoldWriterCutover(runtimeOver(db, interpreter, () => NOW_MS));
  const owner = { kind: "person", accountId: ADDRESS.accountId } as const;
  const productionId = await seedStarterFixture(rt, owner.accountId, "Write-off", "archive-written-off-send");
  const address = { accountId: owner.accountId, productionId };
  await new BudgetRepository(db, owner.accountId).createStationBudget(productionId, "pages", 1_000_000);
  await db.transaction(async (tx) => {
   tx.set(productionBudgetPath(owner.accountId, productionId), { limitMicros: 1_000_000, reservedMicros: 0, spentMicros: 0, breached: false, revision: 1 });
   tx.set(studioChangeSendReadinessPath(address), {
    format: "studio-change-send-readiness-v2", sourceRevision: "a".repeat(40),
    verifiedAt: new Date(NOW_MS).toISOString(), coverage: { changeSends: true, reviewMedia: true },
    evidence: { kind: "legacy_inventory", writerDrain: "test-only-drain", inventory: "test-only-inventory" },
   });
  });
  const quoted = await quoteStudioChange(rt, address, {
   person: owner, stageId: "pages", artifactId: "script", baseRevision: 1,
   text: 'Replace "Energy storage" with "Battery storage"',
  });
  if (quoted.kind !== "quoted") throw new Error("expected a quote");
  await expect(sendStudioChange(rt, address, { person: owner, requestId: quoted.requestId })).rejects.toMatchObject({ code: "submission_unknown" });
  const operations = storedOperations(db).filter((operation) => operation.productionId === productionId);
  expect(operations).toHaveLength(1);
  const operation = operations[0]!;
  expect(operation.state).toBe("unknown");
  expect(requestCounts(fakes).paid).toBe(1);
  await expect(archiveStudioProduction(rt, address, owner)).rejects.toMatchObject({ code: "busy" });
  const options = { authority: personAccountAuthority, clock: () => NOW_MS };
  const prepared = await prepareOwnerAct(db, owner.accountId, { actor: owner, act: { kind: "write_off", operationId: operation.id } }, options);
  await recordOwnerAct(db, owner.accountId, { actor: owner, challengeId: prepared.challengeId, response: "passkey-ok" }, {
   ...options, verifier: { verify: async () => ({ credentialId: "key" }) },
  });
  const settled = await db.get<ProviderOperation>(hostedOperationPath(owner.accountId, operation.id));
  expect(settled).toMatchObject({ state: "settled", accounting: { basis: "owner_write_off" } });
  if (settled === null) throw new Error("settled operation missing");
  const actionPath = hostedActionPath(owner.accountId, operation.parentActionId);
  const parent = await db.get<Action>(actionPath);
  if (parent === null) throw new Error("parent action missing");
  expect(parent.status).toBe("failed");
  await db.transaction(async (tx) => { tx.set(actionPath, { ...parent, status: "running" }); });
  await expect(archiveStudioProduction(rt, address, owner)).rejects.toMatchObject({ code: "busy" });
  await db.transaction(async (tx) => { tx.set(actionPath, parent); });
  // A later unknown submission still blocks, even if its reservation is zero.
  const logicalStep = `interpret/${quoted.requestId}`;
  const admissionPath = hostedOperationAdmissionPath(owner.accountId, productionId, logicalStep);
  const admission = await db.get<OperationAdmission>(admissionPath);
  if (admission === null) throw new Error("operation admission missing");
  const nextId = hostedOperationId(productionId, logicalStep, admission.ordinal + 1);
  await db.transaction(async (tx) => {
   tx.set(admissionPath, { ...admission, ordinal: admission.ordinal + 1, operationId: nextId });
   tx.create(hostedOperationPath(owner.accountId, nextId), { ...settled, id: nextId, admissionOrdinal: admission.ordinal + 1, state: "unknown", maximumMicros: 0 });
  });
  await expect(archiveStudioProduction(rt, address, owner)).rejects.toMatchObject({ code: "busy" });
  await db.transaction(async (tx) => {
   tx.set(admissionPath, admission);
   tx.delete(hostedOperationPath(owner.accountId, nextId));
  });
  expect(await archiveStudioProduction(rt, address, owner)).toEqual({ changed: true });
  expect(await readStudioChangeSendIndex(db, address)).toEqual([]);
  expect(await db.get(studioChangeSendPath(owner.accountId, productionId, quoted.requestId))).toMatchObject({ state: "idle" });
  expect(await restoreStudioProduction(rt, address, owner)).toEqual({ changed: true });
  await releaseRestoredHoldFixture(db, address);
  await expect(sendStudioChange(rt, address, { person: owner, requestId: quoted.requestId })).rejects.toMatchObject({ code: "submission_unknown" });
  expect(requestCounts(fakes).paid).toBe(1);
 });

 test("archive clears more than 61 written-off sends in bounded transactions without permitting replay", async () => {
  for (const size of [62, 130]) {
   const db = new MemoryStateDatabase();
   const text = 'Replace "Energy storage" with "Battery storage"';
   const scripted = scriptedInterpreter(() => literalReplace(text, STARTER_SCRIPT));
   const interpreter = {
    ...scripted,
    quote: async () => ({ kind: "quoted" as const, provider: "openai", model: "fixture", maximumMicros: 1, capMicros: 10, quotedCandidates: 1, quoteDigest: "fixture-digest" }),
   };
   const rt = withSimulatedHoldWriterCutover(runtimeOver(db, interpreter));
   const productionId = await seedStarterFixture(rt, OWNER.accountId, "Many settled sends", `archive-batch-${size}`);
   const address = { accountId: OWNER.accountId, productionId };
   await db.transaction(async (tx) => {
    tx.set(studioChangeSendReadinessPath(address), {
     format: "studio-change-send-readiness-v2", sourceRevision: "a".repeat(40),
     verifiedAt: new Date(NOW_MS).toISOString(), coverage: { changeSends: true, reviewMedia: true },
     evidence: { kind: "legacy_inventory", writerDrain: "test-only-drain", inventory: "test-only-inventory" },
    });
   });
   const quoted = await quoteStudioChange(rt, address, { person: OWNER, stageId: "pages", artifactId: "script", baseRevision: 1, text });
   if (quoted.kind !== "quoted") throw new Error("expected a quote");
   const requests = [quoted.requestId, ...Array.from({ length: size - 1 }, (_, index) => `req_batch_${index}`)];
   for (const [index, requestId] of requests.entries()) {
    const logicalStepId = `interpret/${requestId}`;
    const operationId = hostedOperationId(productionId, logicalStepId, 0);
    const actionId = `batch-action-${index}`;
    const action: Action = {
     id: actionId, productionId, kind: STUDIO_INTERPRET_ACTION_KIND, paid: false,
     payload: { format: STUDIO_INTERPRET_ACTION_FORMAT, requestId }, fingerprint: actionId,
     status: "failed", epoch: 0, owner: null, claimId: null, expiresAtMs: null,
     createdAtMs: NOW_MS, updatedAtMs: NOW_MS, result: { outcome: "submission_unknown" },
    };
    const operation = {
     id: operationId, productionId, parentActionId: actionId, logicalStepId, admissionOrdinal: 0,
     state: "settled", maximumMicros: 1, actualMicros: 1, accounting: { schema: 1, basis: "owner_write_off" },
    };
    await db.transaction(async (tx) => {
     tx.create(hostedActionPath(OWNER.accountId, actionId), action);
     tx.create(hostedOperationPath(OWNER.accountId, operationId), operation);
     tx.create(hostedOperationAdmissionPath(OWNER.accountId, productionId, logicalStepId), {
      format: "operation-admission-v1", productionId, logicalStepId, ordinal: 0, operationId,
     });
     tx.create(studioChangeSendPath(OWNER.accountId, productionId, requestId), {
      format: STUDIO_CHANGE_REQUEST_SENT_FORMAT, state: "sending", claimId: `ended-${index}`, expiresAtMs: Number.MIN_SAFE_INTEGER,
     });
    });
   }
   await db.transaction(async (tx) => {
    tx.set(studioChangeSendIndexPath(address), { format: "studio-change-send-index-v1", requestIds: requests });
   });
   const writes: number[] = [];
   let interrupt = size === 130;
   const bounded: StateDatabase = wrapSimulatedMemoryDatabase(db, {
    get: (path) => db.get(path), listActions: (accountKey, production) => db.listActions(accountKey, production),
    transaction: async <T>(body: (tx: StateTransaction) => Promise<T>) => {
     let count = 0;
     const result = await db.transaction(async (tx) => {
      const value = await body({
       get: (path) => tx.get(path),
       create: (path, value) => { count++; tx.create(path, value); },
       set: (path, value) => { count++; tx.set(path, value); },
       delete: (path) => { count++; tx.delete(path); },
      });
      writes.push(count);
      if (count > 64) throw new Error(`transaction attempted ${count} writes`);
      return value;
     });
     if (interrupt && count > 0) { interrupt = false; throw new Error("interrupted after cleanup committed"); }
     return result;
    },
   });
   if (size === 130) {
    await expect(archiveStudioProduction(withSimulatedHoldWriterCutover(runtimeOver(bounded, interpreter)), address, OWNER)).rejects.toThrow("interrupted after cleanup committed");
    const remaining = await readStudioChangeSendIndex(db, address);
    expect(remaining.length).toBeGreaterThan(0);
    expect(remaining.length).toBeLessThan(size);
    const markerPath = studioChangeSendPath(OWNER.accountId, productionId, remaining[0]!);
    const marker = await db.get<{ format: string; state: string; claimId: string; expiresAtMs: number }>(markerPath);
    if (marker === null) throw new Error("remaining marker missing");
    // An expired claim no longer stops the next cleanup batch.
    await db.transaction(async (tx) => { tx.set(markerPath, { ...marker, expiresAtMs: 0 }); });
   }
   expect(await archiveStudioProduction(withSimulatedHoldWriterCutover(runtimeOver(bounded, interpreter)), address, OWNER)).toEqual({ changed: true });
   expect(writes.every((count) => count <= 64)).toBe(true);
   expect(await readStudioChangeSendIndex(db, address)).toEqual([]);
   for (const requestId of requests) {
    expect(await db.get(studioChangeSendPath(OWNER.accountId, productionId, requestId))).toMatchObject({ state: "idle" });
   }
   expect(await restoreStudioProduction(rt, address, OWNER)).toEqual({ changed: true });
   await releaseRestoredHoldFixture(db, address);
   await expect(sendStudioChange(rt, address, { person: OWNER, requestId: quoted.requestId })).rejects.toMatchObject({ code: "submission_unknown" });
   expect(scripted.calls).toHaveLength(0);
  }
 });

 test("an unresolved submission keeps its sending reference until it is proven not submitted", async () => {
  const db = new MemoryStateDatabase();
  const productionId = await seedStarterFixture(runtimeOver(db, null), OWNER.accountId, "Quote", "send-unknown-reference");
  const address = { accountId: OWNER.accountId, productionId };
  const text = 'Replace "Energy storage" with "Battery storage"';
  const now = Date.UTC(2026, 10, 12, 9);
  let calls = 0;
  const interpreter = {
   ...scriptedInterpreter(async ({ request }) => {
    calls += 1;
    if (calls === 1) {
     const logicalStepId = `interpret/${request.requestId}`;
     const id = hostedOperationId(productionId, logicalStepId, 0);
     const actionId = "test-only-interpretation";
     const action: Action = {
      id: actionId, productionId, kind: STUDIO_INTERPRET_ACTION_KIND, paid: false,
      payload: { format: STUDIO_INTERPRET_ACTION_FORMAT, requestId: request.requestId }, fingerprint: actionId,
      status: "failed", epoch: 0, owner: null, claimId: null, expiresAtMs: null,
      createdAtMs: now, updatedAtMs: now, result: { outcome: "submission_unknown" }
     };
     await db.transaction(async (tx) => {
      tx.set(hostedActionPath(address.accountId, actionId), action);
      tx.set(hostedOperationPath(address.accountId, id), { id, productionId, logicalStepId, parentActionId: actionId, state: "unknown" });
     });
     throw new Error("test-only unknown submission");
    }
    return literalReplace(text, STARTER_SCRIPT);
   }),
   quote: async () => ({ kind: "quoted" as const, provider: "openai", model: "fixture", maximumMicros: 1, capMicros: 10, quotedCandidates: 1, quoteDigest: "fixture-digest" }),
  };
  const rt = runtimeOver(db, interpreter, () => now + 1_000);
  const slowReader = runtimeOver(db, interpreter, () => now - 1_000);
  const quoted = await quoteStudioChange(rt, address, { person: OWNER, stageId: "pages", artifactId: "script", baseRevision: 1, text });
  if (quoted.kind !== "quoted") throw new Error("expected a quote");
  await expect(sendStudioChange(rt, address, { person: OWNER, requestId: quoted.requestId })).rejects.toThrow("test-only unknown submission");
  expect(await readStudioChangeSendIndex(db, address)).toEqual([quoted.requestId]);
  const markerPath = studioChangeSendPath(address.accountId, productionId, quoted.requestId);
  expect(await db.get(markerPath)).toMatchObject({ state: "sending" });
  // Both readers are still inside the original lease, but the provider call has already ended.
  expect((await studioChangeRequestView(rt, address, { person: OWNER, requestId: quoted.requestId })).inProgress).toBeNull();
  expect((await studioChangeRequestView(slowReader, address, { person: OWNER, requestId: quoted.requestId })).inProgress).toBeNull();
  await expect(sendStudioChange(rt, address, { person: OWNER, requestId: quoted.requestId })).rejects.toMatchObject({ code: "submission_unknown" });
  await expect(sendStudioChange(slowReader, address, { person: OWNER, requestId: quoted.requestId })).rejects.toMatchObject({ code: "submission_unknown" });
  expect(calls).toBe(1);
  expect(await readStudioChangeSendIndex(db, address)).toEqual([quoted.requestId]);
  const id = hostedOperationId(productionId, `interpret/${quoted.requestId}`, 0);
  await db.transaction(async (tx) => {
   const path = hostedOperationPath(address.accountId, id);
   const operation = await tx.get<ProviderOperation>(path);
   if (operation === null) throw new Error("operation missing");
   tx.set(path, { ...operation, state: "not_submitted" });
  });
  expect((await sendStudioChange(rt, address, { person: OWNER, requestId: quoted.requestId })).kind).toBe("proposal");
  expect(await readStudioChangeSendIndex(db, address)).toEqual([]);
  expect(await db.get(markerPath)).toHaveProperty("result");
  expect(calls).toBe(2);
 });

 test("a quoted change cannot shadow an inherited canon entry", async () => {
  const db = new MemoryStateDatabase();
  const inheritedEntry = (structuredClone(STUDIO_STARTER.series.canon) as { entries: Json[] }).entries[0]!;
  const interpreter = {
   ...scriptedInterpreter(() => answer({ operations: [{ op: "insert", path: "/entries/-", value: inheritedEntry }] })),
   quote: async () => ({ kind: "quoted" as const, provider: "openai", model: "fixture", maximumMicros: 1, capMicros: 10, quotedCandidates: 1, quoteDigest: "fixture-digest" }),
  };
  const rt = runtimeOver(db, interpreter);
  const productionId = await seedStarterFixture(rt, OWNER.accountId, "Inherited quote", "quote-inherited-canon");
  const address = { accountId: OWNER.accountId, productionId };
  const before = await readStudioArtifact(db, { ...address, artifactId: "canon" });
  const stage = loadStudioStageRegistry().byId.constitution;
  const previousScope = stage.change;
  stage.change = { artifactType: "canon", editablePaths: ["/entries/*", "/entries/-", "/entries/*/body"], context: [], maxOperations: 8, maxChangedBytes: 2000 };
  try {
   const quoted = await quoteStudioChange(rt, address, {
    person: OWNER, stageId: "constitution", artifactId: "canon", baseRevision: 1, text: "Put the series rule in this production.",
   });
   if (quoted.kind !== "quoted") throw new Error("expected a quote");
   const sent = await sendStudioChange(rt, address, { person: OWNER, requestId: quoted.requestId });
   if (sent.kind !== "proposal") throw new Error("expected a proposal");
   const proposal = await loadStudioProposal(db, address, sent.proposalId);
   expect(proposal?.validation).toMatchObject({ ok: false, refusal: { code: "inherited" } });
   await expect(acceptStudioProposal(rt, address, { person: OWNER, proposalId: sent.proposalId })).rejects.toMatchObject({ code: "inherited" });
   expect(await readStudioArtifact(db, { ...address, artifactId: "canon" })).toEqual(before);
  } finally {
   stage.change = previousScope;
  }
 });

 test("a legacy request refuses an unexpected over_quote without writing", async () => {
  const counted = tracking(await startedProduction());
  const interpreter = scriptedInterpreter(() => ({ kind: "over_quote", maximumMicros: 42 }));
  await expect(requestStudioChange(runtimeOver(counted.db, interpreter), CHANGE_ADDRESS, {
   person: OWNER, artifactId: "script", baseRevision: 1, text: 'Replace "Energy storage" with "Battery storage"',
  })).rejects.toMatchObject({ code: "over_budget" });
  expect(counted.writes()).toBe(0);
 });
});

type CrashBoundary = "claim" | "enqueued" | "reserved" | "permit" | "consumed" | "answer" | "acknowledged" | "result_ready" | "settled" | "finished" | "proposal";
type CapturedWrite = { readonly path: string; readonly value: unknown };
type SavedAnswer = {
 readonly context: { readonly digest: string };
 readonly interpreter: { readonly kind: "hosted"; readonly provider: string; readonly model: string; readonly parametersDigest: string; readonly promptDigest: string };
 readonly answer: { readonly ok: true; readonly proposal: Record<string, unknown> } | { readonly ok: false; readonly detail: string };
};
function savedAnswerPath(address: { accountId: string; productionId: string }, operationId: string): string {
 return `${hostedProductionPath(address.accountId, address.productionId)}/changeAnswers/${Buffer.from(operationId).toString("base64url")}`;
}
function savedProposal(saved: SavedAnswer): Record<string, unknown> {
 if (saved.answer.ok) return saved.answer.proposal;
 return { status: "refused", operations: [], expectedEffects: [], refusal: { code: "unsupported", detail: saved.answer.detail }, confidence: "low", interpreter: saved.interpreter };
}

function boundaryWrite(boundary: CrashBoundary, markerPath: string, write: CapturedWrite): boolean {
 const value = write.value !== null && typeof write.value === "object" ? write.value as Record<string, unknown> : {};
 if (boundary === "claim") return write.path === markerPath && value.state === "sending";
 if (boundary === "enqueued") return write.path.includes("/actions/") && value.kind === STUDIO_INTERPRET_ACTION_KIND && value.status === "pending";
 if (boundary === "reserved" || boundary === "acknowledged" || boundary === "result_ready" || boundary === "settled") return write.path.includes("/operations/") && value.state === boundary;
 if (boundary === "permit" || boundary === "consumed") return write.path.includes("/operations/") && value.state === "dispatching" && value.dispatchConsumed === (boundary === "consumed");
 if (boundary === "answer") return write.path.includes("/changeAnswers/");
 if (boundary === "finished") return write.path.includes("/actions/") && value.kind === STUDIO_INTERPRET_ACTION_KIND && value.status === "succeeded";
 return write.path === markerPath && typeof value.result === "object" && value.result !== null;
}

/** Fails the caller after the selected commit, as if the process disappeared before the next read or write. */
function crashAfter(db: StateDatabase, boundary: CrashBoundary, markerPath: string) {
 let crashed = false;
 const broken = () => { if (crashed) throw new Error(`process stopped after ${boundary}`); };
 const connection: StateDatabase = {
  get: <T>(path: string) => { broken(); return db.get<T>(path); },
  listActions: (account, production) => { broken(); return db.listActions(account, production); },
  transaction: async <T>(body: (tx: StateTransaction) => Promise<T>) => {
   broken();
   const writes: CapturedWrite[] = [];
   const result = await db.transaction((tx) => body({
    get: <V>(path: string) => tx.get<V>(path),
    create: <V>(path: string, value: V) => { writes.push({ path, value }); tx.create(path, value); },
    set: <V>(path: string, value: V) => { writes.push({ path, value }); tx.set(path, value); },
    delete: (path) => { writes.push({ path, value: null }); tx.delete(path); },
   }));
   if (writes.some((write) => boundaryWrite(boundary, markerPath, write))) {
    crashed = true;
    throw new Error(`process stopped after ${boundary}`);
   }
   return result;
  },
 };
 return { db: connection, didCrash: () => crashed };
}

async function quotedWireWorld(label: string, fakes = fakesWith(), options: Parameters<typeof seed>[0] = { keys: ["openai", "gemini"] }) {
 const db = await seed(options);
 const owner = { kind: "person", accountId: ADDRESS.accountId } as const;
 let now = NOW_MS;
 const clock = () => now;
 const rt = runtimeOver(db, interpreterFor(db, fakes), clock);
 const productionId = await seedStarterFixture(rt, owner.accountId, "Paid recovery", `paid-recovery-${label}`);
 const address = { accountId: owner.accountId, productionId };
 await new BudgetRepository(db, owner.accountId).createStationBudget(productionId, "pages", 1_000_000);
 await db.transaction(async (tx) => {
  tx.set(productionBudgetPath(owner.accountId, productionId), { limitMicros: 1_000_000, reservedMicros: 0, spentMicros: 0, breached: false, revision: 1 });
  tx.set(studioChangeSendReadinessPath(address), {
   format: "studio-change-send-readiness-v2", sourceRevision: "a".repeat(40),
   verifiedAt: new Date(NOW_MS).toISOString(), coverage: { changeSends: true, reviewMedia: true },
   evidence: { kind: "legacy_inventory", writerDrain: "test-only-drain", inventory: "test-only-inventory" },
  });
 });
 const quoted = await quoteStudioChange(rt, address, {
  person: owner, stageId: "pages", artifactId: "script", baseRevision: 1,
  text: 'Replace "Morning reaches the harbor" with "Morning arrives at the harbor"',
 });
 if (quoted.kind !== "quoted") throw new Error("expected a quote");
 return { db, fakes, owner, address, clock, requestId: quoted.requestId, expire: () => { now += 600_000; } };
}

async function sweepExpired(db: StateDatabase, address: { accountId: string; productionId: string }, clock: () => number) {
 const runtime: StudioWorkRuntime = {
  db, clock, maxClockSkewMs: 1_000, workerId: "change-recovery-test", leaseMs: 300_000, releaseKey: `sha256:${"a".repeat(64)}`,
  stepMedia: async () => "nothing", stepGeneration: async () => "nothing", afterWork: async () => "delivered",
  reconcileUnknown: async () => "not_applicable", settle: async () => 0, productions: async () => [], log: () => undefined,
 };
 await nudgeStudioWork(runtime, address, { budgetMs: 10_000 });
}

async function writeOffForRecovery(db: StateDatabase, owner: { readonly kind: "person"; readonly accountId: string }, operationId: string, clock: () => number) {
 const options = { authority: personAccountAuthority, clock };
 const prepared = await prepareOwnerAct(db, owner.accountId, { actor: owner, act: { kind: "write_off", operationId } }, options);
 await recordOwnerAct(db, owner.accountId, { actor: owner, challengeId: prepared.challengeId, response: "passkey-ok" }, {
  ...options, verifier: { verify: async () => ({ credentialId: "key" }) },
 });
}
async function writeOffManyForRecovery(db: StateDatabase, owner: { readonly kind: "person"; readonly accountId: string }, address: { readonly productionId: string }, operationId: string, clock: () => number) {
 const options = { authority: personAccountAuthority, clock };
 const prepared = await prepareOwnerAct(db, owner.accountId, { actor: owner, act: { kind: "write_off_many", productionId: address.productionId, operationIds: [operationId] } }, options);
 await recordOwnerAct(db, owner.accountId, { actor: owner, challengeId: prepared.challengeId, response: "passkey-ok" }, {
  ...options, verifier: { verify: async () => ({ credentialId: "key" }) },
 });
}


async function prepareLossAct(db: StateDatabase, owner: { readonly kind: "person"; readonly accountId: string },
 address: { readonly productionId: string }, requestId: string, clock: () => number) {
 return prepareOwnerAct(db, owner.accountId, {
  actor: owner, act: { kind: "stop_waiting_change", productionId: address.productionId, requestId, acknowledgeLostAnswer: true },
 }, { authority: personAccountAuthority, clock, maxClockSkewMs: 1_000 });
}

async function recordLossAct(db: StateDatabase, owner: { readonly kind: "person"; readonly accountId: string }, challengeId: string, clock: () => number) {
 return recordOwnerAct(db, owner.accountId, { actor: owner, challengeId, response: "passkey-ok" }, {
  authority: personAccountAuthority, clock, maxClockSkewMs: 1_000,
  verifier: { verify: async () => ({ credentialId: "loss-passkey" }) },
 });
}

describe("paid change crash recovery", () => {
 for (const boundary of ["claim", "enqueued", "reserved", "permit", "answer", "settled", "finished", "proposal"] as const) {
  for (const path of ["send", "archive"] as const) {
   test(`${path} after ${boundary} recovers without another submitted operation`, async () => {
    const world = await quotedWireWorld(`${path}-${boundary}`);
    const { db, fakes, owner, address, requestId, clock } = world;
    const markerPath = studioChangeSendPath(owner.accountId, address.productionId, requestId);
    const fault = crashAfter(db, boundary, markerPath);
    const crashing = runtimeOver(fault.db, interpreterFor(fault.db, fakes), clock);
    await expect(sendStudioChange(crashing, address, { person: owner, requestId })).rejects.toThrow(`process stopped after ${boundary}`);
    expect(fault.didCrash()).toBe(true);
    const wasPaid = requestCounts(fakes).paid;
    expect(wasPaid).toBe(boundary === "claim" || boundary === "enqueued" || boundary === "reserved" || boundary === "permit" ? 0 : 1);
    world.expire();
    if (boundary === "answer" || boundary === "settled") {
     const pending = withSimulatedHoldWriterCutover(runtimeOver(db, null, clock));
     await expect(sendStudioChange(pending, address, { person: owner, requestId })).rejects.toMatchObject({ code: "submission_unknown" });
     await expect(archiveStudioProduction(pending, address, owner)).rejects.toMatchObject({ code: "busy" });
    }
    if (boundary !== "enqueued") await sweepExpired(db, address, clock);
    const operations = storedOperations(db).filter((op) => op.productionId === address.productionId);
    const submitted = operations.find((op) => op.dispatchConsumed === true);
    const saved = submitted === undefined ? null : await db.get<SavedAnswer>(savedAnswerPath(address, submitted.id));
    let expectedId: string | undefined;
    if (saved !== null) {
     const record = await db.get<StudioChangeRequestRecord>(markerPath.slice(0, -"/sent/current".length));
     if (record === null) throw new Error("quoted request missing");
     const proposal = fillProposal(savedProposal(saved), { requestId, target: record.request.target, contextDigest: saved.context.digest });
     if (proposal === null) throw new Error("saved answer is not a proposal");
     expectedId = proposal.proposalId;
    }
    const recovered = withSimulatedHoldWriterCutover(runtimeOver(db, wasPaid ? null : interpreterFor(db, fakes), clock));
    if (path === "archive") {
     if (boundary === "answer") {
      await expect(archiveStudioProduction(recovered, address, owner)).rejects.toMatchObject({ code: "busy" });
      if (submitted === undefined) throw new Error("submitted operation missing");
      await writeOffForRecovery(db, owner, submitted.id, clock);
     }
     expect(await archiveStudioProduction(recovered, address, owner)).toEqual({ changed: true });
     if (wasPaid) {
      const marker = await db.get<{ result?: { proposalId: string } }>(markerPath);
      expect(marker?.result?.proposalId).toBe(expectedId);
     }
     await restoreStudioProduction(recovered, address, owner);
     await releaseRestoredHoldFixture(db, address);
    }
    const result = await sendStudioChange(recovered, address, { person: owner, requestId });
    if (result.kind !== "proposal") throw new Error(`expected recovered proposal, got ${result.kind}`);
    if (expectedId !== undefined) expect(result.proposalId).toBe(expectedId);
    expect(await sendStudioChange(recovered, address, { person: owner, requestId })).toEqual(result);
    const proposal = await loadStudioProposal(db, address, result.proposalId);
    expect(proposal).not.toBeNull();
    expect(requestCounts(fakes).paid).toBe(1);
    expect(proposal?.operationIds).toHaveLength(1);
   });
  }
 }
});

test("a replaced send claim during catalog readmission can be taken over without a duplicate charge", async () => {
 const world = await quotedWireWorld("claim-replaced-during-readmission", fakesWith(), {
  keys: ["openai"], routing: { mode: "pinned", pin: MODELS.openaiCheap },
 });
 const { db, fakes, owner, address, requestId, clock } = world;
 const path = studioChangeSendPath(owner.accountId, address.productionId, requestId);
 const port = providerPort(fakes, newLog()), original = loadProviderCatalog();
 const changed = { ...original, revision: `sha256:${"5".repeat(64)}` };
 let enqueued = false, replaced = false;
 const watched: StateDatabase = {
  get: <T>(key: string) => db.get<T>(key),
  listActions: (account, production) => db.listActions(account, production),
  transaction: async <T>(body: (tx: StateTransaction) => Promise<T>) => {
   const writes: CapturedWrite[] = [];
   const result = await db.transaction((tx) => body({
    get: <V>(key: string) => tx.get<V>(key),
    create: <V>(key: string, value: V) => { writes.push({ path: key, value }); tx.create(key, value); },
    set: <V>(key: string, value: V) => { writes.push({ path: key, value }); tx.set(key, value); },
    delete: (key) => tx.delete(key),
   }));
   if (writes.some((write) => boundaryWrite("enqueued", path, write))) enqueued = true;
   return result;
  },
 };
 const stale = createHostedChangeInterpreter({
  db: watched, keys: testKeys, clock, catalog: () => enqueued ? changed : original,
  text: {
   ...port, count: async (call, options) => {
    const result = await port.count(call, options);
    if (enqueued && !replaced) await db.transaction(async (tx) => {
     replaced = true;
     const marker = await tx.get<StudioChangeSendMarker>(path);
     if (!marker || "result" in marker || marker.state !== "sending") throw new Error("missing live send claim");
     tx.set(path, { ...marker, claimId: "replacement-claim" });
    });
    return result;
   }
  },
 });
 await expect(sendStudioChange(runtimeOver(watched, stale, clock), address, { person: owner, requestId }))
  .rejects.toThrow("the change send claim moved");
 expect(requestCounts(fakes).paid).toBe(0);
 expect(await db.get(path)).toMatchObject({ state: "sending", claimId: "replacement-claim" });
 expect(storedOperations(db).filter((operation) => operation.productionId === address.productionId)).toEqual([]);
 const oldAction = (await db.listActions(hostedAccountKey(owner.accountId), address.productionId))
  .find((action) => action.kind === STUDIO_INTERPRET_ACTION_KIND);
 expect(oldAction).toMatchObject({ status: "running", result: null });
 world.expire();
 const recovered = await sendStudioChange(runtimeOver(db, createHostedChangeInterpreter({ db, keys: testKeys, clock, text: port }), clock),
  address, { person: owner, requestId });
 expect(recovered.kind).toBe("proposal");
 expect(requestCounts(fakes).paid).toBe(1);
 if (!oldAction) throw new Error("missing replaced action");
 expect(await db.get(hostedActionPath(owner.accountId, oldAction.id))).toMatchObject({ status: "failed", result: { reason: "change_claim_replaced" } });
 expect(await sendStudioChange(runtimeOver(db, null, clock), address, { person: owner, requestId })).toEqual(recovered);
 expect(requestCounts(fakes).paid).toBe(1);
});

describe("recovered interpretation accounting", () => {
 for (const boundary of ["acknowledged", "result_ready"] as const) {
  test(`a crash after ${boundary} allows the owner to settle the saved answer and archive`, async () => {
   const world = await quotedWireWorld(`account-${boundary}`);
   const { db, fakes, owner, address, requestId, clock } = world;
   const marker = studioChangeSendPath(owner.accountId, address.productionId, requestId);
   const fault = crashAfter(db, boundary, marker);
   await expect(sendStudioChange(runtimeOver(fault.db, interpreterFor(fault.db, fakes), clock), address, { person: owner, requestId }))
    .rejects.toThrow(`process stopped after ${boundary}`);
   expect(fault.didCrash()).toBe(true);
   const operation = storedOperations(db).find((entry) => entry.productionId === address.productionId);
   if (!operation) throw new Error("missing interpretation operation");
   expect(operation.state).toBe(boundary);
   expect(await db.get(savedAnswerPath(address, operation.id))).not.toBeNull();
   const reservation = await db.get<Reservation>(reservationPath(owner.accountId, operation.id));
   expect(reservation).toMatchObject({ status: "reserved", maximumMicros: operation.maximumMicros });
   world.expire();
   await sweepExpired(db, address, clock);
   const rt = withSimulatedHoldWriterCutover(runtimeOver(db, null, clock));
   const recovered = await sendStudioChange(rt, address, { person: owner, requestId });
   expect(recovered.kind).toBe("proposal");
   expect((await studioSpendPage(db, address)).toSettle).toContainEqual(expect.objectContaining({
    operationId: operation.id, why: "answer_saved", reservedMicros: operation.maximumMicros,
    whyLine: "The answer was saved, but the cost is not settled. Settling it records the reserved amount as spent.",
   }));
   await expect(archiveStudioProduction(rt, address, owner)).rejects.toMatchObject({ code: "busy" });
   if (boundary === "acknowledged") await writeOffManyForRecovery(db, owner, address, operation.id, clock);
   else await writeOffForRecovery(db, owner, operation.id, clock);
   expect(await db.get<Reservation>(reservationPath(owner.accountId, operation.id))).toMatchObject({
    status: "settled", actualMicros: operation.maximumMicros, accounting: { basis: "owner_write_off" },
   });
   await expect(writeOffForRecovery(db, owner, operation.id, clock)).rejects.toMatchObject({ code: "invalid_payload" });
   expect(await sendStudioChange(rt, address, { person: owner, requestId })).toEqual(recovered);
   expect(await archiveStudioProduction(rt, address, owner)).toEqual({ changed: true });
   expect(requestCounts(fakes).paid).toBe(1);
  });
 }

 for (const [boundary, damage] of [
  ["acknowledged", "nonce"], ["acknowledged", "missing"], ["result_ready", "nonce"], ["result_ready", "missing"],
 ] as const) {
  test(`the owner cannot settle a ${boundary} interpretation with ${damage} answer evidence`, async () => {
   const world = await quotedWireWorld(`answer-${boundary}-${damage}`);
   const { db, fakes, owner, address, requestId, clock } = world;
   const marker = studioChangeSendPath(owner.accountId, address.productionId, requestId);
   const fault = crashAfter(db, boundary, marker);
   await expect(sendStudioChange(runtimeOver(fault.db, interpreterFor(fault.db, fakes), clock), address, { person: owner, requestId })).rejects.toThrow();
   const operation = storedOperations(db).find((entry) => entry.productionId === address.productionId);
   if (!operation) throw new Error("missing interpretation operation");
   world.expire();
   await sweepExpired(db, address, clock);
   const path = savedAnswerPath(address, operation.id);
   await db.transaction(async (tx) => {
    const saved = await tx.get<Record<string, unknown>>(path);
    if (!saved) throw new Error("missing saved answer");
    if (damage === "missing") tx.delete(path);
    else tx.set(path, { ...saved, nonce: "different-nonce" });
   });
   await expect(writeOffForRecovery(db, owner, operation.id, clock)).rejects.toThrow();
   expect(await db.get(reservationPath(owner.accountId, operation.id))).toMatchObject({ status: "reserved" });
   expect((await studioSpendPage(db, address)).toSettle.some((row) => row.operationId === operation.id)).toBe(false);
   expect(requestCounts(fakes).paid).toBe(1);
  });
 }

 test("the passkey challenge cannot settle an answer whose nonce changed", async () => {
  const world = await quotedWireWorld("answer-changed-after-challenge");
  const { db, fakes, owner, address, requestId, clock } = world;
  const fault = crashAfter(db, "acknowledged", studioChangeSendPath(owner.accountId, address.productionId, requestId));
  await expect(sendStudioChange(runtimeOver(fault.db, interpreterFor(fault.db, fakes), clock), address, { person: owner, requestId })).rejects.toThrow();
  const operation = storedOperations(db).find((entry) => entry.productionId === address.productionId);
  if (!operation) throw new Error("missing interpretation operation");
  world.expire();
  await sweepExpired(db, address, clock);
  const options = { authority: personAccountAuthority, clock };
  const prepared = await prepareOwnerAct(db, owner.accountId, { actor: owner, act: { kind: "write_off", operationId: operation.id } }, options);
  await db.transaction(async (tx) => {
   const path = savedAnswerPath(address, operation.id);
   const saved = await tx.get<Record<string, unknown>>(path);
   if (!saved) throw new Error("missing saved answer");
   tx.set(path, { ...saved, nonce: "different-nonce" });
  });
  await expect(recordOwnerAct(db, owner.accountId, { actor: owner, challengeId: prepared.challengeId, response: "passkey-ok" }, {
   ...options, verifier: { verify: async () => ({ credentialId: "key" }) },
  })).rejects.toMatchObject({ code: "moved" });
  expect(await db.get(reservationPath(owner.accountId, operation.id))).toMatchObject({ status: "reserved" });
  expect(requestCounts(fakes).paid).toBe(1);
 });
});

describe("paid change recovery fences", () => {
 for (const binding of ["bound", "legacy-unbound"] as const) {
  test(`archive handles an idle marker with a ${binding} pending action safely`, async () => {
   const world = await quotedWireWorld(`pending-${binding}`);
   const { db, fakes, owner, address, requestId, clock } = world;
   const marker = studioChangeSendPath(owner.accountId, address.productionId, requestId);
   let interrupted = false;
   const once: StateDatabase = {
    get: <T>(path: string) => db.get<T>(path),
    listActions: (account, production) => db.listActions(account, production),
    transaction: async <T>(body: (tx: StateTransaction) => Promise<T>) => {
     const writes: CapturedWrite[] = [];
     const result = await db.transaction((tx) => body({
      get: <V>(path: string) => tx.get<V>(path),
      create: <V>(path: string, value: V) => { writes.push({ path, value }); tx.create(path, value); },
      set: <V>(path: string, value: V) => { writes.push({ path, value }); tx.set(path, value); },
      delete: (path) => { writes.push({ path, value: null }); tx.delete(path); },
     }));
     if (!interrupted && writes.some((write) => boundaryWrite("enqueued", marker, write))) {
      interrupted = true;
      throw new Error("interrupted after enqueue");
     }
     return result;
    },
   };
   await expect(sendStudioChange(runtimeOver(once, interpreterFor(once, fakes), clock), address, { person: owner, requestId })).rejects.toThrow("interrupted after enqueue");
   expect(await db.get(marker)).toMatchObject({ state: "idle" });
   const action = (await db.listActions(hostedAccountKey(owner.accountId), address.productionId))
    .find((entry) => entry.kind === STUDIO_INTERPRET_ACTION_KIND);
   if (action === undefined) throw new Error("pending interpretation missing");
   if (binding === "legacy-unbound") {
    const payload = action.payload;
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) throw new Error("invalid action payload");
    const legacy = { ...payload };
    delete legacy.sendClaimId;
    await db.transaction(async (tx) => { tx.set(hostedActionPath(owner.accountId, action.id), { ...action, payload: legacy }); });
    await expect(archiveStudioProduction(withSimulatedHoldWriterCutover(runtimeOver(db, null, clock)), address, owner)).rejects.toMatchObject({ code: "busy" });
   } else {
    expect(await archiveStudioProduction(withSimulatedHoldWriterCutover(runtimeOver(db, null, clock)), address, owner)).toEqual({ changed: true });
    expect((await db.get<Action>(hostedActionPath(owner.accountId, action.id)))?.status).toBe("failed");
   }
   expect(requestCounts(fakes).paid).toBe(0);
  });
 }

 test("archive retires more than 64 pending sends in bounded, terminating batches", async () => {
  const world = await quotedWireWorld("pending-batches");
  const { db, fakes, owner, address, clock } = world;
  const requestIds = Array.from({ length: 65 }, (_, index) => `req_pending_${index}`);
  const target: Json = { artifactId: "script", baseRevision: 1, baseDigest: `sha256:${"b".repeat(64)}` };
  const contextDigest = `sha256:${"c".repeat(64)}`;
  for (const [index, requestId] of requestIds.entries()) {
   const claimId = `pending-claim-${index}`, id = `pending-action-${index}`;
   const action: Action = {
    id, productionId: address.productionId, kind: STUDIO_INTERPRET_ACTION_KIND, paid: false,
    payload: {
     format: STUDIO_INTERPRET_ACTION_FORMAT, requestId, target, contextDigest, sendClaimId: claimId,
     requestDigest: operationInputDigest({ requestId, target, contextDigest, sendClaimId: claimId })
    },
    fingerprint: id, status: "pending", epoch: 0, owner: null, claimId: null, expiresAtMs: null,
    createdAtMs: NOW_MS, updatedAtMs: NOW_MS, result: null
   };
   await db.transaction(async (tx) => {
    tx.create(hostedActionPath(owner.accountId, id), action);
    tx.create(studioChangeSendPath(owner.accountId, address.productionId, requestId),
     { format: STUDIO_CHANGE_REQUEST_SENT_FORMAT, state: "sending", claimId, expiresAtMs: 0 });
   });
  }
  await db.transaction(async (tx) => { tx.set(studioChangeSendIndexPath(address), { format: "studio-change-send-index-v1", requestIds }); });
  const writes: number[] = [];
  const bounded: StateDatabase = wrapSimulatedMemoryDatabase(db, {
   get: <T>(path: string) => db.get<T>(path),
   listActions: (account, production) => db.listActions(account, production),
   transaction: async <T>(body: (tx: StateTransaction) => Promise<T>) => {
    let count = 0;
    const result = await db.transaction(async (tx) => {
     const value = await body({
      get: <V>(path: string) => tx.get<V>(path),
      create: <V>(path: string, value: V) => { count += 1; tx.create(path, value); },
      set: <V>(path: string, value: V) => { count += 1; tx.set(path, value); },
      delete: (path) => { count += 1; tx.delete(path); },
     });
     if (count > 64) throw new Error(`transaction attempted ${count} writes`);
     return value;
    });
    writes.push(count);
    return result;
   },
  });
  expect(await archiveStudioProduction(withSimulatedHoldWriterCutover(runtimeOver(bounded, null, clock)), address, owner)).toEqual({ changed: true });
  expect(writes.every((count) => count <= 64)).toBe(true);
  expect(writes.filter((count) => count > 0).length).toBeGreaterThan(2);
  expect(await readStudioChangeSendIndex(db, address)).toEqual([]);
  for (const requestId of requestIds) expect(await db.get(studioChangeSendPath(owner.accountId, address.productionId, requestId))).toMatchObject({ state: "idle" });
  expect(requestCounts(fakes).paid).toBe(0);
 });

 test("parsed answer commits before acknowledgement and settlement", async () => {
  const world = await quotedWireWorld("answer-order");
  const { db, fakes, owner, address, requestId, clock } = world;
  const transactions: CapturedWrite[][] = [];
  const observed: StateDatabase = {
   get: <T>(path: string) => db.get<T>(path),
   listActions: (account, production) => db.listActions(account, production),
   transaction: async <T>(body: (tx: StateTransaction) => Promise<T>) => {
    const writes: CapturedWrite[] = [];
    const result = await db.transaction((tx) => body({
     get: <V>(path: string) => tx.get<V>(path),
     create: <V>(path: string, value: V) => { writes.push({ path, value }); tx.create(path, value); },
     set: <V>(path: string, value: V) => { writes.push({ path, value }); tx.set(path, value); },
     delete: (path) => { writes.push({ path, value: null }); tx.delete(path); },
    }));
    transactions.push(writes);
    return result;
   },
  };
  const result = await sendStudioChange(runtimeOver(observed, interpreterFor(observed, fakes), clock), address, { person: owner, requestId });
  expect(result.kind).toBe("proposal");
  const at = (predicate: (write: CapturedWrite) => boolean) => transactions.findIndex((writes) => writes.some(predicate));
  const answer = at((write) => write.path.includes("/changeAnswers/"));
  const opState = (state: string) => at((write) => write.path.includes("/operations/") && typeof write.value === "object"
   && write.value !== null && "state" in write.value && write.value.state === state);
  expect(answer).toBeGreaterThanOrEqual(0);
  expect(opState("acknowledged")).toBeGreaterThan(answer);
  expect(opState("settled")).toBeGreaterThan(opState("acknowledged"));
  expect(requestCounts(fakes).paid).toBe(1);
 });

 test("a saved invalid answer recovers an unsupported proposal without retrying the provider", async () => {
  const fakes = fakesWith(() => ({ status: "unknown" } as unknown as ScenarioAnswer));
  const world = await quotedWireWorld("invalid-answer", fakes);
  const { db, owner, address, requestId, clock } = world;
  const marker = studioChangeSendPath(owner.accountId, address.productionId, requestId);
  const fault = crashAfter(db, "answer", marker);
  await expect(sendStudioChange(runtimeOver(fault.db, interpreterFor(fault.db, fakes), clock), address, { person: owner, requestId })).rejects.toThrow();
  world.expire();
  await sweepExpired(db, address, clock);
  const operation = storedOperations(db).find((op) => op.productionId === address.productionId);
  if (operation === undefined) throw new Error("operation missing");
  expect(await db.get(savedAnswerPath(address, operation.id))).toMatchObject({ answer: { ok: false } });
  const result = await sendStudioChange(runtimeOver(db, null, clock), address, { person: owner, requestId });
  if (result.kind !== "proposal") throw new Error("expected an unsupported proposal");
  expect((await loadStudioProposal(db, address, result.proposalId))?.proposal).toMatchObject({ status: "refused", refusal: { code: "unsupported" } });
  expect(requestCounts(fakes).paid).toBe(1);
 });

 for (const corruption of ["missing", "malformed", "nonce", "digest"] as const) {
  test(`${corruption} saved answer fails closed without a second send`, async () => {
   const world = await quotedWireWorld(`bad-${corruption}`);
   const { db, fakes, owner, address, requestId, clock } = world;
   const marker = studioChangeSendPath(owner.accountId, address.productionId, requestId);
   const fault = crashAfter(db, "finished", marker);
   await expect(sendStudioChange(runtimeOver(fault.db, interpreterFor(fault.db, fakes), clock), address, { person: owner, requestId })).rejects.toThrow();
   world.expire();
   const operation = storedOperations(db).find((op) => op.productionId === address.productionId);
   if (operation === undefined) throw new Error("operation missing");
   const answerPath = savedAnswerPath(address, operation.id);
   await db.transaction(async (tx) => {
    const saved = await tx.get<Record<string, unknown>>(answerPath);
    if (saved === null) throw new Error("answer missing");
    if (corruption === "missing") tx.delete(answerPath);
    else if (corruption === "nonce") tx.set(answerPath, { ...saved, nonce: "wrong-nonce" });
    else if (corruption === "digest") tx.set(answerPath, { ...saved, resultDigest: `sha256:${"0".repeat(64)}` });
    else tx.set(answerPath, { ...saved, answer: { ok: true, proposal: {} } });
   });
   const rt = withSimulatedHoldWriterCutover(runtimeOver(db, null, clock));
   if (corruption === "missing") {
    await expect(sendStudioChange(rt, address, { person: owner, requestId })).rejects.toMatchObject({ code: "submission_unknown" });
    await expect(archiveStudioProduction(rt, address, owner)).rejects.toMatchObject({ code: "busy" });
   } else {
    await expect(sendStudioChange(rt, address, { person: owner, requestId })).rejects.toThrow();
    await expect(archiveStudioProduction(rt, address, owner)).rejects.toMatchObject({ code: "not_ready" });
   }
   expect(requestCounts(fakes).paid).toBe(1);
  });
 }

 test("a written-off request with a result digest still needs explicit loss acknowledgement", async () => {
  const world = await quotedWireWorld("written-off-with-result");
  const { db, fakes, owner, address, requestId, clock } = world;
  fakes.openai.inject("openai.responses", { kind: "network_after_accept" });
  fakes.gemini.inject("gemini.generate-content", { kind: "network_after_accept" });
  const rt = withSimulatedHoldWriterCutover(runtimeOver(db, interpreterFor(db, fakes), clock));
  await expect(sendStudioChange(rt, address, { person: owner, requestId })).rejects.toMatchObject({ code: "submission_unknown" });
  const operation = storedOperations(db).find((op) => op.productionId === address.productionId);
  if (operation === undefined) throw new Error("operation missing");
  await writeOffForRecovery(db, owner, operation.id, clock);
  const before = await studioChangeRequestView(rt, address, { person: owner, requestId });
  expect(before.answerUnavailable).toBe(false);
  await db.transaction(async (tx) => {
   const path = hostedOperationPath(owner.accountId, operation.id);
   const settled = await tx.get<ProviderOperation>(path);
   if (settled === null) throw new Error("settled operation missing");
   tx.set(path, { ...settled, resultDigest: `sha256:${"d".repeat(64)}` });
  });
  const lost = await studioChangeRequestView(rt, address, { person: owner, requestId });
  expect(lost).toMatchObject({ answerUnavailable: true, canCloseLoss: true, lossWarning: null });
  expect(lost.readyLine).toContain("includes a write-off");
  const prepared = await prepareLossAct(db, owner, address, requestId, clock);
  expect((await recordLossAct(db, owner, prepared.challengeId, clock)).after).toMatchObject({ kind: "closed", originalSend: "ended" });
  expect(await archiveStudioProduction(rt, address, owner)).toEqual({ changed: true });
  expect(await restoreStudioProduction(rt, address, owner)).toEqual({ changed: true });
  await releaseRestoredHoldFixture(db, address);
  await expect(sendStudioChange(rt, address, { person: owner, requestId })).rejects.toMatchObject({ code: "submission_unknown" });
  expect(requestCounts(fakes).paid).toBe(1);
 });

 test("a consumed permit remains unknown even when the test process died before the wire call", async () => {
  const world = await quotedWireWorld("consumed-before-wire");
  const { db, fakes, owner, address, requestId, clock } = world;
  const marker = studioChangeSendPath(owner.accountId, address.productionId, requestId);
  const fault = crashAfter(db, "consumed", marker);
  await expect(sendStudioChange(runtimeOver(fault.db, interpreterFor(fault.db, fakes), clock), address, { person: owner, requestId })).rejects.toThrow();
  expect(requestCounts(fakes).paid).toBe(0);
  world.expire();
  await sweepExpired(db, address, clock);
  const operation = storedOperations(db).find((op) => op.productionId === address.productionId);
  if (operation === undefined) throw new Error("operation missing");
  expect(operation.state).toBe("unknown");
  const rt = withSimulatedHoldWriterCutover(runtimeOver(db, interpreterFor(db, fakes), clock));
  await expect(sendStudioChange(rt, address, { person: owner, requestId })).rejects.toMatchObject({ code: "submission_unknown" });
  await expect(archiveStudioProduction(rt, address, owner)).rejects.toMatchObject({ code: "busy" });
  await writeOffForRecovery(db, owner, operation.id, clock);
  expect(await archiveStudioProduction(rt, address, owner)).toEqual({ changed: true });
  expect(await restoreStudioProduction(rt, address, owner)).toEqual({ changed: true });
  await releaseRestoredHoldFixture(db, address);
  await expect(sendStudioChange(rt, address, { person: owner, requestId })).rejects.toMatchObject({ code: "submission_unknown" });
  expect(requestCounts(fakes).paid).toBe(0);
 });

 test("an ambiguous legacy dispatch is never treated as an unsent reservation", async () => {
  const world = await quotedWireWorld("ambiguous-consumption");
  const { db, fakes, owner, address, requestId, clock } = world;
  fakes.openai.inject("openai.responses", { kind: "network_after_accept" });
  fakes.gemini.inject("gemini.generate-content", { kind: "network_after_accept" });
  const rt = withSimulatedHoldWriterCutover(runtimeOver(db, interpreterFor(db, fakes), clock));
  await expect(sendStudioChange(rt, address, { person: owner, requestId })).rejects.toMatchObject({ code: "submission_unknown" });
  const operation = storedOperations(db).find((op) => op.productionId === address.productionId);
  if (operation === undefined) throw new Error("operation missing");
  await db.transaction(async (tx) => {
   const path = hostedOperationPath(owner.accountId, operation.id);
   const current = await tx.get<ProviderOperation>(path);
   if (current === null) throw new Error("operation missing");
   const legacy = { ...current, state: "dispatching" as const };
   delete legacy.dispatchConsumed;
   tx.set(path, legacy);
  });
  await expect(sendStudioChange(rt, address, { person: owner, requestId })).rejects.toMatchObject({ code: "submission_unknown" });
  await expect(archiveStudioProduction(rt, address, owner)).rejects.toMatchObject({ code: "busy" });
  expect(requestCounts(fakes).paid).toBe(1);
 });

 for (const decision of ["let-writer-finish", "acknowledge-loss"] as const) {
  test(`a settled legacy writer stays fenced only after the owner chooses ${decision}`, async () => {
   const world = await quotedWireWorld(`legacy-live-${decision}`);
   const { db, fakes, owner, address, requestId, clock } = world;
   const underlying = interpreterFor(db, fakes);
   const finished = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
   const interpreter = {
    ...underlying,
    interpret: async (...args: Parameters<typeof underlying.interpret>) => {
     const result = await underlying.interpret(...args);
     finished.resolve();
     await resume.promise;
     return result;
    },
   };
   const original = sendStudioChange(runtimeOver(db, interpreter, clock), address, { person: owner, requestId });
   void original.catch(() => undefined);
   try {
    await Promise.race([finished.promise, original.then(() => { throw new Error("send ended before the legacy pause"); })]);
    const operation = storedOperations(db).find((op) => op.productionId === address.productionId);
    if (operation === undefined) throw new Error("operation missing");
    expect(operation.state).toBe("settled");
    await db.transaction(async (tx) => { tx.delete(savedAnswerPath(address, operation.id)); });
    const rt = withSimulatedHoldWriterCutover(runtimeOver(db, null, clock));
    await expect(prepareLossAct(db, owner, address, requestId, clock)).rejects.toMatchObject({ code: "moved" });
    world.expire();
    await expect(archiveStudioProduction(rt, address, owner)).rejects.toMatchObject({
     code: "busy", links: [{ text: "Open the request", path: `/studio/${address.productionId}/pages/requests/${requestId}` }],
    });
    await expect(sendStudioChange(rt, address, { person: owner, requestId })).rejects.toMatchObject({ code: "submission_unknown" });
    if (decision === "let-writer-finish") {
     resume.resolve();
     const result = await original;
     if (result.kind !== "proposal") throw new Error("expected the live writer's proposal");
     expect((await loadStudioProposal(db, address, result.proposalId))?.proposal.status).toBe("proposed");
     expect(await db.get(`${studioChangeSendPath(owner.accountId, address.productionId, requestId).slice(0, -"/sent/current".length)}/answerLoss/current`)).toBeNull();
     expect(await archiveStudioProduction(rt, address, owner)).toEqual({ changed: true });
    } else {
     const prepared = await prepareLossAct(db, owner, address, requestId, clock);
     const result = await recordLossAct(db, owner, prepared.challengeId, clock);
     expect(result).toMatchObject({ kind: "stop_waiting_change", after: { kind: "closed", originalSend: "may_have_been_running" } });
     expect(await db.get(studioChangeSendPath(owner.accountId, address.productionId, requestId))).toMatchObject({ state: "idle" });
     expect(await readStudioChangeSendIndex(db, address)).toEqual([]);
     resume.resolve();
     expect((await original).kind).toBe("in_progress");
    }
    expect(requestCounts(fakes).paid).toBe(1);
   } finally {
    resume.resolve();
   }
  });
 }

 test("the owner can explicitly resolve an old settled orphan without inventing an answer or recharging", async () => {
  const world = await quotedWireWorld("legacy-settled-orphan");
  const { db, fakes, owner, address, requestId, clock } = world;
  const marker = studioChangeSendPath(owner.accountId, address.productionId, requestId);
  const fault = crashAfter(db, "finished", marker);
  await expect(sendStudioChange(runtimeOver(fault.db, interpreterFor(fault.db, fakes), clock), address, { person: owner, requestId })).rejects.toThrow();
  const operation = storedOperations(db).find((op) => op.productionId === address.productionId);
  if (operation === undefined) throw new Error("operation missing");
  await db.transaction(async (tx) => { tx.delete(savedAnswerPath(address, operation.id)); });
  const content = JSON.parse(JSON.stringify(STARTER_SCRIPT).replace("Energy storage", "Moved after loss")) as Json;
  await writeStudioArtifact(db, { lineage: { from: "human_input" },
   ...address, artifactId: "script", type: "script", baseRevision: 1, content,
   author: owner, origin: "human_edit", summary: "The target changed after the old response was lost."
  });
  world.expire();
  const rt = withSimulatedHoldWriterCutover(runtimeOver(db, null, clock));
  const view = await studioChangeRequestView(runtimeOver(db, interpreterFor(db, fakes), clock), address, { person: owner, requestId });
  expect(view).toMatchObject({
   answerUnavailable: true, canCloseLoss: true,
   lossWarning: "The original worker may still hold the answer. Stopping prevents it from saving that answer. The request will not be sent again."
  });
  expect(view.readyLine).toContain("The provider response was not saved. The original worker may still finish.");
  expect(view.readyLine).toContain("listed-rate estimate, not a final bill");
  if (operation.accounting?.basis !== "metered_list_price") throw new Error("expected a provisional list-price settlement");
  expect(operation.actualMicros).toBeNull();
  expect(view.readyLine).toContain(studioMoney(operation.accounting.provisionalMicros));
  await expect(archiveStudioProduction(rt, address, owner)).rejects.toMatchObject({
   code: "busy", links: [{ text: "Open the request", path: `/studio/${address.productionId}/pages/requests/${requestId}` }],
  });
  await expect(sendStudioChange(rt, address, { person: owner, requestId })).rejects.toMatchObject({ code: "submission_unknown" });
  const options = { authority: personAccountAuthority, clock, maxClockSkewMs: 1_000 };
  const act = { kind: "stop_waiting_change", productionId: address.productionId, requestId, acknowledgeLostAnswer: true } as const;
  await expect(prepareOwnerAct(db, owner.accountId, { actor: owner, act: { ...act, acknowledgeLostAnswer: false } }, options)).rejects.toMatchObject({ code: "invalid_payload" });
  await expect(prepareOwnerAct(db, owner.accountId, { actor: { kind: "person", accountId: "different-account" }, act }, options)).rejects.toMatchObject({ code: "not_owner" });
  const prepared = await prepareLossAct(db, owner, address, requestId, clock);
  expect(prepared.challenge.act).toEqual(act);
  const beforeInvalidAssertion = await db.get(marker);
  await expect(recordOwnerAct(db, owner.accountId, { actor: owner, challengeId: prepared.challengeId, response: "bad" }, {
   ...options, verifier: { verify: async () => { throw new Error("bad assertion"); } },
  })).rejects.toMatchObject({ code: "verifier_refused" });
  expect(await db.get(marker)).toEqual(beforeInvalidAssertion);
  expect(await db.get(`${marker.slice(0, -"/sent/current".length)}/answerLoss/current`)).toBeNull();
  const result = await recordLossAct(db, owner, prepared.challengeId, clock);
  expect(result).toMatchObject({ kind: "stop_waiting_change", after: { kind: "closed", originalSend: "may_have_been_running" } });
  expect(await db.get(marker)).toMatchObject({ state: "idle" });
  expect(await db.get(`${marker.slice(0, -"/sent/current".length)}/answerLoss/current`)).toMatchObject({
   format: "studio-change-answer-loss-ack-v1", requestId, operationIds: [operation.id], acknowledgedBy: owner, challengeId: prepared.challengeId,
  });
  await expect(recordLossAct(db, owner, prepared.challengeId, clock)).rejects.toMatchObject({ code: "consumed" });
  await expect(prepareLossAct(db, owner, address, requestId, clock)).rejects.toMatchObject({ code: "moved" });
  const closed = await studioChangeRequestView(runtimeOver(db, interpreterFor(db, fakes), clock), address, { person: owner, requestId });
  expect(closed).toMatchObject({ answerUnavailable: true, canCloseLoss: false, lossWarning: null });
  expect(closed.readyLine).toContain("You stopped waiting.");
  expect(await archiveStudioProduction(rt, address, owner)).toEqual({ changed: true });
  expect(await restoreStudioProduction(rt, address, owner)).toEqual({ changed: true });
  await releaseRestoredHoldFixture(db, address);
  await expect(sendStudioChange(rt, address, { person: owner, requestId })).rejects.toMatchObject({ code: "submission_unknown" });
  expect(requestCounts(fakes).paid).toBe(1);
 });

 for (const state of ["unsent", "answered", "unresolved", "archived"] as const) {
  test(`a passkey loss act cannot be prepared for a ${state} request`, async () => {
   const world = await quotedWireWorld(`loss-ineligible-${state}`);
   const { db, fakes, owner, address, requestId, clock } = world;
   const rt = withSimulatedHoldWriterCutover(runtimeOver(db, interpreterFor(db, fakes), clock));
   if (state === "answered") {
    expect((await sendStudioChange(rt, address, { person: owner, requestId })).kind).toBe("proposal");
   } else if (state === "unresolved") {
    fakes.openai.inject("openai.responses", { kind: "network_after_accept" });
    fakes.gemini.inject("gemini.generate-content", { kind: "network_after_accept" });
    await expect(sendStudioChange(rt, address, { person: owner, requestId })).rejects.toMatchObject({ code: "submission_unknown" });
   } else if (state === "archived") {
    expect(await archiveStudioProduction(rt, address, owner)).toEqual({ changed: true });
   }
   const counted = tracking(db);
   await expect(prepareLossAct(counted.db, owner, address, requestId, clock)).rejects.toMatchObject({ code: "moved" });
   expect(counted.writes()).toBe(0);
   expect(requestCounts(fakes).paid).toBe(state === "answered" || state === "unresolved" ? 1 : 0);
  });
 }

 test("a passkey close racing the old writer records either the proposal or the loss, never both", async () => {
  const world = await quotedWireWorld("legacy-close-race");
  const { db, fakes, owner, address, requestId, clock } = world;
  const underlying = interpreterFor(db, fakes);
  const finished = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const interpreter = {
   ...underlying, interpret: async (...args: Parameters<typeof underlying.interpret>) => {
    const answer = await underlying.interpret(...args); finished.resolve(); await resume.promise; return answer;
   }
  };
  const original = sendStudioChange(runtimeOver(db, interpreter, clock), address, { person: owner, requestId });
  void original.catch(() => undefined);
  try {
   await Promise.race([finished.promise, original.then(() => { throw new Error("send ended before the legacy pause"); })]);
   const operation = storedOperations(db).find((op) => op.productionId === address.productionId);
   if (operation === undefined) throw new Error("operation missing");
   await db.transaction(async (tx) => { tx.delete(savedAnswerPath(address, operation.id)); });
   world.expire();
   const prepared = await prepareLossAct(db, owner, address, requestId, clock);
   resume.resolve();
   const [closed, written] = await Promise.allSettled([recordLossAct(db, owner, prepared.challengeId, clock), original]);
   expect(written.status).toBe("fulfilled");
   const markerPath = studioChangeSendPath(owner.accountId, address.productionId, requestId);
   const marker = await db.get<{ state?: string; result?: { kind: string; proposalId: string } }>(markerPath);
   const loss = await db.get(`${markerPath.slice(0, -"/sent/current".length)}/answerLoss/current`);
   expect((marker?.result !== undefined) !== (loss !== null)).toBe(true);
   if (closed.status === "fulfilled") {
    expect(closed.value.after).toMatchObject({ kind: "closed" });
    expect(marker?.state).toBe("idle");
   } else {
    expect(closed.reason).toMatchObject({ code: "moved" });
    expect(marker?.result?.kind).toBe("proposal");
   }
   expect(requestCounts(fakes).paid).toBe(1);
  } finally {
   resume.resolve();
  }
 });

 test("a live unindexed legacy marker is not adopted by another sender", async () => {
  const world = await quotedWireWorld("legacy-unindexed-live");
  const { db, fakes, owner, address, requestId, clock } = world;
  const underlying = interpreterFor(db, fakes);
  const finished = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const interpreter = {
   ...underlying, interpret: async (...args: Parameters<typeof underlying.interpret>) => {
    const answer = await underlying.interpret(...args); finished.resolve(); await resume.promise; return answer;
   }
  };
  const original = sendStudioChange(runtimeOver(db, interpreter, clock), address, { person: owner, requestId });
  void original.catch(() => undefined);
  try {
   await Promise.race([finished.promise, original.then(() => { throw new Error("send ended before the legacy pause"); })]);
   const operation = storedOperations(db).find((op) => op.productionId === address.productionId);
   if (operation === undefined) throw new Error("operation missing");
   await db.transaction(async (tx) => {
    tx.delete(savedAnswerPath(address, operation.id));
    tx.set(studioChangeSendIndexPath(address), { format: "studio-change-send-index-v1", requestIds: [] });
   });
   expect((await sendStudioChange(runtimeOver(db, null, clock), address, { person: owner, requestId })).kind).toBe("in_progress");
   expect(await readStudioChangeSendIndex(db, address)).toEqual([]);
   resume.resolve();
   expect((await original).kind).toBe("proposal");
   expect(await archiveStudioProduction(withSimulatedHoldWriterCutover(runtimeOver(db, null, clock)), address, owner)).toEqual({ changed: true });
   expect(requestCounts(fakes).paid).toBe(1);
  } finally {
   resume.resolve();
  }
 });

 for (const markerState of ["idle", "expired-failed"] as const) {
  test(`an unindexed ${markerState} legacy orphan is honestly closed after passkey confirmation`, async () => {
   const world = await quotedWireWorld(`legacy-unindexed-${markerState}`);
   const { db, fakes, owner, address, requestId, clock } = world;
   const marker = studioChangeSendPath(owner.accountId, address.productionId, requestId);
   const fault = crashAfter(db, "finished", marker);
   await expect(sendStudioChange(runtimeOver(fault.db, interpreterFor(fault.db, fakes), clock), address, { person: owner, requestId })).rejects.toThrow();
   const operation = storedOperations(db).find((op) => op.productionId === address.productionId);
   if (operation === undefined) throw new Error("operation missing");
   await db.transaction(async (tx) => {
    const sent = await tx.get<Record<string, unknown>>(marker);
    const action = await tx.get<Action>(hostedActionPath(owner.accountId, operation.parentActionId));
    if (sent === null || action === null) throw new Error("legacy state missing");
    tx.delete(savedAnswerPath(address, operation.id));
    tx.set(studioChangeSendIndexPath(address), { format: "studio-change-send-index-v1", requestIds: [] });
    if (markerState === "idle") tx.set(marker, { format: STUDIO_CHANGE_REQUEST_SENT_FORMAT, state: "idle" });
    else {
     tx.set(marker, { ...sent, expiresAtMs: 0 });
     tx.set(hostedActionPath(owner.accountId, operation.parentActionId), { ...action, status: "failed" });
    }
   });
   const rt = withSimulatedHoldWriterCutover(runtimeOver(db, null, clock));
   const view = await studioChangeRequestView(runtimeOver(db, interpreterFor(db, fakes), clock), address, { person: owner, requestId });
   expect(view).toMatchObject({ answerUnavailable: true, canCloseLoss: true, lossWarning: null });
   expect(view.readyLine).toContain("cannot be recovered");
   const oldChallenge = await prepareLossAct(db, owner, address, requestId, clock);
   expect(await archiveStudioProduction(rt, address, owner)).toEqual({ changed: true });
   expect(await restoreStudioProduction(rt, address, owner)).toEqual({ changed: true });
   const counted = tracking(db);
   await expect(prepareLossAct(counted.db, owner, address, requestId, clock)).rejects.toMatchObject({ code: "moved" });
   await expect(recordLossAct(counted.db, owner, oldChallenge.challengeId, clock)).rejects.toMatchObject({ code: "moved" });
   expect(counted.writes()).toBe(0);
   await releaseRestoredHoldFixture(db, address);
   await expect(recordLossAct(counted.db, owner, oldChallenge.challengeId, clock)).rejects.toMatchObject({ code: "moved" });
   expect(counted.writes()).toBe(0);
   const prepared = await prepareLossAct(db, owner, address, requestId, clock);
   expect((await recordLossAct(db, owner, prepared.challengeId, clock)).after).toMatchObject({ kind: "closed", originalSend: "ended" });
   await expect(sendStudioChange(rt, address, { person: owner, requestId })).rejects.toMatchObject({ code: "submission_unknown" });
   expect(requestCounts(fakes).paid).toBe(1);
  });
 }

 test("two simultaneous recoveries publish one proposal and never call the interpreter", async () => {
  const world = await quotedWireWorld("concurrent");
  const { db, fakes, owner, address, requestId, clock } = world;
  const marker = studioChangeSendPath(owner.accountId, address.productionId, requestId);
  const fault = crashAfter(db, "finished", marker);
  await expect(sendStudioChange(runtimeOver(fault.db, interpreterFor(fault.db, fakes), clock), address, { person: owner, requestId })).rejects.toThrow();
  world.expire();
  const rt = runtimeOver(db, null, clock);
  const results = await Promise.all([
   sendStudioChange(rt, address, { person: owner, requestId }),
   sendStudioChange(rt, address, { person: owner, requestId }),
  ]);
  const proposals = results.filter((result) => result.kind === "proposal");
  expect(proposals.length).toBeGreaterThan(0);
  const recorded = await sendStudioChange(rt, address, { person: owner, requestId });
  if (recorded.kind !== "proposal") throw new Error(`expected the recorded proposal, got ${recorded.kind}`);
  for (const proposal of proposals) expect(proposal).toEqual(recorded);
  expect(requestCounts(fakes).paid).toBe(1);
 });

 test("a target moved after the paid answer yields the same expired record through archive", async () => {
  const world = await quotedWireWorld("target-moved");
  const { db, fakes, owner, address, requestId, clock } = world;
  const marker = studioChangeSendPath(owner.accountId, address.productionId, requestId);
  const fault = crashAfter(db, "finished", marker);
  await expect(sendStudioChange(runtimeOver(fault.db, interpreterFor(fault.db, fakes), clock), address, { person: owner, requestId })).rejects.toThrow();
  const content = JSON.parse(JSON.stringify(STARTER_SCRIPT).replace("Energy storage", "Moved target")) as Json;
  await writeStudioArtifact(db, { lineage: { from: "human_input" },
   ...address, artifactId: "script", type: "script", baseRevision: 1, content,
   author: owner, origin: "human_edit", summary: "The target changed."
  });
  world.expire();
  const rt = withSimulatedHoldWriterCutover(runtimeOver(db, null, clock));
  expect(await archiveStudioProduction(rt, address, owner)).toEqual({ changed: true });
  const result = await db.get<{ result: { kind: "proposal"; proposalId: string } }>(marker);
  if (result === null) throw new Error("recovered marker missing");
  const proposal = await loadStudioProposal(db, address, result.result.proposalId);
  expect(proposal?.proposal.status).toBe("expired");
  expect(proposal?.operationIds).toHaveLength(1);
  expect(requestCounts(fakes).paid).toBe(1);
 });

 test("a target moving during the wire call cannot erase the paid answer", async () => {
  const world = await quotedWireWorld("target-moves-in-flight");
  const { db, fakes, owner, address, requestId, clock } = world;
  const received = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const marker = studioChangeSendPath(owner.accountId, address.productionId, requestId);
  const fault = crashAfter(db, "answer", marker);
  const interpreter = interpreterFor(fault.db, fakes, {
   wrap: (port) => ({
    ...port, send: async (call, options) => {
     const outcome = await port.send(call, options);
     received.resolve();
     await resume.promise;
     return outcome;
    },
   })
  });
  const original = sendStudioChange(runtimeOver(fault.db, interpreter, clock), address, { person: owner, requestId });
  void original.catch(() => undefined);
  try {
   await Promise.race([received.promise, original.then(() => { throw new Error("send ended before the response pause"); })]);
   const content = JSON.parse(JSON.stringify(STARTER_SCRIPT).replace("Energy storage", "Moved during send")) as Json;
   await writeStudioArtifact(db, { lineage: { from: "human_input" },
    ...address, artifactId: "script", type: "script", baseRevision: 1, content,
    author: owner, origin: "human_edit", summary: "The target changed during the provider call."
   });
   resume.resolve();
   await expect(original).rejects.toThrow("process stopped after answer");
   const operation = storedOperations(db).find((op) => op.productionId === address.productionId);
   if (operation === undefined) throw new Error("operation missing");
   expect(await db.get(savedAnswerPath(address, operation.id))).not.toBeNull();
   world.expire();
   await sweepExpired(db, address, clock);
   const result = await sendStudioChange(runtimeOver(db, null, clock), address, { person: owner, requestId });
   if (result.kind !== "proposal") throw new Error("expected an expired proposal");
   const proposal = await loadStudioProposal(db, address, result.proposalId);
   expect(proposal?.proposal.status).toBe("expired");
   expect(proposal?.operationIds).toEqual([operation.id]);
   expect(requestCounts(fakes).paid).toBe(1);
  } finally {
   resume.resolve();
  }
 });

 test("archive recovers a saved answer before a slow original writer resumes", async () => {
  const world = await quotedWireWorld("paused-after-answer");
  const { db, fakes, owner, address, requestId, clock } = world;
  const saved = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  let paused = false, afterArchive = false, lateWrites = 0;
  const slow: StateDatabase = {
   get: <T>(path: string) => db.get<T>(path),
   listActions: (account, production) => db.listActions(account, production),
   transaction: async <T>(body: (tx: StateTransaction) => Promise<T>) => {
    const writes: CapturedWrite[] = [];
    const result = await db.transaction((tx) => body({
     get: <V>(path: string) => tx.get<V>(path),
     create: <V>(path: string, value: V) => { writes.push({ path, value }); tx.create(path, value); },
     set: <V>(path: string, value: V) => { writes.push({ path, value }); tx.set(path, value); },
     delete: (path) => { writes.push({ path, value: null }); tx.delete(path); },
    }));
    if (afterArchive) lateWrites += writes.length;
    if (!paused && writes.some((write) => write.path.includes("/changeAnswers/"))) {
     paused = true;
     saved.resolve();
     await resume.promise;
    }
    return result;
   },
  };
  const original = sendStudioChange(runtimeOver(slow, interpreterFor(slow, fakes), clock), address, { person: owner, requestId });
  void original.catch(() => undefined);
  try {
   await Promise.race([saved.promise, original.then(() => { throw new Error("send ended before saving its answer"); })]);
   world.expire();
   await sweepExpired(db, address, clock);
   const operation = storedOperations(db).find((op) => op.productionId === address.productionId);
   if (operation === undefined) throw new Error("operation missing");
   await writeOffForRecovery(db, owner, operation.id, clock);
   expect(await archiveStudioProduction(withSimulatedHoldWriterCutover(runtimeOver(db, null, clock)), address, owner)).toEqual({ changed: true });
   const marker = await db.get<{ result: { kind: "proposal"; proposalId: string } }>(studioChangeSendPath(owner.accountId, address.productionId, requestId));
   if (marker === null) throw new Error("recovered proposal missing");
   expect(await loadStudioProposal(db, address, marker.result.proposalId)).not.toBeNull();
   afterArchive = true;
   resume.resolve();
   await expect(original).rejects.toThrow();
   expect(lateWrites).toBe(0);
   expect(requestCounts(fakes).paid).toBe(1);
  } finally {
   resume.resolve();
  }
 });

 test("an explicit provider error is saved and recovered after its unknown cost is written off", async () => {
  const world = await quotedWireWorld("error-answer");
  const { db, fakes, owner, address, requestId, clock } = world;
  fakes.openai.inject("openai.responses", { kind: "status", status: 503 });
  fakes.gemini.inject("gemini.generate-content", { kind: "status", status: 503 });
  const marker = studioChangeSendPath(owner.accountId, address.productionId, requestId);
  const fault = crashAfter(db, "answer", marker);
  await expect(sendStudioChange(runtimeOver(fault.db, interpreterFor(fault.db, fakes), clock), address, { person: owner, requestId })).rejects.toThrow();
  world.expire();
  await sweepExpired(db, address, clock);
  const operation = storedOperations(db).find((op) => op.productionId === address.productionId);
  if (operation === undefined) throw new Error("operation missing");
  expect(await db.get(savedAnswerPath(address, operation.id))).toMatchObject({ resultDigest: null, answer: { ok: false } });
  await writeOffForRecovery(db, owner, operation.id, clock);
  expect(await archiveStudioProduction(withSimulatedHoldWriterCutover(runtimeOver(db, null, clock)), address, owner)).toEqual({ changed: true });
  const stored = await db.get<{ result: { kind: "proposal"; proposalId: string } }>(marker);
  if (stored === null) throw new Error("recovered proposal missing");
  const proposal = await loadStudioProposal(db, address, stored.result.proposalId);
  expect(proposal?.proposal).toMatchObject({ status: "refused", refusal: { code: "unsupported" } });
  const sends = [...fakes.openai.requests, ...fakes.gemini.requests].filter((request) => request.url.endsWith("/responses") || request.url.endsWith(":generateContent"));
  expect(sends).toHaveLength(1);
 });

 test("archive fences a writer paused before the action operation index exists", async () => {
  const world = await quotedWireWorld("paused-action-claim");
  const { db, fakes, owner, address, requestId, clock } = world;
  const claimed = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  let paused = false, archived = false, lateWrites = 0;
  const slow: StateDatabase = {
   get: <T>(path: string) => db.get<T>(path),
   listActions: (account, production) => db.listActions(account, production),
   transaction: async <T>(body: (tx: StateTransaction) => Promise<T>) => {
    const writes: CapturedWrite[] = [];
    const result = await db.transaction((tx) => body({
     get: <V>(path: string) => tx.get<V>(path),
     create: <V>(path: string, value: V) => { writes.push({ path, value }); tx.create(path, value); },
     set: <V>(path: string, value: V) => { writes.push({ path, value }); tx.set(path, value); },
     delete: (path) => { writes.push({ path, value: null }); tx.delete(path); },
    }));
    if (archived) lateWrites += writes.length;
    if (!paused && writes.some(({ path, value }) => path.includes("/actions/") && value !== null
     && typeof value === "object" && "kind" in value && value.kind === STUDIO_INTERPRET_ACTION_KIND && "status" in value && value.status === "running")) {
     paused = true;
     claimed.resolve();
     await resume.promise;
    }
    return result;
   },
  };
  const original = sendStudioChange(runtimeOver(slow, interpreterFor(slow, fakes), clock), address, { person: owner, requestId });
  void original.catch(() => undefined);
  try {
   await Promise.race([claimed.promise, original.then(() => { throw new Error("send ended before action claim"); })]);
   world.expire();
   await sweepExpired(db, address, clock);
   expect(await archiveStudioProduction(withSimulatedHoldWriterCutover(runtimeOver(db, null, clock)), address, owner)).toEqual({ changed: true });
   archived = true;
   resume.resolve();
   await expect(original).rejects.toThrow();
   expect(lateWrites).toBe(0);
   expect(requestCounts(fakes).paid).toBe(0);
   expect(storedOperations(db).filter((op) => op.productionId === address.productionId)).toHaveLength(0);
  } finally {
   resume.resolve();
  }
 });

 test("a stale over-quote writer cannot create a requote after archive and restore", async () => {
  const world = await quotedWireWorld("late-requote");
  const { db, owner, address, requestId, clock } = world;
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  let requotes = 0;
  const counted = tracking(db);
  const interpreter = {
   ...scriptedInterpreter(async () => {
    entered.resolve();
    await resume.promise;
    return { kind: "over_quote" as const, maximumMicros: 2 };
   }),
   quote: async () => { requotes += 1; return { kind: "quoted" as const, provider: "openai", model: "fixture", maximumMicros: 1, capMicros: 10, quotedCandidates: 1, quoteDigest: "fixture-digest" }; },
  };
  const original = sendStudioChange(runtimeOver(counted.db, interpreter, clock), address, { person: owner, requestId });
  void original.catch(() => undefined);
  try {
   await Promise.race([entered.promise, original.then(() => { throw new Error("send ended before requote pause"); })]);
   world.expire();
   const rt = withSimulatedHoldWriterCutover(runtimeOver(db, null, clock));
   expect(await archiveStudioProduction(rt, address, owner)).toEqual({ changed: true });
   expect(await restoreStudioProduction(rt, address, owner)).toEqual({ changed: true });
   await releaseRestoredHoldFixture(db, address);
   const before = counted.writes();
   resume.resolve();
   await expect(original).rejects.toMatchObject({ message: "work_epoch_changed" });
   expect(counted.writes()).toBe(before);
   expect(requotes).toBe(0);
  } finally {
   resume.resolve();
  }
 });

 test("a late provider answer cannot write after write-off, archive and restore", async () => {
  const world = await quotedWireWorld("late-response");
  const { db, fakes, owner, address, requestId, clock } = world;
  const received = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const counted = tracking(db);
  const interpreter = interpreterFor(counted.db, fakes, {
   wrap: (port) => ({
    ...port, send: async (call, options) => {
     const outcome = await port.send(call, options);
     received.resolve();
     await resume.promise;
     return outcome;
    },
   })
  });
  const original = sendStudioChange(runtimeOver(counted.db, interpreter, clock), address, { person: owner, requestId });
  void original.catch(() => undefined);
  let result: { result?: { proposalId: string } } | null = null;
  try {
   await Promise.race([received.promise, original.then(() => { throw new Error("send ended before the response pause"); })]);
   expect(requestCounts(fakes).paid).toBe(1);
   world.expire();
   await sweepExpired(db, address, clock);
   const operation = storedOperations(db).find((op) => op.productionId === address.productionId);
   if (operation === undefined) throw new Error("operation missing");
   expect(operation.state).toBe("unknown");
   await writeOffForRecovery(db, owner, operation.id, clock);
   expect(await archiveStudioProduction(withSimulatedHoldWriterCutover(runtimeOver(db, null, clock)), address, owner)).toEqual({ changed: true });
   result = await db.get(studioChangeSendPath(owner.accountId, address.productionId, requestId));
   expect(result?.result).toBeUndefined();
   expect(await restoreStudioProduction(withSimulatedHoldWriterCutover(runtimeOver(db, null, clock)), address, owner)).toEqual({ changed: true });
   const before = counted.writes();
   resume.resolve();
   await expect(original).rejects.toThrow();
   expect(counted.writes()).toBe(before);
   expect(await db.get(savedAnswerPath(address, operation.id))).toBeNull();
   expect(requestCounts(fakes).paid).toBe(1);
  } finally {
   resume.resolve();
  }
 });
});

describe("quoted change work epochs", () => {
 test("a paused quote, send, and recovery make no writes or interpreter calls, and active calls carry the epoch", async () => {
  const { db, owner, address, requestId, clock } = await quotedWireWorld("held-quote-and-send");
  const text = 'Replace "Energy storage" with "Battery storage"';
  const quoteEpochs: (string | null | undefined)[] = [];
  const sendEpochs: (string | null | undefined)[] = [];
  const interpreter = {
   ...scriptedInterpreter(() => literalReplace(text, STARTER_SCRIPT)),
   quote: async (input: StudioInterpretationInput) => {
    quoteEpochs.push(input.workEpoch);
    return { kind: "quoted" as const, provider: "openai", model: "fixture", maximumMicros: 1, capMicros: 10, quotedCandidates: 1, quoteDigest: "fixture-digest" };
   },
   interpret: async (input: StudioInterpretationInput) => {
    sendEpochs.push(input.workEpoch);
    return literalReplace(text, STARTER_SCRIPT);
   },
  };
  const rt = withSimulatedHoldWriterCutover(runtimeOver(db, interpreter, clock));
  const quoteInput = { person: owner, stageId: "pages" as const, artifactId: "script", baseRevision: 1, text };
  const first = await quoteStudioChange(rt, address, quoteInput);
  if (first.kind !== "quoted") throw new Error("expected quote");
  expect((await sendStudioChange(rt, address, { person: owner, requestId: first.requestId })).kind).toBe("proposal");
  expect(quoteEpochs).toEqual([null]);
  expect(sendEpochs).toEqual([null]);
  expect(await archiveStudioProduction(rt, address, owner)).toEqual({ changed: true });
  expect(await restoreStudioProduction(rt, address, owner)).toEqual({ changed: true });

  const counted = tracking(db);
  const paused = runtimeOver(counted.db, interpreter, clock);
  const markerPath = studioChangeSendPath(owner.accountId, address.productionId, requestId);
  const marker = await db.get(markerPath);
  const index = await readStudioChangeSendIndex(db, address);
  await expect(quoteStudioChange(paused, address, quoteInput)).rejects.toMatchObject({ message: "production_paused" });
  await expect(sendStudioChange(paused, address, { person: owner, requestId })).rejects.toMatchObject({ message: "production_paused" });
  expect(await recoverStudioChangeSend(paused, address, requestId, null)).toBe("busy");
  expect(counted.writes()).toBe(0);
  expect(await db.get(markerPath)).toEqual(marker);
  expect(await readStudioChangeSendIndex(db, address)).toEqual(index);
  expect(quoteEpochs).toEqual([null]);
  expect(sendEpochs).toEqual([null]);

  const epoch = await releaseRestoredHoldFixture(db, address);
  const next = await quoteStudioChange(rt, address, quoteInput);
  expect(next.kind).toBe("quoted");
  expect((await sendStudioChange(rt, address, { person: owner, requestId })).kind).toBe("proposal");
  expect(quoteEpochs).toEqual([null, epoch]);
  expect(sendEpochs).toEqual([null, epoch]);
 });

 for (const alreadyReleased of [false, true]) {
  test(`an old ${alreadyReleased ? "released" : "never-held"} epoch cannot claim a send after rearchive and release`, async () => {
   const { db, owner, address, requestId, clock } = await quotedWireWorld(`old-send-${alreadyReleased}`);
   const rt = withSimulatedHoldWriterCutover(runtimeOver(db, null, clock));
   let previousEpoch: string | null = null;
   if (alreadyReleased) {
    expect(await archiveStudioProduction(rt, address, owner)).toEqual({ changed: true });
    expect(await restoreStudioProduction(rt, address, owner)).toEqual({ changed: true });
    previousEpoch = await releaseRestoredHoldFixture(db, address);
   }
   const entered = Promise.withResolvers<void>(), proceed = Promise.withResolvers<void>();
   const counted = tracking(db);
   const markerPath = studioChangeSendPath(owner.accountId, address.productionId, requestId);
   const requestPath = markerPath.slice(0, -"/sent/current".length);
   let blocked = false;
   const slow: StateDatabase = {
    get: async <T>(path: string) => {
     if (!blocked && path === requestPath) {
      blocked = true;
      entered.resolve();
      await proceed.promise;
     }
     return counted.db.get<T>(path);
    },
    listActions: (accountId, productionId) => counted.db.listActions(accountId, productionId),
    transaction: (body) => counted.db.transaction(body),
   };
   const interpreter = scriptedInterpreter(() => literalReplace('Replace "Energy storage" with "Battery storage"', STARTER_SCRIPT));
   const original = sendStudioChange(runtimeOver(slow, interpreter, clock), address, { person: owner, requestId });
   void original.catch(() => undefined);
   try {
    await Promise.race([entered.promise, original.then(() => { throw new Error("send ended before request read"); })]);
    expect(await archiveStudioProduction(rt, address, owner)).toEqual({ changed: true });
    expect(await restoreStudioProduction(rt, address, owner)).toEqual({ changed: true });
    const currentEpoch = await releaseRestoredHoldFixture(db, address);
    expect(currentEpoch).not.toBe(previousEpoch);
    const before = counted.writes();
    proceed.resolve();
    await expect(original).rejects.toMatchObject({ message: "work_epoch_changed" });
    expect(counted.writes()).toBe(before);
    expect(await db.get(markerPath)).toBeNull();
    expect(await readStudioChangeSendIndex(db, address)).toEqual([]);
    expect(interpreter.calls).toHaveLength(0);
   } finally {
    proceed.resolve();
   }
  });
 }

 test("a quote already preparing cannot publish after an archive and owner release", async () => {
  const { db, owner, address, clock } = await quotedWireWorld("old-quote");
  const entered = Promise.withResolvers<void>(), proceed = Promise.withResolvers<void>();
  const counted = tracking(db);
  const seenEpochs: (string | null | undefined)[] = [];
  const interpreter = {
   ...scriptedInterpreter(() => literalReplace('Replace "Energy storage" with "Battery storage"', STARTER_SCRIPT)),
   quote: async (input: StudioInterpretationInput) => {
    seenEpochs.push(input.workEpoch);
    entered.resolve();
    await proceed.promise;
    return { kind: "quoted" as const, provider: "openai", model: "fixture", maximumMicros: 1, capMicros: 10, quotedCandidates: 1, quoteDigest: "fixture-digest" };
   },
  };
  const original = quoteStudioChange(runtimeOver(counted.db, interpreter, clock), address, {
   person: owner, stageId: "pages", artifactId: "script", baseRevision: 1, text: "Change the script",
  });
  void original.catch(() => undefined);
  try {
   await Promise.race([entered.promise, original.then(() => { throw new Error("quote ended before preparation pause"); })]);
   const rt = withSimulatedHoldWriterCutover(runtimeOver(db, null, clock));
   expect(await archiveStudioProduction(rt, address, owner)).toEqual({ changed: true });
   expect(await restoreStudioProduction(rt, address, owner)).toEqual({ changed: true });
   await releaseRestoredHoldFixture(db, address);
   const before = counted.writes();
   proceed.resolve();
   await expect(original).rejects.toMatchObject({ message: "work_epoch_changed" });
   expect(counted.writes()).toBe(before);
   expect(seenEpochs).toEqual([null]);
  } finally {
   proceed.resolve();
  }
 });

 test("old recovery cannot claim a saved answer after release, but the current epoch can recover it", async () => {
  const world = await quotedWireWorld("recovery-epoch");
  const { db, fakes, owner, address, requestId, clock } = world;
  const markerPath = studioChangeSendPath(owner.accountId, address.productionId, requestId);
  const fault = crashAfter(db, "finished", markerPath);
  await expect(sendStudioChange(runtimeOver(fault.db, interpreterFor(fault.db, fakes), clock), address, { person: owner, requestId })).rejects.toThrow();
  expect(requestCounts(fakes).paid).toBe(1);
  await db.transaction(async (tx) => {
   tx.set(markerPath, { format: STUDIO_CHANGE_REQUEST_SENT_FORMAT, state: "idle" });
   tx.set(studioChangeSendIndexPath(address), { format: "studio-change-send-index-v1", requestIds: [] });
  });
  const rt = withSimulatedHoldWriterCutover(runtimeOver(db, null, clock));
  expect(await archiveStudioProduction(rt, address, owner)).toEqual({ changed: true });
  expect(await restoreStudioProduction(rt, address, owner)).toEqual({ changed: true });
  const counted = tracking(db);
  const recovery = runtimeOver(counted.db, null, clock);
  expect(await recoverStudioChangeSend(recovery, address, requestId, null)).toBe("busy");
  expect(counted.writes()).toBe(0);
  const epoch = await releaseRestoredHoldFixture(db, address);
  expect(await recoverStudioChangeSend(recovery, address, requestId, null)).toBe("busy");
  expect(counted.writes()).toBe(0);
  expect(await recoverStudioChangeSend(recovery, address, requestId, epoch)).toBe("recorded");
  expect(await db.get(markerPath)).toMatchObject({ result: { kind: "proposal" } });
  expect(requestCounts(fakes).paid).toBe(1);
 });

 test("a recovery that claimed before archive cannot finish or release its old claim after a later release", async () => {
  const world = await quotedWireWorld("recovery-after-claim");
  const { db, fakes, owner, address, requestId, clock } = world;
  const markerPath = studioChangeSendPath(owner.accountId, address.productionId, requestId);
  const fault = crashAfter(db, "finished", markerPath);
  await expect(sendStudioChange(runtimeOver(fault.db, interpreterFor(fault.db, fakes), clock), address, { person: owner, requestId })).rejects.toThrow();
  world.expire();
  const entered = Promise.withResolvers<void>(), proceed = Promise.withResolvers<void>();
  const counted = tracking(db);
  const requestPath = markerPath.slice(0, -"/sent/current".length);
  let blocked = false;
  const slow: StateDatabase = {
   get: async <T>(path: string) => {
    if (!blocked && path === requestPath) {
     blocked = true;
     entered.resolve();
     await proceed.promise;
    }
    return counted.db.get<T>(path);
   },
   listActions: (accountId, productionId) => counted.db.listActions(accountId, productionId),
   transaction: (body) => counted.db.transaction(body),
  };
  const original = recoverStudioChangeSend(runtimeOver(slow, null, clock), address, requestId, null);
  try {
   await Promise.race([entered.promise, original.then(() => { throw new Error("recovery ended before its request read"); })]);
   world.expire();
   const rt = withSimulatedHoldWriterCutover(runtimeOver(db, null, clock));
   expect(await archiveStudioProduction(rt, address, owner)).toEqual({ changed: true });
   expect(await restoreStudioProduction(rt, address, owner)).toEqual({ changed: true });
   await releaseRestoredHoldFixture(db, address);
   const marker = await db.get(markerPath);
   const index = await readStudioChangeSendIndex(db, address);
   const before = counted.writes();
   proceed.resolve();
   expect(await original).toBe("busy");
   expect(counted.writes()).toBe(before);
   expect(await db.get(markerPath)).toEqual(marker);
   expect(await readStudioChangeSendIndex(db, address)).toEqual(index);
   expect(requestCounts(fakes).paid).toBe(1);
  } finally {
   proceed.resolve();
  }
 });
});
