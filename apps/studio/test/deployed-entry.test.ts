import { describe, expect, test } from "bun:test";
import { createServer } from "node:http";
import { createHash, generateKeyPairSync } from "node:crypto";
import { Readable } from "node:stream";
import type { Storage } from "@google-cloud/storage";
import type { ArtifactDigest } from "../../../packages/core/src/domain.ts";
import { MemoryGcsStorageDriver } from "../../../packages/core/src/gcs-driver.ts";
import { GcsArtifactStore } from "../../../packages/core/src/gcs-store.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { STUDIO_AUTH_ACTIVATION_PATH } from "../server/auth-database-uid.ts";
import { studioDatabaseIdentity } from "../../../packages/pipeline/src/hosted/studio/hold-writer-cutover.ts";
import type { StateDatabase } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { createStudioServer, studioRuntimeOf } from "../server/app.ts";
import { readDeployedConfig } from "../server/config.ts";
import type { StudioSecretReader } from "../server/deps.ts";
import { studioCookieName, type StudioRouteModule } from "../server/http.ts";
import { startDeployedStudio, type DeployedInjection, type DeployedStudio } from "../server/main.ts";
import { createLocalSweeper, type StudioLocalSweeper } from "../server/local-sweeper.ts";
import { MASTER, PUBLIC_ORIGIN, REVISION, RESEND, deployedEnv, type Env } from "./deployed-env.ts";
import { closeServer, listenLoopback, loopbackRequest, testDeps } from "./support.ts";
import { testBundleDirectory } from "./bundle.ts";

const MASTER_BYTES = Buffer.alloc(32, 7);
const RESEND_KEY = "re_test_fake_key";
const BUNDLE = testBundleDirectory();
const MAIL_FROM = "Baklot Studio <sign-in@baklot.ai>";

interface FakeSecrets extends StudioSecretReader {
  readonly accessed: string[];
}

/** A Secret Manager fake: it records every version read and answers from the given values. */
function fakeSecrets(values: Readonly<Record<string, Uint8Array>>): FakeSecrets {
  const accessed: string[] = [];
  return {
    accessed,
    async access(name) {
      accessed.push(name);
      const value = values[name];
      if (value === undefined) throw new Error(`no fake secret ${name}`);
      return value;
    },
  };
}

/** The Firestore fake at the store seam: the project and database it was opened with. */
interface FakeFirestore {
  readonly opened: Array<{ projectId: string; databaseId: string }>;
  readonly openDatabase: DeployedInjection["openDatabase"];
}

function fakeFirestore(): FakeFirestore {
  const opened: Array<{ projectId: string; databaseId: string }> = [];
  return {
    opened,
    openDatabase: (projectId: string, databaseId: string): StateDatabase => {
      opened.push({ projectId, databaseId });
      return new MemoryStateDatabase();
    },
  };
}

/** A loopback port nothing listens on, so the deployed entry can bind it. */
async function freePort(): Promise<number> {
  const probe = createServer();
  const port = await listenLoopback(probe);
  await closeServer(probe);
  return port;
}

async function deployedWith(env: Env, secrets: FakeSecrets, firestore: FakeFirestore): Promise<DeployedStudio> {
  return startDeployedStudio({ ...env, STUDIO_BUNDLE_DIR: await BUNDLE }, { openDatabase: firestore.openDatabase, secrets });
}

describe("studio deployed entry", () => {
  test("the configured auth UID must match the actual database before the store or secrets open", async () => {
    const uid = "11111111-1111-4111-8111-111111111111";
    const env = deployedEnv({ PORT: String(await freePort()), STUDIO_BUNDLE_DIR: await BUNDLE, STUDIO_FIRESTORE_DATABASE_UID: uid, STUDIO_AUTH_GLOBAL_LIMIT: "20", STUDIO_AUTH_GLOBAL_WINDOW_MS: "60000" });
    const secrets = fakeSecrets({ [MASTER]: MASTER_BYTES });
    const firestore = fakeFirestore();
    await expect(startDeployedStudio(env, {
      openDatabase: firestore.openDatabase, secrets,
      readDatabaseUid: async () => "22222222-2222-4222-8222-222222222222",
    })).rejects.toThrow("STUDIO_FIRESTORE_DATABASE_UID does not match");
    expect(firestore.opened).toEqual([]);
    expect(secrets.accessed).toEqual([]);
    await expect(startDeployedStudio(env, { openDatabase: firestore.openDatabase, secrets })).rejects.toThrow("STUDIO_FIRESTORE_DATABASE_UID does not match");
    const active = new MemoryStateDatabase();
    await active.transaction(async (tx) => { tx.set(STUDIO_AUTH_ACTIVATION_PATH, { format: "studio-admission-activation-v1", databaseUid: uid }); });
    const studio = await startDeployedStudio(env, { openDatabase: () => active, secrets, readDatabaseUid: async () => uid });
    try { expect(studio.deps.databaseUid).toBe(uid); }
    finally { await studio.close(); }
    expect(() => readDeployedConfig({ ...env, STUDIO_FIRESTORE_DATABASE_UID: "invalid" })).toThrow("STUDIO_FIRESTORE_DATABASE_UID");
    expect(() => readDeployedConfig({ ...env, STUDIO_FIRESTORE_DATABASE_UID: "  " })).toThrow("STUDIO_FIRESTORE_DATABASE_UID");
  });

  test("an activated store cannot start a UID-off listener or a mismatched restored copy", async () => {
    const uid = "11111111-1111-4111-8111-111111111111";
    const copyUid = "22222222-2222-4222-8222-222222222222";
    const env = deployedEnv({ PORT: String(await freePort()), STUDIO_BUNDLE_DIR: await BUNDLE, STUDIO_AUTH_GLOBAL_LIMIT: "20", STUDIO_AUTH_GLOBAL_WINDOW_MS: "60000" });
    const secrets = fakeSecrets({ [MASTER]: MASTER_BYTES });
    const db = new MemoryStateDatabase();
    const start = (candidate: Env, actualUid: string) => startDeployedStudio(candidate, {
      openDatabase: () => db, secrets, readDatabaseUid: async () => actualUid,
    });
    await expect(start({ ...env, STUDIO_FIRESTORE_DATABASE_UID: uid }, uid)).rejects.toThrow("activation marker is missing");
    await db.transaction(async (tx) => { tx.set(STUDIO_AUTH_ACTIVATION_PATH, { format: "studio-admission-activation-v1", databaseUid: uid }); });
    await expect(start(env, uid)).rejects.toThrow("activation UID does not match");
    await expect(start({ ...env, STUDIO_FIRESTORE_DATABASE_UID: copyUid }, copyUid)).rejects.toThrow("activation UID does not match");
    await db.transaction(async (tx) => { tx.set(STUDIO_AUTH_ACTIVATION_PATH, { format: "invalid", databaseUid: uid }); });
    await expect(start(env, uid)).rejects.toThrow("invalid studio admission activation marker");
    expect(() => readDeployedConfig({ ...env, STUDIO_FIRESTORE_DATABASE_UID: uid, STUDIO_AUTH_GLOBAL_LIMIT: undefined })).toThrow("STUDIO_AUTH_GLOBAL_LIMIT");
    expect(() => readDeployedConfig({ ...env, STUDIO_FIRESTORE_DATABASE_UID: uid, STUDIO_AUTH_GLOBAL_LIMIT: "1" })).toThrow("at least 2");
    expect(secrets.accessed).toEqual([MASTER, MASTER, MASTER, MASTER]);
  });

  test("builds provider I/O only for configured media and broker, without a network call", async () => {
    let fetches = 0;
    const env = deployedEnv({
      PORT: String(await freePort()),
      STUDIO_BUNDLE_DIR: await BUNDLE,
      STUDIO_MEDIA_BUCKET: "studio-test-media",
      STUDIO_INSPECTION_URL: "https://inspection.example",
      STUDIO_MEDIA_JOB: "us-central1/studio-media",
      STUDIO_DELIVERY_JOB: "us-central1/studio-delivery",
      STUDIO_MEDIA_FETCH_URL: "https://broker.example",
      STUDIO_SWEEPER_EMAIL: "sweeper@example.com",
      STUDIO_QUOTE_MAX_AGE_MS: "600000",
    });
    const studio = await startDeployedStudio(env, {
      openDatabase: fakeFirestore().openDatabase,
      secrets: fakeSecrets({ [MASTER]: MASTER_BYTES }),
      mediaDriver: new MemoryGcsStorageDriver(),
      providerToken: async (audience) => {
        expect(audience).toBe("https://broker.example");
        return "fake-token";
      },
      vendorFetch: async (url, init) => {
        fetches++;
        expect(String(url)).toBe("https://broker.example/fetch");
        expect(init?.redirect).toBe("error");
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fake-token");
        expect(init?.body).toBe(JSON.stringify({ provider: "studio.fal", types: ["image/png"], url: "https://fal.media/result" }));
        const bytes = new Uint8Array([1, 2, 3]);
        return new Response(bytes, {
          headers: {
            "content-type": "image/png",
            "content-length": String(bytes.length),
            "x-backlot-digest": `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
          }
        });
      },
    });
    try {
      expect(studio.deps.media).toBeDefined();
      expect(studio.deps.providerIo).toBeDefined();
      expect(studio.deps.providerIo?.content).toBeInstanceOf(GcsArtifactStore);
      expect(studio.deps.providerIo?.content).toMatchObject({ bucket: "studio-test-media", prefix: "store-v2" });
      expect(studio.deps.sweeperEmail).toBe("sweeper@example.com");
      expect(studio.deps.pricing).toEqual({ quoteMaxAgeMs: 600000, trustedTariffKeys: {} });
      expect(fetches).toBe(0);
      const result = await studio.deps.providerIo!.fetch("studio.fal", "https://fal.media/result", ["image/png"], () => { });
      expect([...result.bytes]).toEqual([1, 2, 3]);
      expect(result.mediaType).toBe("image/png");
      expect(fetches).toBe(1);
    } finally {
      await studio.close();
    }
  });

  test("an injected vendor fetch cannot fall through to live token acquisition", async () => {
    let fetches = 0;
    const studio = await startDeployedStudio(deployedEnv({
      PORT: String(await freePort()),
      STUDIO_BUNDLE_DIR: await BUNDLE,
      STUDIO_MEDIA_BUCKET: "studio-test-media",
      STUDIO_INSPECTION_URL: "https://inspection.example",
      STUDIO_MEDIA_JOB: "us-central1/studio-media",
      STUDIO_DELIVERY_JOB: "us-central1/studio-delivery",
      STUDIO_MEDIA_FETCH_URL: "https://broker.example",
    }), {
      openDatabase: fakeFirestore().openDatabase,
      secrets: fakeSecrets({ [MASTER]: MASTER_BYTES }),
      mediaDriver: new MemoryGcsStorageDriver(),
      vendorFetch: async () => { fetches++; throw new Error("network refused"); },
    });
    try {
      await expect(studio.deps.providerIo!.fetch("studio.fal", "https://fal.media/result", ["image/png"], () => { }))
        .rejects.toThrow("Injected vendor fetch requires a broker token provider");
      expect(fetches).toBe(0);
    } finally {
      await studio.close();
    }
  });

  test("honors injected provider I/O without replacing the review media runtime", async () => {
    const driver = new MemoryGcsStorageDriver();
    const providerIo = {
      content: new GcsArtifactStore({ bucket: "studio-test-media", storageDriver: driver, prefix: "store-v2", immutableWrites: true }),
      sign: async () => ({ url: "https://example.test/signed", expiresAtMs: 123 }),
      fetch: async () => ({ bytes: new Uint8Array([1]), mediaType: "image/png" }),
    };
    const studio = await startDeployedStudio(deployedEnv({
      PORT: String(await freePort()),
      STUDIO_BUNDLE_DIR: await BUNDLE,
      STUDIO_MEDIA_BUCKET: "studio-test-media",
      STUDIO_INSPECTION_URL: "https://inspection.example",
      STUDIO_MEDIA_JOB: "us-central1/studio-media",
      STUDIO_DELIVERY_JOB: "us-central1/studio-delivery",
      STUDIO_MEDIA_FETCH_URL: "https://broker.example",
    }), {
      openDatabase: fakeFirestore().openDatabase,
      secrets: fakeSecrets({ [MASTER]: MASTER_BYTES }),
      mediaDriver: driver,
      providerIo,
    });
    try {
      expect(studio.deps.providerIo).toBe(providerIo);
      expect(studio.deps.media?.store).toBeDefined();
    } finally {
      await studio.close();
    }
  });

  test("provider input signing verifies bytes, pins generation and honors the lease", async () => {
    const bytes = Buffer.from("fake input bytes");
    const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}` as ArtifactDigest;
    const expectedPath = `store-v2/sha256/${digest.slice(7, 9)}/${digest.slice(7)}`;
    const files: Array<{ path: string; generation?: string }> = [];
    let signed = 0;
    const file = {
      getMetadata: async () => [{ generation: "42", size: String(bytes.length), contentType: "image/png", metadata: { digest, bytes: String(bytes.length), mediaType: "image/png" } }],
      createReadStream: () => Readable.from([bytes]),
      getSignedUrl: async (options: { expires: number; queryParams: { generation: string } }) => {
        expect(options.expires).toBe(11_000);
        expect(options.queryParams.generation).toBe("42");
        signed++;
        return ["https://storage.googleapis.com/studio-test-media/signed"];
      },
    };
    // The signer uses only bucket, file, metadata, stream and signing methods of Storage.
    const providerStorage = {
      bucket: (bucket: string) => {
        expect(bucket).toBe("studio-test-media");
        return {
          file: (path: string, options?: { generation: string }) => {
            files.push({ path, ...(options === undefined ? {} : { generation: options.generation }) });
            return file;
          }
        };
      },
    } as unknown as Storage;
    const studio = await startDeployedStudio(deployedEnv({
      PORT: String(await freePort()),
      STUDIO_BUNDLE_DIR: await BUNDLE,
      STUDIO_MEDIA_BUCKET: "studio-test-media",
      STUDIO_INSPECTION_URL: "https://inspection.example",
      STUDIO_MEDIA_JOB: "us-central1/studio-media",
      STUDIO_DELIVERY_JOB: "us-central1/studio-delivery",
      STUDIO_MEDIA_FETCH_URL: "https://broker.example",
    }), {
      openDatabase: fakeFirestore().openDatabase,
      secrets: fakeSecrets({ [MASTER]: MASTER_BYTES }),
      mediaDriver: new MemoryGcsStorageDriver(),
      providerStorage,
      clock: { now: () => 10_000 },
    });
    try {
      let checks = 0;
      const artifact = { digest, bytes: bytes.length, mediaType: "image/png", path: "/unused" };
      const output = await studio.deps.providerIo!.sign(artifact, 1_000, () => { checks++; });
      expect(output.expiresAtMs).toBe(11_000);
      expect(files).toEqual([{ path: expectedPath }, { path: expectedPath, generation: "42" }]);
      expect(signed).toBe(1);
      expect(checks).toBeGreaterThan(2);
      await expect(studio.deps.providerIo!.sign(artifact, 1_000, () => { throw new Error("lease lost"); })).rejects.toThrow("lease lost");
      expect(signed).toBe(1);
      expect(files).toHaveLength(2);
    } finally {
      await studio.close();
    }
  });

  test("with injected Firestore and Secret Manager fakes it reads the master once", async () => {
    const secrets = fakeSecrets({ [MASTER]: MASTER_BYTES });
    const firestore = fakeFirestore();
    const studio = await deployedWith(deployedEnv({ PORT: String(await freePort()) }), secrets, firestore);
    try {
      expect(secrets.accessed.filter((name) => name === MASTER)).toEqual([MASTER]);
      expect(Buffer.from(studio.deps.vaultMaster).equals(MASTER_BYTES)).toBe(true);
      expect(studio.deps.providerIo).toBeUndefined();
      expect(firestore.opened).toEqual([{ projectId: "backlot-studio", databaseId: "studio" }]);
    } finally {
      await studio.close();
    }
  });

  test("the deployed runtime names its store, the commit, image and rollout it serves and the operator's attestation key, and with no key, no image or no rollout it accepts no attestation", async () => {
    const holdKey = String(generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }));
    const image = `sha256:${"ab".repeat(32)}`;
    const rollout = "c0123456789ab-9000000001-1";
    const keyed = await deployedWith(deployedEnv({ PORT: String(await freePort()), STUDIO_HOLD_ATTESTATION_PUBLIC_KEY: holdKey, STUDIO_IMAGE_DIGEST: image, STUDIO_ROLLOUT_ID: rollout }), fakeSecrets({ [MASTER]: MASTER_BYTES }), fakeFirestore());
    const imageless = await deployedWith(deployedEnv({ PORT: String(await freePort()), STUDIO_HOLD_ATTESTATION_PUBLIC_KEY: holdKey, STUDIO_ROLLOUT_ID: rollout }), fakeSecrets({ [MASTER]: MASTER_BYTES }), fakeFirestore());
    const rolloutless = await deployedWith(deployedEnv({ PORT: String(await freePort()), STUDIO_HOLD_ATTESTATION_PUBLIC_KEY: holdKey, STUDIO_IMAGE_DIGEST: image }), fakeSecrets({ [MASTER]: MASTER_BYTES }), fakeFirestore());
    const bare = await deployedWith(deployedEnv({ PORT: String(await freePort()) }), fakeSecrets({ [MASTER]: MASTER_BYTES }), fakeFirestore());
    try {
      const database = studioDatabaseIdentity("backlot-studio", "studio");
      expect(studioRuntimeOf(keyed.deps).identity).toEqual({ database, sourceRevision: REVISION, imageDigest: image, rolloutId: rollout, attestationPublicKey: holdKey.trim() });
      expect(studioRuntimeOf(imageless.deps).identity).toEqual({ database, sourceRevision: REVISION, rolloutId: rollout, attestationPublicKey: holdKey.trim() });
      expect(studioRuntimeOf(rolloutless.deps).identity).toEqual({ database, sourceRevision: REVISION, imageDigest: image, attestationPublicKey: holdKey.trim() });
      expect(studioRuntimeOf(bare.deps).identity).toEqual({ database, sourceRevision: REVISION });
      // Every response of a runtime that knows its image and rollout carries them, beside the commit; one that does not know them reports none.
      const served = await loopbackRequest(keyed.port, { method: "GET", path: "/health" });
      expect({ revision: served.headers["x-studio-revision"], image: served.headers["x-studio-image"], rollout: served.headers["x-studio-rollout"] }).toEqual({ revision: REVISION, image, rollout });
      const unserved = await loopbackRequest(bare.port, { method: "GET", path: "/health" });
      expect({ revision: unserved.headers["x-studio-revision"], image: unserved.headers["x-studio-image"], rollout: unserved.headers["x-studio-rollout"] }).toEqual({ revision: REVISION, image: undefined, rollout: undefined });
      // No deployed environment variable sets the in-memory seam, so neither can open a hold through it.
      expect(studioRuntimeOf(keyed.deps).testOnlySimulatedHoldWriterCutover).toBeUndefined();
    } finally {
      await keyed.close();
      await imageless.close();
      await rolloutless.close();
      await bare.close();
    }
  });

  test("with injected Firestore and Secret Manager fakes it refuses a master that is not 32 bytes", async () => {
    const secrets = fakeSecrets({ [MASTER]: Buffer.alloc(31, 7) });
    const firestore = fakeFirestore();
    await expect(deployedWith(deployedEnv({ PORT: String(await freePort()) }), secrets, firestore)).rejects.toThrow("32 bytes");
    expect(secrets.accessed).toEqual([MASTER]);
    expect(firestore.opened).toEqual([]);
  });

  test("with injected Firestore and Secret Manager fakes it listens on 0.0.0.0", async () => {
    const secrets = fakeSecrets({ [MASTER]: MASTER_BYTES });
    const port = await freePort();
    const studio = await deployedWith(deployedEnv({ PORT: String(port) }), secrets, fakeFirestore());
    try {
      expect(studio.address).toBe("0.0.0.0");
      expect(studio.port).toBe(port);
      const health = await loopbackRequest(port, { method: "GET", path: "/health" });
      expect(health.status).toBe(200);
    } finally {
      await studio.close();
    }
  });

  test("with injected Firestore and Secret Manager fakes it reads the Resend key only when STUDIO_MAIL_FROM is set", async () => {
    const without = fakeSecrets({ [MASTER]: MASTER_BYTES, [RESEND]: Buffer.from(RESEND_KEY) });
    const off = await deployedWith(deployedEnv({ PORT: String(await freePort()) }), without, fakeFirestore());
    try {
      expect(without.accessed).not.toContain(RESEND);
      expect(off.deps.mail).toBeUndefined();
    } finally {
      await off.close();
    }

    const withMail = fakeSecrets({ [MASTER]: MASTER_BYTES, [RESEND]: Buffer.from(`${RESEND_KEY}\n`) });
    const on = await deployedWith(
      deployedEnv({ PORT: String(await freePort()), STUDIO_MAIL_FROM: MAIL_FROM, STUDIO_RESEND_KEY_SECRET: RESEND }),
      withMail,
      fakeFirestore(),
    );
    try {
      expect(withMail.accessed.filter((name) => name === RESEND)).toEqual([RESEND]);
      expect(on.deps.mail).toEqual({ from: MAIL_FROM, apiKey: RESEND_KEY });
    } finally {
      await on.close();
    }
  });

  test("the deployed entry refuses to start before any secret is read or store is opened", async () => {
    const env = deployedEnv({ PORT: String(await freePort()) });
    delete env["STUDIO_SOURCE_REVISION"];
    const secrets = fakeSecrets({ [MASTER]: MASTER_BYTES });
    const firestore = fakeFirestore();
    await expect(deployedWith(env, secrets, firestore)).rejects.toThrow("STUDIO_SOURCE_REVISION is required");
    expect(secrets.accessed).toEqual([]);
    expect(firestore.opened).toEqual([]);
  });

  test("every response carries x-studio-revision equal to STUDIO_SOURCE_REVISION", async () => {
    const probes: StudioRouteModule = [
      { method: "GET", path: "/test/throw", handle: () => { throw new Error("boom: internal detail"); } },
      { method: "POST", path: "/test/echo", handle: (ctx) => ctx.json(200, { ok: true }) },
    ];
    const config = readDeployedConfig(deployedEnv()).config;
    const server = createStudioServer(testDeps({ config }), [probes]);
    const port = await listenLoopback(server);
    try {
      const body = Buffer.alloc(64 * 1024 + 1, 0x61);
      const bodyHeaders = { "content-type": "application/json", "content-length": String(body.length) };
      const responses = [
        await loopbackRequest(port, { method: "GET", path: "/health" }),
        await loopbackRequest(port, { method: "GET", path: "/no/such/path" }),
        await loopbackRequest(port, { method: "POST", path: "/health" }),
        await loopbackRequest(port, { method: "POST", path: "/test/echo", headers: bodyHeaders, body }),
        await loopbackRequest(port, { method: "GET", path: "/test/throw" }),
      ];
      expect(responses.map((response) => response.status)).toEqual([200, 404, 405, 413, 500]);
      for (const response of responses) {
        expect(response.headers["x-studio-revision"]).toBe(REVISION);
      }
    } finally {
      await closeServer(server);
    }
  });

  test("behind an https public origin the session cookie is __Host- and Secure when the request arrives as plain http", async () => {
    const config = readDeployedConfig(deployedEnv()).config;
    const cookieRoute: StudioRouteModule = [
      {
        method: "GET",
        path: "/test/session",
        handle: (ctx) => {
          ctx.setSessionCookie("studio_session", "session-value", { maxAgeSeconds: 300 });
          ctx.json(200, { ok: true });
        },
      },
    ];
    const server = createStudioServer(testDeps({ config }), [cookieRoute]);
    const port = await listenLoopback(server);
    try {
      const response = await loopbackRequest(port, { method: "GET", path: "/test/session", headers: { "x-forwarded-proto": "http" } });
      expect(response.status).toBe(200);
      const cookie = response.headers["set-cookie"]?.[0] ?? "";
      expect(cookie.startsWith("__Host-studio_session=session-value;")).toBe(true);
      expect(cookie).toContain("; Secure");
      expect(cookie).toContain("; HttpOnly");
      expect(cookie).toContain("; Path=/");
      expect(cookie).toContain("; Max-Age=300");
    } finally {
      await closeServer(server);
    }
  });

  test("on a plain http local origin the session cookie is neither __Host- nor Secure", async () => {
    const cookieRoute: StudioRouteModule = [
      {
        method: "GET",
        path: "/test/session",
        handle: (ctx) => {
          ctx.setSessionCookie("studio_session", "session-value");
          ctx.json(200, { ok: true });
        },
      },
    ];
    const server = createStudioServer(testDeps(), [cookieRoute]);
    const port = await listenLoopback(server);
    try {
      const response = await loopbackRequest(port, { method: "GET", path: "/test/session" });
      const cookie = response.headers["set-cookie"]?.[0] ?? "";
      expect(cookie.startsWith("studio_session=session-value;")).toBe(true);
      expect(cookie).not.toContain("Secure");
      expect(studioCookieName("studio_session", false)).toBe("studio_session");
    } finally {
      await closeServer(server);
    }
  });

  describe("the scheduler's sweep route", () => {
    const NOW = Date.now();
    async function sweepWith(injected: Partial<DeployedInjection>, token: (sweeper: StudioLocalSweeper) => string) {
      const sweeper = createLocalSweeper();
      const studio = await startDeployedStudio(deployedEnv({ PORT: String(await freePort()), STUDIO_BUNDLE_DIR: await BUNDLE, STUDIO_SWEEPER_EMAIL: sweeper.email }), {
        openDatabase: fakeFirestore().openDatabase, secrets: fakeSecrets({ [MASTER]: MASTER_BYTES }),
        vendorFetch: sweeper.certs.fetch, clock: { now: () => NOW }, ...injected,
      });
      try {
        return await loopbackRequest(studio.port, { method: "POST", path: "/__work/sweep", headers: { authorization: `Bearer ${token(sweeper)}` } });
      } finally {
        await studio.close();
      }
    }
    const audience = `${PUBLIC_ORIGIN}/__work/sweep`;

    test("with the accounts reader the sweep runs the release refresh: its report is not unavailable", async () => {
      const response = await sweepWith({ studioAccountsPage: async () => [] }, (sweeper) => sweeper.token(audience, NOW));
      expect(response.status).toBe(200);
      expect(JSON.parse(response.body)).toMatchObject({ refresh: { state: "complete", refreshed: 0, failed: 0 } });
    });

    test("without the accounts reader the refresh reports unavailable, as an app with no directory does", async () => {
      const response = await sweepWith({}, (sweeper) => sweeper.token(audience, NOW));
      expect(response.status).toBe(200);
      expect(JSON.parse(response.body)).toMatchObject({ refresh: { state: "unavailable" } });
    });

    test("a token minted for another audience is refused", async () => {
      const response = await sweepWith({ studioAccountsPage: async () => [] }, (sweeper) => sweeper.token("https://elsewhere.example/__work/sweep", NOW));
      expect(response.status).toBe(401);
    });
  });
});
