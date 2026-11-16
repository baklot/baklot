import { describe, expect, test } from "bun:test";
import type { HostedCredentialReaderOptions } from "../src/hosted-credentials.ts";
import { CredentialVault, type CredentialMasterProvider, type CredentialRecord, type CredentialRepository } from "../src/hosted-vault/credential-vault.ts";
import { createStudioProcessCredentials, type StudioHeldQuoteClaim } from "../src/studio/credentials.ts";
import { MemoryStateDatabase } from "../../pipeline/src/hosted/memory-state.ts";

/** Phase E step 8 (the process credential readers, L53): a probe key follows its revision, a quote key needs a held claim. */

const ACCOUNT = "account";
const MASTER: CredentialMasterProvider = { getMaster: async () => ({ material: Buffer.alloc(32, 12), version: "1" }) };
const SETTINGS = { marker: "operation-settings" } as unknown as HostedCredentialReaderOptions;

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
    createOperationReader: () => async (endpointId, revision, operationId) => {
      reads.push([endpointId, revision, operationId]);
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
        return async (endpointId, revision, operationId) => {
          reads.push([endpointId, revision, operationId]);
          return "operation-key";
        };
      },
    });
    expect(await credentials.forOperation({ endpointId: "kie.video", credentialRevision: 1, id: "op-1" })).toBe("operation-key");
    expect(reads[0]).toBe(SETTINGS);
    expect(reads[1]).toEqual(["kie.video", 1, "op-1"]);
  });
});
