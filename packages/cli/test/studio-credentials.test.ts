import { describe, expect, test } from "bun:test";
import type { Firestore } from "@google-cloud/firestore";
import type { HostedCredentialReaderOptions } from "../src/hosted-credentials.ts";
import { CredentialVault, type CredentialMasterProvider, type CredentialProvider, type CredentialRecord, type CredentialRepository } from "../src/hosted-vault/credential-vault.ts";
import { createStudioProcessCredentials, type StudioHeldQuoteClaim } from "../src/studio/credentials.ts";
import { MemoryStateDatabase } from "../../pipeline/src/hosted/memory-state.ts";
import { hostedOperationPath, type ProviderOperation } from "../../pipeline/src/hosted/operation-state.ts";
import { hostedActionPath, ProductionRepository, type Action } from "../../pipeline/src/hosted/production-state.ts";
import { reservationPath, type Reservation } from "../../pipeline/src/hosted/budget-state.ts";

/** Phase E step 8 (the process credential readers, L53): a probe key follows its revision, a quote key needs a held claim. */

const ACCOUNT = "account";
const MASTER: CredentialMasterProvider = { getMaster: async () => ({ material: Buffer.alloc(32, 12), version: "1" }) };
const SETTINGS = { marker: "operation-settings", accountId: ACCOUNT } as unknown as HostedCredentialReaderOptions;

function repositoryOf(db: MemoryStateDatabase): CredentialRepository {
  return {
    read: async (id) => (await db.get<CredentialRecord>(`providerCredentials/${id}`)) ?? undefined,
    compareAndSet: async (id, revision, record) =>
      db.transaction(async (tx) => {
        const old = await tx.get<CredentialRecord>(`providerCredentials/${id}`);
        if ((old?.revision ?? 0) !== revision) return false;
        tx.set(`providerCredentials/${id}`, record);
        return true;
      }),
  };
}

function vaultOf(db: MemoryStateDatabase): CredentialVault<string> {
  return new CredentialVault(repositoryOf(db), MASTER, async (owner: string) => owner);
}

/** The credentials with a reader that records every operation read, so no real hosted reader is needed. */
function credentialsOf(db: MemoryStateDatabase, reads: unknown[] = []) {
  return createStudioProcessCredentials({
    accountId: ACCOUNT,
    repository: repositoryOf(db),
    master: MASTER,
    operation: SETTINGS,
    createOperationReader: () => async (provider, revision, operationId) => {
      reads.push([provider, revision, operationId]);
      return "operation-key";
    },
  });
}

function heldClaim(overrides: Partial<StudioHeldQuoteClaim> = {}): StudioHeldQuoteClaim {
  return { state: "held", provider: "kie", credentialRevision: 1, ...overrides };
}

describe("the probe key", () => {
  test("a probe reads the key only at the revision it names", async () => {
    const db = new MemoryStateDatabase();
    await vaultOf(db).save(ACCOUNT, "kie", "key-1");
    const credentials = credentialsOf(db);
    expect(await credentials.forRead("kie", 1, { kind: "probe" })).toBe("key-1");
    expect(await credentials.forRead("kie", 2, { kind: "probe" })).toBeNull();
  });

  test("a changed credential releases only the new key", async () => {
    const db = new MemoryStateDatabase();
    const vault = vaultOf(db);
    await vault.save(ACCOUNT, "kie", "key-1");
    await vault.save(ACCOUNT, "kie", "key-2", 1);
    const credentials = credentialsOf(db);
    expect(await credentials.forRead("kie", 1, { kind: "probe" })).toBeNull();
    expect(await credentials.forRead("kie", 2, { kind: "probe" })).toBe("key-2");
  });

  test("a revoked credential is released to no read", async () => {
    const db = new MemoryStateDatabase();
    const vault = vaultOf(db);
    await vault.save(ACCOUNT, "kie", "key-1");
    await vault.revoke(ACCOUNT, "kie");
    const credentials = credentialsOf(db);
    expect(await credentials.forRead("kie", 1, { kind: "probe" })).toBeNull();
    expect(await credentials.forRead("kie", 2, { kind: "probe" })).toBeNull();
  });

  test("a provider outside the vault is never read", async () => {
    const db = new MemoryStateDatabase();
    const repository = repositoryOf(db);
    const accessed: string[] = [];
    const credentials = createStudioProcessCredentials({
      accountId: ACCOUNT,
      repository: {
        read: async (id) => {
          accessed.push(`read ${id}`);
          return repository.read(id);
        },
        compareAndSet: async (id, revision, record) => {
          accessed.push(`write ${id}`);
          return repository.compareAndSet(id, revision, record);
        },
      },
      master: MASTER,
      operation: SETTINGS,
      createOperationReader: () => async () => null,
    });
    expect(await credentials.forRead("not-a-provider", 1, { kind: "probe" })).toBeNull();
    expect(accessed).toEqual([]);
  });

  test("an Oxen key is read at its saved revision", async () => {
    const db = new MemoryStateDatabase();
    await vaultOf(db).save(ACCOUNT, "oxen", "oxen-test-key");
    const credentials = credentialsOf(db);
    expect(await credentials.forRead("oxen", 1, { kind: "probe" })).toBe("oxen-test-key");
    expect(await credentials.forRead("oxen", 2, { kind: "probe" })).toBeNull();
  });
});

describe("the quote key", () => {
  test("a quote read needs a held claim for the same provider and revision", async () => {
    const db = new MemoryStateDatabase();
    await vaultOf(db).save(ACCOUNT, "kie", "key-1");
    const credentials = credentialsOf(db);
    expect(await credentials.forRead("kie", 1, { kind: "quote", claim: heldClaim() })).toBe("key-1");
    expect(await credentials.forRead("kie", 1, { kind: "quote", claim: heldClaim({ state: "held" as "held", provider: "fal" }) })).toBeNull();
    expect(await credentials.forRead("kie", 2, { kind: "quote", claim: heldClaim({ credentialRevision: 1 }) })).toBeNull();
    expect(await credentials.forRead("kie", 1, { kind: "quote", claim: { ...heldClaim(), state: "released" as unknown as "held" } })).toBeNull();
  });
});

describe("the operation key", () => {
  test("an operation read goes to the hosted reader with the reserved revision and operation", async () => {
    const db = new MemoryStateDatabase();
    const reads: unknown[] = [];
    const credentials = createStudioProcessCredentials({
      accountId: ACCOUNT,
      repository: repositoryOf(db),
      master: MASTER,
      operation: SETTINGS,
      createOperationReader: (settings) => {
        reads.push(settings);
        return async (provider, revision, operationId) => {
          reads.push([provider, revision, operationId]);
          return "operation-key";
        };
      },
    });
    expect(await credentials.forOperation({ provider: "kie", credentialRevision: 1, id: "op-1" })).toBe("operation-key");
    expect(reads[0]).toBe(SETTINGS);
    expect(reads[1]).toEqual(["kie", 1, "op-1"]);
  });

  test("the real hosted reader binds all seven routed providers to the recorded operation and lease", async () => {
    const db = new MemoryStateDatabase();
    const repository = repositoryOf(db);
    const vault = vaultOf(db);
    let now = 100;
    const production = new ProductionRepository(db, ACCOUNT, { clock: () => now, maxClockSkewMs: 0 });
    await production.create("film", null);
    await production.enqueue({ productionId: "film", expectedRevision: 0, nextStatus: "active", nextState: null, action: { id: "action", kind: "studio.media", paid: false, payload: null } });
    const lease = await production.claim("film", "action", 1, "worker", "claim", 1000);
    if (!lease) throw new Error("lease missing");
    const providers: readonly CredentialProvider[] = ["fal", "kie", "atlasCloud", "oxen", "elevenLabs", "openai", "gemini"];
    for (const provider of providers) {
      await vault.save(ACCOUNT, provider, `key-${provider}`);
      const operation: ProviderOperation = {
        id: `op-${provider}`, productionId: "film", parentActionId: "action", logicalStepId: provider, inputBindingDigest: "input",
        provider, model: "model", endpointId: "not-a-credential-alias", credentialRevision: 1, requestDigest: "request", quoteDigest: "quote", maximumMicros: 1,
        state: "reserved", dispatchNonce: null, providerJobId: null, acknowledgementDigest: null, resultDigest: null, costEvidenceDigest: null, actualMicros: null,
      };
      await db.transaction(async (tx) => {
        tx.create(hostedOperationPath(ACCOUNT, operation.id), operation);
        tx.create(reservationPath(ACCOUNT, operation.id), { actionId: operation.id, productionId: "film", maximumMicros: 1, status: "reserved", actualMicros: null, settlementEvidence: null } satisfies Reservation);
      });
    }
    const operation = { accountId: ACCOUNT, productionId: "film", expectedRevision: 1, lease, state: db, firestore: null as unknown as Firestore, maxClockSkewMs: 0, clock: () => now, projectId: "test", masterSecretName: "test", master: MASTER, repository };
    const credentials = createStudioProcessCredentials({ accountId: ACCOUNT, repository, master: MASTER, operation });
    for (const provider of providers) expect(await credentials.forOperation({ provider, credentialRevision: 1, id: `op-${provider}` })).toBe(`key-${provider}`);
    expect(await credentials.forOperation({ provider: "fal", credentialRevision: 1, id: "op-kie" })).toBeNull();
    expect(await credentials.forOperation({ provider: "fal", credentialRevision: 2, id: "op-fal" })).toBeNull();
    const kiePath = hostedOperationPath(ACCOUNT, "op-kie");
    const kie = await db.get<ProviderOperation>(kiePath);
    if (!kie) throw new Error("operation missing");
    await db.transaction(async (tx) => tx.set(kiePath, { ...kie, state: "dispatching", dispatchNonce: "nonce", dispatchConsumed: false }));
    expect(await credentials.forOperation({ provider: "kie", credentialRevision: 1, id: "op-kie" })).toBe("key-kie");
    await db.transaction(async (tx) => tx.set(kiePath, { ...kie, state: "dispatching", dispatchNonce: "nonce", dispatchConsumed: true }));
    expect(await credentials.forOperation({ provider: "kie", credentialRevision: 1, id: "op-kie" })).toBeNull();
    await db.transaction(async (tx) => {
      tx.set(kiePath, kie);
      tx.set(reservationPath(ACCOUNT, "op-kie"), { actionId: "op-kie", productionId: "film", maximumMicros: 2, status: "reserved", actualMicros: null, settlementEvidence: null } satisfies Reservation);
    });
    expect(await credentials.forOperation({ provider: "kie", credentialRevision: 1, id: "op-kie" })).toBeNull();
    await db.transaction(async (tx) => tx.set(reservationPath(ACCOUNT, "op-kie"), { actionId: "op-kie", productionId: "film", maximumMicros: 1, status: "reserved", actualMicros: null, settlementEvidence: null } satisfies Reservation));
    const movingMaster: CredentialMasterProvider = { async getMaster() {
      await db.transaction(async (tx) => tx.set(reservationPath(ACCOUNT, "op-kie"), { actionId: "op-kie", productionId: "film", maximumMicros: 2, status: "reserved", actualMicros: null, settlementEvidence: null } satisfies Reservation));
      return { material: Buffer.alloc(32, 12), version: "1" };
    } };
    const duringDecrypt = createStudioProcessCredentials({ accountId: ACCOUNT, repository, master: MASTER, operation: { ...operation, master: movingMaster } });
    expect(await duringDecrypt.forOperation({ provider: "kie", credentialRevision: 1, id: "op-kie" })).toBeNull();
    await db.transaction(async (tx) => tx.set(reservationPath(ACCOUNT, "op-kie"), { actionId: "op-kie", productionId: "film", maximumMicros: 1, status: "reserved", actualMicros: null, settlementEvidence: null } satisfies Reservation));
    await vault.save(ACCOUNT, "fal", "new-fal", 1);
    expect(await credentials.forOperation({ provider: "fal", credentialRevision: 1, id: "op-fal" })).toBeNull();
    expect(() => createStudioProcessCredentials({ accountId: "other-account", repository, master: MASTER, operation })).toThrow("account does not match");
    now = 1101;
    expect(await credentials.forOperation({ provider: "kie", credentialRevision: 1, id: "op-kie" })).toBeNull();
    now = 100;
    await db.transaction(async (tx) => {
      const action = await tx.get<Action>(hostedActionPath(ACCOUNT, "action"));
      if (!action) throw new Error("action missing");
      tx.set(hostedActionPath(ACCOUNT, "action"), { ...action, claimId: "moved" });
    });
    expect(await credentials.forOperation({ provider: "kie", credentialRevision: 1, id: "op-kie" })).toBeNull();
  });
});
