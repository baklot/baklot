import { describe, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MODEL_CAPABILITIES, type CatalogEntry, type Fact } from "../../../core/src/provider-catalog-entry.ts";
import { MemoryGcsStorageDriver } from "../../../core/src/gcs-driver.ts";
import { studioRouteFor } from "../../../core/src/provider-endpoints.ts";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { createOwnedArtifactStore, type ArtifactWriteGuard } from "../../src/hosted/artifact-registry-v2.ts";
import { hostedArtifactPath, hostedArtifactProductionGrantPath } from "../../src/hosted/artifact-grants.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { operationInputDigest } from "../../src/hosted/operation-state.ts";
import { hostedActionPath, hostedProductionPath, type Json, type Production, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { makeStudioFreeformAsset, readStudioAssetMaking, sniffStudioLibraryUpload, storeStudioLibraryUpload, StudioAssetNewRefused, studioAssetMakePath, studioChargeWords, studioLibraryFilePath, studioLibraryRightsPath, type StudioLibraryRightsDeclaration } from "../../src/hosted/studio/asset-new.ts";
import { studioAssetGenerationRequestPath, studioAssetGenerationSlotPath, type StudioAssetGenerationOwnerFence } from "../../src/hosted/studio/asset-generation-request.ts";
import { studioArtifactPointerPath, studioArtifactRevisionPath, studioDigest, type StudioMediaRequest, type StudioMediaTransport, type StudioQuoteSource, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { ensureStudioLibrary, isStudioLibrary, studioLibraryAddress } from "../../src/hosted/studio/library.ts";
import { advanceStudioMediaJob, type StudioMediaRuntime } from "../../src/hosted/studio/media-jobs.ts";
import { personAccountAuthority, prepareOwnerAct, recordOwnerAct } from "../../src/hosted/studio/owner-acts.ts";
import { listStudioRights } from "../../src/hosted/studio/rights-ledger.ts";
import { readStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { createStudioMediaStore, STUDIO_MEDIA_PREFIX } from "../../src/hosted/studio/media-store.ts";
import { MemoryArtifacts } from "./fixtures/produce-flow.ts";
import { f3Release } from "./fixtures/produce-production.ts";
import * as rasterModule from "../../src/hosted/studio/raster-upload.ts";
import { normalizeStudioRaster } from "../../src/hosted/studio/raster-upload.ts";
import { studioProjectsPath } from "../../src/hosted/studio/projects.ts";
import { ANIMATED_PNG, PNG_SIGNATURE, SVG_BODY, pngChunk, pngChunkTypes, realJpeg, realWebp, validPng } from "./fixtures/raster.ts";

/**
 * The seam for a withdrawal that lands while the next upload's picture is being decoded: the decode runs this once, first, and then decodes
 * as it always does. Nothing else about the decode changes, so every other test sees the real one.
 */
const duringDecode: { hook: (() => Promise<void>) | null } = { hook: null };
const decodeForReal = rasterModule.normalizeStudioRaster;
mock.module("../../src/hosted/studio/raster-upload.ts", () => ({
  ...rasterModule,
  normalizeStudioRaster: async (...args: Parameters<typeof decodeForReal>) => {
    const hook = duringDecode.hook;
    duringDecode.hook = null;
    if (hook !== null) await hook();
    return decodeForReal(...args);
  },
}));

interface World {
  readonly db: MemoryStateDatabase;
  readonly rt: StudioRuntime;
  readonly runtime: StudioMediaRuntime;
  /** The bytes the studio's media store holds, by digest. */
  readonly memory: MemoryArtifacts;
  /** Every request the fake provider accepted. */
  readonly sent: StudioMediaRequest[];
  setPrice(value: number): void;
}

const ACCOUNT = "asset-new-owner";
const OWNER = { kind: "person", accountId: ACCOUNT } as const;
const ADDRESS = studioLibraryAddress(ACCOUNT);
const NOW = Date.UTC(2026, 10, 23);
/** What the owner says when they add a picture: it is licensed to their client, and where the licence is. The studio records it as their source licence. */
const DECLARATION: StudioLibraryRightsDeclaration = { holderId: "own", basis: "licensed", where: "Invoice 1042", commercialEditing: true };
const OWN_LAYER = { kind: "project", projectId: "own" } as const;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Buffer.from("fake-png-body")]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...Buffer.from("fake-jpeg-body")]);
const WEBP = new Uint8Array([...Buffer.from("RIFF"), 0, 0, 0, 0, ...Buffer.from("WEBPVP8 fake")]);
/** A clean picture: the upload checks the whole body, so the fake signatures above only prove the sniff. */
const VALID_PNG = validPng(4, 3);
/** The picture the library keeps for an upload: the upload decoded and written again as a PNG. */
async function cleaned(bytes: Uint8Array, type: "image/png" | "image/jpeg" | "image/webp"): Promise<Uint8Array> {
  const result = await normalizeStudioRaster(bytes, type);
  if (!result.ok) throw new Error(`the fixture was refused: ${result.reason}`);
  return result.bytes;
}
const CLEAN_PNG = await cleaned(VALID_PNG, "image/png");
const digestOf = (bytes: Uint8Array): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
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
  const media = studioMediaOver(db, memory);
  const rt = { db, clock: () => NOW, leaseMs: 1000, maxClockSkewMs: 0, media } as unknown as StudioRuntime;
  return { db, rt, runtime, memory, sent, setPrice(value: number) { price = value; } };
}

const ownerOptions = { authority: personAccountAuthority, clock: () => NOW };
const verifier = {
  async verify({ response }: { response: Json }) {
    if (response !== "passkey-ok") throw new Error("invalid assertion");
    return { credentialId: "test-passkey" };
  },
};

async function uploadPng(w: World) {
  return storeStudioLibraryUpload(w.rt, ACCOUNT, { name: "Reference.png", declaredType: "image/png", bytes: VALID_PNG }, OWNER, ownerFence, DECLARATION);
}
async function makeHost(w: World, file: { readonly artifactId: string; readonly digest: string }) {
  return makeStudioFreeformAsset(w.rt, ACCOUNT, { token: "make-host-1", holderId: "own", kind: "characters-voices", name: "Host", words: "A host in a blue coat.", file }, OWNER, ownerFence);
}
async function decide(w: World, actionId: string, kind: "approve_asset_fee" | "decline_asset_fee", maximumMicros: number) {
  const prepared = await prepareOwnerAct(w.db, ACCOUNT, { actor: OWNER, act: { kind, actionId, revision: 1, maximumMicros } }, ownerOptions);
  await recordOwnerAct(w.db, ACCOUNT, { actor: OWNER, challengeId: prepared.challengeId, response: "passkey-ok" }, { ...ownerOptions, verifier });
}

async function withdrawGrant(w: World, recordId: string) {
  const prepared = await prepareOwnerAct(w.db, ACCOUNT, { actor: OWNER, act: { kind: "withdraw_rights_grant", layer: OWN_LAYER, recordId } }, ownerOptions);
  await recordOwnerAct(w.db, ACCOUNT, { actor: OWNER, challengeId: prepared.challengeId, response: "passkey-ok" }, { ...ownerOptions, verifier });
}

/** The studio's media store over one database and one artifact memory: the same bytes the runtime later verifies. The guard reaches the registry write, as the real store passes it. */
function studioMediaOver(db: StateDatabase, memory: MemoryArtifacts) {
  return { store: { put: (owner: { readonly accountId: string; readonly productionId: string; readonly unitId: string; readonly operation: string }, bytes: Uint8Array, mediaType: string, guard?: ArtifactWriteGuard) => createOwnedArtifactStore({ accountId: owner.accountId, source: { productionId: owner.productionId, unitId: owner.unitId, operation: owner.operation }, state: db, store: memory, ...(guard === undefined ? {} : { guard }) }).put(bytes, mediaType) } };
}

/** A database whose first write to `path` throws inside its transaction, so that transaction does not commit. */
function failingWriteOnce(db: MemoryStateDatabase, path: string, message: string): StateDatabase {
  let armed = true;
  const guard = (target: string): void => {
    if (armed && target === path) { armed = false; throw new Error(message); }
  };
  return {
    get: db.get.bind(db),
    listActions: db.listActions.bind(db),
    transaction: <T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> => db.transaction((tx) => body({
      get: tx.get.bind(tx),
      create: (target, value) => { guard(target); tx.create(target, value); },
      set: (target, value) => { guard(target); tx.set(target, value); },
      delete: (target) => { guard(target); tx.delete(target); },
    })),
  };
}

/** A database whose first transaction that writes `path` commits, then throws to its caller: the response is lost. */
function lostResponseOnce(db: MemoryStateDatabase, path: string): StateDatabase {
  let armed = true;
  return {
    get: db.get.bind(db),
    listActions: db.listActions.bind(db),
    transaction: async <T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> => {
      let wrote = false;
      const result = await db.transaction((tx) => body({
        get: tx.get.bind(tx),
        create: (target, value) => { wrote ||= target === path; tx.create(target, value); },
        set: (target, value) => { wrote ||= target === path; tx.set(target, value); },
        delete: (target) => { tx.delete(target); },
      }));
      if (armed && wrote) { armed = false; throw new Error("the response was lost"); }
      return result;
    },
  };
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
      await expect(storeStudioLibraryUpload(rt, ACCOUNT, { name: "file", declaredType, bytes: PNG }, OWNER, ownerFence, DECLARATION)).rejects.toMatchObject({ code: "unsupported_type" });
    }
  });

  test("refuses bytes that do not match the declared type, empty files and oversized files", async () => {
    const rt = { db: new MemoryStateDatabase(), clock: () => NOW, leaseMs: 1000 } as unknown as StudioRuntime;
    await expect(storeStudioLibraryUpload(rt, ACCOUNT, { name: "renamed.png", declaredType: "image/png", bytes: Buffer.from("<svg></svg>") }, OWNER, ownerFence, DECLARATION)).rejects.toMatchObject({ code: "invalid_file" });
    await expect(storeStudioLibraryUpload(rt, ACCOUNT, { name: "empty.png", declaredType: "image/png", bytes: new Uint8Array() }, OWNER, ownerFence, DECLARATION)).rejects.toMatchObject({ code: "invalid_file" });
    const oversized = new Uint8Array(20 * 1024 * 1024 + 1);
    oversized.set(PNG);
    await expect(storeStudioLibraryUpload(rt, ACCOUNT, { name: "big.png", declaredType: "image/png", bytes: oversized }, OWNER, ownerFence, DECLARATION)).rejects.toMatchObject({ code: "too_large" });
  });

  test("refuses a valid signature followed by an SVG or a script, as every declared type, and stores none of it", async () => {
    const w = await world();
    const bodies: { readonly type: string; readonly bytes: Buffer }[] = [
      { type: "image/png", bytes: Buffer.concat([PNG_SIGNATURE, SVG_BODY]) },
      { type: "image/png", bytes: Buffer.concat([VALID_PNG, SVG_BODY]) },
      { type: "image/jpeg", bytes: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), SVG_BODY]) },
      { type: "image/jpeg", bytes: Buffer.concat([realJpeg(), SVG_BODY]) },
      { type: "image/webp", bytes: Buffer.concat([realWebp(), SVG_BODY]) },
    ];
    for (const { type, bytes } of bodies) {
      await expect(storeStudioLibraryUpload(w.rt, ACCOUNT, { name: "disguised", declaredType: type, bytes }, OWNER, ownerFence, DECLARATION)).rejects.toMatchObject({ code: "invalid_file" });
      expect(await w.db.get(hostedArtifactPath(ACCOUNT, digestOf(bytes)))).toBeNull();
    }
  });

  test("keeps a PNG, a JPEG and a WebP as clean PNGs: the library stores the picture written again, never the bytes that arrived", async () => {
    const w = await world();
    for (const [type, bytes] of [["image/png", VALID_PNG], ["image/jpeg", realJpeg()], ["image/webp", realWebp()]] as const) {
      const clean = await cleaned(bytes, type);
      const file = await storeStudioLibraryUpload(w.rt, ACCOUNT, { name: "clean", declaredType: type, bytes }, OWNER, ownerFence, DECLARATION);
      expect(file).toMatchObject({ format: "studio-library-file-v1", mediaType: "image/png", bytes: clean.length, digest: digestOf(clean) });
      expect(Buffer.from(w.memory.bytesOf(file.digest).bytes).equals(Buffer.from(clean))).toBe(true);
      if (type !== "image/png") expect(await w.db.get(hostedArtifactPath(ACCOUNT, digestOf(bytes)))).toBeNull();
    }
  });

  test("what the library stores holds none of the picture's comment or metadata, and an animation is stored as its still", async () => {
    const w = await world();
    const noisy = validPng(4, 3, { extra: [pngChunk("tEXt", Buffer.from("Comment\0secret-comment")), pngChunk("pHYs", Buffer.from([0, 0, 0x0b, 0x13, 0, 0, 0x0b, 0x13, 1]))] });
    const file = await storeStudioLibraryUpload(w.rt, ACCOUNT, { name: "noisy.png", declaredType: "image/png", bytes: noisy }, OWNER, ownerFence, DECLARATION);
    const bytes = w.memory.bytesOf(file.digest).bytes;
    expect(Buffer.from(bytes).includes("secret-comment")).toBe(false);
    expect(pngChunkTypes(bytes).every((type) => type === "IHDR" || type === "IDAT" || type === "IEND")).toBe(true);
    const animated = await storeStudioLibraryUpload(w.rt, ACCOUNT, { name: "animated.png", declaredType: "image/png", bytes: ANIMATED_PNG }, OWNER, ownerFence, DECLARATION);
    const still = pngChunkTypes(w.memory.bytesOf(animated.digest).bytes);
    expect(still).not.toContain("acTL");
    expect(still).not.toContain("fdAT");
    expect(still.every((type) => type === "IHDR" || type === "IDAT" || type === "IEND")).toBe(true);
  });

  test("keeps a verified upload in the library with its type, and the file record names it", async () => {
    const w = await world();
    const file = await uploadPng(w);
    expect(file).toMatchObject({ format: "studio-library-file-v1", mediaType: "image/png", name: "Reference.png" });
    expect(await w.db.get(studioLibraryFilePath(ACCOUNT, file.artifactId))).toEqual(file);
  });

  test("the first upload creates the owner's library when none exists", async () => {
    const db = new MemoryStateDatabase();
    await db.transaction(async (tx) => tx.create("fixture/owner", { accountId: ACCOUNT, active: true }));
    const rt = { db, clock: () => NOW, leaseMs: 1000, maxClockSkewMs: 0, media: studioMediaOver(db, new MemoryArtifacts()) } as unknown as StudioRuntime;
    const file = await storeStudioLibraryUpload(rt, ACCOUNT, { name: "Reference.png", declaredType: "image/png", bytes: VALID_PNG }, OWNER, ownerFence, DECLARATION);
    expect(file).toMatchObject({ format: "studio-library-file-v1", mediaType: "image/png" });
    expect(isStudioLibrary(await db.get<Production>(hostedProductionPath(ACCOUNT, ADDRESS.productionId)))).toBe(true);
  });

  test("two identical first uploads at once both succeed, with one artifact and one revision", async () => {
    const w = await world();
    const [first, second] = await Promise.all([uploadPng(w), uploadPng(w)]);
    expect(second).toEqual(first);
    expect((await readStudioArtifact(w.db, { accountId: ACCOUNT, productionId: ADDRESS.productionId, artifactId: first.artifactId }))?.pointer.revision).toBe(1);
    expect(await w.db.get(studioArtifactRevisionPath(ACCOUNT, ADDRESS.productionId, first.artifactId, 2))).toBeNull();
  });
});

describe("an upload is fenced by the owner's live standing", () => {
  const artifactId = `source/library/${digestOf(CLEAN_PNG).slice("sha256:".length, "sha256:".length + 24)}`;
  const recordPath = studioLibraryFilePath(ACCOUNT, artifactId);
  const pointerPath = studioArtifactPointerPath(ACCOUNT, ADDRESS.productionId, artifactId);
  const grantPath = hostedArtifactProductionGrantPath(ACCOUNT, digestOf(CLEAN_PNG), ADDRESS.productionId);
  const revoke = (db: MemoryStateDatabase) => db.transaction(async (tx) => tx.set("fixture/owner", { accountId: ACCOUNT, active: false }));
  const upload = (rt: StudioRuntime) => storeStudioLibraryUpload(rt, ACCOUNT, { name: "Reference.png", declaredType: "image/png", bytes: VALID_PNG }, OWNER, ownerFence, DECLARATION);
  /** A database that revokes the owner right after the first transaction that wrote a path the matcher names commits. */
  function revokingAfterWrite(db: MemoryStateDatabase, writes: (path: string) => boolean): StateDatabase {
    let armed = true;
    return {
      get: db.get.bind(db), listActions: db.listActions.bind(db),
      transaction: async <T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> => {
        let wrote = false;
        const result = await db.transaction((tx) => body({
          get: tx.get.bind(tx),
          create: (path, value) => { wrote ||= writes(path); tx.create(path, value); },
          set: (path, value) => { wrote ||= writes(path); tx.set(path, value); },
          delete: tx.delete.bind(tx),
        }));
        if (armed && wrote) { armed = false; await revoke(db); }
        return result;
      },
    };
  }
  const nothingCommitted = async (db: MemoryStateDatabase) => {
    for (const path of [hostedArtifactPath(ACCOUNT, digestOf(CLEAN_PNG)), grantPath, pointerPath, recordPath]) expect(await db.get(path)).toBeNull();
  };

  test("an owner revoked before the first write commits nothing: no library, grant, artifact or file record", async () => {
    const db = new MemoryStateDatabase();
    await db.transaction(async (tx) => tx.create("fixture/owner", { accountId: ACCOUNT, active: false }));
    const rt = { db, clock: () => NOW, leaseMs: 1000, maxClockSkewMs: 0, media: studioMediaOver(db, new MemoryArtifacts()) } as unknown as StudioRuntime;
    await expect(upload(rt)).rejects.toMatchObject({ code: "not_found" });
    expect(await db.get(hostedProductionPath(ACCOUNT, ADDRESS.productionId))).toBeNull();
    await nothingCommitted(db);
  });

  test("a revocation that lands after the library exists and before the grant commits nothing", async () => {
    const w = await world();
    // The library exists, so the first write the upload makes is the media registry's. Revoking just before it is what the fence inside it must catch.
    const store = w.rt.media!.store;
    const put = store.put.bind(store);
    store.put = async (...args: Parameters<typeof put>) => { await revoke(w.db); return put(...args); };
    await expect(upload(w.rt)).rejects.toMatchObject({ code: "not_found" });
    await nothingCommitted(w.db);
  });

  test("a revocation after the grant commits refuses the artifact and the file record", async () => {
    const w = await world();
    const raced = revokingAfterWrite(w.db, (path) => path === grantPath);
    const rt = { ...w.rt, db: raced, media: studioMediaOver(raced, new MemoryArtifacts()) } as unknown as StudioRuntime;
    await expect(upload(rt)).rejects.toMatchObject({ code: "not_found" });
    // The grant committed while the owner stood. Nothing after the revocation did.
    expect(await w.db.get(grantPath)).not.toBeNull();
    expect(await w.db.get(pointerPath)).toBeNull();
    expect(await w.db.get(recordPath)).toBeNull();
  });

  test("a revocation after the artifact commits refuses the file record", async () => {
    const w = await world();
    const raced = revokingAfterWrite(w.db, (path) => path === pointerPath);
    const rt = { ...w.rt, db: raced, media: studioMediaOver(raced, new MemoryArtifacts()) } as unknown as StudioRuntime;
    await expect(upload(rt)).rejects.toMatchObject({ code: "not_found" });
    expect(await w.db.get(pointerPath)).not.toBeNull();
    expect(await w.db.get(recordPath)).toBeNull();
  });
});

describe("an upload publishes no bytes before the owner's fence passes", () => {
  const BUCKET = "asset-upload-fence";
  const hex = digestOf(CLEAN_PNG).slice("sha256:".length);
  const objectName = `${STUDIO_MEDIA_PREFIX}/sha256/${hex.slice(0, 2)}/${hex}`;
  const artifactId = `source/library/${hex.slice(0, 24)}`;
  const kept = [hostedArtifactPath(ACCOUNT, digestOf(CLEAN_PNG)), hostedArtifactProductionGrantPath(ACCOUNT, digestOf(CLEAN_PNG), ADDRESS.productionId), studioArtifactPointerPath(ACCOUNT, ADDRESS.productionId, artifactId), studioLibraryFilePath(ACCOUNT, artifactId)];
  const revoke = (db: MemoryStateDatabase) => db.transaction(async (tx) => tx.set("fixture/owner", { accountId: ACCOUNT, active: false }));
  const upload = (rt: StudioRuntime) => storeStudioLibraryUpload(rt, ACCOUNT, { name: "Reference.png", declaredType: "image/png", bytes: VALID_PNG }, OWNER, ownerFence, DECLARATION);
  /** The real media store over an in-memory bucket, so what an upload published is read back from the storage driver itself. */
  async function realStore() {
    const w = await world();
    const driver = new MemoryGcsStorageDriver();
    const directory = await mkdtemp(join(tmpdir(), "asset-upload-fence-"));
    const store = createStudioMediaStore({ db: w.db, bucket: BUCKET, driver, cacheDir: directory, probe: async () => ({ durationSeconds: 1 }), clock: () => NOW });
    const rt = { ...w.rt, media: { store, tool: null, jobs: { start: async () => false }, notify: async () => {} } } as unknown as StudioRuntime;
    return {
      db: w.db, driver, store, rt,
      published: async () => (await driver.list(BUCKET, { prefix: "", limit: 1000 })).map((object) => object.name),
      done: async () => { await store.dispose?.(); await rm(directory, { recursive: true, force: true }); },
    };
  }

  test("an owner revoked after the library check and before the object is written publishes nothing: the bucket holds no object", async () => {
    const s = await realStore();
    try {
      const put = s.store.put.bind(s.store);
      s.store.put = async (...args: Parameters<typeof put>) => { await revoke(s.db); return put(...args); };
      await expect(upload(s.rt)).rejects.toMatchObject({ code: "not_found" });
      expect(await s.published()).toEqual([]);
      for (const path of kept) expect(await s.db.get(path)).toBeNull();
    } finally { await s.done(); }
  });

  test("an owner revoked after the send permit is armed and before the wire is refused at the send edge, and the bucket holds no object", async () => {
    const s = await realStore();
    try {
      const guardedUpload = s.driver.guardedUpload.bind(s.driver);
      let reached = false;
      s.driver.guardedUpload = async (...args: Parameters<typeof guardedUpload>) => { reached = true; await revoke(s.db); return guardedUpload(...args); };
      await expect(upload(s.rt)).rejects.toMatchObject({ code: "not_found" });
      expect(reached).toBe(true);
      expect(await s.published()).toEqual([]);
      for (const path of kept) expect(await s.db.get(path)).toBeNull();
    } finally { await s.done(); }
  });

  test("an owner who stands has the cleaned picture written once through the guarded write, and the same picture again writes nothing", async () => {
    const s = await realStore();
    try {
      const guardedUpload = s.driver.guardedUpload.bind(s.driver);
      let writes = 0;
      s.driver.guardedUpload = async (...args: Parameters<typeof guardedUpload>) => { writes++; return guardedUpload(...args); };
      const first = await upload(s.rt);
      expect(first).toMatchObject({ digest: digestOf(CLEAN_PNG), mediaType: "image/png", bytes: CLEAN_PNG.length });
      expect(await s.published()).toEqual([objectName, `${objectName}.meta.json`]);
      expect(Buffer.from((await s.driver.download(BUCKET, objectName))!.bytes).equals(Buffer.from(CLEAN_PNG))).toBe(true);
      expect(writes).toBe(1);
      expect(await upload(s.rt)).toEqual(first);
      expect(await s.published()).toEqual([objectName, `${objectName}.meta.json`]);
      expect(writes).toBe(1);
    } finally { await s.done(); }
  });
});

describe("the charge sentence of a failed make", () => {
  const approved = "You approved at most $0.0398.";
  const words = (...rows: { readonly basis: string | null; readonly spentMicros: number }[]) => studioChargeWords(39_800, rows);
  test("says what was approved and what was charged as two facts, in each state the charge can be in", () => {
    expect(words()).toBe(`${approved} Nothing was sent, so nothing was charged.`);
    expect(words({ basis: "pending", spentMicros: 0 })).toBe(`${approved} The provider's charge is not settled yet.`);
    expect(words({ basis: null, spentMicros: 0 })).toBe(`${approved} The provider's charge is not settled yet.`);
    expect(words({ basis: "provisional", spentMicros: 35_000 })).toBe(`${approved} The charge so far is $0.0350, from the listed rate, until the provider's bill settles it.`);
    expect(words({ basis: "write_off", spentMicros: 39_800 })).toBe(`${approved} The charge was settled at the amount reserved, $0.0398.`);
    expect(words({ basis: "actual", spentMicros: 35_000 })).toBe(`${approved} The provider charged $0.0350.`);
    expect(words({ basis: "actual", spentMicros: 0 })).toBe(`${approved} Nothing was charged.`);
  });

  test("an unverified write-off is the studio's record, not a charge: it says the amount was recorded and the provider's charge is not confirmed", () => {
    const sentence = words({ basis: "unverified", spentMicros: 39_800 });
    expect(sentence).toBe(`${approved} The studio recorded $0.0398 when the owner wrote it off without confirmation. Whether the provider charged that amount is not confirmed.`);
    expect(sentence).not.toContain("was charged");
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

  test("a make record that fails to write leaves no request, no slot, no action and no record, and the next make proceeds", async () => {
    const probe = await world();
    const probeMade = await makeHost(probe, await uploadPng(probe));
    const w = await world();
    const file = await uploadPng(w);
    const failing = { ...w.rt, db: failingWriteOnce(w.db, studioAssetMakePath(ACCOUNT, "own", "host"), "the make record did not write") } as unknown as StudioRuntime;
    await expect(makeStudioFreeformAsset(failing, ACCOUNT, { token: "make-host-1", holderId: "own", kind: "characters-voices", name: "Host", words: "A host in a blue coat.", file }, OWNER, ownerFence)).rejects.toThrow("the make record did not write");
    expect(await w.db.get(studioAssetGenerationRequestPath(ACCOUNT, probeMade.requestId))).toBeNull();
    expect(await w.db.get(studioAssetGenerationSlotPath(ACCOUNT, { kind: "project", projectId: "own" }, "cast"))).toBeNull();
    expect(await w.db.get(hostedActionPath(ACCOUNT, probeMade.actionId))).toBeNull();
    expect(await readStudioAssetMaking(w.db, ACCOUNT, probeMade.asset)).toBeNull();
    const second = await makeStudioFreeformAsset(w.rt, ACCOUNT, { token: "make-host-2", holderId: "own", kind: "characters-voices", name: "Host", words: "A host in a blue coat.", file }, OWNER, ownerFence);
    expect(await readStudioAssetMaking(w.db, ACCOUNT, second.asset)).toMatchObject({ status: "pricing", held: null });
  });

  test("after a make, the make record, the request, the slot and the action agree", async () => {
    const w = await world();
    const made = await makeHost(w, await uploadPng(w));
    expect(await readStudioAssetMaking(w.db, ACCOUNT, made.asset)).toMatchObject({ status: "pricing", held: null, record: { requestId: made.requestId, actionId: made.actionId } });
    expect(await w.db.get(studioAssetGenerationRequestPath(ACCOUNT, made.requestId))).toMatchObject({ status: "active", actionId: made.actionId });
    expect(await w.db.get(studioAssetGenerationSlotPath(ACCOUNT, { kind: "project", projectId: "own" }, "cast"))).toMatchObject({ requestId: made.requestId });
    expect(await w.db.get(hostedActionPath(ACCOUNT, made.actionId))).toMatchObject({ status: "pending" });
  });

  test("a lost response after the commit replays the same make: the same ids come back and the record still reads", async () => {
    const w = await world();
    const file = await uploadPng(w);
    const lossy = { ...w.rt, db: lostResponseOnce(w.db, studioAssetMakePath(ACCOUNT, "own", "host")) } as unknown as StudioRuntime;
    const first = await makeStudioFreeformAsset(lossy, ACCOUNT, { token: "make-host-1", holderId: "own", kind: "characters-voices", name: "Host", words: "A host in a blue coat.", file }, OWNER, ownerFence);
    const replayed = await makeHost(w, file);
    expect(replayed).toEqual(first);
    expect(await readStudioAssetMaking(w.db, ACCOUNT, first.asset)).toMatchObject({ status: "pricing", record: { requestId: first.requestId, actionId: first.actionId } });
  });
});

describe("an upload records the owner's declaration as their source licence for the file", () => {
  const input = { name: "Reference.png", declaredType: "image/png", bytes: VALID_PNG };
  const artifactId = `source/library/${digestOf(CLEAN_PNG).slice("sha256:".length, "sha256:".length + 24)}`;
  const grantsOf = (db: StateDatabase) => listStudioRights(db, ACCOUNT, [OWN_LAYER]);
  /** A database that refuses every write to a rights record, so a grant cannot be written inside the transaction that needs it. */
  function refusingRights(db: MemoryStateDatabase): StateDatabase {
    const guard = (path: string): void => { if (path.includes("/rightsRecords/")) throw new Error("the grant did not write"); };
    return {
      get: db.get.bind(db), listActions: db.listActions.bind(db),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> => db.transaction((tx) => body({
        get: tx.get.bind(tx),
        create: (path, value) => { guard(path); tx.create(path, value); },
        set: (path, value) => { guard(path); tx.set(path, value); },
        delete: tx.delete.bind(tx),
      })),
    };
  }

  test("records one active source licence for the file, at the place it is added for, and keeps the owner's words beside it", async () => {
    const w = await world();
    const file = await uploadPng(w);
    const grants = await grantsOf(w.db);
    expect(grants).toEqual([expect.objectContaining({ kind: "source_licence", subject: file.digest, scope: "project", scopeId: "own", status: "active", cites: null, terms: { commercialUse: "allowed" }, recordedBy: { kind: "person", accountId: ACCOUNT } })]);
    const evidence = await w.db.get<Json>(studioLibraryRightsPath(ACCOUNT, "own", grants[0]!.useId));
    expect(evidence).toEqual({ format: "studio-library-rights-v1", subject: file.digest, holderId: "own", basis: "licensed", where: "Invoice 1042", commercialEditing: true });
    expect(studioDigest(evidence as Json)).toBe(grants[0]!.evidenceDigest);
  });

  test("refuses a picture with no declaration, one that does not say the rights allow commercial editing, an unknown basis, words that are too long or a place that is not there, and keeps nothing", async () => {
    const w = await world();
    await expect(storeStudioLibraryUpload(w.rt, ACCOUNT, input, OWNER, ownerFence, null)).rejects.toMatchObject({ code: "rights_required" });
    await expect(storeStudioLibraryUpload(w.rt, ACCOUNT, input, OWNER, ownerFence, { ...DECLARATION, commercialEditing: false })).rejects.toMatchObject({ code: "rights_required" });
    const { commercialEditing: _unsaid, ...unsaid } = DECLARATION;
    await expect(storeStudioLibraryUpload(w.rt, ACCOUNT, input, OWNER, ownerFence, unsaid as never)).rejects.toMatchObject({ code: "rights_required" });
    await expect(storeStudioLibraryUpload(w.rt, ACCOUNT, input, OWNER, ownerFence, { ...DECLARATION, basis: "owned" } as never)).rejects.toMatchObject({ code: "invalid_body" });
    await expect(storeStudioLibraryUpload(w.rt, ACCOUNT, input, OWNER, ownerFence, { ...DECLARATION, where: "x".repeat(301) })).rejects.toMatchObject({ code: "invalid_body" });
    await expect(storeStudioLibraryUpload(w.rt, ACCOUNT, input, OWNER, ownerFence, { ...DECLARATION, holderId: "p_missing" })).rejects.toMatchObject({ code: "holder_unavailable" });
    expect(await w.db.get(studioLibraryFilePath(ACCOUNT, artifactId))).toBeNull();
    expect(await w.db.get(hostedArtifactPath(ACCOUNT, digestOf(CLEAN_PNG)))).toBeNull();
    expect(await grantsOf(w.db)).toEqual([]);
  });

  test("the file's record and its grant commit together: a grant that cannot be written leaves no file record", async () => {
    const w = await world();
    const refusing = refusingRights(w.db);
    const rt = { ...w.rt, db: refusing, media: studioMediaOver(refusing, w.memory) } as unknown as StudioRuntime;
    await expect(storeStudioLibraryUpload(rt, ACCOUNT, input, OWNER, ownerFence, DECLARATION)).rejects.toThrow("the grant did not write");
    expect(await w.db.get(studioLibraryFilePath(ACCOUNT, artifactId))).toBeNull();
    expect(await grantsOf(w.db)).toEqual([]);
  });

  test("the same declaration of the same file is one grant; once withdrawn it is recorded again as a new one, and another declaration is another", async () => {
    const w = await world();
    await Promise.all([uploadPng(w), uploadPng(w)]);
    const [first] = await grantsOf(w.db);
    expect(await grantsOf(w.db)).toHaveLength(1);
    await withdrawGrant(w, first!.useId);
    await uploadPng(w);
    const again = await grantsOf(w.db);
    expect(again.map((grant) => grant.status).sort()).toEqual(["active", "withdrawn"]);
    expect(new Set(again.map((grant) => grant.useId)).size).toBe(2);
    await storeStudioLibraryUpload(w.rt, ACCOUNT, input, OWNER, ownerFence, { ...DECLARATION, basis: "made", where: null });
    expect(await grantsOf(w.db)).toHaveLength(3);
  });

  test("a withdrawal that lands while a repeat upload is in flight is not undone by it: the upload is refused, no new grant is recorded, and the person declares again deliberately", async () => {
    const w = await world();
    await uploadPng(w);
    const [grant] = await grantsOf(w.db);
    const store = w.rt.media!.store;
    const put = store.put.bind(store);
    // The owner withdraws the grant after the repeat upload began, between its media write and the transaction that records its grant.
    store.put = async (...args: Parameters<typeof put>) => {
      const stored = await put(...args);
      await withdrawGrant(w, grant!.useId);
      return stored;
    };
    await expect(uploadPng(w)).rejects.toMatchObject({ code: "rights_moved" });
    expect((await grantsOf(w.db)).map((entry) => entry.status)).toEqual(["withdrawn"]);
    store.put = put;
    await uploadPng(w);
    expect((await grantsOf(w.db)).map((entry) => entry.status).sort()).toEqual(["active", "withdrawn"]);
  });

  test("a withdrawal that lands while the picture is being decoded is not undone either: what stood withdrawn was read before the decode", async () => {
    const w = await world();
    await uploadPng(w);
    const [grant] = await grantsOf(w.db);
    duringDecode.hook = () => withdrawGrant(w, grant!.useId);
    await expect(uploadPng(w)).rejects.toMatchObject({ code: "rights_moved" });
    expect(duringDecode.hook).toBeNull();
    expect((await grantsOf(w.db)).map((entry) => entry.status)).toEqual(["withdrawn"]);
    await uploadPng(w);
    expect((await grantsOf(w.db)).map((entry) => entry.status).sort()).toEqual(["active", "withdrawn"]);
  });

  test("a withdrawal that lands while the place is being looked up is not undone either: what stood withdrawn was read before the lookup", async () => {
    const w = await world();
    await uploadPng(w);
    const [grant] = await grantsOf(w.db);
    let armed = true;
    const looking: StateDatabase = {
      get: async <T>(path: string): Promise<T | null> => {
        if (armed && path === studioProjectsPath(ACCOUNT)) {
          armed = false;
          await withdrawGrant(w, grant!.useId);
        }
        return w.db.get<T>(path);
      },
      listActions: w.db.listActions.bind(w.db),
      transaction: w.db.transaction.bind(w.db),
    };
    const rt = { ...w.rt, db: looking, media: studioMediaOver(looking, w.memory) } as unknown as StudioRuntime;
    await expect(storeStudioLibraryUpload(rt, ACCOUNT, input, OWNER, ownerFence, DECLARATION)).rejects.toMatchObject({ code: "rights_moved" });
    expect(armed).toBe(false);
    expect((await grantsOf(w.db)).map((entry) => entry.status)).toEqual(["withdrawn"]);
  });

  test("a first upload that races an identical upload whose grant is then withdrawn is refused too: it never records a grant the owner withdrew after it began", async () => {
    const w = await world();
    const store = w.rt.media!.store;
    const put = store.put.bind(store);
    let landed = false;
    store.put = async (...args: Parameters<typeof put>) => {
      const stored = await put(...args);
      if (!landed) {
        landed = true;
        // An identical upload completes first and its grant is withdrawn before this one records anything.
        await storeStudioLibraryUpload({ ...w.rt, media: studioMediaOver(w.db, w.memory) } as unknown as StudioRuntime, ACCOUNT, input, OWNER, ownerFence, DECLARATION);
        await withdrawGrant(w, (await grantsOf(w.db))[0]!.useId);
      }
      return stored;
    };
    await expect(uploadPng(w)).rejects.toMatchObject({ code: "rights_moved" });
    store.put = put;
    expect((await grantsOf(w.db)).map((entry) => entry.status)).toEqual(["withdrawn"]);
  });

  test("a paid make from a declared picture is quoted, and once the owner withdraws the licence it is held with the sentence and nothing is sent", async () => {
    const w = await world();
    const made = await makeHost(w, await uploadPng(w));
    await advanceStudioMediaJob(w.db, ADDRESS, made.actionId, w.runtime);
    expect(await readStudioAssetMaking(w.db, ACCOUNT, made.asset)).toMatchObject({ status: "quote" });
    const [grant] = await grantsOf(w.db);
    await withdrawGrant(w, grant!.useId);
    await advanceStudioMediaJob(w.db, ADDRESS, made.actionId, w.runtime);
    expect(await readStudioAssetMaking(w.db, ACCOUNT, made.asset)).toMatchObject({ status: "held", held: expect.stringContaining("was withdrawn") });
    expect(w.sent).toHaveLength(0);
  });
});
