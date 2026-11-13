/**
 * The studio's provider-key vault (L68). The vault is the vendored CredentialVault: it seals each key with AES-256-GCM under
 * a master and writes the sealed record through CredentialRepository. This module binds that repository to the studio's own
 * StateDatabase, so the records admission reads are the vault's own, and gives the vault the master the server holds.
 */
import { createHash } from "node:crypto";
import { CredentialVault, type CredentialMasterProvider, type CredentialRepository } from "../../../packages/cli/src/hosted-vault/credential-vault.ts";
import { hostedCredentialDocumentId } from "../../../packages/pipeline/src/hosted/credential-identity.ts";
import type { StateDatabase, StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import type { StudioServerDeps } from "./deps.ts";

/** The context the vault authorizes: the account of the verified session, never a value from the request (L68). */
export interface VaultContext {
 readonly accountId: string;
}

/** The record of one provider credential: `providerCredentials/<hostedCredentialDocumentId(account, provider)>`. */
export function providerCredentialPath(documentId: string): string {
 return `providerCredentials/${documentId}`;
}

function revisionOf(stored: unknown): number {
 if (typeof stored !== "object" || stored === null || !("revision" in stored)) return 0;
 const revision = stored.revision;
 return typeof revision === "number" && Number.isSafeInteger(revision) ? revision : 0;
}

/**
 * The studio's conditional revoke (SR1-SERVER-004). Inside the caller's transaction it tombstones the account's provider
 * credential only while that credential is active at `expectedRevision`. It returns false and writes nothing when the
 * record has moved. The vault's own revoke is unchanged: outbox-v2 keeps it.
 */
export async function revokeStudioCredentialAt(tx: StateTransaction, accountId: string, provider: string, expectedRevision: number): Promise<boolean> {
 const path = providerCredentialPath(hostedCredentialDocumentId(accountId, provider));
 const current = await tx.get<unknown>(path);
 if (typeof current !== "object" || current === null || revisionOf(current) !== expectedRevision || Reflect.get(current, "state") !== "active") return false;
 tx.set(path, { schema: 1, revision: expectedRevision + 1, state: "revoked" });
 return true;
}

/**
 * The vault's CredentialRepository over the studio's one StateDatabase (L68). A compare-and-set reads the record's revision
 * in the same transaction that writes it, so two saves at the same revision cannot both land.
 */
export class StudioCredentialRepository implements CredentialRepository {
 constructor(private readonly db: StateDatabase) { }

 async read(id: string): Promise<unknown | undefined> {
  const stored = await this.db.get<unknown>(providerCredentialPath(id));
  return stored ?? undefined;
 }

 async compareAndSet(id: string, expectedRevision: number, record: unknown): Promise<boolean> {
  return this.db.transaction(async (tx) => {
   const path = providerCredentialPath(id);
   const current = await tx.get<unknown>(path);
   if (revisionOf(current) !== expectedRevision) return false;
   if (current === null) tx.create(path, record);
   else tx.set(path, record);
   return true;
  });
 }
}

/**
 * The master the vault seals under: the vault master the server holds (32 bytes; Secret Manager when deployed, a per-process
 * random value locally, L68). Its version names the master's digest, so a record sealed under another master is refused
 * as "master key unavailable" rather than decrypted with the wrong key.
 */
export function studioVaultMaster(master: Uint8Array): CredentialMasterProvider {
 const material = Buffer.from(master);
 const version = `studio-${createHash("sha256").update(material).digest("hex").slice(0, 16)}`;
 return {
  async getMaster(requested?: string) {
   if (requested !== undefined && requested !== version) return null;
   return { material: Buffer.from(material), version };
  },
 };
}

/** The studio's vault. Every call authorizes the account it is given; the caller passes the session's account. */
export function studioVault(deps: Pick<StudioServerDeps, "db" | "vaultMaster">): CredentialVault<VaultContext> {
 return new CredentialVault<VaultContext>(new StudioCredentialRepository(deps.db), studioVaultMaster(deps.vaultMaster), async (context) => context.accountId);
}
