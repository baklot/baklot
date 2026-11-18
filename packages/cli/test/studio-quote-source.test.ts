import { describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import type { ArtifactStore, StoredArtifact } from "../../core/src/ports.ts";
import { MemoryStateDatabase } from "../../pipeline/src/hosted/memory-state.ts";
import { hostedAccountKey, hostedActionPath, type Action, type StateDatabase } from "../../pipeline/src/hosted/production-state.ts";
import type { OperationTransport } from "../../pipeline/src/hosted/operation-state.ts";
import { hostedCredentialDocumentId } from "../../pipeline/src/hosted/credential-identity.ts";
import { TariffRepository, tariffDigest } from "../../pipeline/src/hosted/tariff-state.ts";
import type { StudioCredentialPurpose, StudioGenerationRequest, StudioQuoteSource } from "../../pipeline/src/hosted/studio/contract.ts";
import { authorizeStudioQuoteRead, STUDIO_QUOTE_EVIDENCE_FORMAT } from "../../pipeline/src/hosted/studio/quotes.ts";
import { STUDIO_GENERATE_ACTION_KIND } from "../../pipeline/src/hosted/studio/kind.ts";
import { F3_ACCOUNT_ID } from "../../pipeline/test/studio/fixtures/produce-production.ts";
import { TAKE_TARIFF_SPECS, TEST_TARIFF_TRUSTED_KEYS, signTakeTariff, takeTariffStatement } from "../../pipeline/test/studio/fixtures/take-production.ts";
import { createAtlasWireFake } from "../../providers/test/wire-fakes/atlas.ts";
import { createStudioQuoteSource } from "../src/studio/quote-source.ts";
/** The quote input the admission passes; contract.ts declares it on StudioQuoteSource. */
type StudioQuoteInput = Parameters<StudioQuoteSource["quote"]>[0];

/*
 * The studio quote source (E6). Atlas prices through the wire fake's recorded calculate inputs: a recorded input answers,
 * anything else is refused, so a test never invents a vendor price. Attested routes read the signed fixture tariffs.
 */

const ACCOUNT = F3_ACCOUNT_ID;
const PRODUCTION = "f6-quote-production";
const ACTION = "action-quote-source";
const NOW = Date.UTC(2026, 10, 12, 9, 0, 0);
const clock = () => NOW;
const ATLAS_MODEL = "kwaivgi/kling-v3.0-pro/image-to-video";
const ATLAS_KEY = "atlas-test-key";

/** An in-memory artifact store keyed by the digest of the bytes it holds. */
class MemoryArtifacts implements ArtifactStore {
  private readonly blobs = new Map<string, Uint8Array>();

  async put(source: Uint8Array | string, mediaType: string): Promise<StoredArtifact> {
    const bytes = typeof source === "string" ? new TextEncoder().encode(source) : source;
    const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    this.blobs.set(digest, bytes);
    return { digest, bytes: bytes.byteLength, mediaType } as StoredArtifact;
  }

  async get(digest: string): Promise<StoredArtifact | null> {
    const bytes = this.blobs.get(digest);
    return bytes === undefined ? null : ({ digest, bytes: bytes.byteLength, mediaType: "application/json" } as StoredArtifact);
  }

  async verify(digest: string): Promise<boolean> {
    return this.blobs.has(digest);
  }
}

/** Credentials at revision 1 for Atlas: the test key. Every other provider has none. Each read's purpose is recorded. */
const readPurposes: StudioCredentialPurpose[] = [];
const credentials = {
  forOperation: async () => null,
  forRead: async (provider: string, revision: number, purpose: StudioCredentialPurpose) => {
    readPurposes.push(purpose);
    return provider === "atlasCloud" && revision === 1 ? ATLAS_KEY : null;
  },
};

async function seedCredential(db: StateDatabase): Promise<void> {
  await db.transaction(async (tx) => {
    tx.set(`providerCredentials/${hostedCredentialDocumentId(ACCOUNT, "atlasCloud")}`, { schema: 1, revision: 1, state: "active" });
  });
}

function requestOf(model: string): StudioGenerationRequest {
  return { schemaVersion: 1, operationClass: "shot-video", shotId: "SH02", provider: "atlasCloud", model, prompt: "A slow pan", steering: [], width: 1280, height: 720, aspect: "16:9", fps: 24, frames: 120, durationSeconds: 5, audioMode: "none", startFrame: null, seed: null } as unknown as StudioGenerationRequest;
}

/** A prepared Atlas video request: the adapter's JSON body, which the quote prices field by field. */
function preparedVideo(body: Record<string, unknown>) {
  return {
    operationClass: "shot-video" as const,
    transport: { endpointId: "atlas.video", url: "https://api.atlascloud.ai/api/v1/model/generateVideo", method: "POST", bodyDigest: "0".repeat(64) },
    handle: { body: JSON.stringify({ ...body, multi_shot: false, prompt: "A slow pan" }) },
  };
}

function atlasRequest(body: Record<string, unknown>, authorize: (transport: OperationTransport) => Promise<void> = async () => { }): StudioQuoteInput {
  return {
    accountId: ACCOUNT,
    productionId: PRODUCTION,
    actionId: ACTION,
    candidate: { provider: "atlasCloud", model: ATLAS_MODEL },
    operationClass: "shot-video",
    request: requestOf(ATLAS_MODEL),
    prepared: preparedVideo(body),
    authorize,
  };
}

function atlasSource(db: StateDatabase, fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>) {
  return createStudioQuoteSource({ db, accountId: ACCOUNT, store: new MemoryArtifacts(), tariffs: new TariffRepository(db, ACCOUNT, TEST_TARIFF_TRUSTED_KEYS, clock), credentials, atlas: { fetch }, clock });
}

describe("Atlas calculate prices a prepared take through its recorded input (L43)", () => {
  test("{kwaivgi/kling-v3.0-pro/image-to-video, duration 5, sound false} quotes provider_quote with maximum 530 000 micro-USD", async () => {
    const db = new MemoryStateDatabase();
    await seedCredential(db);
    const wire = createAtlasWireFake();
    const quote = await atlasSource(db, wire.fetch).quote(atlasRequest({ model: ATLAS_MODEL, duration: 5, sound: false }));

    // 0.476 dollars is 47.6 cents; the upper bound is ceil(47.6 * 1.10) = 53 cents, which is 530 000 micro-USD.
    expect(quote).toMatchObject({ provider: "atlasCloud", model: ATLAS_MODEL, source: "provider_quote", maximumMicroUsd: 530_000, current: true });
    expect(quote?.ref).toMatch(/^sha256:/);
  });

  test("a body with sound: false sends sound: false to calculate, and the evidence record binds that input", async () => {
    const db = new MemoryStateDatabase();
    await seedCredential(db);
    const wire = createAtlasWireFake();
    const quote = await atlasSource(db, wire.fetch).quote(atlasRequest({ model: ATLAS_MODEL, duration: 5, sound: false }));
    expect(readPurposes.at(-1)).toEqual({ kind: "quote", claim: { state: "held", provider: "atlasCloud", credentialRevision: 1 } });

    const calls = wire.requests.filter((request) => request.url.endsWith("/api/v1/model/calculate"));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.json).toEqual({ model: ATLAS_MODEL, duration: 5, sound: false });

    const path = `hostedAccounts/${hostedAccountKey(ACCOUNT)}/studioQuoteEvidence/${Buffer.from(quote?.ref ?? "", "utf8").toString("base64url")}`;
    const evidence = await db.get<{ format: string; maximumMicros: number; input: unknown; estimated: boolean }>(path);
    expect(evidence).toMatchObject({ format: STUDIO_QUOTE_EVIDENCE_FORMAT, maximumMicros: 530_000, estimated: false, input: { model: ATLAS_MODEL, duration: 5, sound: false } });
  });

  test("an unrecorded calculate input yields no quote", async () => {
    const db = new MemoryStateDatabase();
    await seedCredential(db);
    const wire = createAtlasWireFake();
    expect(await atlasSource(db, wire.fetch).quote(atlasRequest({ model: ATLAS_MODEL, duration: 9 }))).toBeNull();
  });

  test("a stale lease makes the quote authorization refuse, and the fake records no request", async () => {
    const db = new MemoryStateDatabase();
    await seedCredential(db);
    const lease = { actionId: ACTION, productionId: PRODUCTION, owner: "worker-1", claimId: "claim-1", epoch: 1, expiresAtMs: NOW - 1 };
    await db.transaction(async (tx) =>
      tx.create(hostedActionPath(ACCOUNT, ACTION), {
        id: ACTION,
        productionId: PRODUCTION,
        kind: STUDIO_GENERATE_ACTION_KIND,
        status: "running",
        owner: lease.owner,
        claimId: lease.claimId,
        epoch: lease.epoch,
        expiresAtMs: lease.expiresAtMs,
        payload: { operationClass: "shot-video" },
      } as unknown as Action),
    );
    const wire = createAtlasWireFake();
    const authorize = (transport: OperationTransport) => authorizeStudioQuoteRead(db, { accountId: ACCOUNT, productionId: PRODUCTION }, lease, "shot-video", "atlasCloud", transport, { clock });
    await expect(atlasSource(db, wire.fetch).quote(atlasRequest({ model: ATLAS_MODEL, duration: 5, sound: false }, authorize))).rejects.toThrow("stale or expired lease");
    expect(wire.requests).toHaveLength(0);
  });
});

describe("attested routes price from their signed tariff (L43)", () => {
  const oxen = TAKE_TARIFF_SPECS.find((spec) => spec.endpointId === "oxen.video")!;
  const oxenRequest: StudioQuoteInput = {
    accountId: ACCOUNT,
    productionId: PRODUCTION,
    actionId: ACTION,
    candidate: { provider: "oxen", model: oxen.model },
    operationClass: "shot-video",
    request: { ...requestOf(oxen.model), provider: "oxen" },
    prepared: { operationClass: "shot-video", transport: { endpointId: "oxen.video", url: "https://hub.oxen.ai/api/ai/queue", method: "POST", bodyDigest: "0".repeat(64) }, handle: {} },
    authorize: async () => { },
  };
  const noWire = { fetch: async () => new Response("unused") };

  async function seededTariff(db: StateDatabase) {
    const tariff = signTakeTariff(takeTariffStatement(oxen));
    await new TariffRepository(db, ACCOUNT, TEST_TARIFF_TRUSTED_KEYS, clock).install(tariff, 0);
    return tariff;
  }

  test("an Oxen tariff signed by TEST_TARIFF_KEY quotes its signed maximum", async () => {
    const db = new MemoryStateDatabase();
    const tariff = await seededTariff(db);
    const source = createStudioQuoteSource({ db, accountId: ACCOUNT, store: new MemoryArtifacts(), tariffs: new TariffRepository(db, ACCOUNT, TEST_TARIFF_TRUSTED_KEYS, clock), credentials, atlas: noWire, clock });
    expect(await source.quote(oxenRequest)).toEqual({ provider: "oxen", model: oxen.model, ref: tariffDigest(tariff), accountId: ACCOUNT, maximumMicroUsd: oxen.maximumMicros, source: "attested", current: true });
  });

  test("Oxen without an installed signed tariff returns no quote", async () => {
    const db = new MemoryStateDatabase();
    const source = createStudioQuoteSource({ db, accountId: ACCOUNT, store: new MemoryArtifacts(), tariffs: new TariffRepository(db, ACCOUNT, TEST_TARIFF_TRUSTED_KEYS, clock), credentials, atlas: noWire, clock });
    expect(await source.quote(oxenRequest)).toBeNull();
  });

  test("an expired tariff yields no quote", async () => {
    const db = new MemoryStateDatabase();
    await seededTariff(db);
    const afterWindow = () => Date.UTC(2101, 0, 1);
    const source = createStudioQuoteSource({ db, accountId: ACCOUNT, store: new MemoryArtifacts(), tariffs: new TariffRepository(db, ACCOUNT, TEST_TARIFF_TRUSTED_KEYS, afterWindow), credentials, atlas: noWire, clock: afterWindow });
    expect(await source.quote(oxenRequest)).toBeNull();
  });

  test("a tariff signed by an untrusted key yields no quote", async () => {
    const db = new MemoryStateDatabase();
    await seededTariff(db);
    const other = generateKeyPairSync("ed25519").publicKey;
    const source = createStudioQuoteSource({ db, accountId: ACCOUNT, store: new MemoryArtifacts(), tariffs: new TariffRepository(db, ACCOUNT, { "f4-test-tariff-signer": other }, clock), credentials, atlas: noWire, clock });
    expect(await source.quote(oxenRequest)).toBeNull();
  });
});

describe("Atlas answers beyond a video price (L43)", () => {
  const FLUX_MODEL = "black-forest-labs/flux-3/text-to-image";

  test("a still's calculate input is its adapter's model and shape, and the recorded flux-3 input prices it", async () => {
    const db = new MemoryStateDatabase();
    await seedCredential(db);
    const wire = createAtlasWireFake();
    // The shape is the recorded input {model, resolution: "1k"}. The adapter's own image body is unproven (atlas.recordings.json), so this proves the calculate path and that recorded price only.
    const still: StudioQuoteInput = {
      accountId: ACCOUNT,
      productionId: PRODUCTION,
      actionId: ACTION,
      candidate: { provider: "atlasCloud", model: FLUX_MODEL },
      operationClass: "shot-still",
      request: { ...requestOf(FLUX_MODEL), operationClass: "shot-still" } as unknown as StudioGenerationRequest,
      prepared: {
        operationClass: "shot-still",
        transport: { endpointId: "atlas.image", url: "https://api.atlascloud.ai/api/v1/model/generateImage", method: "POST", bodyDigest: "0".repeat(64) },
        handle: { provider: "atlasCloud", prepared: { atlasModel: FLUX_MODEL, shape: { resolution: "1k" } } },
      },
      authorize: async () => { },
    };
    const quote = await atlasSource(db, wire.fetch).quote(still);

    // 0.0275 dollars is 2.75 cents; the upper bound is ceil(2.75 * 1.10) = 4 cents, which is 40 000 micro-USD.
    expect(quote).toMatchObject({ provider: "atlasCloud", model: FLUX_MODEL, source: "provider_quote", maximumMicroUsd: 40_000 });
    const calls = wire.requests.filter((request) => request.url.endsWith("/api/v1/model/calculate"));
    expect(calls.at(-1)?.json).toEqual({ model: FLUX_MODEL, resolution: "1k" });
  });

  test("an estimated Atlas answer quotes provider_estimate, and its evidence record says estimated (synthetic answer: the real estimate is unproven)", async () => {
    const db = new MemoryStateDatabase();
    await seedCredential(db);
    // No recorded estimate exists in atlas.recordings.json, so this synthetic answer proves only the estimate branch of the quote source.
    const estimate = async () => new Response(JSON.stringify({ data: { price: 0.476, estimated: true } }), { status: 200 });
    const quote = await atlasSource(db, estimate).quote(atlasRequest({ model: ATLAS_MODEL, duration: 5, sound: false }));
    expect(quote).toMatchObject({ provider: "atlasCloud", source: "provider_estimate", maximumMicroUsd: 530_000 });
    const path = `hostedAccounts/${hostedAccountKey(ACCOUNT)}/studioQuoteEvidence/${Buffer.from(quote?.ref ?? "", "utf8").toString("base64url")}`;
    expect(await db.get<{ estimated: boolean }>(path)).toMatchObject({ estimated: true });
  });

  test("every new Atlas class calculates from its prepared body and preserves its pricing fields", async () => {
    const db = new MemoryStateDatabase();
    await seedCredential(db);
    const calls: unknown[] = [];
    const source = atlasSource(db, async (_input, init) => {
      calls.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ data: { price: 0.000001, estimated: false, token_billed: false } }));
    });
    const cases = [
      { operationClass: "poc-study", endpointId: "atlas.image", body: { model: "image-model", resolution: "1k" } },
      { operationClass: "board-study", endpointId: "atlas.image", body: { model: "image-model", resolution: "1k" } },
      { operationClass: "still-edit", endpointId: "atlas.image", body: { model: "edit-model", prompt: "change", images: ["https://example.invalid/image"] } },
      { operationClass: "shot-edit", endpointId: "atlas.video", body: { model: "edit-model", prompt: "change", video_clips: [{ url: "https://example.invalid/video", start: 0, ends: 5 }] } },
      { operationClass: "model-3d", endpointId: "atlas.3d", body: { model: "mesh-model", image: "https://example.invalid/image", should_texture: true, format: "GLB" } },
      { operationClass: "scratch-narration", endpointId: "atlas.audio", body: { model: "voice-model", text: "hello", voice: "one", stability: 0.5, apply_text_normalization: "auto" } },
      { operationClass: "final-voice", endpointId: "atlas.audio", body: { model: "voice-model", text: "hello", voice: "one", stability: 0.5, apply_text_normalization: "auto" } },
      { operationClass: "temp-score", endpointId: "atlas.audio", body: { model: "music-model", custom: true, instrumental: true, style: "quiet", negative_tags: "", title: "Score", duration: 10, variety: "off" } },
      { operationClass: "score", endpointId: "atlas.audio", body: { model: "music-model", custom: true, instrumental: true, style: "quiet", negative_tags: "", title: "Score", duration: 10, variety: "off" } },
    ] as const;
    for (const item of cases) {
      const request: StudioQuoteInput = {
        accountId: ACCOUNT, productionId: PRODUCTION, actionId: ACTION,
        candidate: { provider: "atlasCloud", model: item.body.model }, operationClass: item.operationClass,
        request: { ...requestOf(item.body.model), operationClass: item.operationClass },
        prepared: { operationClass: item.operationClass, transport: { endpointId: item.endpointId, url: "https://api.atlascloud.ai/submit", method: "POST", bodyDigest: "0".repeat(64) }, handle: item.operationClass === "poc-study" || item.operationClass === "board-study" ? { prepared: { atlasModel: item.body.model, shape: { resolution: "1k" } } } : { body: JSON.stringify(item.body) } },
        authorize: async () => {},
      };
      expect(await source.quote(request)).toMatchObject({ source: "provider_quote", maximumMicroUsd: 10_000 });
      expect(calls.at(-1)).toEqual(item.body);
    }
  });
});
