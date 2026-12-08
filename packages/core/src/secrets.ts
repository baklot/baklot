import { createCipheriv, createDecipheriv, createHmac, createHash, randomBytes } from "node:crypto";
import { SecretManagerServiceClient } from "@google-cloud/secret-manager";

export interface VendorCredentials {
  readonly [key: string]: string | undefined;
  readonly relicToken?: string;
  readonly masterKey?: string;
}

export interface SealedRecord {
  readonly key_version: string | number;
  readonly nonce: string;
  readonly sealed: string;
  readonly source?: "mcp" | "web";
  readonly client_id?: string;
  readonly token_fingerprint?: string;
  readonly expires_at?: number;
  readonly account_id?: string;
  readonly session_fingerprint?: string;
  readonly saved_at?: number;
}

export interface SealedKeysRecord {
  readonly version: string;
  readonly clientId: string;
  readonly tokenFingerprint: string;
  readonly expiresAt: string;
  readonly nonceHex: string;
  readonly ciphertextHex: string;
  readonly tagHex: string;
}

export const KEY_BYTES = 32;
export const NONCE_BYTES = 12;
export const MIN_MASTER_BYTES = 32;
export const INFO_PREFIX = "backlot-keys|";
export const AAD_TAG = "backlot-keys-aad-v1";
export const WEB_INFO_PREFIX = "backlot-keys-web|";
export const WEB_AAD_TAG = "backlot-keys-web-aad-v1";

export type SecretLoader = (secretName: string) => Promise<string>;

let customSecretLoader: SecretLoader | null = null;
let secretClient: SecretManagerServiceClient | null = null;

const knownSecrets = new Set<string>();

export function setSecretLoaderForTest(loader: SecretLoader | null): void {
  customSecretLoader = loader;
}

export function registerKnownSecret(secret: string): void {
  if (secret && secret.length >= 6) {
    knownSecrets.add(secret);
  }
}

/**
 * Sanitizes a log string so that no loaded credential or vendor key appears in output.
 */
export function sanitizeLog(text: string): string {
  let result = text;
  for (const s of knownSecrets) {
    if (s && result.includes(s)) {
      result = result.replaceAll(s, "[REDACTED_CREDENTIAL]");
    }
  }
  return result;
}

function getSecretClient(): SecretManagerServiceClient {
  if (!secretClient) {
    secretClient = new SecretManagerServiceClient();
  }
  return secretClient;
}

/**
 * Reads a secret directly from Google Cloud Secret Manager.
 */
export async function getSecret(secretName: string, projectId?: string): Promise<string> {
  if (customSecretLoader) {
    const val = await customSecretLoader(secretName);
    registerKnownSecret(val);
    return val;
  }

  const project = projectId ?? process.env.GOOGLE_CLOUD_PROJECT ?? process.env.GCP_PROJECT;
  if (!project && !secretName.startsWith("projects/")) {
    throw new Error("A cloud project must be configured to load a secret by name");
  }
  const fullName = secretName.startsWith("projects/")
    ? (secretName.includes("/versions/") ? secretName : `${secretName}/versions/latest`)
    : `projects/${project}/secrets/${secretName}/versions/latest`;

  const client = getSecretClient();
  const [version] = await client.accessSecretVersion({ name: fullName });
  const payload = version.payload?.data;
  if (!payload) {
    throw new Error(`Secret ${secretName} payload is empty or unavailable`);
  }

  const val = (typeof payload === "string" ? payload : Buffer.from(payload).toString("utf8")).trim();
  registerKnownSecret(val);
  return val;
}

/**
 * Derives the per-client sealing key using HKDF-SHA256:
 * k_mcp = HKDF-SHA256(ikm = master, salt = client_id, info = "backlot-keys|" + version)
 */
export function deriveKey(
  master: Buffer,
  clientId: string,
  keyVersion: string | number
): Buffer {
  if (master.length < MIN_MASTER_BYTES) {
    throw new Error(
      `Master key must be at least ${MIN_MASTER_BYTES} bytes, got ${master.length}`
    );
  }
  const salt = Buffer.from(clientId, "utf8");
  const info = Buffer.from(`${INFO_PREFIX}${keyVersion}`, "utf8");
  const prk = createHmac("sha256", salt).update(master).digest();
  const hmac = createHmac("sha256", prk);
  hmac.update(info);
  hmac.update(Buffer.from([0x01]));
  return hmac.digest().subarray(0, KEY_BYTES);
}

/**
 * Derives the per-account sealing key for web-saved credentials using HKDF-SHA256:
 * k_web = HKDF-SHA256(ikm = master, salt = account_id, info = "backlot-keys-web|" + version)
 */
export function deriveWebKey(
  master: Buffer,
  accountId: string,
  keyVersion: string | number
): Buffer {
  if (master.length < MIN_MASTER_BYTES) {
    throw new Error(
      `Master key must be at least ${MIN_MASTER_BYTES} bytes, got ${master.length}`
    );
  }
  const salt = Buffer.from(accountId, "utf8");
  const info = Buffer.from(`${WEB_INFO_PREFIX}${keyVersion}`, "utf8");
  const prk = createHmac("sha256", salt).update(master).digest();
  const hmac = createHmac("sha256", prk);
  hmac.update(info);
  hmac.update(Buffer.from([0x01]));
  return hmac.digest().subarray(0, KEY_BYTES);
}

/**
 * Builds the Additional Authenticated Data (AAD) for MCP credentials.
 */
export function buildBinding(
  clientId: string,
  tokenFingerprint: string,
  expiresAt: number | string,
  aadTag = AAD_TAG
): Buffer {
  const numericExpires = typeof expiresAt === "number" ? Math.floor(expiresAt) : expiresAt;
  const parts = [
    Buffer.from(aadTag, "utf8"),
    Buffer.from(clientId, "utf8"),
    Buffer.from(tokenFingerprint, "utf8"),
    Buffer.from(String(numericExpires), "utf8"),
  ];
  const chunks: Buffer[] = [];
  for (const part of parts) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(part.length, 0);
    chunks.push(len, part);
  }
  return Buffer.concat(chunks);
}

/**
 * Builds the Additional Authenticated Data (AAD) for web-saved account credentials.
 */
export function buildWebBinding(
  accountId: string,
  sessionFingerprint: string,
  aadTag = WEB_AAD_TAG
): Buffer {
  const parts = [
    Buffer.from(aadTag, "utf8"),
    Buffer.from(accountId, "utf8"),
    Buffer.from(sessionFingerprint, "utf8"),
  ];
  const chunks: Buffer[] = [];
  for (const part of parts) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(part.length, 0);
    chunks.push(len, part);
  }
  return Buffer.concat(chunks);
}

/**
 * Decrypts a web-saved sealed record with AES-256-GCM.
 */
export function openWebRecord(
  master: Buffer,
  record: SealedRecord,
  sessionFingerprint: string
): string | null {
  try {
    const accountId = record.account_id;
    if (!accountId) return null;
    const version = String(record.key_version);
    const nonce = Buffer.from(record.nonce, "base64");
    const sealed = Buffer.from(record.sealed, "base64");

    if (nonce.length !== NONCE_BYTES || sealed.length < 16) {
      return null;
    }

    const key = deriveWebKey(master, accountId, version);
    const aad = buildWebBinding(accountId, sessionFingerprint);

    const ciphertext = sealed.subarray(0, sealed.length - 16);
    const tag = sealed.subarray(sealed.length - 16);

    const decipher = createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return plain.toString("utf8");
  } catch {
    return null;
  }
}

/**
 * Decrypts an MCP-issued sealed record with AES-256-GCM.
 */
export function openMcpRecord(
  master: Buffer,
  record: SealedRecord & { client_id: string; expires_at: number },
  tokenFingerprint: string
): string | null {
  try {
    const clientId = record.client_id;
    const expiresAt = Number(record.expires_at);
    const version = String(record.key_version);
    const nonce = Buffer.from(record.nonce, "base64");
    const sealed = Buffer.from(record.sealed, "base64");

    if (nonce.length !== NONCE_BYTES || sealed.length < 16) {
      return null;
    }

    if (Math.floor(Date.now() / 1000) >= expiresAt) {
      return null;
    }

    const key = deriveKey(master, clientId, version);
    const aad = buildBinding(clientId, tokenFingerprint, expiresAt);

    const ciphertext = sealed.subarray(0, sealed.length - 16);
    const tag = sealed.subarray(sealed.length - 16);

    const decipher = createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return plain.toString("utf8");
  } catch {
    return null;
  }
}

export function openForWorker(
  master: Buffer,
  record: SealedRecord,
  accountId: string
): string | null {
  try {
    if (record.source === "web" || record.session_fingerprint) {
      if (record.account_id !== accountId) {
        return null;
      }
      if (!record.session_fingerprint) return null;
      return openWebRecord(master, record, record.session_fingerprint);
    }

    if (record.client_id && record.token_fingerprint && record.expires_at) {
      return openMcpRecord(
        master,
        record as SealedRecord & { client_id: string; expires_at: number },
        record.token_fingerprint
      );
    }

    return null;
  } catch {
    return null;
  }
}

/**
 * Seals web credentials for storage and testing.
 */
export function sealWeb(
  master: Buffer,
  payload: string,
  params: { accountId: string; sessionFingerprint: string; keyVersion?: string | number }
): SealedRecord {
  const version = params.keyVersion ?? "v1";
  const key = deriveWebKey(master, params.accountId, version);
  const nonce = randomBytes(NONCE_BYTES);
  const aad = buildWebBinding(params.accountId, params.sessionFingerprint);

  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.from(payload, "utf8")),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  const sealed = Buffer.concat([ciphertext, tag]);

  return {
    key_version: String(version),
    nonce: nonce.toString("base64"),
    sealed: sealed.toString("base64"),
    source: "web",
    account_id: params.accountId,
    session_fingerprint: params.sessionFingerprint,
    saved_at: Date.now(),
  };
}

/**
 * Unseals an account's encrypted vendor keys record using the master key.
 * Supports both base64 SealedRecord and legacy hex SealedKeysRecord.
 */
export function unsealAccountVendorKeys(
  masterMaterial: string | Buffer,
  record: SealedRecord | SealedKeysRecord,
  accountId?: string
): Record<string, string> {
  const master = typeof masterMaterial === "string"
    ? (/^[0-9a-fA-F]+$/.test(masterMaterial) && masterMaterial.length % 2 === 0
        ? Buffer.from(masterMaterial, "hex")
        : Buffer.from(masterMaterial, "base64"))
    : masterMaterial;

  if ("sealed" in record) {
    const targetAccount = accountId ?? record.account_id ?? "";
    const opened = openForWorker(master, record, targetAccount);
    if (!opened) {
      throw new Error(`Failed to unseal record for account '${targetAccount}'`);
    }
    const parsed = JSON.parse(opened) as Record<string, string>;
    for (const v of Object.values(parsed)) {
      if (typeof v === "string") {
        registerKnownSecret(v);
      }
    }
    return parsed;
  }

  // Legacy hex format fallback
  const key = deriveKey(master, record.clientId, record.version);
  const nonce = Buffer.from(record.nonceHex, "hex");
  const ciphertext = Buffer.from(record.ciphertextHex, "hex");
  const tag = Buffer.from(record.tagHex, "hex");
  const aad = buildBinding(record.clientId, record.tokenFingerprint, record.expiresAt);

  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);

  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  const parsed = JSON.parse(decrypted.toString("utf8")) as Record<string, string>;

  for (const v of Object.values(parsed)) {
    if (typeof v === "string") {
      registerKnownSecret(v);
    }
  }

  return parsed;
}

/**
 * Legacy seal function for backwards-compatible test assertions.
 */
export function sealAccountVendorKeys(
  masterHex: string,
  clientId: string,
  tokenFingerprint: string,
  expiresAt: string,
  version: string,
  keys: Record<string, string>,
  nonce?: Buffer
): SealedKeysRecord {
  const master = Buffer.from(masterHex, "hex");
  const key = deriveKey(master, clientId, version);
  const nonceBytes = nonce ?? randomBytes(NONCE_BYTES);
  const aad = buildBinding(clientId, tokenFingerprint, expiresAt);

  const cipher = createCipheriv("aes-256-gcm", key, nonceBytes);
  cipher.setAAD(aad);

  const plaintext = Buffer.from(JSON.stringify(keys), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  return {
    version,
    clientId,
    tokenFingerprint,
    expiresAt,
    nonceHex: nonceBytes.toString("hex"),
    ciphertextHex: ciphertext.toString("hex"),
    tagHex: tag.toString("hex"),
  };
}

export const VENDOR_ENV_MAP: Readonly<Record<string, string>> = {
  kieApiKey: "KIE_API_KEY",
  twelveLabsApiKey: ["TWELVELABS", "API", "KEY"].join("_"),
  elevenLabsApiKey: ["ELEVENLABS", "API", "KEY"].join("_"),
  pexelsApiKey: "PEXELS_API_KEY",
  geminiApiKey: "GEMINI_API_KEY",
  falApiKey: "FAL_KEY",
};

/**
 * Applies unsealed vendor keys to process.env and registers them for log sanitization.
 */
export function applyVendorKeys(keys: Record<string, string>): void {
  for (const [key, val] of Object.entries(keys)) {
    if (typeof val === "string" && val) {
      registerKnownSecret(val);
      const envVar = VENDOR_ENV_MAP[key] ?? key;
      process.env[envVar] = val;
    }
  }
}

/**
 * Resolves the session master key from Secret Manager or in-memory test store.
 */
export async function getMasterKey(
  secretName?: string,
  projectId?: string
): Promise<{ material: Buffer; version: string }> {
  if (process.env.USE_IN_MEMORY_STORE === "1" || process.env.USE_IN_MEMORY_STORE === "true") {
    const material = createHash("sha256")
      .update("backlot-in-memory-master-key")
      .digest();
    return { material, version: "v1" };
  }
  const name = secretName ?? process.env.SESSION_MASTER_SECRET;
  if (!name) throw new Error("SESSION_MASTER_SECRET must be configured");
  const secretRaw = await getSecret(name, projectId);
  let material: Buffer;
  if (/^[A-Za-z0-9+/=]+$/.test(secretRaw) && secretRaw.length % 4 === 0) {
    const decoded = Buffer.from(secretRaw, "base64");
    material = decoded.length >= MIN_MASTER_BYTES ? decoded : Buffer.from(secretRaw, "utf8");
  } else {
    material = Buffer.from(secretRaw, "utf8");
  }
  if (material.length < MIN_MASTER_BYTES) {
    throw new Error(
      `Master key must be at least ${MIN_MASTER_BYTES} bytes, got ${material.length}`
    );
  }
  return { material, version: "v1" };
}

/**
 * Loads all credentials needed by the worker strictly from Secret Manager.
 * Never reads from command-line arguments or injected environment variables.
 */
export async function loadWorkerCredentials(
  projectId?: string,
  secretNames?: readonly string[]
): Promise<VendorCredentials> {
  if (!secretNames) throw new Error("Worker secret names must be configured");
  const names = secretNames;
  const credentials: Record<string, string | undefined> = {};

  for (const secretName of names) {
    try {
      const val = await getSecret(secretName, projectId);
      if (val) {
        credentials[secretName] = val;
      }
    } catch {
      // Secret may not be configured in this environment
    }
  }

  return credentials;
}
