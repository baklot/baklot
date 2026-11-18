import { describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import type { ArtifactStore, StoredArtifact } from "../../../packages/core/src/ports.ts";
import { createStudioQuoteSource } from "../../../packages/cli/src/studio/quote-source.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { loadProviderCatalog } from "../../../packages/pipeline/src/hosted/provider-catalog.ts";
import { hostedAccountKey, type StateDatabase, type StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import type { StudioGenerationRequest } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { TariffRepository, tariffDigest, tariffSigningBytes, type SignedTariff, type VerifiedTariffStatement } from "../../../packages/pipeline/src/hosted/tariff-state.ts";
import { resolveAccount } from "../server/identity.ts";
import { OPERATOR_TIMESTAMP_WINDOW_MS, operatorSigningMessage } from "../server/operator-proof.ts";
import {
  OPERATOR_TARIFFS_PATH,
  OPERATOR_TARIFF_STATE_PATH,
  TARIFF_SIGNER_ID,
  TARIFF_SIGNING_LABEL,
  operatorTariffRoutes,
  oxenTariffTargets,
  type OperatorTariffTarget,
} from "../server/operator-tariffs.ts";
import { withServer } from "./agent-support.ts";
import { loopbackRequest, testDeps, type LoopbackResponse } from "./support.ts";

const NOW = Date.UTC(2026, 10, 17, 12, 0, 0);
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const EMAIL = "owner@example.test";
const SOURCE = { url: "https://hub.oxen.ai/api/ai/models", digest: `sha256:${"b".repeat(64)}` };
const BYTEDANCE_FAST = "bytedance-seedance-2-0-fast-image-to-video";
const operator = generateKeyPairSync("ed25519");
const PUBLIC_PEM = operator.publicKey.export({ type: "spki", format: "pem" }).toString();
const TARGETS = oxenTariffTargets(loadProviderCatalog());

/** A deployment over a fresh store. With `key` false it has no tariff key, so its routes are absent. */
function harness(key = true, now: () => number = () => NOW) {
  const db = new MemoryStateDatabase();
  const deps = testDeps({
    db,
    clock: { now },
    pricing: { trustedTariffKeys: key ? { [TARIFF_SIGNER_ID]: PUBLIC_PEM } : {}, quoteMaxAgeMs: null },
  });
  return { db, deps };
}

/** A request as the operator signs it: the label, method, path, timestamp, nonce and body digest, under the tariff key. */
interface Signed {
  readonly headers: Record<string, string>;
  readonly body: string;
}

function signed(path: string, body: string, options: { readonly timestamp?: number; readonly nonce?: string; readonly key?: KeyObject } = {}): Signed {
  const timestamp = String(options.timestamp ?? NOW);
  const nonce = options.nonce ?? randomBytes(32).toString("base64url");
  const message = operatorSigningMessage({ method: "POST", path, timestamp, nonce, body: Buffer.from(body, "utf8") }, TARIFF_SIGNING_LABEL);
  const signature = sign(null, Buffer.from(message, "utf8"), options.key ?? operator.privateKey).toString("base64url");
  return {
    headers: { "content-type": "application/json", "x-operator-timestamp": timestamp, "x-operator-nonce": nonce, "x-operator-signature": signature },
    body,
  };
}

function post(port: number, path: string, request: Signed): Promise<LoopbackResponse> {
  return loopbackRequest(port, { method: "POST", path, headers: request.headers, body: Buffer.from(request.body, "utf8") });
}

/** A schema 1 statement for one target. Overrides replace single fields, so a test can build each refused statement. */
function statementFor(accountId: string, target: OperatorTariffTarget, revision: number, overrides: Readonly<Record<string, unknown>> = {}): VerifiedTariffStatement {
  const fields = {
    schema: 1,
    accountId,
    provider: target.endpointId,
    model: target.model,
    revision,
    capability: target.capability,
    maximumMicros: 2_595_000,
    coverage: "all-provider-accepted-requests",
    validFromMs: NOW - OPERATOR_TIMESTAMP_WINDOW_MS,
    validUntilMs: NOW + 30 * DAY,
    evidenceUrl: SOURCE.url,
    evidenceDigest: SOURCE.digest,
    signerId: TARIFF_SIGNER_ID,
    ...overrides,
  };
  // Typed by construction as a schema 1 statement. An override may break a field on purpose, and the route refuses it.
  const statement = fields as VerifiedTariffStatement;
  return statement;
}

function tariffOf(statement: VerifiedTariffStatement, key: KeyObject = operator.privateKey): SignedTariff {
  return { statement, signature: sign(null, tariffSigningBytes(statement), key).toString("base64") };
}

function installBody(tariffs: readonly SignedTariff[], email = EMAIL): string {
  return JSON.stringify({ accountEmail: email, tariffs });
}

function stateBody(email = EMAIL): string {
  return JSON.stringify({ accountEmail: email });
}

/** The quote source's artifact store. An attested route stores nothing, so the store only has to exist. */
class MemoryArtifacts implements ArtifactStore {
  async put(source: Uint8Array | string, mediaType: string): Promise<StoredArtifact> {
    const bytes = typeof source === "string" ? new TextEncoder().encode(source) : source;
    const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    // StoredArtifact carries more fields than the quote source reads here. Only digest, bytes and mediaType are set.
    const stored = { digest, bytes: bytes.byteLength, mediaType } as StoredArtifact;
    return stored;
  }
  async get(): Promise<StoredArtifact | null> {
    return null;
  }
  async verify(): Promise<boolean> {
    return false;
  }
}

describe("operator tariff routes", () => {
  test("with no tariff key the routes are absent, and both paths answer 404 like an unknown path", async () => {
    const { deps } = harness(false);
    expect(operatorTariffRoutes(deps)).toEqual([]);
    await withServer(deps, [operatorTariffRoutes(deps)], async (port) => {
      for (const path of [OPERATOR_TARIFF_STATE_PATH, OPERATOR_TARIFFS_PATH]) {
        const reply = await post(port, path, signed(path, stateBody()));
        expect({ status: reply.status, body: JSON.parse(reply.body) }).toEqual({ status: 404, body: { error: "not_found" } });
      }
    });
  });

  test("an unsigned, wrongly signed, stale or malformed-nonce request answers 401, and a reused nonce is refused once used", async () => {
    const { deps, db } = harness();
    await resolveAccount(db, EMAIL, NOW);
    const otherKey = generateKeyPairSync("ed25519").privateKey;
    const path = OPERATOR_TARIFF_STATE_PATH;
    const body = stateBody();
    const refusals: Signed[] = [
      { headers: { "content-type": "application/json" }, body },
      signed(path, body, { key: otherKey }),
      signed(path, body, { timestamp: NOW - OPERATOR_TIMESTAMP_WINDOW_MS - 1 }),
      signed(path, body, { nonce: "too-short" }),
    ];
    await withServer(deps, [operatorTariffRoutes(deps)], async (port) => {
      for (const request of refusals) {
        const reply = await post(port, path, request);
        expect({ status: reply.status, body: JSON.parse(reply.body) }).toEqual({ status: 401, body: { error: "unauthenticated" } });
      }
      const accepted = signed(path, body);
      expect((await post(port, path, accepted)).status).toBe(200);
      const replay = await post(port, path, accepted);
      expect({ status: replay.status, body: JSON.parse(replay.body) }).toEqual({ status: 401, body: { error: "unauthenticated" } });
    });
  });

  test("a nonce is spent by the first request even when that request is refused for its body", async () => {
    const { deps, db } = harness();
    await resolveAccount(db, EMAIL, NOW);
    await withServer(deps, [operatorTariffRoutes(deps)], async (port) => {
      const request = signed(OPERATOR_TARIFFS_PATH, installBody([]));
      const first = await post(port, OPERATOR_TARIFFS_PATH, request);
      expect({ status: first.status, body: JSON.parse(first.body) }).toEqual({ status: 400, body: { error: "invalid_payload" } });
      const replay = await post(port, OPERATOR_TARIFFS_PATH, request);
      expect({ status: replay.status, body: JSON.parse(replay.body) }).toEqual({ status: 401, body: { error: "unauthenticated" } });
    });
  });

  test("a body over its route's limit answers 413 before any check", async () => {
    const { deps } = harness();
    await withServer(deps, [operatorTariffRoutes(deps)], async (port) => {
      const headers = { "content-type": "application/json" };
      const install = await loopbackRequest(port, { method: "POST", path: OPERATOR_TARIFFS_PATH, headers, body: Buffer.alloc(65_537, 0x20) });
      expect({ status: install.status, body: JSON.parse(install.body) }).toEqual({ status: 413, body: { error: "payload_too_large" } });
      const state = await loopbackRequest(port, { method: "POST", path: OPERATOR_TARIFF_STATE_PATH, headers, body: Buffer.alloc(1_025, 0x20) });
      expect(state.status).toBe(413);
    });
  });

  test("the eleventh success inside an hour answers 429, and a success an hour old no longer counts", async () => {
    let at = NOW;
    const { deps, db } = harness(true, () => at);
    await resolveAccount(db, EMAIL, NOW);
    await withServer(deps, [operatorTariffRoutes(deps)], async (port) => {
      const path = OPERATOR_TARIFF_STATE_PATH;
      const ask = () => post(port, path, signed(path, stateBody(), { timestamp: at }));
      for (let i = 0; i < 10; i++) expect((await ask()).status).toBe(200);
      const limited = await ask();
      expect({ status: limited.status, body: JSON.parse(limited.body) }).toEqual({ status: 429, body: { error: "rate_limited" } });
      at = NOW + HOUR;
      expect((await ask()).status).toBe(200);
    });
  });

  test("state answers 404 for an unknown address, and the resolved account with every target at revision 0", async () => {
    const { deps, db } = harness();
    const accountId = await resolveAccount(db, EMAIL, NOW);
    await withServer(deps, [operatorTariffRoutes(deps)], async (port) => {
      const path = OPERATOR_TARIFF_STATE_PATH;
      const unknown = await post(port, path, signed(path, stateBody("nobody@example.test")));
      expect({ status: unknown.status, body: JSON.parse(unknown.body) }).toEqual({ status: 404, body: { error: "not_found" } });
      const known = await post(port, path, signed(path, stateBody()));
      expect(known.status).toBe(200);
      expect(JSON.parse(known.body)).toEqual({ accountId, models: TARGETS.map((target) => ({ model: target.model, revision: 0 })) });
    });
  });

  test("each refused install answers its code and leaves every model at its current revision", async () => {
    const { deps, db } = harness();
    const accountId = await resolveAccount(db, EMAIL, NOW);
    const target = TARGETS[0]!;
    const good = statementFor(accountId, target, 1);
    const cases: { readonly name: string; readonly body: string; readonly status: number; readonly error: string }[] = [
      { name: "the provider is the route id, not the endpoint", body: installBody([tariffOf(statementFor(accountId, target, 1, { provider: "oxen" }))]), status: 400, error: "invalid_payload" },
      { name: "a model outside the targets", body: installBody([tariffOf(statementFor(accountId, target, 1, { model: "not-a-target" }))]), status: 400, error: "invalid_payload" },
      { name: "another account", body: installBody([tariffOf(statementFor(accountId, target, 1, { accountId: "acct_other_0002" }))]), status: 400, error: "invalid_payload" },
      { name: "a capability other than video", body: installBody([tariffOf(statementFor(accountId, target, 1, { capability: "image" }))]), status: 400, error: "invalid_payload" },
      { name: "another signer", body: installBody([tariffOf(statementFor(accountId, target, 1, { signerId: "other-signer" }))]), status: 400, error: "invalid_payload" },
      { name: "a statement signed by another key", body: installBody([tariffOf(good, generateKeyPairSync("ed25519").privateKey)]), status: 400, error: "invalid_payload" },
      { name: "an expired statement", body: installBody([tariffOf(statementFor(accountId, target, 1, { validUntilMs: NOW - 1 }))]), status: 400, error: "invalid_payload" },
      { name: "no tariffs", body: installBody([]), status: 400, error: "invalid_payload" },
      { name: "forty-one tariffs", body: installBody(Array.from({ length: 41 }, () => tariffOf(good))), status: 400, error: "invalid_payload" },
      { name: "a repeated model", body: installBody([tariffOf(good), tariffOf(good)]), status: 400, error: "invalid_payload" },
      { name: "a field the statement does not have", body: installBody([tariffOf(statementFor(accountId, target, 1, { extra: true }))]), status: 400, error: "invalid_payload" },
      { name: "a revision that is not the next one", body: installBody([tariffOf(statementFor(accountId, target, 2))]), status: 409, error: "revision_conflict" },
      { name: "an unknown address", body: installBody([tariffOf(good)], "nobody@example.test"), status: 404, error: "not_found" },
    ];
    await withServer(deps, [operatorTariffRoutes(deps)], async (port) => {
      for (const item of cases) {
        const reply = await post(port, OPERATOR_TARIFFS_PATH, signed(OPERATOR_TARIFFS_PATH, item.body));
        expect({ name: item.name, status: reply.status, body: JSON.parse(reply.body) }).toEqual({ name: item.name, status: item.status, body: { error: item.error } });
      }
    });
    const repo = new TariffRepository(db, accountId, { [TARIFF_SIGNER_ID]: PUBLIC_PEM }, () => NOW);
    for (const item of TARGETS) expect(await repo.currentRevision(item.endpointId, item.model)).toBe(0);
  });
  test("a later model moving after preflight refuses the entire install without writing an earlier model", async () => {
    const store = new MemoryStateDatabase();
    const first = TARGETS[0]!;
    const later = TARGETS[1]!;
    const laterKey = createHash("sha256").update(JSON.stringify([later.endpointId, later.model])).digest("hex");
    let afterRead: (() => Promise<void>) | undefined;
    let moved = false;
    const db: StateDatabase = {
      transaction: (body) => store.transaction(body),
      get: async <T>(path: string): Promise<T | null> => {
        const value = await store.get<T>(path);
        if (afterRead !== undefined && path.endsWith(`/providerTariffs/${laterKey}`)) {
          const move = afterRead;
          afterRead = undefined;
          await move();
        }
        return value;
      },
      listActions: (key, productionId) => store.listActions(key, productionId),
    };
    const deps = testDeps({ db, clock: { now: () => NOW }, pricing: { trustedTariffKeys: { [TARIFF_SIGNER_ID]: PUBLIC_PEM }, quoteMaxAgeMs: null } });
    const accountId = await resolveAccount(db, EMAIL, NOW);
    const writer = new TariffRepository(store, accountId, { [TARIFF_SIGNER_ID]: PUBLIC_PEM }, () => NOW);
    const original = [tariffOf(statementFor(accountId, first, 1)), tariffOf(statementFor(accountId, later, 1))];
    const concurrent = tariffOf(statementFor(accountId, later, 1, { maximumMicros: 3_000_000 }));
    afterRead = async () => {
      await writer.install(concurrent, 0);
      moved = true;
    };
    await withServer(deps, [operatorTariffRoutes(deps)], async (port) => {
      const reply = await post(port, OPERATOR_TARIFFS_PATH, signed(OPERATOR_TARIFFS_PATH, installBody(original)));
      expect({ status: reply.status, body: JSON.parse(reply.body) }).toEqual({ status: 409, body: { error: "revision_conflict" } });
    });
    expect(moved).toBe(true);
    expect(await writer.currentRevision(first.endpointId, first.model)).toBe(0);
    expect(await writer.currentRevision(later.endpointId, later.model)).toBe(1);
    expect(await store.transaction((tx) => writer.currentInTransaction(tx, later.endpointId, later.model))).toEqual(concurrent);
    const firstKey = createHash("sha256").update(JSON.stringify([first.endpointId, first.model])).digest("hex");
    const firstRoot = `hostedAccounts/${hostedAccountKey(accountId)}/providerTariffs/${firstKey}`;
    expect(await store.get(firstRoot)).toBeNull();
    expect(await store.get(`${firstRoot}/versions/1`)).toBeNull();
  });

  test("two requests admitted with nine successes have one winner, and a rate-limited install writes no tariff", async () => {
    for (const winner of ["state", "install"] as const) {
      const store = new MemoryStateDatabase();
      const admissionsReady = Promise.withResolvers<void>();
      const winnerFinished = Promise.withResolvers<void>();
      const stateNonce = randomBytes(32).toString("base64url");
      const installNonce = randomBytes(32).toString("base64url");
      const losingNonce = winner === "state" ? installNonce : stateNonce;
      let synchronize = false;
      let admissions = 0;
      const db: StateDatabase = {
        transaction: async <T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> => {
          let consumed = "";
          const result = await store.transaction((tx) => body({
            get: <V>(path: string) => tx.get<V>(path),
            create: <V>(path: string, value: V) => {
              if (path.startsWith("studioTariffNonces/")) consumed = path;
              tx.create(path, value);
            },
            set: <V>(path: string, value: V) => tx.set(path, value),
            delete: (path: string) => tx.delete(path),
          }));
          if (synchronize && (consumed === `studioTariffNonces/${stateNonce}` || consumed === `studioTariffNonces/${installNonce}`)) {
            admissions += 1;
            if (admissions === 2) admissionsReady.resolve();
            await admissionsReady.promise;
            if (consumed === `studioTariffNonces/${losingNonce}`) await winnerFinished.promise;
          }
          return result;
        },
        get: <T>(path: string) => store.get<T>(path),
        listActions: (key, productionId) => store.listActions(key, productionId),
      };
      const deps = testDeps({ db, clock: { now: () => NOW }, pricing: { trustedTariffKeys: { [TARIFF_SIGNER_ID]: PUBLIC_PEM }, quoteMaxAgeMs: null } });
      const accountId = await resolveAccount(db, EMAIL, NOW);
      const target = TARGETS[0]!;
      const tariff = tariffOf(statementFor(accountId, target, 1));
      const stateRequest = signed(OPERATOR_TARIFF_STATE_PATH, stateBody(), { nonce: stateNonce });
      const installRequest = signed(OPERATOR_TARIFFS_PATH, installBody([tariff]), { nonce: installNonce });
      await withServer(deps, [operatorTariffRoutes(deps)], async (port) => {
        for (let i = 0; i < 9; i++) {
          expect((await post(port, OPERATOR_TARIFF_STATE_PATH, signed(OPERATOR_TARIFF_STATE_PATH, stateBody()))).status).toBe(200);
        }
        synchronize = true;
        const winnerPath = winner === "state" ? OPERATOR_TARIFF_STATE_PATH : OPERATOR_TARIFFS_PATH;
        const loserPath = winner === "state" ? OPERATOR_TARIFFS_PATH : OPERATOR_TARIFF_STATE_PATH;
        const winnerRequest = winner === "state" ? stateRequest : installRequest;
        const loserRequest = winner === "state" ? installRequest : stateRequest;
        const winningResponse = post(port, winnerPath, winnerRequest).finally(() => winnerFinished.resolve());
        const losingResponse = post(port, loserPath, loserRequest);
        const [accepted, refused] = await Promise.all([winningResponse, losingResponse]);
        expect(admissions).toBe(2);
        expect(accepted.status).toBe(200);
        expect({ status: refused.status, body: JSON.parse(refused.body) }).toEqual({ status: 429, body: { error: "rate_limited" } });
        const replay = await post(port, loserPath, loserRequest);
        expect({ status: replay.status, body: JSON.parse(replay.body) }).toEqual({ status: 401, body: { error: "unauthenticated" } });
      });
      const rate = await store.get<{ successes: readonly number[] }>("studioTariffRate/current");
      expect(rate?.successes).toHaveLength(10);
      const repo = new TariffRepository(store, accountId, { [TARIFF_SIGNER_ID]: PUBLIC_PEM }, () => NOW);
      expect(await repo.currentRevision(target.endpointId, target.model)).toBe(winner === "install" ? 1 : 0);
      const key = createHash("sha256").update(JSON.stringify([target.endpointId, target.model])).digest("hex");
      const root = `hostedAccounts/${hostedAccountKey(accountId)}/providerTariffs/${key}`;
      if (winner === "state") {
        expect(await store.get(root)).toBeNull();
        expect(await store.get(`${root}/versions/1`)).toBeNull();
      } else {
        expect(await store.get(`${root}/versions/1`)).toEqual(tariff);
      }
    }
  });


  test("a good install answers 200 with the count, the installed tariff is current, and the next revision installs over it", async () => {
    const { deps, db } = harness();
    const accountId = await resolveAccount(db, EMAIL, NOW);
    const repo = new TariffRepository(db, accountId, { [TARIFF_SIGNER_ID]: PUBLIC_PEM }, () => NOW);
    const first = TARGETS.map((target) => tariffOf(statementFor(accountId, target, 1)));
    await withServer(deps, [operatorTariffRoutes(deps)], async (port) => {
      const installed = await post(port, OPERATOR_TARIFFS_PATH, signed(OPERATOR_TARIFFS_PATH, installBody(first)));
      expect({ status: installed.status, body: JSON.parse(installed.body) }).toEqual({ status: 200, body: { installed: TARGETS.length } });
      const current = await db.transaction((tx) => repo.currentInTransaction(tx, "oxen.video", TARGETS[0]!.model));
      expect(current).toEqual(first[0]!);
      const next = TARGETS.map((target) => tariffOf(statementFor(accountId, target, 2, { maximumMicros: 3_000_000 })));
      const again = await post(port, OPERATOR_TARIFFS_PATH, signed(OPERATOR_TARIFFS_PATH, installBody(next)));
      expect(again.status).toBe(200);
      expect(await repo.currentRevision("oxen.video", TARGETS[0]!.model)).toBe(2);
    });
  });

  test("an installed Oxen tariff prices its model as attested, at the signed maximum", async () => {
    const { deps, db } = harness();
    const accountId = await resolveAccount(db, EMAIL, NOW);
    const target = TARGETS.find((item) => item.model === BYTEDANCE_FAST)!;
    const statement = statementFor(accountId, target, 1, { maximumMicros: 2_595_000 });
    const tariff = tariffOf(statement);
    await withServer(deps, [operatorTariffRoutes(deps)], async (port) => {
      const reply = await post(port, OPERATOR_TARIFFS_PATH, signed(OPERATOR_TARIFFS_PATH, installBody([tariff])));
      expect(reply.status).toBe(200);
    });
    const source = createStudioQuoteSource({
      db,
      accountId,
      store: new MemoryArtifacts(),
      tariffs: new TariffRepository(db, accountId, { [TARIFF_SIGNER_ID]: PUBLIC_PEM }, () => NOW),
      credentials: { forOperation: async () => null, forRead: async () => null },
      clock: () => NOW,
    });
    // The quote source checks the request's provider, model and class against the candidate and the route, and nothing else.
    const request = {
      schemaVersion: 1,
      operationClass: "shot-video",
      provider: "oxen",
      model: target.model,
      prompt: "A slow pan",
      width: 1280,
      height: 720,
      durationSeconds: 5,
    } as unknown as StudioGenerationRequest;
    const quote = await source.quote({
      accountId,
      productionId: "production-tariff-route",
      actionId: "action-tariff-route",
      candidate: { provider: "oxen", model: target.model },
      operationClass: "shot-video",
      request,
      prepared: {
        operationClass: "shot-video",
        transport: { endpointId: "oxen.video", url: "https://hub.oxen.ai/api/ai/queue", method: "POST", bodyDigest: "0".repeat(64) },
        handle: {},
      },
      authorize: async () => { },
    });
    expect(quote).toEqual({
      provider: "oxen",
      model: target.model,
      ref: tariffDigest(tariff),
      accountId,
      maximumMicroUsd: statement.maximumMicros,
      source: "attested",
      current: true,
    });
  });
});
