import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import type { Storage } from "@google-cloud/storage";
import { MemoryGcsStorageDriver } from "../../../packages/core/src/gcs-driver.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { hostedProductionPath, type StateDatabase } from "../../../packages/pipeline/src/hosted/production-state.ts";
import type { StudioStoredBytes } from "../../../packages/pipeline/src/hosted/studio/delivery/stored-bytes.ts";
import { studioStoredObjectPath } from "../../../packages/pipeline/src/hosted/studio/delivery/stored-bytes.ts";
import { advanceStudioDeliveryWork, StudioDeliveryFailure } from "../../../packages/pipeline/src/hosted/studio/delivery/work.ts";
import type { StudioRuntime } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { STUDIO_ADMISSION, STUDIO_STATE_FORMAT } from "../../../packages/pipeline/src/hosted/studio/kind.ts";
import { runStudioDeliveryJob } from "../server/delivery-job.ts";
import { cloudDeliverySigner, downloadDisposition } from "../server/delivery-signer.ts";
import type { StudioSecretReader } from "../server/deps.ts";
import { localDeliverySigner, type LocalDeliverySigner } from "../server/local-delivery-signer.ts";
import { startDeployedStudio } from "../server/main.ts";
import { startStudioLocalStack } from "../server/local-stack.ts";
import { localStudioMediaStorage, type LocalStudioMediaStorage } from "../server/media-runtime.ts";
import { testBundleDirectory } from "./bundle.ts";
import { MASTER, deployedEnv } from "./deployed-env.ts";
import { closeServer, listenLoopback } from "./support.ts";

const BUCKET = "signer-bucket";
const MASTER_BYTES = Buffer.alloc(32, 7);
const digestOf = (bytes: Uint8Array): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

interface SignConfig {
  readonly version: string; readonly action: string; readonly expires: number; readonly queryParams: { readonly generation: string };
  readonly responseDisposition: string; readonly responseType: string;
}
interface SignCall { readonly bucket: string; readonly path: string; readonly options: { readonly generation?: string } | undefined; readonly config: SignConfig }

/** A storage client that writes down what it was asked to sign. `fail` makes it throw what a client can throw: text with an address in it. */
function fakeStorage(calls: SignCall[], fail: { error: Error | null } = { error: null }): Storage {
  return {
    bucket: (bucket: string) => ({
      file: (path: string, options?: { generation?: string }) => ({
        getSignedUrl: async (config: SignConfig) => {
          calls.push({ bucket, path, options, config });
          if (fail.error !== null) throw fail.error;
          return [`https://storage.example/${bucket}/${path}?X-Goog-Signature=signature`];
        },
      }),
    }),
  } as unknown as Storage;
}

/** One object in a bucket, with the generation it was written at. */
async function stored(driver: MemoryGcsStorageDriver, text: string): Promise<{ readonly digest: string; readonly bytes: Buffer; readonly generation: string; readonly path: string }> {
  const bytes = Buffer.from(text);
  const digest = digestOf(bytes);
  const path = studioStoredObjectPath(digest)!;
  const { generation } = await driver.upload(BUCKET, path, bytes);
  return { digest, bytes, generation: String(generation), path };
}

const request = (object: { digest: string; generation: string }, over: Partial<{ filename: string; mediaType: string; expiresAtMs: number }> = {}) =>
  ({ digest: object.digest, generation: object.generation, filename: "the-film-16x9.mp4", mediaType: "video/mp4", expiresAtMs: 1_800_000_000_000, ...over });

describe("the cloud signer", () => {
  test("signs one generation of one object as an attachment under its name and type, and reads the bucket through the media driver", async () => {
    const driver = new MemoryGcsStorageDriver();
    const object = await stored(driver, "the released master");
    const calls: SignCall[] = [];
    const signer = cloudDeliverySigner({ bucket: BUCKET, storage: fakeStorage(calls), driver });
    expect(await signer.stat(object.digest)).toEqual({ generation: object.generation, bytes: object.bytes.byteLength });
    expect(await signer.hash(object.digest, object.generation)).toBe(object.digest);
    expect(await signer.sign(request(object, { expiresAtMs: 1_800_000_300_000 }))).toBe(`https://storage.example/${BUCKET}/${object.path}?X-Goog-Signature=signature`);
    expect(calls).toEqual([{
      bucket: BUCKET, path: object.path, options: { generation: object.generation },
      config: { version: "v4", action: "read", expires: 1_800_000_300_000, queryParams: { generation: object.generation }, responseDisposition: 'attachment; filename="the-film-16x9.mp4"', responseType: "video/mp4" },
    }]);
  });

  test("a replaced object is another generation: the old one no longer hashes, the new one does", async () => {
    const driver = new MemoryGcsStorageDriver();
    const first = await stored(driver, "first bytes");
    const signer = cloudDeliverySigner({ bucket: BUCKET, storage: fakeStorage([]), driver });
    const { generation } = await driver.upload(BUCKET, first.path, Buffer.from("other bytes"));
    expect(await signer.stat(first.digest)).toEqual({ generation: String(generation), bytes: "other bytes".length });
    expect(await signer.hash(first.digest, first.generation)).toBeNull();
    expect(await signer.hash(first.digest, String(generation))).not.toBe(first.digest);
  });

  test("a name that cannot sit in a header's quoted string is made safe, and a name that can is kept", () => {
    expect(downloadDisposition("the-film-16x9.mp4")).toBe('attachment; filename="the-film-16x9.mp4"');
    expect(downloadDisposition('a"b\\c\r\nSet-Cookie: x=1.mp4')).toBe('attachment; filename="a_b_c__Set-Cookie: x=1.mp4"');
    expect(downloadDisposition("caf\u00e9.mp4")).toBe('attachment; filename="caf_.mp4"');
  });

  test("a sign failure is one fixed error that carries nothing the client said", async () => {
    const driver = new MemoryGcsStorageDriver();
    const object = await stored(driver, "bytes");
    const failing = cloudDeliverySigner({ bucket: BUCKET, storage: fakeStorage([], { error: new Error("boom https://storage.example/object?X-Goog-Signature=secret") }), driver });
    const caught = await failing.sign(request(object)).then(() => null, (error: unknown) => error);
    if (!(caught instanceof Error)) throw new Error("the signer did not fail");
    expect(caught.message).toBe("signing failed");
    expect(JSON.stringify([caught.message, caught.stack?.split("\n")[0], caught.cause])).not.toContain("secret");
  });

  test("asks the client for nothing when the request is not for a stored object at one generation", async () => {
    const calls: SignCall[] = [];
    const signer = cloudDeliverySigner({ bucket: BUCKET, storage: fakeStorage(calls), driver: new MemoryGcsStorageDriver() });
    const digest = digestOf(Buffer.from("x"));
    for (const bad of [
      request({ digest: "sha256:short", generation: "1" }), request({ digest, generation: "" }), request({ digest, generation: "0" }),
      request({ digest, generation: "01" }), request({ digest, generation: "1.5" }), request({ digest, generation: "-1" }), request({ digest, generation: "abc" }),
      request({ digest, generation: "1" }, { expiresAtMs: Number.NaN }), request({ digest, generation: "1" }, { expiresAtMs: 1.5 }),
    ]) await expect(signer.sign(bad)).rejects.toThrow("signing failed");
    expect(calls).toEqual([]);
  });
});

describe("the delivery job", () => {
  test("hands the export engine a reader of its own bucket, and the runtime it builds cannot sign", async () => {
    const address = { accountId: "account", productionId: "production" };
    const db = new MemoryStateDatabase();
    await db.transaction(async (tx) => tx.create(hostedProductionPath(address.accountId, address.productionId), {
      id: address.productionId, revision: 1, status: "active", updatedAtMs: 0,
      state: { hostedAdmission: STUDIO_ADMISSION, stateFormat: STUDIO_STATE_FORMAT, policyVersion: 1, engine: null },
    }));
    const queuing = { db, clock: () => Date.now(), delivery: { signer: null, tool: null, jobs: { start: async () => false } } } as unknown as StudioRuntime;
    const [workId] = await advanceStudioDeliveryWork(queuing, address, { kind: "request", person: null, exportOf: "archive", requestId: "request-1" },
      { starts: { masters: async () => null, package: async () => null, export: async () => ({ inputDigest: `sha256:${"1".repeat(64)}` }) } });
    if (workId === undefined) throw new Error("the export was not queued");
    const driver = new MemoryGcsStorageDriver();
    const object = await stored(driver, "a file in the job's bucket");
    const directory = await mkdtemp(join(tmpdir(), "delivery-signer-job-"));
    const seen: { bytes: StudioStoredBytes | null; signer: unknown } = { bytes: null, signer: "never asked" };
    try {
      const env = { STUDIO_GCP_PROJECT: "studio-test", STUDIO_FIRESTORE_DATABASE: "studio", STUDIO_MEDIA_BUCKET: BUCKET, STUDIO_INSPECTION_URL: "https://inspection.example.test", CLOUD_RUN_EXECUTION: "runner" };
      const code = await runStudioDeliveryJob(env, ["--account", address.accountId, "--production", address.productionId, "--work", workId], {
        openDatabase: () => db, storage: { driver, cacheDir: directory }, inspection: { localRunner: async () => { throw new Error("unexpected inspection"); } },
        execute: {
          masters: async () => { throw new Error("unexpected masters"); },
          package: async () => { throw new Error("unexpected package"); },
          export: async (rt, _address, _record, _lease, bytes) => {
            seen.bytes = bytes;
            seen.signer = rt.delivery?.signer;
            throw new StudioDeliveryFailure("store_failed", "the test stops the export here");
          },
        },
      });
      expect(code).toBe(1);
      expect(seen.signer).toBeNull();
      expect(seen.bytes).not.toBeNull();
      expect(await seen.bytes!.stat(object.digest)).toEqual({ generation: object.generation, bytes: object.bytes.byteLength });
      expect(await seen.bytes!.hash(object.digest, object.generation)).toBe(object.digest);
      expect("sign" in seen.bytes!).toBe(false);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("the deployed studio", () => {
  test("its delivery runtime signs through the injected storage client and reads through the injected media driver", async () => {
    const driver = new MemoryGcsStorageDriver();
    const object = await stored(driver, "a file in the studio's own bucket");
    const calls: SignCall[] = [];
    const secrets: StudioSecretReader = { access: async (name) => { if (name !== MASTER) throw new Error(`no fake secret ${name}`); return MASTER_BYTES; } };
    const probe = createServer();
    const port = await listenLoopback(probe);
    await closeServer(probe);
    const studio = await startDeployedStudio(deployedEnv({
      PORT: String(port), STUDIO_BUNDLE_DIR: await testBundleDirectory(), STUDIO_MEDIA_BUCKET: BUCKET, STUDIO_INSPECTION_URL: "https://inspection.example",
      STUDIO_MEDIA_JOB: "us-central1/studio-media", STUDIO_DELIVERY_JOB: "us-central1/studio-delivery",
    }), { openDatabase: (): StateDatabase => new MemoryStateDatabase(), secrets, mediaDriver: driver, providerStorage: fakeStorage(calls) });
    try {
      const signer = studio.deps.delivery?.signer;
      expect(signer).toBeTruthy();
      expect(await signer!.stat(object.digest)).toEqual({ generation: object.generation, bytes: object.bytes.byteLength });
      expect(await signer!.sign(request(object))).toContain("X-Goog-Signature");
      expect(calls.map((call) => [call.bucket, call.path, call.options?.generation])).toEqual([[BUCKET, object.path, object.generation]]);
    } finally {
      await studio.close();
    }
  });

  test("a studio with no media settings has no delivery runtime and so no signer", async () => {
    const probe = createServer();
    const port = await listenLoopback(probe);
    await closeServer(probe);
    const secrets: StudioSecretReader = { access: async () => MASTER_BYTES };
    const studio = await startDeployedStudio(deployedEnv({ PORT: String(port), STUDIO_BUNDLE_DIR: await testBundleDirectory() }), { openDatabase: (): StateDatabase => new MemoryStateDatabase(), secrets });
    try {
      expect(studio.deps.delivery).toBeUndefined();
    } finally {
      await studio.close();
    }
  });
});

/** One GET to a loopback address with node's own client: the deterministic suite replaces the global fetch. */
function fetchBytes(url: string, method = "GET"): Promise<{ readonly status: number; readonly headers: Record<string, string | string[] | undefined>; readonly bytes: Buffer }> {
  const { promise, resolve, reject } = Promise.withResolvers<{ status: number; headers: Record<string, string | string[] | undefined>; bytes: Buffer }>();
  const target = new URL(url);
  const req = httpRequest({ host: target.hostname, port: target.port, path: target.pathname + target.search, method, agent: false }, (res) => {
    const chunks: Buffer[] = [];
    res.on("data", (chunk: Buffer) => chunks.push(chunk));
    res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, bytes: Buffer.concat(chunks) }));
    res.on("error", reject);
  });
  req.on("error", reject);
  req.end();
  return promise;
}

describe("the loopback signer", () => {
  async function loopback(): Promise<{ driver: MemoryGcsStorageDriver; clock: { now: number }; signer: LocalDeliverySigner }> {
    const driver = new MemoryGcsStorageDriver();
    const clock = { now: 1_000_000 };
    const storage: LocalStudioMediaStorage = { driver, bucket: BUCKET, inspectionRunner: {} };
    return { driver, clock, signer: localDeliverySigner({ storage, clock: () => clock.now }) };
  }

  test("serves the bytes of the generation it was asked for, as an attachment, until the time it was asked for, then 404", async () => {
    const { driver, clock, signer } = await loopback();
    const object = await stored(driver, "the loopback file ".repeat(200));
    try {
      const url = await signer.sign(request(object, { expiresAtMs: clock.now + 300_000 }));
      expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/delivery\/[0-9a-f]{32}$/);
      const served = await fetchBytes(url);
      expect(served.status).toBe(200);
      expect(digestOf(served.bytes)).toBe(object.digest);
      expect(served.headers["content-type"]).toBe("video/mp4");
      expect(served.headers["content-disposition"]).toBe('attachment; filename="the-film-16x9.mp4"');
      expect(served.headers["content-length"]).toBe(String(object.bytes.byteLength));
      expect(served.headers["cache-control"]).toBe("private, no-store");
      clock.now += 299_999;
      expect((await fetchBytes(url)).status).toBe(200);
      clock.now += 1;
      expect((await fetchBytes(url)).status).toBe(404);
      expect((await fetchBytes(url)).status).toBe(404);
    } finally {
      await signer.close();
    }
  });

  test("a token it never issued, a path that is not a delivery, another method and a replaced object are each 404", async () => {
    const { driver, signer } = await loopback();
    const object = await stored(driver, "bytes that are replaced");
    try {
      const url = await signer.sign(request(object, { expiresAtMs: 2_000_000 }));
      const origin = new URL(url).origin;
      for (const path of [`/delivery/${"0".repeat(32)}`, "/delivery/short", "/delivery/", "/", `/other/${url.split("/").pop()}`, `${new URL(url).pathname}/extra`]) {
        expect((await fetchBytes(`${origin}${path}`)).status, path).toBe(404);
      }
      expect((await fetchBytes(url, "HEAD")).status).toBe(404);
      await driver.upload(BUCKET, object.path, Buffer.from("replacement"));
      expect((await fetchBytes(url)).status).toBe(404);
    } finally {
      await signer.close();
    }
  });

  test("a closed signer ends its listener, and asking again starts a fresh one", async () => {
    const { driver, signer } = await loopback();
    const object = await stored(driver, "bytes");
    await signer.close();
    const url = await signer.sign(request(object, { expiresAtMs: 2_000_000 }));
    expect((await fetchBytes(url)).status).toBe(200);
    await signer.close();
    await expect(fetchBytes(url)).rejects.toThrow();
    const fresh = await signer.sign(request(object, { expiresAtMs: 2_000_000 }));
    expect((await fetchBytes(fresh)).status).toBe(200);
    await signer.close();
  });
});

describe("the local stack's signer", () => {
  test("is the stack's own: it reads the media bucket, outlives a restart of the listener, and stops with the stack", async () => {
    const stack = await startStudioLocalStack({ bundleDir: await testBundleDirectory() });
    let url: string | null = null;
    try {
      const storage = localStudioMediaStorage(stack.deps.media!)!;
      const bytes = Buffer.from("a file in the stack's own bucket");
      const digest = digestOf(bytes);
      const { generation } = await storage.driver.upload(storage.bucket, studioStoredObjectPath(digest)!, bytes);
      const signer = stack.deps.delivery?.signer;
      expect(signer).toBeTruthy();
      expect(await signer!.stat(digest)).toEqual({ generation: String(generation), bytes: bytes.byteLength });
      url = await signer!.sign({ digest, generation: String(generation), filename: "stack.bin", mediaType: "application/octet-stream", expiresAtMs: Date.now() + 60_000 });
      await stack.restartListener();
      const served = await fetchBytes(url);
      expect([served.status, served.bytes.toString()]).toEqual([200, "a file in the stack's own bucket"]);
    } finally {
      await stack.close();
    }
    await expect(fetchBytes(url!)).rejects.toThrow();
  });
});
