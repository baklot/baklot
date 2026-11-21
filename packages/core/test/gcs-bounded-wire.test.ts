import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CloudGcsStorageDriver, GcsPreconditionError, type GcsSendBoundary } from "../src/gcs-driver.ts";

describe("bounded GCS writes", () => {
 test("a hold during credential lookup and expiry during authorization make no request", async () => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let active = true, now = 10, requests = 0, completed = 0, delay = true;
  const driver = new CloudGcsStorageDriver(undefined, {
   getAccessToken: async () => { if (delay) { entered.resolve(); await release.promise; } return "fixture"; },
   fetch: async (_input, init) => { requests++; if (init?.body) await new Response(init.body).arrayBuffer(); return new Response('{"generation":"4"}', { status: 200 }); },
  });
  const boundary: GcsSendBoundary = {
   async authorize() { if (!active) throw new Error("hold"); },
   signal() { if (now >= 100) throw new Error("cutoff"); return new AbortController().signal; },
   async complete() { completed++; },
  };
  const options = { contentType: "application/json", precondition: { ifGenerationMatch: 0 } };
  const old = driver.guardedUpload("bucket", "source", Buffer.from("{}"), options, boundary);
  await entered.promise;
  active = false; release.resolve();
  await expect(old).rejects.toThrow("hold");
  expect(requests).toBe(0);
  active = true; delay = false;
  const late: GcsSendBoundary = { async authorize() { now = 100; }, signal: boundary.signal };
  await expect(driver.guardedUpload("bucket", "source", Buffer.from("{}"), options, late)).rejects.toThrow("cutoff");
  expect(requests).toBe(0);
  expect(completed).toBe(0);
  now = 10;
  expect(await driver.guardedUpload("bucket", "source", Buffer.from("{}"), options, boundary)).toEqual({ generation: 4 });
  expect(requests).toBe(1);
  expect(completed).toBe(1);
 });

 test("streams create-only metadata and generation-fenced deletes without retrying", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gcs-bounded-wire-"));
  try {
   const file = join(dir, "payload"), payload = Buffer.from("staged media");
   await writeFile(file, payload);
   const requests: { method: string; url: URL; body: string }[] = [];
   let completed = 0;
   const driver = new CloudGcsStorageDriver(undefined, {
    origin: "http://127.0.0.1:1", getAccessToken: async () => "fixture",
    fetch: async (input, init) => {
     const body = init?.body ? await new Response(init.body).text() : "";
     requests.push({ method: init?.method ?? "GET", url: new URL(String(input)), body });
     return init?.method === "DELETE" ? new Response(null, { status: 204 }) : new Response('{"generation":"17"}', { status: 200 });
    },
   });
   const boundary: GcsSendBoundary = { authorize: async () => { }, signal: () => new AbortController().signal, complete: async () => { completed++; } };
   const uploaded = await driver.guardedUploadFile("bucket", "review-staging/a", file, {
    contentType: "video/mp4", metadata: { digest: "sha256:fixture", bytes: String(payload.length) }, precondition: { ifGenerationMatch: 0 },
   }, boundary);
   expect(uploaded.generation).toBe(17);
   expect(requests).toHaveLength(1);
   expect(requests[0]!.url.searchParams.get("ifGenerationMatch")).toBe("0");
   expect(requests[0]!.url.searchParams.get("uploadType")).toBe("multipart");
   expect(requests[0]!.body).toContain("staged media");
   expect(requests[0]!.body).toContain('"digest":"sha256:fixture"');
   expect(await driver.guardedDelete("bucket", "review-staging/a", { precondition: { ifGenerationMatch: 17 } }, boundary)).toBe(true);
   expect(requests).toHaveLength(2);
   expect(requests[1]!.url.searchParams.get("ifGenerationMatch")).toBe("17");
   const refused = new CloudGcsStorageDriver(undefined, { getAccessToken: async () => "fixture", fetch: async () => new Response(null, { status: 412 }) });
   await expect(refused.guardedDelete("bucket", "review-staging/a", { precondition: { ifGenerationMatch: 17 } }, boundary)).rejects.toBeInstanceOf(GcsPreconditionError);
   expect(completed).toBe(2);
  } finally { await rm(dir, { recursive: true, force: true }); }
 });

 test("a cutoff aborts the actual in-flight request", async () => {
  const entered = Promise.withResolvers<void>(), controller = new AbortController();
  let requests = 0, completed = 0;
  const driver = new CloudGcsStorageDriver(undefined, {
   getAccessToken: async () => "fixture",
   fetch: async (_url, init) => {
    requests++; entered.resolve();
    const pending = Promise.withResolvers<void>();
    init!.signal!.addEventListener("abort", () => pending.reject(new Error("wire aborted")), { once: true });
    await pending.promise;
    return new Response(null, { status: 204 });
   },
  });
  const send = driver.guardedDelete("bucket", "staging", { precondition: { ifGenerationMatch: 42 } }, { authorize: async () => { }, signal: () => controller.signal, complete: async () => { completed++; } });
  await entered.promise; controller.abort();
  await expect(send).rejects.toThrow("wire aborted");
  expect(requests).toBe(1);
  expect(completed).toBe(0);
 });
});
