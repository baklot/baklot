/**
 * Studio configuration, read once at startup. Secrets never pass through here: the environment carries the names of
 * Secret Manager versions, never their values (L72).
 */
import { createPublicKey } from "node:crypto";
import { isIP } from "node:net";
import type { StudioPricing } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { validAuthDatabaseUid } from "./auth-database-uid.ts";
import { AUTH_INGRESS_MAX_REQUESTS } from "./auth-ingress.ts";

export interface StudioConfig {
  /** The origin the browser sees, for example https://studio.example or http://localhost:8080. */
  readonly publicOrigin: string;
  /** The WebAuthn relying-party id: the host of the public origin (L71). */
  readonly relyingPartyId: string;
  /** True for an https origin. The session cookie is __Host- and Secure exactly when this is true (L101). */
  readonly https: boolean;
  /** Normalized addresses allowed to sign in (STUDIO_ACCOUNTS, L69). */
  readonly accounts: readonly string[];
  /** Shared rolling ingress budget; absent until sized and supplied by the deployment. */
  readonly authIngress?: { readonly requests: number; readonly windowMs: number };
  /** The exact addresses of the load balancer in front of this service, App Hosting's address for the public origin.
   * Set only where every request arrives through it. Empty means the last X-Forwarded-For entry is the client,
   * as on a direct Cloud Run request. */
  readonly trustedProxies: readonly string[];
  /** The commit this process serves (STUDIO_SOURCE_REVISION). Every response carries it (L101). */
  readonly sourceRevision: string;
  /**
   * The sha256 digest of the image this process runs (STUDIO_IMAGE_DIGEST), which the deploy pushed. With the commit it names the one
   * deployment a hold attestation was drained for, so two rollouts of a commit do not share one. Every response carries it as
   * x-studio-image. Absent: no attestation is accepted, and the hold stays inert.
   */
  readonly imageDigest?: string;
  /**
   * The id of the App Hosting build, and of the rollout of it, this process was started from (STUDIO_ROLLOUT_ID). The release step writes it
   * into the build's environment from the build id it creates, which is unique to a run and an attempt of the deploy workflow: the image does
   * not name a rollout, because two builds of a commit can run the same image. Every response carries it as x-studio-rollout. Absent: no
   * attestation is accepted, and the hold stays inert.
   */
  readonly rolloutId?: string;
}

/** The revision a local stack reports when no commit is given. It is not a deployed revision. */
export const LOCAL_SOURCE_REVISION = "0".repeat(40);

/** The deployed entry listens on every interface (L101). The local stack listens on 127.0.0.1 only (L74). */
export const DEPLOYED_BIND_HOST = "0.0.0.0";

export interface StudioMailEnvironment {
  /** The sender, for example `Baklot Studio <sign-in@baklot.ai>`. */
  readonly from: string;
  /** The Secret Manager version that holds the Resend key. */
  readonly resendKeySecret: string;
}

export interface StudioProofEnvironment {
  /** The one configured proof account (L75). */
  readonly accountEmail: string;
  /** The SPKI PEM public key that verifies the operator's signed requests (L75). */
  readonly operatorPublicKeyPem: string;
}
export interface StudioWorkEnvironment {
  readonly job: string;
  readonly renderUrl: string;
}


/**
 * The validated settings shared by deployed processes. The studio-work job listens on nothing, and Cloud Run
 * refuses PORT overrides in a job definition. Built only by readDeployedJobConfig.
 */
export interface DeployedJobEnvironment {
  readonly config: StudioConfig;
  readonly gcpProject: string;
  readonly firestoreDatabase: string;
  /** Firestore's system-generated database UID. Private deployment supplies it during the admission rollout. */
  readonly databaseUid?: string;
  /** The Secret Manager version of the 32-byte vault master (L68). */
  readonly vaultMasterSecret: string;
  readonly mail?: StudioMailEnvironment;
  readonly proof?: StudioProofEnvironment;
  readonly work?: StudioWorkEnvironment;
  readonly media?: { readonly bucket: string; readonly inspectionUrl: string; readonly region: string; readonly job: string; readonly delivery: { readonly region: string; readonly job: string } };
  readonly checksBucket?: string;
  readonly editorial?: { readonly region: string; readonly job: string; readonly assemblyUrl: string };
  readonly sweeperEmail?: string;
  readonly pricing: StudioPricing;
  readonly mediaFetchUrl?: string;
  /** The operator's Ed25519 public key (SPKI PEM) a hold attestation must be signed with (STUDIO_HOLD_ATTESTATION_PUBLIC_KEY). Absent: the hold stays inert. */
  readonly holdAttestationPublicKey?: string;
  readonly holdWriterInventory?: { readonly protocol: string; readonly writers: readonly string[] };
  readonly holdAttestationSecretName?: string;
}

/** The deployed service's validated settings, including the address it listens on. */
export interface DeployedEnvironment extends DeployedJobEnvironment {
  readonly bindHost: typeof DEPLOYED_BIND_HOST;
  /** The port Cloud Run sets in PORT for the service. */
  readonly port: number;
}

type Env = Readonly<Record<string, string | undefined>>;

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const GCP_PROJECT = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const FIRESTORE_DATABASE = /^(?:\(default\)|[a-z][a-z0-9-]{2,61}[a-z0-9])$/;
const SECRET_VERSION = /^projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/secrets\/[A-Za-z0-9_-]+\/versions\/[A-Za-z0-9_-]+$/;
const CLOUD_RUN_JOB = /^projects\/(?:[a-z][a-z0-9-]{4,28}[a-z0-9]|[0-9]+)\/locations\/[a-z0-9]+(?:-[a-z0-9]+)*\/jobs\/[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const REVISION = /^[0-9a-f]{40}$/;
const IMAGE_DIGEST = /^sha256:[0-9a-f]{64}$/;
/** The id of an App Hosting build, as apphosting-release.sh accepts one: the release step names the build and its rollout with it. */
const ROLLOUT_ID = /^[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
const MAIL_FROM = /^(?:[^<>\r\n]+ <[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+>|[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+)$/;
const REGION_JOB = /^([a-z0-9]+(?:-[a-z0-9]+)*)\/([a-z](?:[a-z0-9-]{0,61}[a-z0-9])?)$/;

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
}

/** The local reader: the local stack and the tests. Lenient about the deployed-only variables. */
export function readStudioConfig(env: Env): StudioConfig {
  const origin = parseOrigin(required(env, "STUDIO_PUBLIC_ORIGIN"));
  return {
    publicOrigin: origin.origin,
    relyingPartyId: origin.hostname,
    https: origin.protocol === "https:",
    accounts: parseAccounts(env["STUDIO_ACCOUNTS"] ?? ""),
    trustedProxies: parseTrustedProxies(env["STUDIO_TRUSTED_PROXIES"] ?? ""),
    sourceRevision: parseRevision(optional(env, "STUDIO_SOURCE_REVISION") ?? LOCAL_SOURCE_REVISION, "STUDIO_SOURCE_REVISION"),
    ...authIngressOf(env),
    ...imageDigestOf(env),
    ...rolloutIdOf(env),
  };
}

/**
 * The deployed reader (L101). Every error names the variable at fault and carries no value. It runs before any I/O,
 * so a refused start reads no secret and opens no store.
 */
export function readDeployedConfig(env: Env): DeployedEnvironment {
  const port = parsePort(required(env, "PORT"));
  const deployed = readDeployedJobConfig(env);
  if (deployed.databaseUid !== undefined && (deployed.config.authIngress === undefined || deployed.config.authIngress.requests < 2)) {
    throw new Error("STUDIO_AUTH_GLOBAL_LIMIT and STUDIO_AUTH_GLOBAL_WINDOW_MS are required for UID-bound admission; the limit must be at least 2");
  }
  return { ...deployed, bindHost: DEPLOYED_BIND_HOST, port };
}

/**
 * Validate the studio-work job settings without reading PORT. Cloud Run jobs have no listener, even though the
 * shared image sets PORT for the service.
 */
export function readDeployedJobConfig(env: Env): DeployedJobEnvironment {
  const origin = parseOrigin(required(env, "STUDIO_PUBLIC_ORIGIN"));
  if (origin.protocol !== "https:") throw new Error("STUDIO_PUBLIC_ORIGIN must be https when deployed");
  const gcpProject = required(env, "STUDIO_GCP_PROJECT");
  if (!GCP_PROJECT.test(gcpProject)) throw new Error("STUDIO_GCP_PROJECT must be a Google Cloud project id");
  const firestoreDatabase = required(env, "STUDIO_FIRESTORE_DATABASE");
  if (!FIRESTORE_DATABASE.test(firestoreDatabase)) throw new Error("STUDIO_FIRESTORE_DATABASE must be a Firestore database id");
  const databaseUid = env["STUDIO_FIRESTORE_DATABASE_UID"] === undefined ? undefined : env["STUDIO_FIRESTORE_DATABASE_UID"]!.trim();
  if (databaseUid !== undefined && !validAuthDatabaseUid(databaseUid)) throw new Error("STUDIO_FIRESTORE_DATABASE_UID must be a Firestore database UID");
  const vaultMasterSecret = parseSecretVersion(required(env, "STUDIO_VAULT_MASTER_SECRET"), "STUDIO_VAULT_MASTER_SECRET");
  const sourceRevision = parseRevision(required(env, "STUDIO_SOURCE_REVISION"), "STUDIO_SOURCE_REVISION");
  if (env["RESEND_API_KEY"] !== undefined) {
    throw new Error("RESEND_API_KEY must not be set: the sign-in key is read from STUDIO_RESEND_KEY_SECRET");
  }

  const mailPair = pair(env, "STUDIO_MAIL_FROM", "STUDIO_RESEND_KEY_SECRET");
  const proofPair = pair(env, "STUDIO_PROOF_ACCOUNT_EMAIL", "STUDIO_PROOF_OPERATOR_PUBLIC_KEY");
  const workPair = pair(env, "STUDIO_WORK_JOB", "STUDIO_RENDER_URL");
  const mail: StudioMailEnvironment | undefined =
    mailPair === undefined ? undefined : { from: parseMailFrom(mailPair[0]), resendKeySecret: parseSecretVersion(mailPair[1], "STUDIO_RESEND_KEY_SECRET") };
  const proof: StudioProofEnvironment | undefined =
    proofPair === undefined
      ? undefined
      : { accountEmail: parseEmail(proofPair[0], "STUDIO_PROOF_ACCOUNT_EMAIL"), operatorPublicKeyPem: parsePublicKey(proofPair[1]) };
  const work: StudioWorkEnvironment | undefined = workPair === undefined ? undefined : {
    job: parseWorkJob(workPair[0]),
    renderUrl: parseRenderOrigin(workPair[1]),
  };
  const mediaNames = ["STUDIO_MEDIA_BUCKET", "STUDIO_INSPECTION_URL", "STUDIO_MEDIA_JOB", "STUDIO_DELIVERY_JOB"] as const;
  const mediaValues = mediaNames.map((name) => optional(env, name));
  let media: DeployedJobEnvironment["media"];
  if (mediaValues.some((value) => value !== undefined)) {
    for (let i = 0; i < mediaNames.length; i++) if (mediaValues[i] === undefined) throw new Error(`${mediaNames[i]} is required when media is configured`);
    const bucket = mediaValues[0]!;
    if (!/^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/.test(bucket)) throw new Error("STUDIO_MEDIA_BUCKET must be a Cloud Storage bucket name");
    const match = /^([a-z0-9]+(?:-[a-z0-9]+)*)\/([a-z](?:[a-z0-9-]{0,61}[a-z0-9])?)$/.exec(mediaValues[2]!);
    if (!match) throw new Error("STUDIO_MEDIA_JOB must be a region and job name");
    const delivery = REGION_JOB.exec(mediaValues[3]!);
    if (!delivery) throw new Error("STUDIO_DELIVERY_JOB must be a region and job name");
    media = { bucket, inspectionUrl: parseInspectionOrigin(mediaValues[1]!), region: match[1]!, job: match[2]!, delivery: { region: delivery[1]!, job: delivery[2]! } };
  }
  const checksBucket = optional(env, "STUDIO_CHECKS_BUCKET");
  if (checksBucket !== undefined) {
    if (!/^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/.test(checksBucket)) throw new Error("STUDIO_CHECKS_BUCKET must be a Cloud Storage bucket name");
    if (media === undefined) throw new Error("STUDIO_CHECKS_BUCKET requires media configuration");
  }
  // Both or neither (L-EDIT 5.6): the editorial job and the render worker it calls.
  const editorialPair = pair(env, "STUDIO_EDITORIAL_JOB", "STUDIO_ASSEMBLY_URL");
  let editorial: DeployedJobEnvironment["editorial"];
  if (editorialPair !== undefined) {
    const match = REGION_JOB.exec(editorialPair[0]);
    if (!match) throw new Error("STUDIO_EDITORIAL_JOB must be a region and job name");
    editorial = { region: match[1]!, job: match[2]!, assemblyUrl: parseAssemblyOrigin(editorialPair[1]) };
  }

  const sweeperValue = optional(env, "STUDIO_SWEEPER_EMAIL");
  const sweeperEmail = sweeperValue === undefined ? undefined : parseEmail(sweeperValue, "STUDIO_SWEEPER_EMAIL");
  const ageValue = optional(env, "STUDIO_QUOTE_MAX_AGE_MS");
  const quoteMaxAgeMs = ageValue === undefined ? null : Number(ageValue);
  if (ageValue !== undefined && (!/^\d+$/.test(ageValue) || !Number.isSafeInteger(quoteMaxAgeMs) || quoteMaxAgeMs! < 1)) {
    throw new Error("STUDIO_QUOTE_MAX_AGE_MS must be a positive safe integer");
  }
  const tariffValue = optional(env, "STUDIO_TARIFF_PUBLIC_KEY");
  let tariffKey: string | undefined;
  if (tariffValue !== undefined) {
    try {
      tariffKey = parsePublicKey(tariffValue);
      if (createPublicKey(tariffKey).asymmetricKeyType !== "ed25519") throw new Error("not Ed25519");
    } catch {
      throw new Error("STUDIO_TARIFF_PUBLIC_KEY must be an Ed25519 PEM public key (SPKI)");
    }
  }
  const holdKeyValue = optional(env, "STUDIO_HOLD_ATTESTATION_PUBLIC_KEY");
  let holdAttestationPublicKey: string | undefined;
  if (holdKeyValue !== undefined) {
    try {
      holdAttestationPublicKey = parsePublicKey(holdKeyValue);
      if (createPublicKey(holdAttestationPublicKey).asymmetricKeyType !== "ed25519") throw new Error("not Ed25519");
    } catch {
      throw new Error("STUDIO_HOLD_ATTESTATION_PUBLIC_KEY must be an Ed25519 PEM public key (SPKI)");
    }
  }
  const pricing: StudioPricing = {
    trustedTariffKeys: tariffKey === undefined ? {} : { "baklot-operator-1": tariffKey },
    quoteMaxAgeMs,
  };
  const fetchValue = optional(env, "STUDIO_MEDIA_FETCH_URL");
  let mediaFetchUrl: string | undefined;
  if (fetchValue !== undefined) {
    let url: URL;
    try { url = new URL(fetchValue); } catch { throw new Error("STUDIO_MEDIA_FETCH_URL must be an https origin"); }
    if (url.protocol !== "https:" || url.pathname !== "/" || url.search || url.hash || url.username || url.password) {
      throw new Error("STUDIO_MEDIA_FETCH_URL must be an https origin");
    }
    if (media === undefined) throw new Error("STUDIO_MEDIA_FETCH_URL requires media configuration");
    mediaFetchUrl = url.origin;
  }

  return {
    config: {
      publicOrigin: origin.origin,
      relyingPartyId: origin.hostname,
      https: true,
      accounts: parseAccounts(env["STUDIO_ACCOUNTS"] ?? ""),
      trustedProxies: parseTrustedProxies(env["STUDIO_TRUSTED_PROXIES"] ?? ""),
      sourceRevision,
      ...authIngressOf(env),
      ...imageDigestOf(env),
      ...rolloutIdOf(env),
    },
    gcpProject,
    firestoreDatabase,
    ...(databaseUid === undefined ? {} : { databaseUid }),
    vaultMasterSecret,
    ...(mail === undefined ? {} : { mail }),
    ...(proof === undefined ? {} : { proof }),
    ...(work === undefined ? {} : { work }),
    ...(media === undefined ? {} : { media }),
    ...(checksBucket === undefined ? {} : { checksBucket }),
    ...(editorial === undefined ? {} : { editorial }),
    ...(sweeperEmail === undefined ? {} : { sweeperEmail }),
    pricing,
    ...(mediaFetchUrl === undefined ? {} : { mediaFetchUrl }),
    ...(holdAttestationPublicKey === undefined ? {} : { holdAttestationPublicKey }),
    ...(holdWriterInventoryOf(env) === undefined ? {} : { holdWriterInventory: holdWriterInventoryOf(env)! }),
    ...(optional(env, "STUDIO_HOLD_ATTESTATION_SECRET_NAME") === undefined ? {} : { holdAttestationSecretName: optional(env, "STUDIO_HOLD_ATTESTATION_SECRET_NAME")! }),
  };
}

function optional(env: Env, name: string): string | undefined {
  const value = env[name]?.trim();
  return value === undefined || value === "" ? undefined : value;
}

function authIngressOf(env: Env): { readonly authIngress?: { readonly requests: number; readonly windowMs: number } } {
  const requestsRaw = optional(env, "STUDIO_AUTH_GLOBAL_LIMIT");
  const windowRaw = optional(env, "STUDIO_AUTH_GLOBAL_WINDOW_MS");
  if (requestsRaw === undefined && windowRaw === undefined) return {};
  if (requestsRaw === undefined || windowRaw === undefined || !/^[0-9]+$/.test(requestsRaw) || !/^[0-9]+$/.test(windowRaw)) {
    throw new Error("STUDIO_AUTH_GLOBAL_LIMIT and STUDIO_AUTH_GLOBAL_WINDOW_MS must be positive integers together");
  }
  const requests = Number(requestsRaw), windowMs = Number(windowRaw);
  if (!Number.isSafeInteger(requests) || requests < 1 || requests > AUTH_INGRESS_MAX_REQUESTS
    || !Number.isSafeInteger(windowMs) || windowMs < 1) throw new Error("invalid authentication ingress budget");
  return { authIngress: { requests, windowMs } };
}

function holdWriterInventoryOf(env: Env): DeployedJobEnvironment["holdWriterInventory"] {
 const raw = optional(env, "STUDIO_HOLD_WRITER_INVENTORY");
 if (raw === undefined) return undefined;
 let value: unknown;
 try { value = JSON.parse(raw); } catch { throw new Error("STUDIO_HOLD_WRITER_INVENTORY must be JSON"); }
 if (typeof value !== "object" || value === null || Array.isArray(value) || !("protocol" in value) || typeof value.protocol !== "string" || !value.protocol.trim() || !("writers" in value) || !Array.isArray(value.writers) || value.writers.some((item: unknown) => typeof item !== "string" || !item.trim())) throw new Error("STUDIO_HOLD_WRITER_INVENTORY is invalid");
 return { protocol: value.protocol, writers: value.writers };
}

function required(env: Env, name: string): string {
  const value = optional(env, name);
  if (value === undefined) throw new Error(`${name} is required`);
  return value;
}

/** Both or neither (L75, L101). One set without the other names the missing half. */
function pair(env: Env, first: string, second: string): readonly [string, string] | undefined {
  const a = optional(env, first);
  const b = optional(env, second);
  if (a === undefined && b === undefined) return undefined;
  if (a === undefined) throw new Error(`${first} is required when ${second} is set`);
  if (b === undefined) throw new Error(`${second} is required when ${first} is set`);
  return [a, b];
}

function parseOrigin(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("STUDIO_PUBLIC_ORIGIN must be an absolute URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("STUDIO_PUBLIC_ORIGIN must use https, or http on loopback");
  if (url.protocol === "http:" && !isLoopbackHost(url.hostname)) throw new Error("STUDIO_PUBLIC_ORIGIN uses http outside loopback");
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "") {
    throw new Error("STUDIO_PUBLIC_ORIGIN must be an origin, without path, query or credentials");
  }
  return url;
}
function parseWorkJob(value: string): string {
  if (!CLOUD_RUN_JOB.test(value)) throw new Error("STUDIO_WORK_JOB must be a Cloud Run job resource name");
  return value;
}

function parseRenderOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("STUDIO_RENDER_URL must be an https origin");
  }
  if (url.protocol !== "https:" || url.pathname !== "/" || url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "") {
    throw new Error("STUDIO_RENDER_URL must be an https origin");
  }
  return url.origin;
}

function parseInspectionOrigin(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("STUDIO_INSPECTION_URL must be an https origin"); }
  if (url.protocol !== "https:" || url.pathname !== "/" || url.search || url.hash || url.username || url.password) throw new Error("STUDIO_INSPECTION_URL must be an https origin");
  return url.origin;
}

export function parseAssemblyOrigin(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("STUDIO_ASSEMBLY_URL must be an https origin"); }
  if (url.protocol !== "https:" || url.pathname !== "/" || url.search || url.hash || url.username || url.password) throw new Error("STUDIO_ASSEMBLY_URL must be an https origin");
  return url.origin;
}


function parseAccounts(value: string): readonly string[] {
  const accounts = new Set<string>();
  for (const raw of value.split(/[\s,;]+/)) {
    if (raw === "") continue;
    const email = raw.toLowerCase();
    if (!EMAIL.test(email)) throw new Error("STUDIO_ACCOUNTS contains an invalid address");
    accounts.add(email);
  }
  return [...accounts];
}

function parseTrustedProxies(value: string): readonly string[] {
  if (value.trim() === "") return [];
  const invalid = "STUDIO_TRUSTED_PROXIES must list load balancer addresses in CIDR form with a host prefix: IPv4 /32, IPv6 /128";
  return value.split(",").map((entry) => {
    const parts = entry.split("/");
    const address = parts[0]?.trim() ?? "";
    const prefixText = parts[1]?.trim() ?? "";
    const family = isIP(address);
    const prefix = Number(prefixText);
    if (
      parts.length !== 2 ||
      family === 0 ||
      address.includes("%") ||
      !/^\d+$/.test(prefixText) ||
      !Number.isSafeInteger(prefix) ||
      prefix !== (family === 4 ? 32 : 128)
    ) {
      throw new Error(invalid);
    }
    const normalizedAddress = family === 6 ? new URL(`http://[${address}]/`).hostname.slice(1, -1) : address;
    return `${normalizedAddress}/${prefix}`;
  });
}

function parsePort(value: string): number {
  const port = Number(value);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be a port number");
  return port;
}

function parseRevision(value: string, name: string): string {
  if (!REVISION.test(value)) throw new Error(`${name} must be a 40-character lowercase commit hash`);
  return value;
}

/** The image digest the environment names, as a member of the config, or nothing when it names none. */
function imageDigestOf(env: Env): { readonly imageDigest?: string } {
  const value = optional(env, "STUDIO_IMAGE_DIGEST");
  if (value === undefined) return {};
  if (!IMAGE_DIGEST.test(value)) throw new Error("STUDIO_IMAGE_DIGEST must be a sha256 image digest (sha256: and 64 lowercase hex digits)");
  return { imageDigest: value };
}

/** The rollout id the environment names, as a member of the config, or nothing when it names none. */
function rolloutIdOf(env: Env): { readonly rolloutId?: string } {
  const value = optional(env, "STUDIO_ROLLOUT_ID");
  if (value === undefined) return {};
  if (!ROLLOUT_ID.test(value)) throw new Error("STUDIO_ROLLOUT_ID must be an App Hosting build id (lowercase letters, digits and hyphens, from 2 to 63 characters, starting with a letter)");
  return { rolloutId: value };
}

function parseSecretVersion(value: string, name: string): string {
  if (!SECRET_VERSION.test(value)) throw new Error(`${name} must be projects/<project>/secrets/<name>/versions/<version>`);
  return value;
}

function parseEmail(value: string, name: string): string {
  if (!EMAIL.test(value)) throw new Error(`${name} must be an email address`);
  return value;
}

function parseMailFrom(value: string): string {
  if (!MAIL_FROM.test(value)) throw new Error("STUDIO_MAIL_FROM must be an address, or a name and an address in angle brackets");
  return value;
}

function parsePublicKey(value: string): string {
  const pem = value.trim();
  if (!pem.startsWith("-----BEGIN PUBLIC KEY-----")) throw new Error("STUDIO_PROOF_OPERATOR_PUBLIC_KEY must be a PEM public key (SPKI)");
  try {
    createPublicKey(pem);
  } catch {
    throw new Error("STUDIO_PROOF_OPERATOR_PUBLIC_KEY must be a PEM public key (SPKI)");
  }
  return pem;
}
