import { describe, expect, test } from "bun:test";
import { acceptStudioProposal, loadStudioProposal, requestStudioChange } from "../../src/hosted/studio/change.ts";
import { quoteStudioChange, sendStudioChange, studioChangeRequestView, studioChangeSendSettled } from "../../src/hosted/studio/change-quote.ts";
import { readStudioChangeSendIndex, studioChangeSendIndexPath } from "../../src/hosted/studio/change-send-index.ts";
import { BudgetRepository, productionBudgetPath } from "../../src/hosted/budget-state.ts";
import { studioChangeSendReadinessPath } from "../../src/hosted/studio/change-send-index.ts";
import { archiveStudioProduction, restoreStudioProduction } from "../../src/hosted/studio/production-archive.ts";
import { personAccountAuthority, prepareOwnerAct, recordOwnerAct } from "../../src/hosted/studio/owner-acts.ts";
import { STUDIO_CHANGE_REQUEST_SENT_FORMAT, STUDIO_INTERPRET_ACTION_FORMAT, STUDIO_INTERPRET_ACTION_KIND } from "../../src/hosted/studio/kind.ts";
import { hostedOperationAdmissionPath, hostedOperationId, hostedOperationPath, type OperationAdmission, type ProviderOperation } from "../../src/hosted/operation-state.ts";
import { studioChangeSendPath, studioProposalPath, type StudioProposalRecord } from "../../src/hosted/studio/contract.ts";
import { seedStarterFixture } from "./fixtures/starter-production.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { PAGES_STATION } from "../../src/hosted/studio/interpretation-availability.ts";
import { STUDIO_STARTER } from "../../src/hosted/studio/starter.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { literalReplaceAnswer, type ScenarioAnswer } from "../../../providers/test/wire-fakes/text-scenarios.ts";
import { ADDRESS, PERSON, NOW_MS, budgetsOf, changeContext, changeRequest, fakesWith, interpreterFor, requestCounts, seed, storedActions, storedOperations } from "./fixtures/interpretation-harness.ts";
import { ADDRESS as CHANGE_ADDRESS, OWNER, STARTER_SCRIPT, runtimeOver, startedProduction } from "./fixtures/change-harness.ts";
import { answer, literalReplace, scriptedInterpreter } from "./fixtures/scripted-interpreter.ts";
import { hostedActionPath, type Action, type Json, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import type { SpendHoldReason } from "../../../core/src/provider-vocabulary.ts";
import type { StudioLineLink } from "../../src/hosted/studio/stage-view.ts";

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
    await writeStudioArtifact(db, {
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
      await writeStudioArtifact(db, {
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
  const rt = runtimeOver(db, interpreter, () => now);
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
   await interpreted.promise;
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
   await expect(archiveStudioProduction(rt, address, owner)).rejects.toMatchObject({ code: "busy" });
   expect(await readStudioChangeSendIndex(db, address)).toEqual([quoted.requestId]);
  } finally {
   resume.resolve();
  }
  const result = await sending;
  if (result.kind !== "proposal") throw new Error("expected the original paid proposal");
  const proposal = await loadStudioProposal(db, address, result.proposalId);
  expect(proposal?.operationIds).toEqual(storedOperations(db).filter((operation) => operation.productionId === productionId).map((operation) => operation.id));
  expect(await readStudioChangeSendIndex(db, address)).toEqual([]);
  expect(await db.get(studioChangeSendPath(owner.accountId, productionId, quoted.requestId))).toMatchObject({ result });
  expect(requestCounts(fakes).paid).toBe(1);
  expect(await archiveStudioProduction(rt, address, owner)).toEqual({ changed: true });
  expect(await restoreStudioProduction(rt, address, owner)).toEqual({ changed: true });
  expect(await loadStudioProposal(db, address, result.proposalId)).toEqual(proposal);
 });

 test("owner write-off closes the uncertain send for archive without allowing a second charge", async () => {
  const db = await seed({ keys: ["openai", "gemini"] });
  const fakes = fakesWith();
  fakes.openai.inject("openai.responses", { kind: "network_after_accept" });
  fakes.gemini.inject("gemini.generate-content", { kind: "network_after_accept" });
  const interpreter = interpreterFor(db, fakes);
  const rt = runtimeOver(db, interpreter, () => NOW_MS);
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
  expect(await db.transaction((tx) => studioChangeSendSettled(tx, address, quoted.requestId))).toBe(false);
  await expect(archiveStudioProduction(rt, address, owner)).rejects.toMatchObject({ code: "busy" });
  const options = { authority: personAccountAuthority, clock: () => NOW_MS };
  const prepared = await prepareOwnerAct(db, owner.accountId, { actor: owner, act: { kind: "write_off", operationId: operation.id } }, options);
  await recordOwnerAct(db, owner.accountId, { actor: owner, challengeId: prepared.challengeId, response: "passkey-ok" }, {
   ...options, verifier: { verify: async () => ({ credentialId: "key" }) },
  });
  const settled = await db.get<ProviderOperation>(hostedOperationPath(owner.accountId, operation.id));
  expect(settled).toMatchObject({ state: "settled", accounting: { basis: "owner_write_off" } });
  if (settled === null) throw new Error("settled operation missing");
  expect(await db.transaction((tx) => studioChangeSendSettled(tx, address, quoted.requestId))).toBe(true);
  const actionPath = hostedActionPath(owner.accountId, operation.parentActionId);
  const parent = await db.get<Action>(actionPath);
  if (parent === null) throw new Error("parent action missing");
  expect(parent.status).toBe("failed");
  await db.transaction(async (tx) => { tx.set(actionPath, { ...parent, status: "running" }); });
  expect(await db.transaction((tx) => studioChangeSendSettled(tx, address, quoted.requestId))).toBe(false);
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
  expect(await db.transaction((tx) => studioChangeSendSettled(tx, address, quoted.requestId))).toBe(false);
  await expect(archiveStudioProduction(rt, address, owner)).rejects.toMatchObject({ code: "busy" });
  await db.transaction(async (tx) => {
   tx.set(admissionPath, admission);
   tx.delete(hostedOperationPath(owner.accountId, nextId));
  });
  expect(await archiveStudioProduction(rt, address, owner)).toEqual({ changed: true });
  expect(await readStudioChangeSendIndex(db, address)).toEqual([]);
  expect(await db.get(studioChangeSendPath(owner.accountId, productionId, quoted.requestId))).toMatchObject({ state: "idle" });
  expect(await restoreStudioProduction(rt, address, owner)).toEqual({ changed: true });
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
   const rt = runtimeOver(db, interpreter);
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
   const bounded: StateDatabase = {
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
   };
   if (size === 130) {
    await expect(archiveStudioProduction(runtimeOver(bounded, interpreter), address, OWNER)).rejects.toThrow("interrupted after cleanup committed");
    const remaining = await readStudioChangeSendIndex(db, address);
    expect(remaining.length).toBeGreaterThan(0);
    expect(remaining.length).toBeLessThan(size);
    const markerPath = studioChangeSendPath(OWNER.accountId, productionId, remaining[0]!);
    const marker = await db.get<{ format: string; state: string; claimId: string; expiresAtMs: number }>(markerPath);
    if (marker === null) throw new Error("remaining marker missing");
    // A lapsed but not explicitly ended claim must stop subsequent cleanup batches.
    await db.transaction(async (tx) => { tx.set(markerPath, { ...marker, expiresAtMs: 0 }); });
    await expect(archiveStudioProduction(runtimeOver(bounded, interpreter), address, OWNER)).rejects.toMatchObject({ code: "busy" });
    expect(await readStudioChangeSendIndex(db, address)).toEqual(remaining);
    await db.transaction(async (tx) => { tx.set(markerPath, marker); });
   }
   expect(await archiveStudioProduction(runtimeOver(bounded, interpreter), address, OWNER)).toEqual({ changed: true });
   expect(writes.every((count) => count <= 64)).toBe(true);
   expect(await readStudioChangeSendIndex(db, address)).toEqual([]);
   for (const requestId of requests) {
    expect(await db.get(studioChangeSendPath(OWNER.accountId, productionId, requestId))).toMatchObject({ state: "idle" });
   }
   expect(await restoreStudioProduction(rt, address, OWNER)).toEqual({ changed: true });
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
     const id = hostedOperationId(productionId, `interpret/${request.requestId}`, 0);
     await db.transaction(async (tx) => { tx.set(hostedOperationPath(address.accountId, id), { state: "unknown" }); });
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
  await db.transaction(async (tx) => { tx.set(hostedOperationPath(address.accountId, id), { state: "not_submitted" }); });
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
