import crypto from "node:crypto";
import { Firestore } from "@google-cloud/firestore";
import { SecretManagerServiceClient } from "@google-cloud/secret-manager";
import { config } from "./config.js";

export const CREDENTIAL_PROVIDERS = ["kie", "twelveLabs", "fal", "elevenLabs", "pexels", "gemini", "atlasCloud", "openai", "oxen", "sand"] as const;
export type CredentialProvider = typeof CREDENTIAL_PROVIDERS[number];
export type CredentialAction = "manage" | "worker-read";

// The caller must supply a server-side authorizer. It returns the exact account
// identity from verified context, not an account identifier from request input.
export type CredentialAuthorizer<Context> = (context: Context, action: CredentialAction, provider: CredentialProvider) => Promise<string>;
export interface CredentialMasterProvider {
  getMaster(version?: string): Promise<{ material: Buffer; version: string } | null>;
}

export class SecretManagerCredentialMasterProvider implements CredentialMasterProvider {
  constructor(private readonly client = new SecretManagerServiceClient()) { }
  async getMaster(version?: string): Promise<{ material: Buffer; version: string } | null> {
    if (version !== undefined && !/^[1-9][0-9]*$/.test(version)) return null;
    const name = `projects/${config.googleCloudProject}/secrets/${config.sessionMasterSecretName}/versions/${version ?? "latest"}`;
    const [result] = await this.client.accessSecretVersion({ name });
    const resolved = result.name?.match(/\/versions\/([1-9][0-9]*)$/)?.[1];
    const payload = result.payload?.data;
    if (!resolved || (version && resolved !== version) || !payload) return null;
    const encoded = (typeof payload === "string" ? payload : Buffer.from(payload).toString("utf8")).trim();
    const material = decodeBase64(encoded);
    if (material.length < 32) return null;
    return { material, version: resolved };
  }
}

export interface CredentialRecord {
  schema: 1;
  revision: number;
  state: "active" | "revoked";
  keyVersion?: string;
  nonce?: string;
  ciphertext?: string;
}
export interface CredentialRepository {
  read(id: string): Promise<unknown | undefined>;
  // Atomically replace only the exact revision observed before sealing. Missing
  // records have revision zero; revocation writes a tombstone even if missing.
  compareAndSet(id: string, expectedRevision: number, record: CredentialRecord): Promise<boolean>;
}

export class FirestoreCredentialRepository implements CredentialRepository {
  constructor(private readonly firestore = new Firestore({ projectId: config.googleCloudProject, databaseId: config.firestoreDatabase })) { }
  async read(id: string): Promise<unknown | undefined> {
    const snapshot = await this.firestore.collection("providerCredentials").doc(id).get();
    return snapshot.exists ? snapshot.data() : undefined;
  }
  async compareAndSet(id: string, expectedRevision: number, record: CredentialRecord): Promise<boolean> {
    const ref = this.firestore.collection("providerCredentials").doc(id);
    return this.firestore.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(ref);
      const current = parseRecord(snapshot.exists ? snapshot.data() : undefined);
      if ((current?.revision ?? 0) !== expectedRevision) return false;
      transaction.set(ref, record);
      return true;
    });
  }
}

function frame(parts: string[]): Buffer {
  const chunks: Buffer[] = [];
  for (const part of parts) {
    const bytes = Buffer.from(part, "utf8");
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    chunks.push(length, bytes);
  }
  return Buffer.concat(chunks);
}
function identity(account: string, provider: CredentialProvider): Buffer {
  return frame(["backlot-provider-credential-v1", account, provider]);
}
export function credentialDocumentId(account: string, provider: CredentialProvider): string {
  return crypto.createHash("sha256").update(identity(account, provider)).digest("hex");
}
function decodeBase64(value: string): Buffer {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) throw new Error("Invalid credential record");
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) throw new Error("Invalid credential record");
  return bytes;
}
function parseRecord(value: unknown): CredentialRecord | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid credential record");
  const r = value as Record<string, unknown>;
  if (r.schema !== 1 || !Number.isSafeInteger(r.revision) || (r.revision as number) < 1 || (r.state !== "active" && r.state !== "revoked")) throw new Error("Invalid credential record");
  const allowed = r.state === "active" ? ["schema", "revision", "state", "keyVersion", "nonce", "ciphertext"] : ["schema", "revision", "state"];
  if (Object.keys(r).some((key) => !allowed.includes(key))) throw new Error("Invalid credential record");
  if (r.state === "active") {
    if (typeof r.keyVersion !== "string" || !r.keyVersion || typeof r.nonce !== "string" || typeof r.ciphertext !== "string" || decodeBase64(r.nonce).length !== 12 || decodeBase64(r.ciphertext).length <= 16) throw new Error("Invalid credential record");
  }
  return r as unknown as CredentialRecord;
}
function derive(master: Buffer, binding: Buffer, version: string): Buffer {
  if (master.length < 32 || !version) throw new Error("Credential master key unavailable");
  return Buffer.from(crypto.hkdfSync("sha256", master, binding, frame(["backlot-provider-key-v1", version]), 32));
}
function validateProvider(provider: CredentialProvider): void {
  if (!(CREDENTIAL_PROVIDERS as readonly string[]).includes(provider)) throw new Error("Unknown credential provider");
}
function validateAccount(account: unknown): asserts account is string {
  if (typeof account !== "string" || !account || Buffer.from(account, "utf8").toString("utf8") !== account) throw new Error("Unauthorized account");
}

export class CredentialVault<Context> {
  constructor(private readonly repository: CredentialRepository, private readonly master: CredentialMasterProvider, private readonly authorize: CredentialAuthorizer<Context>) { }

  private async scope(context: Context, action: CredentialAction, provider: CredentialProvider) {
    validateProvider(provider);
    const account = await this.authorize(context, action, provider);
    validateAccount(account);
    return { account, id: credentialDocumentId(account, provider) };
  }

  async save(context: Context, provider: CredentialProvider, secret: string, expectedRevision?: number): Promise<{ revision: number }> {
    const { account, id } = await this.scope(context, "manage", provider);
    if (typeof secret !== "string" || secret.length === 0) throw new Error("Empty credential");
    const current = parseRecord(await this.repository.read(id));
    const previous = current?.revision ?? 0;
    if (expectedRevision !== undefined && previous !== expectedRevision) throw new Error("Credential changed concurrently");
    if (previous >= Number.MAX_SAFE_INTEGER) throw new Error("Credential revision exhausted");
    const master = await this.master.getMaster();
    if (!master) throw new Error("Credential master key unavailable");
    const binding = identity(account, provider);
    const revision = previous + 1;
    const nonce = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", derive(master.material, binding, master.version), nonce);
    cipher.setAAD(frame(["backlot-provider-aad-v1", account, provider, master.version, String(revision)]));
    const ciphertext = Buffer.concat([cipher.update(secret, "utf8"), cipher.final(), cipher.getAuthTag()]);
    const record: CredentialRecord = { schema: 1, revision, state: "active", keyVersion: master.version, nonce: nonce.toString("base64"), ciphertext: ciphertext.toString("base64") };
    if (!await this.repository.compareAndSet(id, previous, record)) throw new Error("Credential changed concurrently");
    return { revision };
  }

  async revoke(context: Context, provider: CredentialProvider): Promise<void> {
    const { id } = await this.scope(context, "manage", provider);
    for (; ;) {
      const current = parseRecord(await this.repository.read(id));
      const revision = current?.revision ?? 0;
      if (revision >= Number.MAX_SAFE_INTEGER) throw new Error("Credential revision exhausted");
      if (await this.repository.compareAndSet(id, revision, { schema: 1, revision: revision + 1, state: "revoked" })) return;
    }
  }

  async metadata(context: Context, provider: CredentialProvider): Promise<{ state: "missing" | "active" | "revoked"; revision: number }> {
    const { id } = await this.scope(context, "manage", provider);
    const record = parseRecord(await this.repository.read(id));
    return { state: record?.state ?? "missing", revision: record?.revision ?? 0 };
  }

  async retrieveForWorker(context: Context, provider: CredentialProvider, expectedRevision?: number): Promise<string | null> {
    const { account, id } = await this.scope(context, "worker-read", provider);
    const record = parseRecord(await this.repository.read(id));
    if (!record || record.state === "revoked" || (expectedRevision !== undefined && record.revision !== expectedRevision)) return null;
    const master = await this.master.getMaster(record.keyVersion);
    if (!master || master.version !== record.keyVersion) throw new Error("Credential master key unavailable");
    const bytes = decodeBase64(record.ciphertext!);
    const decipher = crypto.createDecipheriv("aes-256-gcm", derive(master.material, identity(account, provider), master.version), decodeBase64(record.nonce!));
    decipher.setAAD(frame(["backlot-provider-aad-v1", account, provider, master.version, String(record.revision)]));
    decipher.setAuthTag(bytes.subarray(-16));
    const plaintext = Buffer.concat([decipher.update(bytes.subarray(0, -16)), decipher.final()]).toString("utf8");
    // Recheck after unsealing so a revocation during key lookup cannot release it.
    const latest = parseRecord(await this.repository.read(id));
    if (!latest || latest.state !== "active" || latest.revision !== record.revision) return null;
    return plaintext;
  }
}
