import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import type { ArtifactDigest } from "../../core/src/domain.ts";
import type { ArtifactStore, StoredArtifact } from "../../core/src/ports.ts";
import type { CatalogEntry, FactSource } from "../../core/src/provider-catalog-entry.ts";
import { withHostedExecution, withHostedSpendAuthority } from "../../core/src/spend-authority.ts";
import { BudgetRepository, reservationPath } from "../../pipeline/src/hosted/budget-state.ts";
import { MemoryStateDatabase } from "../../pipeline/src/hosted/memory-state.ts";
import { captureProviderPollEvidence } from "../../pipeline/src/hosted/provider-poll-evidence.ts";
import { readStudioSettlementHold, settleStudioOperation } from "../../pipeline/src/hosted/studio/settlement.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, operationTransportDigest, OperationRepository, type TrustedQuote } from "../../pipeline/src/hosted/operation-state.ts";
import { ProductionRepository } from "../../pipeline/src/hosted/production-state.ts";
import type { StudioGenerationRequest, StudioSendContext } from "../../pipeline/src/hosted/studio/contract.ts";
import { SAND_TASKS_URL } from "../../providers/src/sand-client.ts";
import { createStudioVideoTransport } from "../src/studio/video-transport.ts";
import { quoteFromRate } from "../src/studio/quote-source.ts";

const ACCOUNT = "account";
const KEY = "synthetic-sand-key";
const FRAME = { artifactId: "approved-still", digest: `sha256:${"a".repeat(64)}` };
const FRAME_URL = "https://storage.example/approved-frame?signature=synthetic";
const JOB = "task /+";
const source: FactSource = { kind: "measurement", observedAt: "2026-01-01T00:00:00Z", title: "Synthetic facts" };
const entry = {
  provider: "sand", model: "magi-2", operationClasses: ["shot-video"],
  quoteRate: { value: { amountMicroUsd: 100, unit: "per_second_output", tier: "synthetic" }, source },
  limits: {
    durationSeconds: { value: { min: 4, max: 30 }, source },
    aspectRatios: { value: ["16:9"], source },
    resolutions: { value: [{ width: 1920, height: 1080 }], source },
  },
} as unknown as CatalogEntry;
const request: StudioGenerationRequest = {
  schemaVersion: 1, operationClass: "shot-video", shotId: "shot", provider: "sand", model: "magi-2", prompt: "A moving light", steering: [],
  width: 1920, height: 1080, aspect: "16:9", fps: 25, frames: 125, durationSeconds: 5, audioMode: "none", startFrame: FRAME, seed: null,
};

class MemoryArtifacts implements ArtifactStore {
  readonly values = new Map<string, Uint8Array>();
  async put(input: Uint8Array | string, mediaType: string): Promise<StoredArtifact> {
    if (typeof input === "string") throw new Error("unexpected file");
    const digest = `sha256:${createHash("sha256").update(input).digest("hex")}` as ArtifactDigest;
    this.values.set(digest, input);
    return { digest, bytes: input.byteLength, mediaType, path: `memory:${digest}` };
  }
  async get(digest: ArtifactDigest): Promise<StoredArtifact | null> {
    const bytes = this.values.get(digest);
    return bytes ? { digest, bytes: bytes.byteLength, mediaType: "application/octet-stream", path: `memory:${digest}` } : null;
  }
  async verify(digest: ArtifactDigest): Promise<boolean> {
    const bytes = this.values.get(digest);
    return bytes !== undefined && `sha256:${createHash("sha256").update(bytes).digest("hex")}` === digest;
  }
}

async function fixture(lost: boolean | "balance" = false) {
  const db = new MemoryStateDatabase();
  const calls: { method: string; url: string; headers: Headers; body: string }[] = [];
  const downloads: string[] = [];
  const fetchFn = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? "GET";
    calls.push({ method, url: String(input), headers: new Headers(init?.headers), body: typeof init?.body === "string" ? init.body : "" });
    if (method === "POST") {
      if (lost === "balance") return Response.json({ error: { code: "InsufficientBalance", message: "private vendor text" } }, { status: 400 });
      if (lost) throw new Error("synthetic lost acknowledgement");
      return Response.json({ id: JOB });
    }
    if (calls.filter((call) => call.method === "GET").length === 1) return Response.json({ status: "running" });
    return Response.json({ status: "succeeded", content: { video_url: "https://files.example/result.mp4" } });
  };
  const makeTransport = () => createStudioVideoTransport({
    sand: { catalog: () => entry, fetch: fetchFn },
    publishStartFrame: async (frame) => { expect(frame).toEqual(FRAME); return { url: FRAME_URL }; },
  });
  const transport = makeTransport();
  const prepared = await transport.prepare(request);
  const productions = new ProductionRepository(db, ACCOUNT, { maxClockSkewMs: 0 });
  const budget = new BudgetRepository(db, ACCOUNT);
  await productions.create("film", null);
  await budget.createProductionBudget("film", 5000);
  await productions.enqueue({ productionId: "film", expectedRevision: 0, nextStatus: "active", nextState: null, action: { id: "action", kind: "generate", paid: false, payload: null } });
  await db.transaction(async (tx) => tx.create(hostedActionOperationIndexPath(ACCOUNT, "action"), emptyActionOperationIndex("film", "action")));
  const lease = await productions.claim("film", "action", 1, "worker", "claim", 60_000);
  if (!lease) throw new Error("lease missing");
  const binding = { productionId: "film", expectedRevision: 1, lease };
  const quote: TrustedQuote = { provider: "sand", model: "magi-2", operationClass: "shot-video", endpointId: "sand.video", credentialRevision: 1, requestDigest: "request", quoteDigest: "quote", maximumMicros: 1000, transportDigest: operationTransportDigest(prepared.transport) };
  const repository = (account: string) => new OperationRepository(db, account, { maxClockSkewMs: 0, authority: { quote: async () => quote, dispatch: async () => {}, cost: async () => ({ basis: "proven_not_submitted", micros: 0, evidenceDigest: "none" }) } });
  const ops = repository(ACCOUNT);
  const operation = (await ops.beginOperation({ ...binding, logicalStepId: "shot", inputBindingDigest: "binding" })).operation;
  const permit = await ops.authorizeDispatch({ ...binding, operationId: operation.id });
  const context: StudioSendContext = {
    accountId: ACCOUNT, apiKey: KEY,
    operation: { id: operation.id, provider: "sand", model: "magi-2", endpointId: "sand.video", operationClass: "shot-video", credentialRevision: 1, providerJobId: null },
    downloadMedia: async (endpoint, url) => { expect(endpoint).toBe("sand.video"); downloads.push(url); return { bytes: new Uint8Array([0, 1, 2]), mediaType: "video/mp4" }; },
  };
  return { db, calls, downloads, makeTransport, transport, prepared, ops, repository, operation, permit, binding, context };
}

test("Sand reserves and sends one exact first-frame request, then resumes polling the bound job", async () => {
  const f = await fixture();
  expect(f.calls).toEqual([]);
  const wrong = f.repository("other-account");
  await expect(withHostedExecution(() => withHostedSpendAuthority((observed) => wrong.consumeDispatch({ ...f.binding, permit: f.permit, transport: observed }), () => f.transport.send(f.prepared, { ...f.context, accountId: "other-account" })))).rejects.toThrow();
  expect(f.calls).toEqual([]);
  expect((await f.db.get<{ status: string; maximumMicros: number }>(reservationPath(ACCOUNT, f.operation.id)))).toMatchObject({ status: "reserved", maximumMicros: 1000 });
  await expect(f.ops.consumeDispatch({ ...f.binding, permit: f.permit, transport: { ...f.prepared.transport, bodyDigest: "wrong" } })).rejects.toThrow("binding conflict");
  await f.ops.consumeDispatch({ ...f.binding, permit: f.permit, transport: f.prepared.transport });
  const sent = await withHostedExecution(() => withHostedSpendAuthority(async (observed) => {
    expect(operationTransportDigest(observed)).toBe(operationTransportDigest(f.prepared.transport));
  }, () => f.transport.send(f.prepared, f.context)));
  expect(sent).toEqual({ providerJobId: JOB, pending: true });
  expect(f.calls).toHaveLength(1);
  expect(JSON.parse(f.calls[0]!.body)).toEqual({ model: "magi-2", content: [{ type: "text", text: "A moving light" }, { type: "image_url", role: "first_frame", image_url: { url: FRAME_URL } }], duration: 5, ratio: "16:9", resolution: "1080p", generate_audio: false });
  expect(f.calls[0]!.headers.get("authorization")).toBe(`Bearer ${KEY}`);
  await f.ops.recordAcknowledgement(f.permit, JOB, "ack");
  const resumed = f.repository(ACCOUNT);
  const resumedTransport = f.makeTransport();
  const pollContext = { ...f.context, operation: { ...f.context.operation, providerJobId: JOB }, providerJobId: JOB };
  await expect(withHostedExecution(() => withHostedSpendAuthority((observed) => wrong.authorizePoll({ ...f.binding, operationId: f.operation.id, transport: observed }), () => resumedTransport.poll!(pollContext)))).rejects.toThrow();
  expect(f.calls).toHaveLength(1);
  await expect(withHostedExecution(() => withHostedSpendAuthority((observed) => resumed.authorizePoll({ ...f.binding, operationId: f.operation.id, transport: observed }), () => resumedTransport.poll!({ ...pollContext, providerJobId: "different" })))).rejects.toThrow();
  expect(f.calls).toHaveLength(1);
  const poll = () => withHostedExecution(() => withHostedSpendAuthority((observed) => resumed.authorizePoll({ ...f.binding, operationId: f.operation.id, transport: observed }), () => resumedTransport.poll!(pollContext)));
  expect(await poll()).toEqual({ state: "pending" });
  const result = await poll();
  expect(result.state).toBe("result");
  if (result.state !== "result") throw new Error("missing result");
  expect(f.downloads).toEqual(["https://files.example/result.mp4"]);
  expect(f.calls.map(({ method, url }) => `${method} ${url}`)).toEqual([`POST ${SAND_TASKS_URL}`, `GET ${SAND_TASKS_URL}/task%20%2F%2B`, `GET ${SAND_TASKS_URL}/task%20%2F%2B`]);
  if (result.evidence === null) throw new Error("missing poll evidence");
  const acknowledged = await resumed.getOperation(f.operation.id);
  if (acknowledged === null) throw new Error("missing operation");
  const store = new MemoryArtifacts();
  await captureProviderPollEvidence({ db: f.db, store, accountId: ACCOUNT, operation: acknowledged, providerJobId: JOB, ...result.evidence });
  const digest = `sha256:${createHash("sha256").update(result.bytes).digest("hex")}`;
  await resumed.recordResultPendingCost(f.permit, digest);
  const settled = await settleStudioOperation(f.db, { accountId: ACCOUNT, productionId: "film" }, f.operation.id, {
    store, readBytes: async (digest) => { const bytes = store.values.get(digest); if (!bytes) throw new Error("missing evidence"); return bytes; },
    resolveCredential: async () => null,
  });
  expect(settled).toMatchObject({ status: "waiting" });
  expect(await readStudioSettlementHold(f.db, ACCOUNT, f.operation.id)).toMatchObject({ reason: "unreported" });
  expect(await resumed.getOperation(f.operation.id)).toMatchObject({ state: "result_ready", resultDigest: digest, actualMicros: null });
  expect(await f.db.get(reservationPath(ACCOUNT, f.operation.id))).toMatchObject({ status: "reserved", maximumMicros: 1000, actualMicros: null });
});

test("a lost Sand acknowledgement remains unknown with one POST and a reserved amount", async () => {
  const f = await fixture(true);
  await f.ops.consumeDispatch({ ...f.binding, permit: f.permit, transport: f.prepared.transport });
  await expect(withHostedExecution(() => withHostedSpendAuthority(async (observed) => {
    expect(operationTransportDigest(observed)).toBe(operationTransportDigest(f.prepared.transport));
  }, () => f.transport.send(f.prepared, f.context)))).rejects.toThrow("outcome is unknown");
  await f.ops.markUnknown(f.permit);
  expect(await f.ops.getOperation(f.operation.id)).toMatchObject({ state: "unknown", providerJobId: null });
  expect(await f.db.get(reservationPath(ACCOUNT, f.operation.id))).toMatchObject({ status: "reserved", maximumMicros: 1000 });
  expect(f.calls.map(({ method }) => method)).toEqual(["POST"]);
  await expect(f.ops.authorizeDispatch({ ...f.binding, operationId: f.operation.id })).rejects.toThrow();
});

test("Sand quotes only a sourced per-second rate for the exact serialized duration", () => {
  expect(quoteFromRate(entry, request)).toBe(500);
  expect(quoteFromRate(entry, { ...request, durationSeconds: 4 })).toBeNull();
  expect(quoteFromRate(entry, { ...request, frames: 126 })).toBeNull();
  expect(quoteFromRate({ ...entry, quoteRate: { value: { amountMicroUsd: 100, unit: "per_request", tier: "synthetic" }, source } }, request)).toBeNull();
});

test("Sand insufficient balance is surfaced without treating it as proof of zero spend", async () => {
  const f = await fixture("balance");
  await f.ops.consumeDispatch({ ...f.binding, permit: f.permit, transport: f.prepared.transport });
  const result = await withHostedExecution(() => withHostedSpendAuthority(async (observed) => {
    expect(operationTransportDigest(observed)).toBe(operationTransportDigest(f.prepared.transport));
  }, () => f.transport.send(f.prepared, f.context)));
  expect(result).toEqual({ providerJobId: null, failed: "Sand reported insufficient balance." });
  await f.ops.markUnknown(f.permit);
  expect(await f.ops.getOperation(f.operation.id)).toMatchObject({ state: "unknown" });
  expect(await f.db.get(reservationPath(ACCOUNT, f.operation.id))).toMatchObject({ status: "reserved", actualMicros: null });
  expect(f.calls.map(({ method }) => method)).toEqual(["POST"]);
});

test("an oversized Sand poll response is stopped before it can become terminal evidence", async () => {
  const f = await fixture();
  await f.ops.consumeDispatch({ ...f.binding, permit: f.permit, transport: f.prepared.transport });
  await withHostedExecution(() => withHostedSpendAuthority(async () => {}, () => f.transport.send(f.prepared, f.context)));
  await f.ops.recordAcknowledgement(f.permit, JOB, "ack");
  let chunksRead = 0;
  const chunks = Array.from({ length: 40 }, () => new Uint8Array(65_536).fill(120));
  const oversized = () => new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (chunksRead === 0) controller.enqueue(new TextEncoder().encode('{"status":"failed","padding":"'));
      else if (chunksRead <= chunks.length) controller.enqueue(chunks[chunksRead - 1]!);
      else { controller.enqueue(new TextEncoder().encode('"}')); controller.close(); }
      chunksRead++;
    },
  }), { status: 200, headers: { "content-type": "application/json" } });
  const transport = createStudioVideoTransport({ sand: { catalog: () => entry, fetch: async () => oversized() }, publishStartFrame: async () => ({ url: FRAME_URL }) });
  const context = { ...f.context, operation: { ...f.context.operation, providerJobId: JOB }, providerJobId: JOB };
  await expect(withHostedExecution(() => withHostedSpendAuthority((observed) => f.ops.authorizePoll({ ...f.binding, operationId: f.operation.id, transport: observed }), () => transport.poll!(context)))).rejects.toThrow();
  expect(chunksRead).toBeLessThan(25);
  expect(await f.ops.getOperation(f.operation.id)).toMatchObject({ state: "acknowledged" });
  expect(await f.db.get(reservationPath(ACCOUNT, f.operation.id))).toMatchObject({ status: "reserved", actualMicros: null });
});
