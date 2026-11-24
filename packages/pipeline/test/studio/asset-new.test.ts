import { describe, expect, test } from "bun:test";
import { MODEL_CAPABILITIES, type CatalogEntry, type Fact } from "../../../core/src/provider-catalog-entry.ts";
import { studioRouteFor } from "../../../core/src/provider-endpoints.ts";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { createOwnedArtifactStore } from "../../src/hosted/artifact-registry-v2.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { operationInputDigest } from "../../src/hosted/operation-state.ts";
import type { Json } from "../../src/hosted/production-state.ts";
import { makeStudioFreeformAsset, readStudioAssetMaking, sniffStudioLibraryUpload, storeStudioLibraryUpload, StudioAssetNewRefused, studioLibraryFilePath } from "../../src/hosted/studio/asset-new.ts";
import type { StudioAssetGenerationOwnerFence } from "../../src/hosted/studio/asset-generation-request.ts";
import type { StudioMediaRequest, StudioMediaTransport, StudioQuoteSource, StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { ensureStudioLibrary, studioLibraryAddress } from "../../src/hosted/studio/library.ts";
import { advanceStudioMediaJob, type StudioMediaRuntime } from "../../src/hosted/studio/media-jobs.ts";
import { personAccountAuthority, prepareOwnerAct, recordOwnerAct } from "../../src/hosted/studio/owner-acts.ts";
import { MemoryArtifacts } from "./fixtures/produce-flow.ts";
import { f3Release } from "./fixtures/produce-production.ts";

interface World {
  readonly db: MemoryStateDatabase;
  readonly rt: StudioRuntime;
  readonly runtime: StudioMediaRuntime;
  /** Every request the fake provider accepted. */
  readonly sent: StudioMediaRequest[];
  setPrice(value: number): void;
}

const ACCOUNT = "asset-new-owner";
const OWNER = { kind: "person", accountId: ACCOUNT } as const;
const ADDRESS = studioLibraryAddress(ACCOUNT);
const NOW = Date.UTC(2026, 10, 23);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Buffer.from("fake-png-body")]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...Buffer.from("fake-jpeg-body")]);
const WEBP = new Uint8Array([...Buffer.from("RIFF"), 0, 0, 0, 0, ...Buffer.from("WEBPVP8 fake")]);
const ownerFence: StudioAssetGenerationOwnerFence = async (tx, accountId, actor) => {
  const owner = await tx.get<{ accountId: string; active: boolean }>("fixture/owner");
  return owner?.active === true && owner.accountId === accountId && actor.accountId === accountId;
};
const unknown = { unknown: true } as const;
const fact = <T>(value: T): Fact<T> => ({ value, source: { kind: "measurement", observedAt: "2026-11-23T00:00:00Z" } });
const model = "fal-ai/flux-pro/kontext";
const entry: CatalogEntry = {
  schemaVersion: 1, provider: "fal", model, name: model, identity: unknown, quoteRate: unknown, operationClasses: ["still-edit"],
  capabilities: Object.fromEntries(MODEL_CAPABILITIES.map((name) => [name, fact(true)])) as CatalogEntry["capabilities"],
  limits: { durationSeconds: unknown, aspectRatios: unknown, resolutions: unknown, inputBytes: unknown, promptChars: unknown },
  outputHosts: unknown, rate: { requestsPerMinute: unknown, concurrentJobs: unknown }, region: unknown,
  licence: { commercialUse: fact("allowed" as const) }, deprecation: unknown, listPrice: unknown, revision: `sha256:${"2".repeat(64)}`,
  requestShape: { editInput: fact(true) },
};

/** A world with the library, the owner, a fal key and fake transport, quotes and artifacts. Nothing leaves the process. */
async function world(): Promise<World> {
  const db = new MemoryStateDatabase();
  const memory = new MemoryArtifacts();
  await ensureStudioLibrary(db, ACCOUNT);
  await db.transaction(async (tx) => {
    tx.create("fixture/owner", { accountId: ACCOUNT, active: true });
    tx.create(operationClassSettingsPath(ACCOUNT), { schemaVersion: 1, revision: 1, classes: { "still-edit": { maxOperationMicroUsd: 1000 } } });
    tx.create(`providerCredentials/${hostedCredentialDocumentId(ACCOUNT, "fal")}`, { schema: 1, revision: 1, state: "active" });
  });
  const catalog = { revision: `sha256:${"3".repeat(64)}`, entries: [entry], entry: (provider: string, id: string) => provider === "fal" && id === model ? entry : undefined, forClass: (value: string) => value === "still-edit" ? [entry] : [] };
  let price = 100;
  const sent: StudioMediaRequest[] = [];
  const transport: StudioMediaTransport = {
    async prepare(request) {
      if (!("kind" in request)) throw new Error("expected a media request");
      const route = studioRouteFor(request.provider, request.operationClass);
      if (route === null) throw new Error("missing fake route");
      return { operationClass: request.operationClass, transport: { endpointId: route.endpointId, url: "https://vendor.test.invalid/submit", method: "POST", bodyDigest: operationInputDigest(request as unknown as Json) }, handle: request };
    },
    async send(prepared) {
      sent.push(prepared.handle as StudioMediaRequest);
      return { providerJobId: "fake-job", pending: true };
    },
  };
  const quotes: StudioQuoteSource = {
    async quote({ candidate, request }) {
      if (!("kind" in request)) throw new Error("expected a media quote");
      return { ...candidate, accountId: ACCOUNT, ref: `${candidate.provider}/${candidate.model}`, maximumMicroUsd: price, source: "provider_facts", current: true };
    },
  };
  const runtime: StudioMediaRuntime = {
    release: f3Release(), transport, quotes, artifacts: memory, credentials: { forOperation: async () => "fake-key", forRead: async () => "fake-key" },
    pricing: { trustedTariffKeys: {}, quoteMaxAgeMs: null }, catalog: () => catalog, maxClockSkewMs: 0, workerId: "asset-new", leaseMs: 1000, clock: () => NOW,
    measuredDuration: async () => null, downloadMedia: async () => { throw new Error("no external downloads"); },
  };
  // The studio's media store holds the same bytes the runtime later verifies, so the upload is the base the make reads.
  const media = { store: { put: (owner: { readonly accountId: string; readonly productionId: string; readonly unitId: string; readonly operation: string }, bytes: Uint8Array, mediaType: string) => createOwnedArtifactStore({ accountId: owner.accountId, source: { productionId: owner.productionId, unitId: owner.unitId, operation: owner.operation }, state: db, store: memory }).put(bytes, mediaType) } };
  const rt = { db, clock: () => NOW, leaseMs: 1000, maxClockSkewMs: 0, media } as unknown as StudioRuntime;
  return { db, rt, runtime, sent, setPrice(value: number) { price = value; } };
}

const ownerOptions = { authority: personAccountAuthority, clock: () => NOW };
const verifier = {
  async verify({ response }: { response: Json }) {
    if (response !== "passkey-ok") throw new Error("invalid assertion");
    return { credentialId: "test-passkey" };
  },
};

async function uploadPng(w: World) {
  return storeStudioLibraryUpload(w.rt, ACCOUNT, { name: "Reference.png", declaredType: "image/png", bytes: PNG });
}
async function makeHost(w: World, file: { readonly artifactId: string; readonly digest: string }) {
  return makeStudioFreeformAsset(w.rt, ACCOUNT, { token: "make-host-1", holderId: "own", kind: "characters-voices", name: "Host", words: "A host in a blue coat.", file }, OWNER, ownerFence);
}
async function decide(w: World, actionId: string, kind: "approve_asset_fee" | "decline_asset_fee", maximumMicros: number) {
  const prepared = await prepareOwnerAct(w.db, ACCOUNT, { actor: OWNER, act: { kind, actionId, revision: 1, maximumMicros } }, ownerOptions);
  await recordOwnerAct(w.db, ACCOUNT, { actor: OWNER, challengeId: prepared.challengeId, response: "passkey-ok" }, { ...ownerOptions, verifier });
}

describe("shared asset uploads", () => {
  test("sniffs PNG, JPEG and WebP by their leading bytes, and nothing else", () => {
    expect(sniffStudioLibraryUpload(PNG)).toBe("image/png");
    expect(sniffStudioLibraryUpload(JPEG)).toBe("image/jpeg");
    expect(sniffStudioLibraryUpload(WEBP)).toBe("image/webp");
    expect(sniffStudioLibraryUpload(Buffer.from("<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>"))).toBeNull();
    expect(sniffStudioLibraryUpload(Buffer.from("%PDF-1.7 body"))).toBeNull();
    expect(sniffStudioLibraryUpload(Buffer.from("glTF\u0002\u0000\u0000\u0000"))).toBeNull();
  });

  test("refuses SVG, PDF and 3D before anything is stored", async () => {
    const rt = { db: new MemoryStateDatabase(), clock: () => NOW, leaseMs: 1000 } as unknown as StudioRuntime;
    for (const declaredType of ["image/svg+xml", "application/pdf", "model/gltf-binary"]) {
      await expect(storeStudioLibraryUpload(rt, ACCOUNT, { name: "file", declaredType, bytes: PNG })).rejects.toMatchObject({ code: "unsupported_type" });
    }
  });

  test("refuses bytes that do not match the declared type, empty files and oversized files", async () => {
    const rt = { db: new MemoryStateDatabase(), clock: () => NOW, leaseMs: 1000 } as unknown as StudioRuntime;
    await expect(storeStudioLibraryUpload(rt, ACCOUNT, { name: "renamed.png", declaredType: "image/png", bytes: Buffer.from("<svg></svg>") })).rejects.toMatchObject({ code: "invalid_file" });
    await expect(storeStudioLibraryUpload(rt, ACCOUNT, { name: "empty.png", declaredType: "image/png", bytes: new Uint8Array() })).rejects.toMatchObject({ code: "invalid_file" });
    const oversized = new Uint8Array(20 * 1024 * 1024 + 1);
    oversized.set(PNG);
    await expect(storeStudioLibraryUpload(rt, ACCOUNT, { name: "big.png", declaredType: "image/png", bytes: oversized })).rejects.toMatchObject({ code: "too_large" });
  });

  test("keeps a verified upload in the library with its type, and the file record names it", async () => {
    const w = await world();
    const file = await uploadPng(w);
    expect(file).toMatchObject({ format: "studio-library-file-v1", mediaType: "image/png", name: "Reference.png" });
    expect(await w.db.get(studioLibraryFilePath(ACCOUNT, file.artifactId))).toEqual(file);
  });
});

describe("making a shared asset", () => {
  test("refuses a kind the studio does not make, and a name it cannot key", async () => {
    const w = await world();
    const file = { artifactId: "source/library/none", digest: `sha256:${"0".repeat(64)}` };
    await expect(makeStudioFreeformAsset(w.rt, ACCOUNT, { token: "t", holderId: "own", kind: "brand", name: "Brand", words: "Words.", file }, OWNER, ownerFence)).rejects.toMatchObject({ code: "kind_not_made" });
    await expect(makeStudioFreeformAsset(w.rt, ACCOUNT, { token: "t", holderId: "own", kind: "characters-voices", name: "!!!", words: "Words.", file }, OWNER, ownerFence)).rejects.toMatchObject({ code: "invalid_name" });
  });

  test("refuses a make whose file is not in the library", async () => {
    const w = await world();
    const file = await uploadPng(w);
    const wrong = { artifactId: file.artifactId, digest: `sha256:${"1".repeat(64)}` };
    await expect(makeHost(w, wrong)).rejects.toBeInstanceOf(StudioAssetNewRefused);
    await expect(makeHost(w, wrong)).rejects.toMatchObject({ code: "file_required" });
  });

  test("quoted, approved with a passkey, then sent once on the fake route; a decline sends nothing", async () => {
    const w = await world();
    const file = await uploadPng(w);
    const made = await makeHost(w, file);
    expect(await readStudioAssetMaking(w.db, ACCOUNT, made.asset)).toMatchObject({ status: "pricing", held: null });
    await advanceStudioMediaJob(w.db, ADDRESS, made.actionId, w.runtime);
    expect(await readStudioAssetMaking(w.db, ACCOUNT, made.asset)).toMatchObject({ status: "quote", fee: { revision: 1, maximumMicros: 100, provider: "fal", model } });
    expect(w.sent).toHaveLength(0);
    await decide(w, made.actionId, "approve_asset_fee", 100);
    expect(await readStudioAssetMaking(w.db, ACCOUNT, made.asset)).toMatchObject({ status: "approved", fee: { maximumMicros: 100 } });
    await advanceStudioMediaJob(w.db, ADDRESS, made.actionId, w.runtime);
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]).toMatchObject({ provider: "fal", model });
  });

  test("a declined quote reads as declined and nothing is sent", async () => {
    const w = await world();
    const file = await uploadPng(w);
    const made = await makeHost(w, file);
    await advanceStudioMediaJob(w.db, ADDRESS, made.actionId, w.runtime);
    await decide(w, made.actionId, "decline_asset_fee", 100);
    expect(await readStudioAssetMaking(w.db, ACCOUNT, made.asset)).toMatchObject({ status: "declined", held: null });
    await advanceStudioMediaJob(w.db, ADDRESS, made.actionId, w.runtime);
    expect(w.sent).toHaveLength(0);
  });

  test("a passkey that does not verify approves nothing", async () => {
    const w = await world();
    const file = await uploadPng(w);
    const made = await makeHost(w, file);
    await advanceStudioMediaJob(w.db, ADDRESS, made.actionId, w.runtime);
    const prepared = await prepareOwnerAct(w.db, ACCOUNT, { actor: OWNER, act: { kind: "approve_asset_fee", actionId: made.actionId, revision: 1, maximumMicros: 100 } }, ownerOptions);
    await expect(recordOwnerAct(w.db, ACCOUNT, { actor: OWNER, challengeId: prepared.challengeId, response: "bad-passkey" }, { ...ownerOptions, verifier })).rejects.toThrow();
    expect(await readStudioAssetMaking(w.db, ACCOUNT, made.asset)).toMatchObject({ status: "quote" });
  });
});
