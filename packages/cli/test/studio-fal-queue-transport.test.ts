import { describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import * as falShapes from "../../core/src/fal-request-shape.ts";
import { grantTestSpend, withHostedExecution, withHostedSpendAuthority, withSpendGrant, type HostedTransport } from "../../core/src/spend-authority.ts";
import type { StudioInputRef, StudioMediaRequest, StudioPollResult, StudioSendContext } from "../../pipeline/src/hosted/studio/contract.ts";
import { BudgetRepository } from "../../pipeline/src/hosted/budget-state.ts";
import { MemoryStateDatabase } from "../../pipeline/src/hosted/memory-state.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, hostedOperationPath, OperationRepository, operationInputDigest, type OperationTransport, type ProviderOperation } from "../../pipeline/src/hosted/operation-state.ts";
import { ProductionRepository } from "../../pipeline/src/hosted/production-state.ts";
import { FalQueueClient } from "../../providers/src/fal-queue.ts";
import { createFalWireFake } from "../../providers/test/wire-fakes/fal.ts";
import { createStudioFalQueueTransport, FAL_RESULT_PHASE } from "../src/studio/fal-queue-transport.ts";

const KEY = "fal-secret-for-transport-test";
const INPUT_URL = "https://storage.googleapis.com/private-input/signed?signature=test";
const INPUT: StudioInputRef = { artifactId: "stills/1", revision: 1, digest: `sha256:${"a".repeat(64)}`, mediaType: "image/png", durationSeconds: null };
const EMPTY_DIGEST = createHash("sha256").update("").digest("hex");
const granted = <T>(run: () => Promise<T>): Promise<T> => withSpendGrant(grantTestSpend(), run);
const hosted = <T>(authorize: (wire: HostedTransport) => Promise<void>, run: () => Promise<T>): Promise<T> => withHostedExecution(() => withHostedSpendAuthority(authorize, run));
const publisher = { publishInput: async (input: StudioInputRef) => { expect(input).toEqual(INPUT); return { url: INPUT_URL }; } };

function request(model: string, kind: "image_edit" | "mesh"): StudioMediaRequest {
  const draft = kind === "image_edit" ? { kind, base: INPUT, instruction: "Make the chair blue", area: null } as const : { kind, images: [INPUT], textured: true } as const;
  return { ...draft, schemaVersion: 1, operationClass: kind === "image_edit" ? "still-edit" : "model-3d", provider: "fal", model };
}

function context(model: string, kind: "image_edit" | "mesh", job: string | null, downloadMedia: StudioSendContext["downloadMedia"]): StudioSendContext {
  return { apiKey: KEY, accountId: "account", operation: { operationClass: kind === "image_edit" ? "still-edit" : "model-3d", id: "operation-1", provider: "fal", model, credentialRevision: 1, endpointId: "fal.queue", providerJobId: job }, downloadMedia };
}

const CASES: ReadonlyArray<{ model: string; kind: "image_edit" | "mesh"; body: Record<string, unknown>; output: string; host: string }> = [
  { model: "fal-ai/flux-pro/kontext", kind: "image_edit", body: { prompt: "Make the chair blue", image_url: INPUT_URL }, output: "images", host: "v3.fal.media" },
  { model: "fal-ai/nano-banana/edit", kind: "image_edit", body: { prompt: "Make the chair blue", image_urls: [INPUT_URL] }, output: "images", host: "v3.fal.media" },
  { model: "fal-ai/trellis", kind: "mesh", body: { image_url: INPUT_URL }, output: "model_mesh", host: "v3.fal.media" },
  { model: "fal-ai/trellis-2", kind: "mesh", body: { image_url: INPUT_URL, resolution: 1024 }, output: "model_glb", host: "v3b.fal.media" },
  { model: "fal-ai/hunyuan3d/v2", kind: "mesh", body: { input_image_url: INPUT_URL, textured_mesh: true }, output: "model_mesh", host: "v3.fal.media" },
];

describe("fal queue transport", () => {
  test("fal mesh candidates refuse before publishing input or sending a paid request", async () => {
    const fake = createFalWireFake({ apiKey: KEY });
    const transport = createStudioFalQueueTransport({ fetch: fake.fetch });
    let publications = 0;
    for (const model of ["fal-ai/trellis", "fal-ai/trellis-2", "fal-ai/hunyuan3d/v2"]) {
      await expect(transport.prepare(request(model, "mesh"), { publishInput: async () => { publications++; return { url: INPUT_URL }; } })).rejects.toThrow("fal 3D output is unavailable");
    }
    const stale = { operationClass: "model-3d" as const, transport: { endpointId: "fal.queue", url: "https://queue.fal.run/fal-ai/trellis", method: "POST" as const, bodyDigest: "x" }, handle: {} };
    await expect(transport.send(stale, context("fal-ai/trellis", "mesh", null, async () => { throw new Error("must not download"); }))).rejects.toThrow("mesh_delivery");
    expect(publications).toBe(0);
    expect(fake.requests).toEqual([]);
  });

  test("fal image edits use the shared candidate shape before publishing", async () => {
    const fake = createFalWireFake({ apiKey: KEY });
    const transport = createStudioFalQueueTransport({ fetch: fake.fetch });
    const shared = spyOn(falShapes, "falRequestShape");
    let publications = 0;
    const publishInput = async () => { publications++; return { url: INPUT_URL }; };
    try {
      for (const model of ["fal-ai/flux-pro/kontext", "fal-ai/nano-banana/edit"]) {
        const draft = request(model, "image_edit");
        await transport.prepare(draft, { publishInput });
        expect(shared.mock.calls.at(-1)).toEqual([{ model, operationClass: "still-edit" }, draft]);
      }
      const edit = request("fal-ai/flux-pro/kontext", "image_edit");
      if (edit.kind !== "image_edit") throw new Error("wrong test request");
      const regional = { ...edit, area: { x: 0, y: 0, width: 0.5, height: 0.5 } };
      await expect(transport.prepare(regional, { publishInput })).rejects.toThrow("edit area");
      expect(shared.mock.calls.at(-1)).toEqual([{ model: regional.model, operationClass: "still-edit" }, regional]);
      expect(publications).toBe(2);
      expect(fake.requests).toEqual([]);
    } finally {
      shared.mockRestore();
    }
  });

  for (const scenario of CASES.filter((item) => item.kind === "image_edit")) test(`${scenario.model}: prepare, one send, persisted status and result`, async () => {
    const fake = createFalWireFake({ apiKey: KEY, statusScript: ["IN_QUEUE", "COMPLETED"] });
    const transport = createStudioFalQueueTransport({ fetch: fake.fetch });
    const downloads: string[] = [];
    const download: StudioSendContext["downloadMedia"] = async (endpoint, url) => {
      expect(endpoint).toBe("fal.queue"); downloads.push(url);
      const response = await fake.fetch(url);
      return { bytes: new Uint8Array(await response.arrayBuffer()), mediaType: response.headers.get("content-type")! };
    };
    const prepared = await transport.prepare(request(scenario.model, scenario.kind), publisher);
    expect(fake.requests).toHaveLength(0);
    const sendContext = context(scenario.model, scenario.kind, null, download);
    const sent = await hosted(async (wire) => { expect(wire).toEqual(prepared.transport); }, () => transport.send(prepared, sendContext));
    if (!("pending" in sent)) throw new Error("fal did not acknowledge the submit");
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]?.json).toEqual(scenario.body);
    expect(fake.requests[0]?.bodySha256).toBe(`sha256:${prepared.transport.bodyDigest}`);
    expect(fake.requests[0]?.headers["authorization"]).toBe("<redacted>");
    expect(fake.requests[0]?.headers["idempotency-key"]).toBeUndefined();
    const poll = transport.poll!;
    const pollContext = { ...context(scenario.model, scenario.kind, sent.providerJobId, download), providerJobId: sent.providerJobId, phase: null };
    const root = scenario.model.split("/").slice(0, 2).join("/");
    const statusUrl = `https://queue.fal.run/${root}/requests/${sent.providerJobId}/status`;
    const resultUrl = `https://queue.fal.run/${root}/requests/${sent.providerJobId}`;
    const authorize = (url: string) => async (wire: HostedTransport) => { expect(wire).toEqual({ endpointId: "fal.queue", url, method: "GET", bodyDigest: EMPTY_DIGEST }); };
    expect(await hosted(authorize(statusUrl), () => poll(pollContext))).toEqual({ state: "pending" });
    const completed = await hosted(authorize(statusUrl), () => poll(pollContext));
    expect(completed).toEqual({ state: "pending", nextPhase: FAL_RESULT_PHASE });
    expect(fake.requests).toHaveLength(3);
    // A fresh transport represents a restarted worker; only the persisted phase and acknowledged id cross the restart.
    const resumed = createStudioFalQueueTransport({ fetch: fake.fetch });
    const result = await hosted(authorize(resultUrl), () => resumed.poll!({ ...pollContext, phase: FAL_RESULT_PHASE }));
    expect(result.state).toBe("result");
    if (result.state !== "result") throw new Error("fal returned no result");
    expect(result.evidence?.httpStatus).toBe(200);
    const evidence = JSON.parse(new TextDecoder().decode(result.evidence!.responseBytes)) as Record<string, unknown>;
    expect(Object.hasOwn(evidence, scenario.output)).toBe(true);
    expect(result.mediaType).toBe(scenario.kind === "mesh" ? "model/gltf-binary" : "image/png");
    if (scenario.kind === "mesh") expect(Array.from(result.bytes.subarray(0, 4))).toEqual([0x67, 0x6c, 0x54, 0x46]);
    expect(new URL(downloads[0]!).hostname).toBe(scenario.host);
    expect(fake.requests.filter((item) => item.method === "POST")).toHaveLength(1);
    expect(JSON.stringify(fake.requests)).not.toContain(KEY);
    expect(JSON.stringify(evidence)).not.toContain(KEY);
  });

  for (const scenario of CASES.filter((item) => item.kind === "mesh")) test(`${scenario.model}: an acknowledged mesh remains pollable while new mesh work is held`, async () => {
    const fake = createFalWireFake({ apiKey: KEY, statusScript: ["COMPLETED"] });
    const client = new FalQueueClient({ apiKey: KEY, fetch: fake.fetch });
    const { requestId } = await granted(() => client.submit(scenario.model, scenario.body));
    const transport = createStudioFalQueueTransport({ fetch: fake.fetch });
    const download: StudioSendContext["downloadMedia"] = async (_endpoint, url) => {
      const response = await fake.fetch(url);
      return { bytes: new Uint8Array(await response.arrayBuffer()), mediaType: response.headers.get("content-type")! };
    };
    const pollContext = { ...context(scenario.model, "mesh", requestId, download), providerJobId: requestId, phase: null };
    expect(await granted(() => transport.poll!(pollContext))).toEqual({ state: "pending", nextPhase: FAL_RESULT_PHASE });
    const result = await granted(() => transport.poll!({ ...pollContext, phase: FAL_RESULT_PHASE }));
    expect(result.state).toBe("result");
    if (result.state !== "result") throw new Error("fal returned no mesh");
    expect(result.mediaType).toBe("model/gltf-binary");
    expect(Array.from(result.bytes.subarray(0, 4))).toEqual([0x67, 0x6c, 0x54, 0x46]);
    expect(result.evidence?.httpStatus).toBe(200);
  });

  test("a lost submit response throws after exactly one accepted submit", async () => {
    const fake = createFalWireFake({ apiKey: KEY });
    fake.inject("queue.submit", { kind: "network_after_accept" });
    const transport = createStudioFalQueueTransport({ fetch: fake.fetch });
    const prepared = await transport.prepare(request(CASES[0]!.model, "image_edit"), publisher);
    await expect(granted(() => transport.send(prepared, context(CASES[0]!.model, "image_edit", null, async () => { throw new Error("must not download"); })))).rejects.toThrow("fal queue request did not complete");
    expect(fake.jobs).toHaveLength(1);
    expect(fake.requests.filter((item) => item.method === "POST")).toHaveLength(1);
  });

  test("a failed fal job keeps its documented status evidence and never downloads", async () => {
    const fake = createFalWireFake({ apiKey: KEY, statusScript: ["FAILED"] });
    const model = CASES[0]!.model;
    const transport = createStudioFalQueueTransport({ fetch: fake.fetch });
    const prepared = await transport.prepare(request(model, "image_edit"), publisher);
    const sendContext = context(model, "image_edit", null, async () => { throw new Error("must not download"); });
    const sent = await granted(() => transport.send(prepared, sendContext));
    if (!("pending" in sent)) throw new Error("fal did not acknowledge the submit");
    const failed = await granted(() => transport.poll!({ ...sendContext, operation: { ...sendContext.operation, providerJobId: sent.providerJobId }, providerJobId: sent.providerJobId, phase: null }));
    expect(failed.state).toBe("failed");
    if (failed.state !== "failed" || failed.evidence === null) throw new Error("missing failure evidence");
    expect(JSON.parse(new TextDecoder().decode(failed.evidence.responseBytes))).toEqual({ status: "COMPLETED", error: "fal fake: scripted failure" });
    expect(fake.requests.map((item) => item.method)).toEqual(["POST", "GET"]);
  });

  test("a raw FAILED status is refused as an unknown queue status, never a failure or a download", async () => {
    const fake = createFalWireFake({ apiKey: KEY });
    let status: string | null = null;
    const fetch = async (input: string | URL | Request, init?: RequestInit) => (status !== null && String(input).endsWith("/status") ? new Response(status, { status: 200, headers: { "content-type": "application/json" } }) : fake.fetch(input, init));
    const model = CASES[0]!.model;
    const transport = createStudioFalQueueTransport({ fetch });
    const prepared = await transport.prepare(request(model, "image_edit"), publisher);
    const sendContext = context(model, "image_edit", null, async () => { throw new Error("must not download"); });
    const sent = await granted(() => transport.send(prepared, sendContext));
    if (!("pending" in sent)) throw new Error("fal did not acknowledge the submit");
    status = JSON.stringify({ status: "FAILED", request_id: sent.providerJobId });
    const failure = await granted(() => transport.poll!({ ...sendContext, operation: { ...sendContext.operation, providerJobId: sent.providerJobId }, providerJobId: sent.providerJobId, phase: null })).catch((error: unknown) => error);
    expect(String((failure as Error).message)).toContain("unknown queue status");
    expect((failure as Record<symbol, unknown>)[Symbol.for("backlot.studio.unusable-answer")]).toBe(true);
  });

  test("a non-JSON status body is refused as an invalid response, never pending or failed", async () => {
    const fake = createFalWireFake({ apiKey: KEY });
    let status: string | null = null;
    const fetch = async (input: string | URL | Request, init?: RequestInit) => (status !== null && String(input).endsWith("/status") ? new Response(status, { status: 200, headers: { "content-type": "text/html" } }) : fake.fetch(input, init));
    const model = CASES[0]!.model;
    const transport = createStudioFalQueueTransport({ fetch });
    const prepared = await transport.prepare(request(model, "image_edit"), publisher);
    const sendContext = context(model, "image_edit", null, async () => { throw new Error("must not download"); });
    const sent = await granted(() => transport.send(prepared, sendContext));
    if (!("pending" in sent)) throw new Error("fal did not acknowledge the submit");
    status = "<html>bad gateway</html>";
    const failure = await granted(() => transport.poll!({ ...sendContext, operation: { ...sendContext.operation, providerJobId: sent.providerJobId }, providerJobId: sent.providerJobId, phase: null })).catch((error: unknown) => error);
    expect(String((failure as Error).message)).toContain("invalid JSON");
    expect((failure as Record<symbol, unknown>)[Symbol.for("backlot.studio.unusable-answer")]).toBe(true);
  });

  test("a status answered for another request is an unusable answer", async () => {
    const fake = createFalWireFake({ apiKey: KEY });
    let status: string | null = null;
    const fetch = async (input: string | URL | Request, init?: RequestInit) => (status !== null && String(input).endsWith("/status") ? new Response(status, { status: 200, headers: { "content-type": "application/json" } }) : fake.fetch(input, init));
    const model = CASES[0]!.model;
    const transport = createStudioFalQueueTransport({ fetch });
    const prepared = await transport.prepare(request(model, "image_edit"), publisher);
    const sendContext = context(model, "image_edit", null, async () => { throw new Error("must not download"); });
    const sent = await granted(() => transport.send(prepared, sendContext));
    if (!("pending" in sent)) throw new Error("fal did not acknowledge the submit");
    status = JSON.stringify({ status: "IN_QUEUE", request_id: "00000000-0000-4000-8000-00000000dead" });
    const failure = await granted(() => transport.poll!({ ...sendContext, operation: { ...sendContext.operation, providerJobId: sent.providerJobId }, providerJobId: sent.providerJobId, phase: null })).catch((error: unknown) => error);
    expect(String((failure as Error).message)).toContain("another request");
    expect((failure as Record<symbol, unknown>)[Symbol.for("backlot.studio.unusable-answer")]).toBe(true);
  });

  test("a network failure is an ordinary failure, not an unusable answer", async () => {
    const fake = createFalWireFake({ apiKey: KEY });
    let outage = false;
    const fetch = async (input: string | URL | Request, init?: RequestInit) => {
      if (outage && String(input).endsWith("/status")) throw new TypeError("fetch failed");
      return fake.fetch(input, init);
    };
    const model = CASES[0]!.model;
    const transport = createStudioFalQueueTransport({ fetch });
    const prepared = await transport.prepare(request(model, "image_edit"), publisher);
    const sendContext = context(model, "image_edit", null, async () => { throw new Error("must not download"); });
    const sent = await granted(() => transport.send(prepared, sendContext));
    if (!("pending" in sent)) throw new Error("fal did not acknowledge the submit");
    outage = true;
    const failure = await granted(() => transport.poll!({ ...sendContext, operation: { ...sendContext.operation, providerJobId: sent.providerJobId }, providerJobId: sent.providerJobId, phase: null })).catch((error: unknown) => error);
    expect(String((failure as Error).message)).toContain("did not complete");
    expect((failure as Record<symbol, unknown>)[Symbol.for("backlot.studio.unusable-answer")]).toBeUndefined();
  });

  test("a non-2xx status answer is an unusable answer", async () => {
    const fake = createFalWireFake({ apiKey: KEY });
    let status: string | null = null;
    const fetch = async (input: string | URL | Request, init?: RequestInit) => (status !== null && String(input).endsWith("/status") ? new Response(status, { status: 503, headers: { "content-type": "application/json" } }) : fake.fetch(input, init));
    const model = CASES[0]!.model;
    const transport = createStudioFalQueueTransport({ fetch });
    const prepared = await transport.prepare(request(model, "image_edit"), publisher);
    const sendContext = context(model, "image_edit", null, async () => { throw new Error("must not download"); });
    const sent = await granted(() => transport.send(prepared, sendContext));
    if (!("pending" in sent)) throw new Error("fal did not acknowledge the submit");
    status = JSON.stringify({ detail: "unavailable" });
    const failure = await granted(() => transport.poll!({ ...sendContext, operation: { ...sendContext.operation, providerJobId: sent.providerJobId }, providerJobId: sent.providerJobId, phase: null })).catch((error: unknown) => error);
    expect(String((failure as Error).message)).toContain("HTTP 503");
    expect((failure as Record<symbol, unknown>)[Symbol.for("backlot.studio.unusable-answer")]).toBe(true);
  });

  test("a status body that cannot be read is no answer, not an unusable one", async () => {
    const fake = createFalWireFake({ apiKey: KEY });
    let broken = false;
    const fetch = async (input: string | URL | Request, init?: RequestInit) => {
      if (broken && String(input).endsWith("/status")) return new Response(new ReadableStream({ start(controller) { controller.error(new TypeError("connection reset")); } }), { status: 200, headers: { "content-type": "application/json" } });
      return fake.fetch(input, init);
    };
    const model = CASES[0]!.model;
    const transport = createStudioFalQueueTransport({ fetch });
    const prepared = await transport.prepare(request(model, "image_edit"), publisher);
    const sendContext = context(model, "image_edit", null, async () => { throw new Error("must not download"); });
    const sent = await granted(() => transport.send(prepared, sendContext));
    if (!("pending" in sent)) throw new Error("fal did not acknowledge the submit");
    broken = true;
    const failure = await granted(() => transport.poll!({ ...sendContext, operation: { ...sendContext.operation, providerJobId: sent.providerJobId }, providerJobId: sent.providerJobId, phase: null })).catch((error: unknown) => error);
    expect(String((failure as Error).message)).toContain("could not be read");
    expect((failure as Record<symbol, unknown>)[Symbol.for("backlot.studio.unusable-answer")]).toBeUndefined();
  });

  test("output-side failures are unusable answers: an invalid or unapproved output URL, a failed download, and credential-bearing media", async () => {
    const model = CASES[0]!.model;
    const cases: { readonly body: unknown; readonly download: "fail" | "credential" | "none" }[] = [
      { body: { images: [{ url: "not a url" }] }, download: "none" },
      { body: { images: [{ url: "https://evil.test/x.png" }] }, download: "none" },
      { body: { images: [{ url: "https://fal.media/x.png" }] }, download: "fail" },
      { body: { images: [{ url: "https://fal.media/x.png" }] }, download: "credential" },
    ];
    for (const { body, download } of cases) {
      const fake = createFalWireFake({ apiKey: KEY });
      let result: string | null = null;
      const fetch = async (input: string | URL | Request, init?: RequestInit) => (result !== null && String(input).includes("/requests/") && !String(input).endsWith("/status") ? new Response(result, { status: 200, headers: { "content-type": "application/json" } }) : fake.fetch(input, init));
      const transport = createStudioFalQueueTransport({ fetch });
      const prepared = await transport.prepare(request(model, "image_edit"), publisher);
      const downloadMedia = async () => {
        if (download === "fail") throw new Error("media host answered HTTP 503");
        if (download === "credential") return { bytes: new TextEncoder().encode(KEY), mediaType: "image/png" };
        throw new Error("must not download");
      };
      const sendContext = context(model, "image_edit", null, downloadMedia);
      const sent = await granted(() => transport.send(prepared, sendContext));
      if (!("pending" in sent)) throw new Error("fal did not acknowledge the submit");
      result = JSON.stringify(body);
      const failure = await granted(() => transport.poll!({ ...sendContext, operation: { ...sendContext.operation, providerJobId: sent.providerJobId }, providerJobId: sent.providerJobId, phase: "fal-result" })).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Record<symbol, unknown>)[Symbol.for("backlot.studio.unusable-answer")]).toBe(true);
    }
  });

  test("the Hunyuan wire fake accepts an untextured request", async () => {
    const fake = createFalWireFake({ apiKey: KEY });
    const client = new FalQueueClient({ apiKey: KEY, fetch: fake.fetch });
    await granted(() => client.submit("fal-ai/hunyuan3d/v2", { input_image_url: INPUT_URL, textured_mesh: false }));
    expect(fake.requests[0]?.json).toEqual({ input_image_url: INPUT_URL, textured_mesh: false });
  });

  test("refuses different jobs and poll phases before a request", async () => {
    const fake = createFalWireFake({ apiKey: KEY });
    const transport = createStudioFalQueueTransport({ fetch: fake.fetch });
    const current = "00000000-0000-4000-8000-000000000001";
    const pollContext = { ...context(CASES[0]!.model, "image_edit", current, async () => { throw new Error("must not download"); }), providerJobId: "00000000-0000-4000-8000-000000000002", phase: null };
    await expect(granted(() => transport.poll!(pollContext))).rejects.toThrow("does not match");
    await expect(granted(() => transport.poll!({ ...pollContext, providerJobId: current, phase: "another-provider-url" }))).rejects.toThrow("invalid fal queue poll phase");
    expect(fake.requests).toHaveLength(0);
  });

  test("refuses an unapproved result host before the broker is called", async () => {
    const fake = createFalWireFake({ apiKey: KEY });
    fake.inject("video.result", { kind: "status", status: 200, body: { images: [{ url: "https://fal.media.evil.invalid/file.png" }] } });
    const transport = createStudioFalQueueTransport({ fetch: fake.fetch });
    const job = "00000000-0000-4000-8000-000000000001";
    let downloads = 0;
    const pollContext = { ...context(CASES[0]!.model, "image_edit", job, async () => { downloads++; return { bytes: new Uint8Array(), mediaType: "image/png" }; }), providerJobId: job, phase: FAL_RESULT_PHASE };
    await expect(granted(() => transport.poll!(pollContext))).rejects.toThrow("unapproved host");
    expect(downloads).toBe(0);
  });

  test("provider errors cannot leak the key through errors or evidence", async () => {
    const fake = createFalWireFake({ apiKey: KEY });
    fake.inject("queue.submit", { kind: "status", status: 401, body: { detail: `bad key ${KEY}` } });
    const transport = createStudioFalQueueTransport({ fetch: fake.fetch });
    const prepared = await transport.prepare(request(CASES[0]!.model, "image_edit"), publisher);
    const error = await granted(() => transport.send(prepared, context(CASES[0]!.model, "image_edit", null, async () => { throw new Error("must not download"); }))).catch((value: unknown) => value);
    expect(String(error)).not.toContain(KEY);
    expect(JSON.stringify(fake.requests)).not.toContain(KEY);
    expect(String(error)).toContain("credential");
  });

  test("a JSON-escaped credential in a completed failure is not retained as evidence", async () => {
    const fake = createFalWireFake({ apiKey: KEY });
    const escaped = KEY.replace("a", "\\u0061");
    fake.inject("video.status", { kind: "status", status: 200, body: `{"status":"COMPLETED","error":"bad key ${escaped}"}` });
    const transport = createStudioFalQueueTransport({ fetch: fake.fetch });
    const job = "00000000-0000-4000-8000-000000000001";
    const pollContext = { ...context(CASES[0]!.model, "image_edit", job, async () => { throw new Error("must not download"); }), providerJobId: job, phase: null };
    await expect(granted(() => transport.poll!(pollContext))).rejects.toThrow("credential");
    expect(JSON.stringify(fake.requests)).not.toContain(KEY);
  });

  test("a JSON-escaped credential in a successful media URL never reaches the broker", async () => {
    const fake = createFalWireFake({ apiKey: KEY });
    const escaped = KEY.replace("a", "\\u0061");
    fake.inject("video.result", { kind: "status", status: 200, body: `{"images":[{"url":"https://v3.fal.media/image/${escaped}.png"}]}` });
    const transport = createStudioFalQueueTransport({ fetch: fake.fetch });
    const job = "00000000-0000-4000-8000-000000000001";
    const downloads: string[] = [];
    const pollContext = { ...context(CASES[0]!.model, "image_edit", job, async (_endpoint, url) => { downloads.push(url); return { bytes: new Uint8Array([1]), mediaType: "image/png" }; }), providerJobId: job, phase: FAL_RESULT_PHASE };
    await expect(granted(() => transport.poll!(pollContext))).rejects.toThrow("credential");
    expect(downloads).toEqual([]);
    expect(JSON.stringify(fake.requests)).not.toContain(KEY);
  });

  test("refuses an unplaceable area before publishing", async () => {
    const transport = createStudioFalQueueTransport({});
    let published = 0;
    const publish = { publishInput: async () => { published++; return { url: INPUT_URL }; } };
    const edit = request(CASES[0]!.model, "image_edit");
    if (edit.kind !== "image_edit") throw new Error("bad test request");
    await expect(transport.prepare({ ...edit, area: { x: 0, y: 0, width: 0.5, height: 0.5 } }, publish)).rejects.toThrow("edit area");
    expect(published).toBe(0);
  });
});

describe("fal poll authorization", () => {
  test("authorizes only the acknowledged job's exact status and result endpoints", async () => {
    const db = new MemoryStateDatabase();
    const production = new ProductionRepository(db, "account", { clock: () => 1000, maxClockSkewMs: 0 });
    const budget = new BudgetRepository(db, "account");
    await production.create("film", null); await budget.createProductionBudget("film", 1000);
    await production.enqueue({ productionId: "film", expectedRevision: 0, nextStatus: "active", nextState: null, action: { id: "action", kind: "generate", paid: false, payload: null } });
    await db.transaction(async (tx) => tx.create(hostedActionOperationIndexPath("account", "action"), emptyActionOperationIndex("film", "action")));
    const lease = await production.claim("film", "action", 1, "worker", "claim", 1000);
    if (!lease) throw new Error("claim failed");
    const job = "00000000-0000-4000-8000-000000000001";
    const operation: ProviderOperation = {
      id: "op", productionId: "film", parentActionId: "action", logicalStepId: "test", inputBindingDigest: operationInputDigest(["input"]),
      provider: "fal", model: "fal-ai/flux-pro/kontext", operationClass: "still-edit", endpointId: "fal.queue", credentialRevision: 1,
      requestDigest: "request", quoteDigest: "quote", maximumMicros: 1, state: "acknowledged", dispatchNonce: "nonce", providerJobId: job,
      acknowledgementDigest: "ack", resultDigest: null, costEvidenceDigest: null, actualMicros: null,
    };
    await db.transaction(async (tx) => tx.create(hostedOperationPath("account", "op"), operation));
    const repository = new OperationRepository(db, "account", { clock: () => 1000, maxClockSkewMs: 0, authority: {
      quote: async () => { throw new Error("not a quote"); }, dispatch: async () => {}, cost: async () => { throw new Error("not a settlement"); },
    } });
    const root = `https://queue.fal.run/fal-ai/flux-pro/requests/${job}`;
    const authorize = (transport: OperationTransport) => repository.authorizePoll({ operationId: "op", productionId: "film", expectedRevision: 1, lease, transport });
    const wire = (url: string, endpointId = "fal.queue"): OperationTransport => ({ endpointId, url, method: "GET", bodyDigest: EMPTY_DIGEST });
    await authorize(wire(`${root}/status`));
    await authorize(wire(root));
    for (const rejected of [root.replace(job, "00000000-0000-4000-8000-000000000002"), root.replace("queue.fal.run", "evil.invalid"), `${root}?logs=1`, `${root}/status?logs=1`, root.replace("flux-pro", "trellis")]) {
      await expect(authorize(wire(rejected))).rejects.toThrow("poll transport binding conflict");
    }
    await expect(authorize(wire(root, "fal.flux"))).rejects.toThrow("poll transport binding conflict");
  });
});
