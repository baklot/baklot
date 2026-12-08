import { describe, expect, test } from "bun:test";
import { studioRouteFor } from "../../../core/src/provider-endpoints.ts";
import { syntheticPng } from "../../../providers/test/wire-fakes/png.ts";
import { hostedContentDigest } from "../../src/hosted/intent.ts";
import { loadProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { hostedOperationPath, operationInputDigest, type ProviderOperation } from "../../src/hosted/operation-state.ts";
import type { Json, StateDatabase, StateTransaction } from "../../src/hosted/production-state.ts";
import type { StudioMediaRequest } from "../../src/hosted/studio/contract.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { advanceStudioMediaJob, enqueueStudioMediaJob, readStudioMediaJob, type StudioMediaJobInput, type StudioMediaRuntime } from "../../src/hosted/studio/media-jobs.ts";
import { fundBudget } from "./funding.ts";
import { ADDRESS, clock, generate, judgeStillGate, lockIntent, reviewStills, runtimeOf, seedWorld } from "./fixtures/produce-flow.ts";
import { setOperationCaps, spend } from "./fixtures/l-prod-world.ts";

const owner = { kind: "person", accountId: ADDRESS.accountId } as const;
const missing = { artifactId: "shot-still/SH02/1", revision: 1, digest: `sha256:${"a".repeat(64)}`, mediaType: "image/png", durationSeconds: null };
function stillEdit(base: typeof missing, shotId = "SH02"): StudioMediaJobInput {
 return { operationClass: "still-edit", unit: { kind: "shot", id: shotId }, stationId: "sources", scope: null,
  draft: { kind: "image_edit", base, instruction: "Change the light.", area: null }, technique: "edit-by-note", pin: null, attempt: 2,
  result: { artifactId: `shot-still/${shotId}/2`, type: "shot-still", summary: "Edited still", inputs: [] } };
}

async function approvedWorld() {
 const world = await seedWorld();
 await lockIntent(world.db, world.release);
 const runtime = runtimeOf(world.release, spend);
 await generate(world.db, runtime, "SH02", "shot-still");
 const still = await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "shot-still/SH02/1" });
 if (!still) throw new Error("generated still missing");
 const base = { artifactId: still.revision.artifactId, revision: still.revision.revision, digest: still.revision.digest, mediaType: "image/png", durationSeconds: null };
 return { ...world, runtime, base };
}

describe("picture media prerequisites", () => {
 test("a still edit cannot start before the board approval", async () => {
  const world = await seedWorld();
  await expect(enqueueStudioMediaJob(world.db, ADDRESS, stillEdit(missing), { clock, release: world.release, expectedWorkEpoch: null })).rejects.toThrow("approved board study");
 });

 test("a same-shot still edit carries the approved sketch as lineage, never as a provider reference", async () => {
  const w = await approvedWorld();
  const budget = await fundBudget(w.db, ADDRESS);
  await expect(enqueueStudioMediaJob(w.db, ADDRESS, stillEdit(w.base, "SH03"), { clock, release: w.release, expectedWorkEpoch: null, spendBudgetId: budget })).rejects.toThrow("edit base");
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, stillEdit(w.base), { clock, release: w.release, expectedWorkEpoch: null, spendBudgetId: budget });
  expect(queued.payload.result.inputs.some((ref) => ref.artifactId === "board-study/SH02")).toBe(true);
  expect(queued.payload.draft).toEqual(stillEdit(w.base).draft);
  expect(JSON.stringify(queued.payload.draft)).not.toContain("board-study");
 });

 test("a take edit needs a current approved still and a same-shot take base", async () => {
  const w = await approvedWorld();
  const budget = await fundBudget(w.db, ADDRESS);
  const fakeTake = { artifactId: "take/SH03/1", revision: 1, digest: `sha256:${"b".repeat(64)}`, mediaType: "video/mp4", durationSeconds: 5 };
  const edit: StudioMediaJobInput = { operationClass: "shot-edit", unit: { kind: "shot", id: "SH02" }, stationId: "takes", scope: null,
   draft: { kind: "video_edit", base: fakeTake, instruction: "Change the light.", area: null }, technique: "edit-by-note", pin: null, attempt: 2,
   result: { artifactId: "take/SH02/2", type: "take", summary: "Edited take", inputs: [] } };
  await expect(enqueueStudioMediaJob(w.db, ADDRESS, edit, { clock, release: w.release, expectedWorkEpoch: null, spendBudgetId: budget })).rejects.toThrow("approved still");
  await judgeStillGate(w.db, w.runtime, w.release, "SH02");
  await reviewStills(w.db, w.release, ["SH02"], { SH02: "approve" });
  await expect(enqueueStudioMediaJob(w.db, ADDRESS, edit, { clock, release: w.release, expectedWorkEpoch: null, spendBudgetId: budget })).rejects.toThrow("edit base");
  await generate(w.db, w.runtime, "SH02", "take");
  const take = await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "take/SH02/1" });
  if (!take) throw new Error("take missing");
  const base = { artifactId: take.revision.artifactId, revision: take.revision.revision, digest: take.revision.digest, mediaType: "video/mp4", durationSeconds: 5 };
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, { ...edit, draft: { kind: "video_edit", base, instruction: "Change the light.", area: null } }, { clock, release: w.release, expectedWorkEpoch: null, spendBudgetId: budget });
  expect(queued.payload.result.inputs).toContainEqual({ artifactId: w.base.artifactId, revision: w.base.revision, digest: w.base.digest });
 });

 test("a changed board holds an already queued edit before transport and refuses its retry", async () => {
  const w = await approvedWorld();
  const budget = await fundBudget(w.db, ADDRESS);
  const input = stillEdit(w.base);
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, input, { clock, release: w.release, expectedWorkEpoch: null, spendBudgetId: budget });
  const shot = await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "shot-contract/SH02" });
  if (!shot?.content || typeof shot.content !== "object" || Array.isArray(shot.content)) throw new Error("shot missing");
  await writeStudioArtifact(w.db, { ...ADDRESS, artifactId: shot.revision.artifactId, type: "shot-contract", baseRevision: shot.revision.revision, content: { ...shot.content, prompt: "The changed shot." }, author: owner, origin: "human_edit", summary: "Change shot", lineage: { from: "human_input" } });
  await expect(enqueueStudioMediaJob(w.db, ADDRESS, input, { clock, release: w.release, expectedWorkEpoch: null, spendBudgetId: budget })).rejects.toThrow();
  let sent = false;
  const media = { release: w.release, clock, maxClockSkewMs: 1000, workerId: "proof", leaseMs: 60000,
   transport: { async prepare() { throw new Error("unexpected preparation"); }, async send() { sent = true; throw new Error("unexpected send"); } },
   credentials: { forOperation: async () => "fake", forRead: async () => "fake" }, pricing: { trustedTariffKeys: {}, quoteMaxAgeMs: null },
   quotes: { async quote() { throw new Error("unexpected quote"); } }, artifacts: {}, measuredDuration: async () => null, downloadMedia: async () => { throw new Error("unexpected download"); },
  } as unknown as StudioMediaRuntime;
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, media)).kind).toBe("held");
  expect(sent).toBe(false);
 });

 test("a paid result whose board changes after send is retained once and recovered without publishing", async () => {
  const w = await approvedWorld();
  await setOperationCaps(w.db, { "still-edit": 1000 }, 90);
  const budget = await fundBudget(w.db, ADDRESS);
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, stillEdit(w.base), { clock, release: w.release, expectedWorkEpoch: null, spendBudgetId: budget });
  const sourceCatalog = loadProviderCatalog();
  const entries = sourceCatalog.entries.map((entry) => {
   if (!entry.operationClasses.includes("still-edit")) return entry;
   const { revision: _old, ...changed } = { ...entry, requestShape: { ...entry.requestShape, editInput: { value: true as const, source: { kind: "measurement" as const, observedAt: "2026-11-16T00:00:00Z" } } } };
   return { ...changed, revision: hostedContentDigest(changed) };
  });
  const catalog = { ...sourceCatalog, entries, revision: hostedContentDigest({ schemaVersion: 1, entries: entries.map(({ provider, model, revision }) => ({ provider, model, revision })) }),
   entry: (provider: string, model: string) => entries.find((item) => item.provider === provider && item.model === model),
   forClass: (operationClass: Parameters<typeof sourceCatalog.forClass>[0]) => entries.filter((item) => item.operationClasses.includes(operationClass)) };
  let sends = 0;
  const media: StudioMediaRuntime = {
   release: w.release, clock, maxClockSkewMs: 1000, workerId: "proof", leaseMs: 60000, artifacts: w.runtime.artifacts,
   catalog: () => catalog,
   credentials: { forOperation: async () => "fake", forRead: async () => "fake" }, pricing: { trustedTariffKeys: {}, quoteMaxAgeMs: null },
   quotes: { async quote({ candidate }) { return { ...candidate, accountId: ADDRESS.accountId, ref: `${candidate.provider}/${candidate.model}`, maximumMicroUsd: 100, source: "provider_facts", current: true }; } },
   transport: {
    async prepare(request) {
     const route = studioRouteFor(request.provider, request.operationClass);
     if (route === null) throw new Error("missing fake route");
     return { operationClass: request.operationClass, transport: { endpointId: route.endpointId, url: "https://vendor.test.invalid/submit", method: "POST", bodyDigest: operationInputDigest(request as unknown as Json) }, handle: request };
    },
    async send(prepared) {
     sends++;
     const request = prepared.handle as StudioMediaRequest;
     if (request.kind !== "image_edit") throw new Error("unexpected request");
     return { providerJobId: "fixture-job", pending: true };
    },
    async poll() { return { state: "result", bytes: syntheticPng(320, 180), mediaType: "image/png", evidence: null }; },
   },
   providerInput: () => ({ sign: async () => ({ url: "https://storage.googleapis.com/signed", expiresAtMs: clock() + 100000 }), minValidityMs: 10, maxValidityMs: 100000, allowedHosts: ["storage.googleapis.com"] }),
   measuredDuration: async () => null, downloadMedia: async () => { throw new Error("unexpected download"); },
  };
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, media)).kind).toBe("sent");
  const shot = await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "shot-contract/SH02" });
  if (!shot?.content || typeof shot.content !== "object" || Array.isArray(shot.content)) throw new Error("shot missing");
  await writeStudioArtifact(w.db, { ...ADDRESS, artifactId: shot.revision.artifactId, type: "shot-contract", baseRevision: shot.revision.revision, content: { ...shot.content, prompt: "The changed shot." }, author: owner, origin: "human_edit", summary: "Change shot", lineage: { from: "human_input" } });
  let crashMarker = true, crashAccounting = true;
  const interrupted: StateDatabase = {
   get: w.db.get.bind(w.db), listActions: w.db.listActions.bind(w.db),
   transaction: async <T>(body: (tx: StateTransaction) => Promise<T>) => {
    let marker = false, accounting = false;
    const value = await w.db.transaction((tx) => body({
     get: tx.get.bind(tx), delete: tx.delete.bind(tx),
     set(path, record) { if (path.includes("/operations/") && typeof record === "object" && record !== null && "state" in record && record.state === "result_ready") accounting = true; tx.set(path, record); },
     create(path, record) { if (path.includes("/stalePictureResults/")) marker = true; tx.create(path, record); },
    }));
    if (marker && crashMarker) { crashMarker = false; throw new Error("crash after stale result marker"); }
    if (accounting && crashAccounting) { crashAccounting = false; throw new Error("crash after result accounting"); }
    return value;
   },
  };
  await expect(advanceStudioMediaJob(interrupted, ADDRESS, queued.actionId, media)).rejects.toThrow("crash after stale result marker");
  expect(sends).toBe(1);
  expect(await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "shot-still/SH02/2" })).toBeNull();
  const markers = [...w.db.exportDocuments()].filter(([path]) => path.includes("/stalePictureResults/"));
  expect(markers).toHaveLength(1);
  const marker = markers[0]![1] as { operationId: string; digest: string };
  await expect(advanceStudioMediaJob(interrupted, ADDRESS, queued.actionId, media)).rejects.toThrow("crash after result accounting");
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, media)).kind).toBe("held");
  expect((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome).toMatchObject({
   outcome: "held", reason: "prohibition", detail: "The picture approval or edit base changed after submission. The result was retained for accounting and was not published. Approve the current Board and still as needed, then make it again.",
  });
  const operation = await w.db.get<ProviderOperation>(hostedOperationPath(ADDRESS.accountId, marker.operationId));
  expect(operation).toMatchObject({ state: "result_ready", resultDigest: marker.digest });
  expect(await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "shot-still/SH02/2" })).toBeNull();
  expect(sends).toBe(1);
 });
});
