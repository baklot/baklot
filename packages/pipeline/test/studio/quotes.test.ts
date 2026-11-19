import { describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import type { OperationClass } from "../../../core/src/operation-classes.ts";
import type { ProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedOperationPath, OperationRepository, operationInputDigest, type OperationTransport, type ProviderOperation } from "../../src/hosted/operation-state.ts";
import { hostedActionPath, ProductionRepository, StateConflict, type Action, type Json, type Lease, type StateDatabase } from "../../src/hosted/production-state.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { TariffRepository, tariffDigest } from "../../src/hosted/tariff-state.ts";
import { createStudioOperationAuthority, type PreparedStudioAdmission, type StudioTrustedQuote } from "../../src/hosted/studio/admission.ts";
import { studioArtifactFence } from "../../src/hosted/studio/artifact-store.ts";
import type { StudioPricing } from "../../src/hosted/studio/contract.ts";
import { STUDIO_ADMISSION, STUDIO_GENERATE_ACTION_KIND, STUDIO_STATE_FORMAT } from "../../src/hosted/studio/kind.ts";
import {
  authorizeStudioQuoteRead,
  recordStudioQuoteEvidence,
  STUDIO_QUOTE_EVIDENCE_FORMAT,
  studioQuoteDigest,
  verifyStudioQuoteInTransaction,
  type StudioQuoteBinding,
  type StudioQuoteEvidence,
} from "../../src/hosted/studio/quotes.ts";
import { F3_ACCOUNT_ID, F3_PRODUCTION_ID } from "./fixtures/produce-production.ts";
import { TAKE_TARIFF_SPECS, TEST_TARIFF_TRUSTED_KEYS, signTakeTariff, takeTariffStatement } from "./fixtures/take-production.ts";

/*
 * Quote verification and the studio authority's checks (E6, decisions L43, L44, L48, L50). Each test drives the check it
 * names directly against MemoryStateDatabase. No provider is called: the evidence records and tariffs are written here.
 */

const ACCOUNT = F3_ACCOUNT_ID;
const PRODUCTION = F3_PRODUCTION_ID;
const ACTION = "action-quote-test";
const NOW = Date.UTC(2026, 10, 12, 9, 0, 0);
const clock = () => NOW;
const MODEL = "kwaivgi/kling-v3.0-pro/image-to-video";
const ATLAS_ENDPOINT = "atlas.video";
const ATLAS_READ: OperationTransport = { endpointId: "atlas.image", url: "https://api.atlascloud.ai/api/v1/model/calculate", method: "POST", bodyDigest: "0".repeat(64) };
const pricing: StudioPricing = { trustedTariffKeys: TEST_TARIFF_TRUSTED_KEYS, quoteMaxAgeMs: null };
const addressOf = { accountId: ACCOUNT, productionId: PRODUCTION };
const requestDigest = operationInputDigest({ request: "take" } as Json);
const transportDigest = operationInputDigest({ transport: "generate" } as Json);

function evidenceOf(overrides: Partial<StudioQuoteEvidence> = {}): StudioQuoteEvidence {
  return {
    format: STUDIO_QUOTE_EVIDENCE_FORMAT,
    accountId: ACCOUNT,
    productionId: PRODUCTION,
    actionId: ACTION,
    provider: "atlasCloud",
    model: MODEL,
    endpointId: ATLAS_ENDPOINT,
    requestDigest,
    transportDigest,
    input: { model: MODEL, duration: 5, sound: false },
    responseDigest: operationInputDigest({ response: "calculate" } as Json),
    estimated: false,
    priceMicros: 476_000,
    maximumMicros: 530_000,
    observedAtMs: NOW,
    ...overrides,
  };
}

/** A provider quote's binding, its digest computed the way admission computes it. */
function providerBinding(quoteRef: string, overrides: Partial<StudioQuoteBinding> = {}): StudioQuoteBinding {
  const fields = {
    productionId: PRODUCTION,
    actionId: ACTION,
    provider: "atlasCloud",
    model: MODEL,
    endpointId: ATLAS_ENDPOINT,
    quoteSource: "provider_quote" as const,
    quoteRef,
    catalogRevision: "sha256:catalog",
    requestDigest,
    transportDigest,
    maximumMicros: 530_000,
    createdAtMs: NOW,
    ...overrides,
  };
  return { ...fields, quoteDigest: studioQuoteDigest(fields) };
}

async function verifyIn(db: StateDatabase, binding: StudioQuoteBinding, phase: "quote" | "dispatch", pricingOverride: StudioPricing = pricing): Promise<void> {
  await db.transaction((tx) => verifyStudioQuoteInTransaction(tx, ACCOUNT, binding, pricingOverride, phase, clock));
}

describe("provider quote evidence is read back inside the transaction (L44)", () => {
  test("absent evidence is refused at quote", async () => {
    const db = new MemoryStateDatabase();
    await expect(verifyIn(db, providerBinding("sha256:absent"), "quote")).rejects.toThrow("provider quote evidence unavailable");
  });

  test("evidence the read wrote verifies at quote and binds this request", async () => {
    const db = new MemoryStateDatabase();
    const id = await recordStudioQuoteEvidence(db, evidenceOf());
    await verifyIn(db, providerBinding(id), "quote");
  });

  test("old quote digests stay unchanged; altered layer and settlement rate fail the binding", async () => {
    const db = new MemoryStateDatabase();
    const id = await recordStudioQuoteEvidence(db, evidenceOf());
    const old = providerBinding(id);
    expect(old.quoteDigest).toBe(operationInputDigest({ provider: old.provider, model: old.model, endpointId: old.endpointId, quoteSource: old.quoteSource, quoteRef: old.quoteRef, maximumMicros: old.maximumMicros, catalogRevision: old.catalogRevision, requestDigest: old.requestDigest, transportDigest: old.transportDigest }));
    await verifyIn(db, old, "quote");
    const bound = providerBinding(id, { scope: { kind: "client", id: "acme" }, settlementRate: { kind: "kie-credit", amountMicros: 50 } });
    await verifyIn(db, bound, "quote");
    await expect(verifyIn(db, { ...bound, scope: { kind: "series", id: "acme" } }, "quote")).rejects.toThrow("studio quote digest");
    await expect(verifyIn(db, { ...bound, settlementRate: { kind: "kie-credit", amountMicros: 51 } }, "quote")).rejects.toThrow("studio quote digest");
  });

  test("evidence that binds another transport digest is refused", async () => {
    const db = new MemoryStateDatabase();
    const id = await recordStudioQuoteEvidence(db, evidenceOf());
    const other = operationInputDigest({ transport: "another" } as Json);
    await expect(verifyIn(db, providerBinding(id, { transportDigest: other }), "quote")).rejects.toThrow("bound to another request");
  });

  test("evidence whose maximum differs from the quote's is refused", async () => {
    const db = new MemoryStateDatabase();
    const id = await recordStudioQuoteEvidence(db, evidenceOf());
    await expect(verifyIn(db, providerBinding(id, { maximumMicros: 800_000 }), "quote")).rejects.toThrow("bound to another request");
  });

  test("recording the same answer twice keeps the first record and its id", async () => {
    const db = new MemoryStateDatabase();
    const first = await recordStudioQuoteEvidence(db, evidenceOf({ observedAtMs: NOW }));
    const second = await recordStudioQuoteEvidence(db, evidenceOf({ observedAtMs: NOW + 1000 }));
    expect(second).toBe(first);
  });

  test("a provider quote older than quoteMaxAgeMs is refused at dispatch, and a fresh one passes", async () => {
    const db = new MemoryStateDatabase();
    const id = await recordStudioQuoteEvidence(db, evidenceOf());
    const binding = providerBinding(id, { createdAtMs: NOW - 10_000 });
    await expect(verifyIn(db, binding, "dispatch", { ...pricing, quoteMaxAgeMs: 5_000 })).rejects.toThrow("older than its maximum age");
    await verifyIn(db, binding, "dispatch", { ...pricing, quoteMaxAgeMs: 60_000 });
  });

  test("with no maximum age configured no provider quote is current at dispatch, though it verifies at quote", async () => {
    const db = new MemoryStateDatabase();
    const id = await recordStudioQuoteEvidence(db, evidenceOf());
    const binding = providerBinding(id, { createdAtMs: NOW });
    await verifyIn(db, binding, "quote");
    await expect(verifyIn(db, binding, "dispatch")).rejects.toThrow("no maximum age is configured");
  });

  test("a quote digest that does not bind its source is refused", async () => {
    const db = new MemoryStateDatabase();
    const id = await recordStudioQuoteEvidence(db, evidenceOf());
    const binding = { ...providerBinding(id), maximumMicros: 999_000 };
    await expect(verifyIn(db, binding, "quote")).rejects.toThrow("does not bind its source");
  });

  test("an estimate bounds no spend", async () => {
    const db = new MemoryStateDatabase();
    const fields = { ...providerBinding("sha256:estimate"), quoteSource: "provider_estimate" as const };
    const binding = { ...fields, quoteDigest: studioQuoteDigest(fields) };
    await expect(verifyIn(db, binding, "quote")).rejects.toThrow("an estimate bounds no spend");
  });
});

describe("an attested quote is read through its signed tariff (L43, L44)", () => {
  const kie = TAKE_TARIFF_SPECS.find((spec) => spec.endpointId === "kie.video")!;

  async function installedKieTariff() {
    const db = new MemoryStateDatabase();
    const tariff = signTakeTariff(takeTariffStatement(kie));
    await new TariffRepository(db, ACCOUNT, TEST_TARIFF_TRUSTED_KEYS, clock).install(tariff, 0);
    return { db, tariff };
  }

  function attestedBinding(ref: string, maximumMicros: number): StudioQuoteBinding {
    return providerBinding(ref, { provider: "kie", model: kie.model, endpointId: "kie.video", quoteSource: "attested", maximumMicros, createdAtMs: undefined });
  }

  test("the tariff of the quote's endpoint and model verifies at quote", async () => {
    const { db, tariff } = await installedKieTariff();
    await verifyIn(db, attestedBinding(tariffDigest(tariff), kie.maximumMicros), "quote");
  });

  test("a maximum that differs from the tariff's is refused", async () => {
    const { db, tariff } = await installedKieTariff();
    await expect(verifyIn(db, attestedBinding(tariffDigest(tariff), 1), "quote")).rejects.toThrow("provider tariff changed");
  });

  test("a tariff signed by an untrusted key is refused", async () => {
    const { db, tariff } = await installedKieTariff();
    const other = generateKeyPairSync("ed25519").publicKey;
    const untrusted: StudioPricing = { trustedTariffKeys: { "f4-test-tariff-signer": other }, quoteMaxAgeMs: null };
    await expect(verifyIn(db, attestedBinding(tariffDigest(tariff), kie.maximumMicros), "quote", untrusted)).rejects.toThrow(StateConflict);
  });

  test("an expired tariff is refused", async () => {
    const { db, tariff } = await installedKieTariff();
    const binding = attestedBinding(tariffDigest(tariff), kie.maximumMicros);
    await expect(db.transaction((tx) => verifyStudioQuoteInTransaction(tx, ACCOUNT, binding, pricing, "quote", () => Date.UTC(2101, 0, 1)))).rejects.toThrow(StateConflict);
  });
});

describe("a quote read is authorized to its claim and its exact destination (L48)", () => {
  const lease: Lease = { actionId: ACTION, productionId: PRODUCTION, owner: "worker-1", claimId: "claim-1", epoch: 1, expiresAtMs: NOW + 60_000 };

  async function runningAction(db: StateDatabase, expiresAtMs: number): Promise<void> {
    const action = {
      id: ACTION,
      productionId: PRODUCTION,
      kind: STUDIO_GENERATE_ACTION_KIND,
      paid: true,
      status: "running",
      owner: lease.owner,
      claimId: lease.claimId,
      epoch: lease.epoch,
      expiresAtMs,
      payload: { operationClass: "shot-video" },
    } as unknown as Action;
    await db.transaction(async (tx) => tx.create(hostedActionPath(ACCOUNT, ACTION), action));
  }

  test("a held claim and the exact destination are authorized", async () => {
    const db = new MemoryStateDatabase();
    await runningAction(db, NOW + 60_000);
    await authorizeStudioQuoteRead(db, addressOf, lease, "shot-video", "atlasCloud", ATLAS_READ, { clock });
  });

  test("a stale lease refuses the read", async () => {
    const db = new MemoryStateDatabase();
    await runningAction(db, NOW - 1);
    await expect(authorizeStudioQuoteRead(db, addressOf, lease, "shot-video", "atlasCloud", ATLAS_READ, { clock })).rejects.toThrow("stale or expired lease");
  });

  test("a destination other than the quote read's refuses the read", async () => {
    const db = new MemoryStateDatabase();
    await runningAction(db, NOW + 60_000);
    const elsewhere = { ...ATLAS_READ, url: "https://api.atlascloud.ai/api/v1/model/generateVideo" };
    await expect(authorizeStudioQuoteRead(db, addressOf, lease, "shot-video", "atlasCloud", elsewhere, { clock })).rejects.toThrow("destination");
  });

  test("a class the action is not for refuses the read", async () => {
    const db = new MemoryStateDatabase();
    await runningAction(db, NOW + 60_000);
    await expect(authorizeStudioQuoteRead(db, addressOf, lease, "shot-still" as OperationClass, "atlasCloud", ATLAS_READ, { clock })).rejects.toThrow("operation class");
  });
});

/** Stores a valid cap for the class, and an active credential at revision 1 for Atlas. */
async function armCap(db: StateDatabase, operationClass: OperationClass, maxOperationMicroUsd: number): Promise<void> {
  await db.transaction(async (tx) => {
    tx.set(operationClassSettingsPath(ACCOUNT), { schemaVersion: 1, revision: 1, classes: { [operationClass]: { maxOperationMicroUsd } } } as unknown as Json);
    tx.set(`providerCredentials/${hostedCredentialDocumentId(ACCOUNT, "atlasCloud")}`, { schema: 1, revision: 1, state: "active" });
  });
}

function catalogAt(revision: string): ProviderCatalog {
  return { revision } as unknown as ProviderCatalog;
}

/** The authority under test. Its pricing allows a provider quote a minute old; the age tests override it. */
function authorityWith(db: StateDatabase, catalog: () => ProviderCatalog, maxAgeMs: number | null = 60_000) {
  return createStudioOperationAuthority({
    db,
    accountId: ACCOUNT,
    transport: { prepare: async () => { throw new Error("unused"); }, send: async () => { throw new Error("unused"); } },
    quotes: { quote: async () => null },
    context: async () => { throw new Error("unused"); },
    clock,
    pricing: { ...pricing, quoteMaxAgeMs: maxAgeMs },
    catalog,
  });
}

/** A studio operation as beginOperation stores it: the quote's fields spread onto the operation. */
function operationOf(quote: StudioTrustedQuote, overrides: Partial<ProviderOperation> = {}): ProviderOperation {
  return {
    ...quote,
    id: "operation-1",
    productionId: PRODUCTION,
    parentActionId: ACTION,
    logicalStepId: "shot/SH02/take/1",
    inputBindingDigest: requestDigest,
    state: "reserved",
    dispatchNonce: null,
    providerJobId: null,
    acknowledgementDigest: null,
    resultDigest: null,
    costEvidenceDigest: null,
    actualMicros: null,
    createdAtMs: NOW,
    ...overrides,
  } as ProviderOperation;
}

/** A provider quote the engine admitted: its evidence record written, and its fence read as admission reads it. */
async function providerQuote(db: StateDatabase): Promise<StudioTrustedQuote> {
  const quoteRef = await recordStudioQuoteEvidence(db, evidenceOf());
  const fields = { operationClass: "shot-video" as const, provider: "atlasCloud", model: MODEL, endpointId: ATLAS_ENDPOINT, quoteSource: "provider_quote" as const, quoteRef, maximumMicros: 530_000, catalogRevision: "sha256:catalog", requestDigest, transportDigest };
  const studioFence = { artifacts: await studioArtifactFence(db, addressOf), reviewSequence: null };
  return { ...fields, quoteDigest: studioQuoteDigest(fields), credentialRevision: 1, quoteKind: "bounded", studioFence } as StudioTrustedQuote;
}

/** The context a dispatch reads: the action it runs under, and the claim. */
function dispatchContext(operation: ProviderOperation, phase: "dispatch" | "poll") {
  return {
    production: { id: PRODUCTION },
    action: { id: ACTION, productionId: PRODUCTION, kind: STUDIO_GENERATE_ACTION_KIND, payload: { operationClass: "shot-video" } },
    lease: { actionId: ACTION, productionId: PRODUCTION, owner: "worker-1", claimId: "claim-1", epoch: 1, expiresAtMs: NOW + 60_000 },
    operation,
    phase,
  };
}

describe("the studio authority's checks (L44, L50)", () => {
  test("a catalog revision change between reservation and dispatch refuses the dispatch, and the admitted revision passes", async () => {
    const db = new MemoryStateDatabase();
    await armCap(db, "shot-video", 1_000_000);
    const quote = await providerQuote(db);
    const reserved = operationOf(quote);
    await expect(db.transaction((tx) => authorityWith(db, () => catalogAt("sha256:moved")).dispatch(tx, dispatchContext(reserved, "dispatch") as never))).rejects.toThrow("provider catalog changed");
    await db.transaction((tx) => authorityWith(db, () => catalogAt("sha256:catalog")).dispatch(tx, dispatchContext(reserved, "dispatch") as never));
    expect(quote.catalogRevision).toBe("sha256:catalog");
  });

  test("a provider quote older than quoteMaxAgeMs refuses the dispatch", async () => {
    const db = new MemoryStateDatabase();
    await armCap(db, "shot-video", 1_000_000);
    const old = operationOf(await providerQuote(db), { createdAtMs: NOW - 60_000 });
    await expect(db.transaction((tx) => authorityWith(db, () => catalogAt("sha256:catalog"), 1_000).dispatch(tx, dispatchContext(old, "dispatch") as never))).rejects.toThrow("older than its maximum age");
  });

  test("a cap lowered below the maximum does not refuse a poll, but refuses the dispatch of a reserved operation", async () => {
    const db = new MemoryStateDatabase();
    await armCap(db, "shot-video", 1_000); // below the 530 000 maximum
    const quote = await providerQuote(db);
    const acknowledged = operationOf(quote, { state: "acknowledged", providerJobId: "job-1" });
    const authority = authorityWith(db, () => catalogAt("sha256:catalog"));
    await db.transaction((tx) => authority.dispatch(tx, dispatchContext(acknowledged, "poll") as never));
    await expect(db.transaction((tx) => authority.dispatch(tx, dispatchContext(operationOf(quote), "dispatch") as never))).rejects.toThrow("operation cap unavailable");
  });

  test("the quote refuses an evidence record that binds another transport digest, and passes the one it bound", async () => {
    const db = new MemoryStateDatabase();
    await armCap(db, "shot-video", 1_000_000);
    const good = await providerQuote(db);
    const other = operationInputDigest({ transport: "another" } as Json);
    const badFields = { ...good, transportDigest: other };
    const bad = { ...badFields, quoteDigest: studioQuoteDigest(badFields) } as StudioTrustedQuote;
    const preparedFor = (quote: StudioTrustedQuote) => ({ actionId: ACTION, operationClass: "shot-video", payload: { logicalStepId: "shot/SH02/take/1" }, requestDigest, quote, fence: quote.studioFence }) as unknown as PreparedStudioAdmission;
    const quoteFor = (quote: StudioTrustedQuote) =>
      db.transaction((tx) =>
        authorityWith(db, () => catalogAt("sha256:catalog")).quote(tx, {
          production: { id: PRODUCTION },
          action: { id: ACTION, productionId: PRODUCTION },
          lease: { actionId: ACTION, productionId: PRODUCTION, owner: "worker-1", claimId: "claim-1", epoch: 1, expiresAtMs: NOW + 60_000 },
          logicalStepId: "shot/SH02/take/1",
          inputBindingDigest: requestDigest,
          preparedAuthority: preparedFor(quote),
        } as never),
      );
    await expect(quoteFor(bad)).rejects.toThrow("bound to another request");
    expect(await quoteFor(good)).toMatchObject({ quoteSource: "provider_quote", transportDigest });
  });
});

describe("a poll is authorized by the credential alone, so a cap lowered after acknowledgement does not refuse it (L50)", () => {
  test("OperationRepository.authorizePoll passes under a cap below the maximum, and refuses once the credential revision moves", async () => {
    const db = new MemoryStateDatabase();
    await armCap(db, "shot-video", 1_000); // below the 530 000 maximum of the acknowledged quote
    const quote = await providerQuote(db);
    const nextState = { hostedAdmission: STUDIO_ADMISSION, stateFormat: STUDIO_STATE_FORMAT, policyVersion: 1, engine: null };
    const productions = new ProductionRepository(db, ACCOUNT, { maxClockSkewMs: 0, clock });
    await productions.create(PRODUCTION, nextState);
    await productions.enqueue({ productionId: PRODUCTION, expectedRevision: 0, nextStatus: "active", nextState, action: { id: ACTION, kind: STUDIO_GENERATE_ACTION_KIND, paid: false, payload: { operationClass: "shot-video" } } });
    const lease = await productions.claim(PRODUCTION, ACTION, 1, "worker-1", "claim-1", 60_000);
    if (lease === null) throw new Error("claim failed");
    const acknowledged = operationOf(quote, { state: "acknowledged", providerJobId: "job-1" });
    await db.transaction(async (tx) => tx.create(hostedOperationPath(ACCOUNT, acknowledged.id), acknowledged as unknown as Json));
    const operations = new OperationRepository(db, ACCOUNT, { maxClockSkewMs: 0, clock, authority: authorityWith(db, () => catalogAt("sha256:catalog")) });
    const poll = {
      operationId: acknowledged.id,
      productionId: PRODUCTION,
      expectedRevision: 1,
      lease,
      transport: { endpointId: "atlas.video", url: "https://api.atlascloud.ai/api/v1/model/prediction/job-1", method: "GET" as const, bodyDigest: createHash("sha256").update("").digest("hex") },
    };
    await expect(operations.authorizePoll(poll)).resolves.toBeUndefined();

    await db.transaction(async (tx) => tx.set(`providerCredentials/${hostedCredentialDocumentId(ACCOUNT, "atlasCloud")}`, { schema: 1, revision: 2, state: "active" }));
    await expect(operations.authorizePoll(poll)).rejects.toThrow("provider credential unavailable or changed");
  });
});
