import { describe, expect, test } from "bun:test";
import { studioModelPortOf } from "../../../../apps/studio/server/model-port.ts";
import { createOpenAIWireFake, OPENAI_FAKE_API_KEY } from "../../../providers/test/wire-fakes/openai.ts";
import { productionBudgetPath, type Budget } from "../../src/hosted/budget-state.ts";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, hostedOperationPath, prepareActionOperationMembership, type ProviderOperation } from "../../src/hosted/operation-state.ts";
import { hostedActionPath, type Action, type Json, type Lease } from "../../src/hosted/production-state.ts";
import { AGENT_WORK_ATTEMPT_LIMIT } from "../../src/hosted/studio/agent-answers.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { studioDigest } from "../../src/hosted/studio/contract.ts";
import { prepareStudioConsentFence } from "../../src/hosted/studio/audio/consent-fence.ts";
import { studioProduction } from "../../src/hosted/studio/controller-core.ts";
import { runHostedTextCall, type HostedTextValidation } from "../../src/hosted/studio/hosted-text-call.ts";
import { STUDIO_AGENT_WORK_ACTION_KIND } from "../../src/hosted/studio/kind.ts";
import { callStudioModel } from "../../src/hosted/studio/model-call.ts";
import { assertStudioWorkActive } from "../../src/hosted/studio/resume-hold.ts";
import { ADDRESS, CLOCK_MS, clock, runtimeOver, startedProduction } from "./fixtures/change-harness.ts";

const MODEL = { provider: "openai", model: "gpt-5.4-mini-2026-03-17" } as const;
const LIMIT_MICROS = 1_000_000;
const ACTION_ID = "hosted-text-call-action";
const SCHEMA = { type: "object", properties: { status: { type: "string" } }, required: ["status"], additionalProperties: false };
const VALID = { status: "proposed" };

/** Answers the Nth paid request with the Nth value. Later requests repeat the last value. */
function inOrder(values: readonly unknown[]): (userMessage: string | null) => unknown {
  let next = 0;
  return () => values[Math.min(next++, values.length - 1)];
}

/** A production with a route, budgets, a key and a running action, and the OpenAI fake behind the studio port. */
async function harness(answers: readonly unknown[]) {
  const db = await startedProduction();
  const rt = runtimeOver(db, null, clock);
  const route: Json = { schemaVersion: 1, scope: { kind: "class", operationClass: "agent-authoring" }, rules: { permitted: [MODEL], mode: "cheapest_eligible", fallback: false, estimates: false } };
  const seeded = await readStudioArtifact(db, { ...ADDRESS, artifactId: "routing/class/agent-authoring" });
  if (!seeded) throw new Error("missing commissioned agent-authoring route");
  await writeStudioArtifact(db, { lineage: { from: "no_recording_content" }, ...ADDRESS, artifactId: seeded.pointer.artifactId, type: "routing", baseRevision: seeded.pointer.revision, content: route, author: { kind: "system", component: "hosted-text-call-fixture" }, origin: "transform", summary: "Agent route", inputs: [], inputDigest: studioDigest(route) }, { clock });
  const budget: Budget = { limitMicros: LIMIT_MICROS, reservedMicros: 0, spentMicros: 0, breached: false, revision: 1 };
  const lease: Lease = { actionId: ACTION_ID, productionId: ADDRESS.productionId, owner: "hosted-text-call-test", claimId: "hosted-text-call-claim", epoch: 1, expiresAtMs: CLOCK_MS + 300_000 };
  const action: Action = { id: ACTION_ID, productionId: ADDRESS.productionId, kind: STUDIO_AGENT_WORK_ACTION_KIND, paid: false, payload: { operationClass: "agent-authoring" }, fingerprint: ACTION_ID, status: "running", epoch: 1, owner: lease.owner, claimId: lease.claimId, expiresAtMs: lease.expiresAtMs, createdAtMs: CLOCK_MS, updatedAtMs: CLOCK_MS, result: null };
  await db.transaction(async (tx) => {
    tx.set(productionBudgetPath(ADDRESS.accountId, ADDRESS.productionId), budget);
    tx.set(operationClassSettingsPath(ADDRESS.accountId), { schemaVersion: 1, revision: 1, classes: { "agent-authoring": { maxOperationMicroUsd: LIMIT_MICROS } } });
    tx.set(`providerCredentials/${hostedCredentialDocumentId(ADDRESS.accountId, MODEL.provider)}`, { schema: 1, state: "active", revision: 1 });
    tx.create(hostedActionPath(ADDRESS.accountId, ACTION_ID), action);
    tx.create(hostedActionOperationIndexPath(ADDRESS.accountId, ACTION_ID), emptyActionOperationIndex(ADDRESS.productionId, ACTION_ID));
  });
  const expectedRevision = (await studioProduction(rt.db, ADDRESS)).revision;
  const fake = createOpenAIWireFake({ answer: inOrder(answers) });
  const port = studioModelPortOf((url, init) => {
    const host = new URL(url instanceof Request ? url.url : String(url)).hostname;
    if (host !== "api.openai.com") throw new Error(`not a fake host: ${host}`);
    return fake.fetch(url, init);
  });
  const operations = async (): Promise<ProviderOperation[]> => {
    const membership = await prepareActionOperationMembership(rt.db, ADDRESS.accountId, ADDRESS.productionId, ACTION_ID);
    const found: ProviderOperation[] = [];
    for (const id of membership.operationIds) {
      const operation = await rt.db.get<ProviderOperation>(hostedOperationPath(ADDRESS.accountId, id));
      if (operation) found.push(operation);
    }
    return found;
  };
  const run = (maxOutputTokens = 4096, validate: (answer: Json) => HostedTextValidation<Json> = (answer) => ({ valid: true, value: answer }), ceilingMicros?: number) => runHostedTextCall<Json>({
    operationClass: "agent-authoring",
    stationId: "brief",
    stepOf: (attempt) => `test/brief/make/attempt-${attempt}`,
    baseRequest: { pin: null, instructions: "Make the brief.", parts: [{ kind: "text", text: "Subject: a lighthouse." }], schema: SCHEMA, maxOutputTokens },
    validate,
    renewLease: async () => { },
    assertActive: async () => { await assertStudioWorkActive(rt.db, ADDRESS, null); },
    recordOperations: operations,
    readOperation: (operationId) => rt.db.get<ProviderOperation>(hostedOperationPath(ADDRESS.accountId, operationId)),
    callModel: async (request, logicalStepId) => callStudioModel(rt.db, ADDRESS, { lease, expectedRevision }, request, port, {
      consent: await prepareStudioConsentFence({ db: rt.db }, ADDRESS, { refs: [], digests: [] }),
      logicalStepId, keys: async () => OPENAI_FAKE_API_KEY, readInput: async () => { throw new Error("unexpected media read"); }, commercial: true, clock, maxClockSkewMs: 1_000, ...(ceilingMicros === undefined ? {} : { ceilingMicros }),
    }),
  });
  return { fake, operations, run };
}

describe("runHostedTextCall", () => {
  test("one make sends exactly one paid request and returns the checked answer", async () => {
    const h = await harness([VALID]);
    const outcome = await h.run();
    expect(outcome).toMatchObject({ kind: "answered", value: VALID, paidAttempts: 1 });
    expect(h.fake.generations).toHaveLength(1);
    expect(await h.operations()).toHaveLength(1);
  });

  test("a schema failure followed by a valid answer sends exactly two paid requests", async () => {
    const h = await harness([{ status: 7 }, VALID]);
    const outcome = await h.run();
    expect(outcome).toMatchObject({ kind: "answered", value: VALID, paidAttempts: 2 });
    expect(h.fake.generations).toHaveLength(2);
    expect(JSON.stringify(h.fake.generations[1]?.body)).toContain("validationFailure");
    expect(JSON.stringify(h.fake.generations[1]?.body)).toContain("failed type.");
  });

  test("two schema failures return failed with two operations and no third send", async () => {
    const h = await harness([{ status: 7 }, { status: 8 }, VALID]);
    const outcome = await h.run();
    expect(outcome).toMatchObject({ kind: "failed", paidAttempts: AGENT_WORK_ATTEMPT_LIMIT });
    expect(h.fake.generations).toHaveLength(AGENT_WORK_ATTEMPT_LIMIT);
    expect(await h.operations()).toHaveLength(AGENT_WORK_ATTEMPT_LIMIT);
  });

  test("an output cap of 16384 is quoted and sent", async () => {
    const capped = await harness([VALID]);
    const standard = await harness([VALID]);
    const big = await capped.run(16_384);
    const small = await standard.run(4096);
    if (big.kind !== "answered" || small.kind !== "answered") throw new Error("both calls should be answered");
    expect(capped.fake.generations[0]?.body).toMatchObject({ max_output_tokens: 16_384 });
    expect(big.operation.maximumMicros).toBeGreaterThan(small.operation.maximumMicros);
  });

  test("a validation failure is steered into one retry", async () => {
    const h = await harness([{ status: "rejected" }, VALID]);
    const outcome = await h.run(4096, (answer) => JSON.stringify(answer) === JSON.stringify(VALID)
      ? { valid: true, value: answer }
      : { valid: false, failures: [{ field: "status", reason: "must be proposed" }] });
    expect(outcome).toMatchObject({ kind: "answered", paidAttempts: 2 });
    expect(h.fake.generations).toHaveLength(2);
    expect(JSON.stringify(h.fake.generations[1]?.body)).toContain("status: must be proposed");
  });

  test("a call is held to the ceiling approved before it: a cap raised afterwards admits nothing above it, and nothing is sent or reserved", async () => {
    // The harness's cap is one dollar. The ceiling is 2 micro-dollars, what E6 read while the cap was 1 micro-dollar (one for each attempt).
    const h = await harness([VALID]);
    expect(await h.run(4096, undefined, 2)).toMatchObject({ kind: "refused" });
    expect(h.fake.generations).toHaveLength(0);
    expect(await h.operations()).toHaveLength(0);
  });

  test("a retry is held to what the first attempt left of the approved ceiling", async () => {
    const measuring = await harness([VALID]);
    const measured = await measuring.run();
    if (measured.kind !== "answered") throw new Error("the measuring call should be answered");
    const maximum = measured.operation.maximumMicros;
    // A ceiling of one attempt at its maximum: the first is admitted, and the second finds less than a maximum left.
    const narrow = await harness([{ status: 7 }, VALID]);
    expect(await narrow.run(4096, undefined, maximum)).toMatchObject({ kind: "refused" });
    expect(narrow.fake.generations).toHaveLength(1);
    // A ceiling of two maximums admits both.
    const wide = await harness([{ status: 7 }, VALID]);
    expect(await wide.run(4096, undefined, maximum * 2)).toMatchObject({ kind: "answered", paidAttempts: 2 });
  });
});
