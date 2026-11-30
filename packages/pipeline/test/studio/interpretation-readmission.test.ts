import { describe, expect, test } from "bun:test";
import { literalReplaceAnswer, type ScenarioAnswer } from "../../../providers/test/wire-fakes/text-scenarios.ts";
import { OperationRepository } from "../../src/hosted/operation-state.ts";
import { loadProviderCatalog, type ProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import type { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { studioReadmissionRemaining } from "../../src/hosted/studio/admission.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { studioChangeSendPath, type StudioChangeSendMarker } from "../../src/hosted/studio/contract.ts";
import { createHostedChangeInterpreter } from "../../src/hosted/studio/interpretation.ts";
import { STUDIO_CHANGE_REQUEST_SENT_FORMAT } from "../../src/hosted/studio/kind.ts";
import { STARTER_SCRIPT } from "./fixtures/change-harness.ts";
import { ADDRESS, MODELS, NOW_MS, PERSON, budgetsOf, changeContext, changeRequest, fakesWith, meteredMicrosOf, newLog, providerPort, requestCounts, seed, storedActions, storedOperations, testKeys } from "./fixtures/interpretation-harness.ts";

const input = (requestId: string) => ({ address: ADDRESS, stationId: "pages", person: PERSON, request: changeRequest(requestId), context: changeContext() });
const pinned = { keys: ["openai"] as const, routing: { mode: "pinned" as const, pin: MODELS.openaiCheap } };

async function noReservation(db: MemoryStateDatabase): Promise<void> {
 const budgets = await budgetsOf(db);
 for (const budget of [budgets.production, budgets.station]) expect(budget?.reservedMicros).toBe(0);
}

describe("quoted interpretation catalog readmission", () => {
 test("a catalog move during the count is repriced once and sends one bounded request", async () => {
  const db = await seed(pinned);
  const fakes = fakesWith();
  const port = providerPort(fakes, newLog());
  const original = loadProviderCatalog();
  const changed = { ...original, revision: `sha256:${"1".repeat(64)}` };
  let moved = false;
  const interpreter = createHostedChangeInterpreter({
   db, keys: testKeys, clock: () => NOW_MS, catalog: () => moved ? changed : original,
   text: { ...port, count: async (call, options) => { const result = await port.count(call, options); moved = true; return result; } }
  });
  const result = await interpreter.interpret({ ...input("req-catalog-count"), ceilingMicros: 100_000 });
  expect(result.kind).toBe("proposal");
  expect(requestCounts(fakes)).toEqual({ counts: 2, paid: 1 });
  expect(storedOperations(db).map((operation) => operation.state)).toEqual(["settled"]);
  expect((await budgetsOf(db)).production?.spentMicros).toBeLessThanOrEqual(100_000);
  await noReservation(db);
 });

 test("a catalog move after reservation releases it and advances the operation ordinal without a duplicate send", async () => {
  const db = await seed(pinned);
  const fakes = fakesWith();
  const original = loadProviderCatalog();
  const changed = { ...original, revision: `sha256:${"2".repeat(64)}` };
  let moved = false;
  const interpreter = createHostedChangeInterpreter({
   db, clock: () => NOW_MS, catalog: () => moved ? changed : original,
   keys: async (account, provider) => { if (storedOperations(db).some((operation) => operation.state === "reserved")) moved = true; return testKeys(account, provider); },
   text: providerPort(fakes, newLog())
  });
  const result = await interpreter.interpret({ ...input("req-catalog-reserved"), ceilingMicros: 100_000 });
  expect(result.kind).toBe("proposal");
  const operations = storedOperations(db).sort((a, b) => (a.admissionOrdinal ?? 0) - (b.admissionOrdinal ?? 0));
  expect(operations.map((operation) => operation.state)).toEqual(["not_submitted", "settled"]);
  expect(operations[0]?.notSubmittedReason).toBe("catalog_changed");
  expect(operations[1]?.admissionOrdinal).toBe(1);
  expect(requestCounts(fakes).paid).toBe(1);
  expect((await budgetsOf(db)).production?.spentMicros).toBe(meteredMicrosOf(operations[1]!));
  await noReservation(db);
 });

 test("a paid invalid answer keeps its correction steering and charge when its retry is repriced", async () => {
  const db = await seed(pinned);
  let answers = 0;
  const fakes = fakesWith((message) => ++answers === 1 ? ({ status: "unknown" } as unknown as ScenarioAnswer) : literalReplaceAnswer(message));
  const port = providerPort(fakes, newLog());
  const original = loadProviderCatalog();
  const changed = { ...original, revision: `sha256:${"3".repeat(64)}` };
  let moved = false;
  const seen: string[][] = [];
  const interpreter = createHostedChangeInterpreter({
   db, keys: testKeys, clock: () => NOW_MS, catalog: () => moved ? changed : original,
   text: {
    ...port,
    prepare: (model, request) => {
     const body = JSON.parse(request.userMessage) as { steering: readonly string[] };
     seen.push([...body.steering]);
     return port.prepare(model, request);
    },
    send: async (call, options) => { const result = await port.send(call, options); moved = true; return result; },
   }
  });
  const result = await interpreter.interpret({ ...input("req-catalog-retry"), ceilingMicros: 100_000 });
  expect(result.kind).toBe("proposal");
  if (result.kind !== "proposal") throw new Error("expected the corrected proposal");
  expect(result.proposal).toMatchObject({ status: "proposed" });
  expect(result.operationIds).toHaveLength(2);
  expect(requestCounts(fakes)).toEqual({ counts: 3, paid: 2 });
  expect(seen[0]).toEqual([]);
  expect(seen[1]?.length).toBeGreaterThan(0);
  expect(seen[2]).toEqual(seen[1]);
  const spent = storedOperations(db).filter((operation) => operation.state === "settled").reduce((sum, operation) => sum + meteredMicrosOf(operation), 0);
  expect((await budgetsOf(db)).production?.spentMicros).toBe(spent);
  expect(spent).toBeLessThanOrEqual(100_000);
  await noReservation(db);
 });

 test("a refreshed offer above the approved ceiling is requoted without a paid request", async () => {
  const db = await seed({ keys: ["openai"] });
  const fakes = fakesWith();
  const port = providerPort(fakes, newLog());
  const original = loadProviderCatalog();
  const changed: ProviderCatalog = { ...original, revision: `sha256:${"4".repeat(64)}`, forClass: (kind) => original.forClass(kind).filter((entry) => entry.model === MODELS.openaiDear.model) };
  let moved = false;
  let armed = false;
  const interpreter = createHostedChangeInterpreter({
   db, keys: testKeys, clock: () => NOW_MS, catalog: () => moved ? changed : original,
   text: { ...port, count: async (call, options) => { const result = await port.count(call, options); if (armed) moved = true; return result; } }
  });
  const request = input("req-catalog-expensive");
  const quote = await interpreter.quote(request);
  if (quote.kind !== "quoted") throw new Error("expected a bounded quote");
  armed = true;
  const result = await interpreter.interpret({ ...request, ceilingMicros: quote.maximumMicros });
  expect(result.kind).toBe("over_quote");
  if (result.kind !== "over_quote") throw new Error("expected a new ceiling");
  expect(result.maximumMicros).toBeGreaterThan(quote.maximumMicros);
  expect(requestCounts(fakes).paid).toBe(0);
  expect(storedOperations(db)).toEqual([]);
  await noReservation(db);
 });

 test("a revised earlier charge is re-read at retry dispatch rather than trusting the earlier price calculation", async () => {
  const db = await seed(pinned);
  let answers = 0;
  const fakes = fakesWith((message) => ++answers === 1 ? ({ status: "unknown" } as unknown as ScenarioAnswer) : literalReplaceAnswer(message));
  let revised = false;
  let billedMicros = 0;
  const interpreter = createHostedChangeInterpreter({
   db, clock: () => NOW_MS, text: providerPort(fakes, newLog()),
   keys: async (account, provider) => {
    const operations = storedOperations(db);
    const first = operations.find((operation) => operation.state === "settled");
    if (!revised && first && operations.some((operation) => operation.state === "reserved")) {
     if (!first.dispatchNonce || !first.resultDigest) throw new Error("missing settled receipt");
     revised = true;
     const repository = new OperationRepository(db, ADDRESS.accountId, {
      clock: () => NOW_MS, maxClockSkewMs: 0, authority: {
       quote: async () => { throw new Error("unexpected quote"); }, dispatch: async () => { },
       cost: async (_tx, _operation, evidenceDigest) => ({ basis: "provider_billed", micros: billedMicros, evidenceDigest }),
      }
     });
     await repository.recordResultAndAccount({ operationId: first.id, nonce: first.dispatchNonce }, first.resultDigest, "revised-first-charge");
    }
    return testKeys(account, provider);
   }
  });
  const request = input("req-current-prior-charge");
  const quote = await interpreter.quote(request);
  if (quote.kind !== "quoted") throw new Error("expected a quote");
  const ceilingMicros = Math.ceil(quote.maximumMicros * 1.5);
  billedMicros = Math.ceil(quote.maximumMicros * 0.75);
  const result = await interpreter.interpret({ ...request, ceilingMicros });
  expect(revised).toBe(true);
  expect(result).toMatchObject({ kind: "held", reason: "spend_refused" });
  expect(requestCounts(fakes).paid).toBe(1);
  expect(storedOperations(db).map((operation) => operation.state).sort()).toEqual(["not_submitted", "settled"]);
  expect((await budgetsOf(db)).production?.spentMicros).toBe(billedMicros);
  await noReservation(db);
 });

 test("continued catalog churn stops after one readmission with no paid request", async () => {
  const db = await seed(pinned);
  const fakes = fakesWith();
  const port = providerPort(fakes, newLog());
  const original = loadProviderCatalog();
  let revision = 0;
  const interpreter = createHostedChangeInterpreter({
   db, keys: testKeys, clock: () => NOW_MS, catalog: () => ({ ...original, revision: `sha256:${revision.toString(16).padStart(64, "0")}` }),
   text: { ...port, count: async (call, options) => { const result = await port.count(call, options); revision += 1; return result; } }
  });
  expect(await interpreter.interpret({ ...input("req-catalog-churn"), ceilingMicros: 100_000 })).toMatchObject({ kind: "held", reason: "catalog_changed" });
  expect(requestCounts(fakes)).toEqual({ counts: 2, paid: 0 });
  expect(storedOperations(db)).toEqual([]);
  await noReservation(db);
 });

 test("a send claim replaced during readmission cannot admit the old request", async () => {
  const db = await seed(pinned);
  const current = await readStudioArtifact(db, { ...ADDRESS, artifactId: "script" });
  await writeStudioArtifact(db, { lineage: { from: "human_input" },
   ...ADDRESS, artifactId: "script", type: "script", baseRevision: current?.pointer.revision ?? null,
   content: STARTER_SCRIPT, author: { kind: "person", accountId: ADDRESS.accountId }, origin: "human_edit", summary: "The quoted script."
  }, { clock: () => NOW_MS });
  const script = await readStudioArtifact(db, { ...ADDRESS, artifactId: "script" });
  if (!script) throw new Error("missing script");
  const request = { ...input("req-readmit-claim"), sendClaimId: "claim-original" };
  request.request = { ...request.request, target: { artifactId: "script", baseRevision: script.pointer.revision, baseDigest: script.pointer.digest } };
  const marker: StudioChangeSendMarker = { format: STUDIO_CHANGE_REQUEST_SENT_FORMAT, state: "sending", claimId: request.sendClaimId, expiresAtMs: NOW_MS + 60_000 };
  const path = studioChangeSendPath(ADDRESS.accountId, ADDRESS.productionId, request.request.requestId);
  await db.transaction(async (tx) => tx.create(path, marker));
  const fakes = fakesWith();
  const port = providerPort(fakes, newLog());
  const original = loadProviderCatalog();
  const changed = { ...original, revision: `sha256:${"5".repeat(64)}` };
  let counts = 0;
  const interpreter = createHostedChangeInterpreter({
   db, keys: testKeys, clock: () => NOW_MS, catalog: () => counts > 0 ? changed : original,
   text: {
    ...port, count: async (call, options) => {
     const result = await port.count(call, options);
     counts += 1;
     if (counts === 2) await db.transaction(async (tx) => tx.set(path, { ...marker, claimId: "claim-replacement" }));
     return result;
    }
   }
  });
  // The stale worker must not finish an action after its send claim is replaced.
  await expect(interpreter.interpret({ ...request, ceilingMicros: 100_000 })).rejects.toThrow("the change send claim moved");
  expect(requestCounts(fakes).paid).toBe(0);
  expect(storedOperations(db)).toEqual([]);
  expect(await db.get(path)).toMatchObject({ claimId: "claim-replacement" });
  const actions = await storedActions(db);
  expect(actions).toHaveLength(1);
  expect(actions[0]).toMatchObject({ status: "running", result: null });
  await noReservation(db);
 });

 test("a zero ceiling remains zero and a negative ceiling is refused", async () => {
  const db = await seed(pinned);
  expect(await studioReadmissionRemaining(db, ADDRESS, "unused", { ceilingMicros: 0, operationIds: [] })).toBe(0);
  await expect(studioReadmissionRemaining(db, ADDRESS, "unused", { ceilingMicros: -1, operationIds: [] })).rejects.toThrow("invalid request ceiling");
 });
});
