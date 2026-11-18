/**
 * The operator's signed tariff routes (studio application phase E, decision L43). A person holding the tariff key installs
 * a verified Oxen.ai tariff for each Oxen shot-video model in one studio account, and the attested quote source then prices
 * that model from the installed statement (quote-source.ts). Both routes exist only when the deployment holds the tariff
 * key. The state route reads the account and each model's current revision, so the installer can sign the next revision.
 * The install route writes the signed statements.
 *
 * Every request is signed with that key under TARIFF_SIGNING_LABEL, in the operator-proof header scheme. A nonce is
 * consumed once, before any check a retry could fail. A refusal names one code to the client, and its reason goes only to
 * the log, which never carries a signature, a nonce or the body.
 */
import { createPublicKey, type KeyLike, type KeyObject } from "node:crypto";
import { SERVICE_CAPABILITY } from "../../../packages/cli/src/studio/quote-source.ts";
import { studioRouteFor } from "../../../packages/core/src/provider-endpoints.ts";
import { loadProviderCatalog, type ProviderCatalog } from "../../../packages/pipeline/src/hosted/provider-catalog.ts";
import { StateConflict, type StateDatabase } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { TariffRepository, validateSignedTariff, type SignedTariff, type VerifiedTariffStatement } from "../../../packages/pipeline/src/hosted/tariff-state.ts";
import type { StudioServerDeps } from "./deps.ts";
import { HttpError, type StudioContext, type StudioRoute, type StudioRouteModule } from "./http.ts";
import { digestOf, normalizeEmail, readIdentity } from "./identity.ts";
import { OPERATOR_NONCE_LIFETIME_MS, OPERATOR_SUCCESS_LIMIT, OPERATOR_SUCCESS_WINDOW_MS, verifyOperatorRequest } from "./operator-proof.ts";

export const OPERATOR_TARIFFS_PATH = "/__operator/tariffs";
export const OPERATOR_TARIFF_STATE_PATH = "/__operator/tariffs/state";
/** The first line of every signed tariff request. A version label, so a signature for another route never verifies here. */
export const TARIFF_SIGNING_LABEL = "backlot-studio-tariffs-v1";
/** The configured key id. The one trusted key verifies the request signature and every statement signature. */
export const TARIFF_SIGNER_ID = "baklot-operator-1";

const STATE_BODY_LIMIT = 1024;
const INSTALL_BODY_LIMIT = 64 * 1024;
const MIN_TARIFFS = 1;
const MAX_TARIFFS = 40;
const EMAIL_MAX_LENGTH = 320;
const NONCE_FORMAT = "studio-tariff-nonce-v1";
const RATE_FORMAT = "studio-tariff-rate-v1";
/** A singleton. Firestore document paths need an even number of components, so the singleton carries a second segment. */
const RATE_PATH = "studioTariffRate/current";
/** The fields of a schema 1 statement, exactly. A statement with any other field is refused. */
const STATEMENT_KEYS = ["accountId", "capability", "coverage", "evidenceDigest", "evidenceUrl", "maximumMicros", "model", "provider", "revision", "schema", "signerId", "validFromMs", "validUntilMs"];

/** One configured Oxen shot-video model: the endpoint its tariff is keyed by, and the service capability it prices. */
export interface OperatorTariffTarget {
  readonly model: string;
  readonly endpointId: string;
  readonly capability: string;
}

type TariffRoute = "state" | "install";
type Admission = "admitted" | "reused" | "limited";

interface TariffNonceRecord {
  readonly format: typeof NONCE_FORMAT;
  readonly expiresAt: number;
}

interface TariffRateRecord {
  readonly format: typeof RATE_FORMAT;
  /** Epoch milliseconds of the most recent successes, at most OPERATOR_SUCCESS_LIMIT of them. */
  readonly successes: readonly number[];
}

/** What the routes need from the deployment, prepared once when the routes are built. */
interface TariffEnvironment {
  readonly publicKey: KeyObject;
  readonly trustedKeys: Readonly<Record<string, KeyLike>>;
  readonly targets: readonly OperatorTariffTarget[];
  readonly targetOf: ReadonlyMap<string, OperatorTariffTarget>;
}

/**
 * The Oxen shot-video models a tariff prices, sorted by model. The endpoint and the capability are the ones the quote
 * source reads for this route (provider-endpoints.ts and quote-source.ts), so an installed statement prices the request.
 */
export function oxenTariffTargets(catalog: ProviderCatalog = loadProviderCatalog()): readonly OperatorTariffTarget[] {
  const route = studioRouteFor("oxen", "shot-video");
  const capability = SERVICE_CAPABILITY["shot-video"];
  if (route === null || capability === undefined) throw new Error("the Oxen shot-video route or its capability is not declared");
  return catalog.entries
    .filter((entry) => entry.provider === "oxen" && entry.operationClasses.includes("shot-video"))
    .map((entry) => ({ model: entry.model, endpointId: route.endpointId, capability }))
    .sort((a, b) => (a.model < b.model ? -1 : a.model > b.model ? 1 : 0));
}

/**
 * The tariff routes for this deployment, or none. A deployment with no tariff key answers both paths like an unknown path,
 * with 404. An unusable key throws here, so a deployment with a bad key fails to start.
 */
export function operatorTariffRoutes(deps: StudioServerDeps): StudioRouteModule {
  const key = deps.pricing?.trustedTariffKeys[TARIFF_SIGNER_ID];
  if (key === undefined) return [];
  const targets = oxenTariffTargets();
  const env: TariffEnvironment = {
    publicKey: tariffPublicKeyOf(key),
    trustedKeys: { [TARIFF_SIGNER_ID]: key },
    targets,
    targetOf: new Map(targets.map((target): [string, OperatorTariffTarget] => [target.model, target])),
  };
  const state: StudioRoute = { method: "POST", path: OPERATOR_TARIFF_STATE_PATH, bodyLimit: STATE_BODY_LIMIT, handle: (ctx) => answerState(ctx, env) };
  const install: StudioRoute = { method: "POST", path: OPERATOR_TARIFFS_PATH, bodyLimit: INSTALL_BODY_LIMIT, handle: (ctx) => answerInstall(ctx, env) };
  return [state, install];
}

/** The state route: the resolved account and the current revision of each target. Reads only, apart from the rate window. */
async function answerState(ctx: StudioContext, env: TariffEnvironment): Promise<void> {
  const now = ctx.deps.clock.now();
  await admit(ctx, "state", authenticate(ctx, "state", OPERATOR_TARIFF_STATE_PATH, env, now), now);
  let email: string | null = null;
  try {
    const address = emailOf(bodyOf(ctx, ["accountEmail"]).accountEmail);
    email = address;
    const accountId = await ctx.deps.db.transaction((tx) => readIdentity(tx, address));
    if (accountId === null) throw new HttpError(404, "not_found");
    const repo = new TariffRepository(ctx.deps.db, accountId, env.trustedKeys, () => now);
    const models: { model: string; revision: number }[] = [];
    for (const target of env.targets) {
      models.push({ model: target.model, revision: await repo.currentRevision(target.endpointId, target.model) });
    }
    await recordSuccess(ctx.deps.db, now);
    logOutcome("state", "answered", now, email, null);
    ctx.json(200, { accountId, models }, { "cache-control": "no-store" });
  } catch (error) {
    if (error instanceof HttpError) logOutcome("state", error.code, now, email, null);
    throw error;
  }
}

/**
 * The install route checks the entire request before writing. The success limit, every tariff version and the success
 * record are committed together, so a stale revision or a full rate window leaves all tariffs untouched.
 */
async function answerInstall(ctx: StudioContext, env: TariffEnvironment): Promise<void> {
  const now = ctx.deps.clock.now();
  await admit(ctx, "install", authenticate(ctx, "install", OPERATOR_TARIFFS_PATH, env, now), now);
  let email: string | null = null;
  try {
    const body = bodyOf(ctx, ["accountEmail", "tariffs"]);
    const address = emailOf(body.accountEmail);
    email = address;
    const tariffs = tariffsOf(body.tariffs);
    const accountId = await ctx.deps.db.transaction((tx) => readIdentity(tx, address));
    if (accountId === null) throw new HttpError(404, "not_found");
    const repo = new TariffRepository(ctx.deps.db, accountId, env.trustedKeys, () => now);
    await checkTariffs(repo, tariffs, env, accountId, now);
    const entries = tariffs.map((tariff) => ({ tariff, expectedRevision: tariff.statement.revision - 1 }));
    try {
      await ctx.deps.db.transaction(async (tx) => {
        const successes = windowOf(await tx.get<TariffRateRecord>(RATE_PATH), now);
        if (successes.length >= OPERATOR_SUCCESS_LIMIT) throw new HttpError(429, "rate_limited");
        await repo.installBatchInTransaction(tx, entries);
        tx.set<TariffRateRecord>(RATE_PATH, { format: RATE_FORMAT, successes: [...successes, now] });
      });
    } catch (error) {
      if (error instanceof StateConflict) throw new HttpError(409, "revision_conflict");
      throw error;
    }
    logOutcome("install", "installed", now, email, tariffs.length);
    ctx.json(200, { installed: tariffs.length }, { "cache-control": "no-store" });
  } catch (error) {
    if (error instanceof HttpError) logOutcome("install", error.code, now, email, null);
    throw error;
  }
}

/** Every statement names a target, this account, the target's endpoint and capability, and this signer, and verifies now. */
async function checkTariffs(repo: TariffRepository, tariffs: readonly SignedTariff[], env: TariffEnvironment, accountId: string, now: number): Promise<void> {
  const models = new Set<string>();
  for (const tariff of tariffs) {
    const target = matchTarget(tariff, env, accountId);
    validated(tariff, env, now);
    if (models.has(target.model)) throw new HttpError(400, "invalid_payload");
    models.add(target.model);
  }
  for (const tariff of tariffs) {
    const current = await repo.currentRevision(tariff.statement.provider, tariff.statement.model);
    if (tariff.statement.revision !== current + 1) throw new HttpError(409, "revision_conflict");
  }
}

function matchTarget(tariff: SignedTariff, env: TariffEnvironment, accountId: string): OperatorTariffTarget {
  const s = tariff.statement;
  const target = env.targetOf.get(s.model);
  if (
    target === undefined ||
    s.schema !== 1 ||
    s.provider !== target.endpointId ||
    s.accountId !== accountId ||
    s.capability !== target.capability ||
    s.signerId !== TARIFF_SIGNER_ID
  ) {
    throw new HttpError(400, "invalid_payload");
  }
  return target;
}

function validated(tariff: SignedTariff, env: TariffEnvironment, now: number): void {
  try {
    validateSignedTariff(tariff, env.trustedKeys, now);
  } catch (error) {
    if (error instanceof StateConflict) throw new HttpError(400, "invalid_payload");
    throw error;
  }
}

/** The request's nonce, once its signature and timestamp verify. Every failure answers 401 unauthenticated; the reason is logged only. */
function authenticate(ctx: StudioContext, route: TariffRoute, path: string, env: TariffEnvironment, now: number): string {
  try {
    return verifyOperatorRequest(ctx, { publicKey: env.publicKey, path, label: TARIFF_SIGNING_LABEL, now }).nonce;
  } catch (error) {
    if (error instanceof HttpError && error.status === 401) {
      logOutcome(route, error.code, now, null, null);
      throw new HttpError(401, "unauthenticated");
    }
    throw error;
  }
}

/** Consumes the nonce in its own transaction, before any body check. A reused nonce is 401; a full rate window is 429. */
async function admit(ctx: StudioContext, route: TariffRoute, nonce: string, now: number): Promise<void> {
  const path = `studioTariffNonces/${nonce}`;
  const admission = await ctx.deps.db.transaction(async (tx): Promise<Admission> => {
    // Reads first, then the one write: the store refuses a read after a write in one transaction.
    if ((await tx.get<TariffNonceRecord>(path)) !== null) return "reused";
    if (windowOf(await tx.get<TariffRateRecord>(RATE_PATH), now).length >= OPERATOR_SUCCESS_LIMIT) return "limited";
    tx.create<TariffNonceRecord>(path, { format: NONCE_FORMAT, expiresAt: now + OPERATOR_NONCE_LIFETIME_MS });
    return "admitted";
  });
  if (admission === "reused") {
    logOutcome(route, "reused_nonce", now, null, null);
    throw new HttpError(401, "unauthenticated");
  }
  if (admission === "limited") {
    logOutcome(route, "rate_limited", now, null, null);
    throw new HttpError(429, "rate_limited");
  }
}

/** Record a successful state read only if the rolling window still has room. */
async function recordSuccess(db: StateDatabase, now: number): Promise<void> {
  await db.transaction(async (tx) => {
    const successes = windowOf(await tx.get<TariffRateRecord>(RATE_PATH), now);
    if (successes.length >= OPERATOR_SUCCESS_LIMIT) throw new HttpError(429, "rate_limited");
    tx.set<TariffRateRecord>(RATE_PATH, { format: RATE_FORMAT, successes: [...successes, now] });
  });
}

/** The successes still inside the rolling window at `now`. Admission and recording must agree on it, so both call this. */
function windowOf(rate: TariffRateRecord | null, now: number): readonly number[] {
  return (rate?.successes ?? []).filter((at) => now - at < OPERATOR_SUCCESS_WINDOW_MS);
}

/** The body is a JSON object with exactly these keys. Anything else is 400 invalid_payload. */
function bodyOf(ctx: StudioContext, keys: readonly string[]): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(ctx.body.toString("utf8"));
  } catch {
    throw new HttpError(400, "invalid_payload");
  }
  if (!exactKeys(value, keys)) throw new HttpError(400, "invalid_payload");
  return value;
}

/** The tariffs: one to forty signed statements, each with exactly its fields, its signature and the types the route reads. */
function tariffsOf(value: unknown): readonly SignedTariff[] {
  if (!Array.isArray(value) || value.length < MIN_TARIFFS || value.length > MAX_TARIFFS || !value.every(isSignedTariff)) {
    throw new HttpError(400, "invalid_payload");
  }
  return value;
}

/** A signed statement: exactly its statement and its signature, and the signature is a string. */
function isSignedTariff(value: unknown): value is SignedTariff {
  return exactKeys(value, ["signature", "statement"]) && typeof value.signature === "string" && isStatement(value.statement);
}

/** A schema 1 statement: exactly its fields, each of the type the validator and the route rely on. */
function isStatement(value: unknown): value is VerifiedTariffStatement {
  if (!exactKeys(value, STATEMENT_KEYS)) return false;
  return (
    value.schema === 1 &&
    typeof value.accountId === "string" &&
    typeof value.provider === "string" &&
    typeof value.model === "string" &&
    typeof value.revision === "number" &&
    typeof value.capability === "string" &&
    typeof value.maximumMicros === "number" &&
    value.coverage === "all-provider-accepted-requests" &&
    typeof value.validFromMs === "number" &&
    typeof value.validUntilMs === "number" &&
    typeof value.evidenceUrl === "string" &&
    typeof value.evidenceDigest === "string" &&
    typeof value.signerId === "string"
  );
}

function emailOf(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > EMAIL_MAX_LENGTH) throw new HttpError(400, "invalid_payload");
  return normalizeEmail(value);
}

function exactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

/** The tariff key as an Ed25519 public key. Any other key throws, so a deployment with a bad key fails to start. */
function tariffPublicKeyOf(key: KeyLike): KeyObject {
  let parsed: KeyObject;
  try {
    parsed = createPublicKey(key);
  } catch {
    throw new Error("the studio tariff key must be an Ed25519 PEM public key (SPKI)");
  }
  if (parsed.asymmetricKeyType !== "ed25519") throw new Error("the studio tariff key must be an Ed25519 public key");
  return parsed;
}

/**
 * One structured line per request: the route, the outcome, a digest prefix of the address when one was read, the count
 * installed and the time. It never carries a signature, a nonce or the body.
 */
function logOutcome(route: TariffRoute, outcome: string, now: number, email: string | null, installed: number | null): void {
  console.log(
    JSON.stringify({
      event: "studio.operator_tariffs",
      route,
      outcome,
      emailPrefix: email === null ? null : digestOf(email).slice(0, 16),
      installed,
      at: new Date(now).toISOString(),
    }),
  );
}
