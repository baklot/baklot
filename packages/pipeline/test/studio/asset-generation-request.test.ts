import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { reservationPath, type Reservation } from "../../src/hosted/budget-state.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, prepareActionOperationMembership, prepareOperationIndexAppend, prepareOperationIndexTransition, readActionOperationIndexInTransaction, type PreparedActionOperationMembership } from "../../src/hosted/operation-index.ts";
import { hostedOperationId, hostedOperationPath, type ProviderOperation } from "../../src/hosted/operation-state.ts";
import { hostedActionPath, type Action, type Json } from "../../src/hosted/production-state.ts";
import {
 assertStudioAssetGenerationRequestCurrent, assertStudioAssetGenerationSlotFree,
 prepareStudioAssetGenerationRequestCloseInTransaction, prepareStudioAssetGenerationRequestInTransaction,
 studioAssetGenerationRequestPath, studioAssetGenerationSlotPath,
 type StudioAssetGenerationOwnerFence, type StudioAssetGenerationRequest, type StudioAssetGenerationRequestInput,
} from "../../src/hosted/studio/asset-generation-request.ts";
import { STUDIO_MEDIA_ACTION_FORMAT, STUDIO_MEDIA_ACTION_KIND } from "../../src/hosted/studio/kind.ts";
import { ensureStudioLibrary, STUDIO_LIBRARY_PRODUCTION_ID } from "../../src/hosted/studio/library.ts";
import { studioProjectsPath } from "../../src/hosted/studio/projects.ts";
import { readStudioLayerArtifact, writeStudioLayerArtifacts } from "../../src/hosted/studio/scope-store.ts";

const ACCOUNT = "asset-owner";
const OWNER = { kind: "person", accountId: ACCOUNT } as const;
const LAYER = { kind: "project", projectId: "own" } as const;
const NOW = Date.UTC(2026, 10, 18);
const ownerFence: StudioAssetGenerationOwnerFence = async (tx, accountId, actor) => {
 const standing = await tx.get<{ accountId: string; owner: boolean }>("test-owner/current");
 return standing?.owner === true && standing.accountId === accountId && actor.accountId === accountId;
};

function input(key = "host", token = "request-one"): StudioAssetGenerationRequestInput {
 return {
  actor: OWNER, createToken: token, asset: { projectId: "own", type: "cast", key }, mode: "create", expectedBase: null, baseContent: null,
  content: {
   character: { role: "character", id: key, name: "Host", visualIdentity: "A host in a blue coat." },
   view: "front", draft: { kind: "image_edit", base: { artifactId: "source/reference/1", revision: 1, digest: `sha256:${"a".repeat(64)}`, mediaType: "image/png", durationSeconds: null }, instruction: "Change the light.", area: null },
   pin: null, requiredCapabilities: [], result: { summary: "Character reference", inputs: [] },
  }, attempt: 1, nowMs: NOW,
 };
}

async function world(): Promise<MemoryStateDatabase> {
 const db = new MemoryStateDatabase();
 await ensureStudioLibrary(db, ACCOUNT);
 await db.transaction(async (tx) => { tx.create("test-owner/current", { accountId: ACCOUNT, owner: true }); });
 return db;
}

function actionOf(request: StudioAssetGenerationRequest): Action {
 const payload = {
  format: STUDIO_MEDIA_ACTION_FORMAT, assetGenerationRequestId: request.requestId, assetRef: request.assetRef,
  scope: { kind: "project", id: request.assetRef.projectId }, unit: { kind: "asset", id: request.requestId }, stationId: null,
  operationClass: "still-edit", logicalStepId: request.logicalStepId, inputDigest: request.inputDigest, attempt: request.attempt, expectedOrdinal: 0,
  technique: "edit-by-note", draft: request.content.draft, pin: request.content.pin, requiredCapabilities: request.content.requiredCapabilities,
  result: { artifactId: request.resultArtifactId, type: "shot-still", ...request.content.result },
 };
 return { id: request.actionId, productionId: STUDIO_LIBRARY_PRODUCTION_ID, kind: STUDIO_MEDIA_ACTION_KIND, paid: false, payload: payload as unknown as Json, fingerprint: "fixture", status: "pending", epoch: 0, owner: null, claimId: null, expiresAtMs: null, createdAtMs: NOW, updatedAtMs: NOW, result: null };
}

async function issue(db: MemoryStateDatabase, request: StudioAssetGenerationRequestInput, createAction = true) {
 return db.transaction(async (tx) => {
  const prepared = await prepareStudioAssetGenerationRequestInTransaction(tx, ACCOUNT, request, ownerFence);
  prepared.commit();
  if (prepared.created && createAction) tx.create(hostedActionPath(ACCOUNT, prepared.request.actionId), actionOf(prepared.request));
  return { request: prepared.request, created: prepared.created };
 });
}

async function terminal(db: MemoryStateDatabase, request: StudioAssetGenerationRequest, result: Json): Promise<void> {
 await db.transaction(async (tx) => {
  const path = hostedActionPath(ACCOUNT, request.actionId);
  const action = await tx.get<Action>(path);
  if (!action) throw new Error("missing action");
  tx.set(path, { ...action, status: "succeeded", result });
 });
}

async function close(db: MemoryStateDatabase, request: StudioAssetGenerationRequest, reason: "declined" | "abandoned", membership?: PreparedActionOperationMembership) {
 return db.transaction(async (tx) => {
  const prepared = await prepareStudioAssetGenerationRequestCloseInTransaction(tx, ACCOUNT, { requestId: request.requestId, actor: OWNER, reason, nowMs: NOW + 1, ...(membership === undefined ? {} : { membership }) }, ownerFence);
  prepared.commit();
  return prepared.request;
 });
}

async function attachPendingOperation(db: MemoryStateDatabase, request: StudioAssetGenerationRequest): Promise<string> {
 const id = hostedOperationId(STUDIO_LIBRARY_PRODUCTION_ID, request.logicalStepId, 0);
 const operation: ProviderOperation = {
  id, productionId: STUDIO_LIBRARY_PRODUCTION_ID, parentActionId: request.actionId, logicalStepId: request.logicalStepId,
  inputBindingDigest: "request", provider: "fal", model: "model", credentialRevision: 1, requestDigest: "request", quoteDigest: "quote", maximumMicros: 100,
  state: "reserved", dispatchNonce: null, providerJobId: null, acknowledgementDigest: null, resultDigest: null, costEvidenceDigest: null, actualMicros: null,
  accounting: { schema: 1, basis: "pending" },
 };
 const reservation = { actionId: id, productionId: STUDIO_LIBRARY_PRODUCTION_ID, maximumMicros: 100, status: "reserved", actualMicros: null, settlementEvidence: null, accounting: { schema: 1, basis: "pending" }, feeApproval: { actionId: request.actionId, revision: 1 } };
 await db.transaction(async (tx) => { tx.create(hostedActionOperationIndexPath(ACCOUNT, request.actionId), emptyActionOperationIndex(STUDIO_LIBRARY_PRODUCTION_ID, request.actionId)); });
 await db.transaction(async (tx) => {
  const head = await readActionOperationIndexInTransaction(tx, ACCOUNT, STUDIO_LIBRARY_PRODUCTION_ID, request.actionId);
  const append = await prepareOperationIndexAppend(tx, ACCOUNT, head, id);
  tx.create(hostedOperationPath(ACCOUNT, id), { ...operation, indexOrdinal: append.ordinal });
  tx.create(reservationPath(ACCOUNT, id), reservation);
  append.commit();
 });
 return id;
}

async function accountOperation(db: MemoryStateDatabase, id: string, basis: "pending" | "metered_list_price" | "provider_billed"): Promise<void> {
 await db.transaction(async (tx) => {
  const operation = await tx.get<ProviderOperation>(hostedOperationPath(ACCOUNT, id));
  const reservation = await tx.get<Reservation>(reservationPath(ACCOUNT, id));
  if (!operation || !reservation) throw new Error("missing operation accounting");
  const nextState = basis === "pending" ? "unknown" : "settled";
  const transition = await prepareOperationIndexTransition(tx, ACCOUNT, operation, nextState);
  const accounting = basis === "pending" ? { schema: 1 as const, basis: "pending" as const }
   : basis === "metered_list_price" ? { schema: 1 as const, basis, provisionalMicros: 40 }
    : { schema: 1 as const, basis, priorMetered: null };
  const actualMicros = basis === "provider_billed" ? 40 : null;
  const evidence = basis === "pending" ? null : "evidence";
  tx.set(hostedOperationPath(ACCOUNT, id), { ...operation, state: nextState, actualMicros, costEvidenceDigest: evidence, accounting });
  tx.set(reservationPath(ACCOUNT, id), { ...reservation, status: basis === "pending" ? "reserved" : "settled", actualMicros, settlementEvidence: evidence, accounting });
  transition();
 });
}

describe("durable asset generation requests", () => {
 test("a real owner issues an intended first version, atomically binds the action, and replays without another slot", async () => {
  const db = await world();
  const first = await issue(db, input());
  expect(first.created).toBe(true);
  expect(first.request.assetRef).toEqual({ projectId: "own", type: "cast", key: "host", version: 1 });
  expect(await db.transaction((tx) => assertStudioAssetGenerationRequestCurrent(tx, ACCOUNT, first.request.requestId))).toEqual(first.request);
  expect(await db.transaction((tx) => tx.get(studioAssetGenerationSlotPath(ACCOUNT, LAYER, "cast")))).toMatchObject({ requestId: first.request.requestId });
  const replay = await issue(db, { ...input(), nowMs: NOW + 10 });
  expect(replay).toEqual({ request: first.request, created: false });
  await expect(issue(db, { ...input(), content: { ...input().content, view: "profile" } })).rejects.toThrow("different request");
 });

 test("a request without its atomically enqueued action cannot authorize a quote or spend", async () => {
  const db = await world();
  const created = await issue(db, input(), false);
  await expect(db.transaction((tx) => assertStudioAssetGenerationRequestCurrent(tx, ACCOUNT, created.request.requestId))).rejects.toThrow("action is unavailable");
 });

 test("missing owner standing, unknown or foreign projects, unsupported asset kinds and mismatched keys refuse", async () => {
  const db = await world();
  await db.transaction(async (tx) => { tx.set("test-owner/current", { accountId: ACCOUNT, owner: false }); });
  await expect(issue(db, input())).rejects.toThrow("requires the account owner");
  await db.transaction(async (tx) => { tx.set("test-owner/current", { accountId: ACCOUNT, owner: true }); });
  await expect(issue(db, { ...input(), actor: { kind: "person", accountId: "another-account" } })).rejects.toThrow("requires the account owner");
  const foreign = "p_aaaaaaaaaaaaaaaaaaaaaaaaaa";
  await db.transaction(async (tx) => { tx.set(studioProjectsPath("another-account"), { schemaVersion: 1, projects: [{ projectId: foreign, kind: "client", title: "Other", label: null, parentId: null, plannedEpisodes: null, createdAt: new Date(NOW).toISOString(), createdBy: { kind: "person", accountId: "another-account" } }], placements: [] }); });
  await expect(issue(db, { ...input(), asset: { ...input().asset, projectId: foreign } })).rejects.toThrow("does not exist in this account");
  for (const type of ["rights", "series-state", "product", "ident"] as const) {
   await expect(issue(db, { ...input(), asset: { ...input().asset, type } })).rejects.toThrow("invalid asset generation request input");
  }
  await expect(issue(db, { ...input(), content: { ...input().content, character: { ...input().content.character, id: "someone-else" } } })).rejects.toThrow("does not name a character");
  expect(await db.get(studioAssetGenerationSlotPath(ACCOUNT, LAYER, "cast"))).toBeNull();
 });

 test("the server fences the real cast pointer, content and create-versus-revise target", async () => {
  const db = await world();
  const cast: Json = { schemaVersion: 1, members: [{ role: "character", id: "host", name: "Host", visualIdentity: "A blue coat." }] };
  await writeStudioLayerArtifacts(db, ACCOUNT, [{ lineage: { from: "human_input" }, layer: LAYER, artifactId: "cast", type: "cast", baseRevision: null, content: cast, author: OWNER, origin: "human_edit", summary: "Create cast" }], { clock: () => NOW });
  const base = await readStudioLayerArtifact(db, ACCOUNT, LAYER, "cast");
  if (!base) throw new Error("missing cast");
  const request = { ...input(), mode: "revise" as const, expectedBase: { revision: base.pointer.revision, digest: base.pointer.digest }, baseContent: base.content };
  await expect(issue(db, { ...request, mode: "create" })).rejects.toThrow("create or revise target");
  await expect(issue(db, { ...request, baseContent: { schemaVersion: 1, members: [] } })).rejects.toThrow("base content does not match");
  await expect(issue(db, { ...request, expectedBase: { ...request.expectedBase, revision: 2 } })).rejects.toThrow("asset base changed");
  const newCharacter = { ...input("guest", "new-character"), expectedBase: request.expectedBase, baseContent: base.content };
  await expect(issue(db, { ...newCharacter, mode: "revise" })).rejects.toThrow("create or revise target");
  const proposed = await db.transaction(async (tx) => (await prepareStudioAssetGenerationRequestInTransaction(tx, ACCOUNT, newCharacter, ownerFence)).request);
  expect(proposed.assetRef.version).toBe(2);
  const created = await issue(db, request);
  expect(created.request.assetRef.version).toBe(2);
  expect(created.request.base).toEqual(request.expectedBase);
 });

 test("different asset keys in one cast document compete for the same slot", async () => {
  const db = await world();
  const results = await Promise.allSettled([issue(db, input("host", "a")), issue(db, input("guest", "b"))]);
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  const rejected = results.find((result) => result.status === "rejected");
  expect(rejected?.status === "rejected" ? String(rejected.reason) : "").toContain("another asset generation owns this document slot");
  await expect(db.transaction((tx) => assertStudioAssetGenerationSlotFree(tx, ACCOUNT, LAYER, "cast"))).rejects.toThrow("using this document");
 });

 test("altered enqueued content cannot use the issued authority", async () => {
  const db = await world();
  const created = await issue(db, input());
  const actionPath = hostedActionPath(ACCOUNT, created.request.actionId);
  const original = await db.get<Action>(actionPath);
  if (!original) throw new Error("missing action");
  const originalPayload = original.payload;
  if (originalPayload === null || typeof originalPayload !== "object" || Array.isArray(originalPayload)) throw new Error("invalid action payload");
  for (const changed of [{ attempt: 2 }, { unit: { kind: "asset", id: "different" } }, { assetGenerationRequestId: "other" }, { unboundSwitch: true }]) {
   await db.transaction(async (tx) => { tx.set(actionPath, { ...original, payload: { ...originalPayload, ...changed } }); });
   await expect(db.transaction((tx) => assertStudioAssetGenerationRequestCurrent(tx, ACCOUNT, created.request.requestId))).rejects.toThrow("action binding changed");
  }
  await db.transaction(async (tx) => { tx.set(actionPath, original); });
  expect(await db.transaction((tx) => assertStudioAssetGenerationRequestCurrent(tx, ACCOUNT, created.request.requestId))).toEqual(created.request);
 });

 test("normal shared-document writes refuse an active slot and succeed after an unsent decline", async () => {
  const db = await world();
  const created = await issue(db, input());
  const cast: Json = { schemaVersion: 1, members: [{ role: "character", id: "other", name: "Other", visualIdentity: "A red coat." }] };
  const write = { lineage: { from: "human_input" }, layer: LAYER, artifactId: "cast", type: "cast", baseRevision: null, content: cast, author: OWNER, origin: "human_edit", summary: "Create cast" } as const;
  await expect(writeStudioLayerArtifacts(db, ACCOUNT, [write], { clock: () => NOW })).rejects.toThrow("an asset generation is using this document");
  expect(await readStudioLayerArtifact(db, ACCOUNT, LAYER, "cast")).toBeNull();
  expect(await db.transaction((tx) => assertStudioAssetGenerationRequestCurrent(tx, ACCOUNT, created.request.requestId))).toEqual(created.request);
  await terminal(db, created.request, { outcome: "not_submitted", operationId: null });
  await close(db, created.request, "declined");
  await writeStudioLayerArtifacts(db, ACCOUNT, [write], { clock: () => NOW });
  expect((await readStudioLayerArtifact(db, ACCOUNT, LAYER, "cast"))?.content).toEqual(cast);
 });

 test("issuing a request and writing the same document cannot both commit", async () => {
  const db = await world();
  const cast: Json = { schemaVersion: 1, members: [{ role: "character", id: "other", name: "Other", visualIdentity: "A red coat." }] };
  const write = { lineage: { from: "human_input" }, layer: LAYER, artifactId: "cast", type: "cast", baseRevision: null, content: cast, author: OWNER, origin: "human_edit", summary: "Create cast" } as const;
  const [issued, written] = await Promise.allSettled([issue(db, input()), writeStudioLayerArtifacts(db, ACCOUNT, [write], { clock: () => NOW })]);
  expect([issued, written].filter((result) => result.status === "fulfilled")).toHaveLength(1);
  const slot = await db.get(studioAssetGenerationSlotPath(ACCOUNT, LAYER, "cast"));
  const layer = await readStudioLayerArtifact(db, ACCOUNT, LAYER, "cast");
  expect(slot === null).toBe(layer !== null);
 });

 test("declining an unsent terminal request keeps its history and permits a new request for the unused version", async () => {
  const db = await world();
  const first = await issue(db, input());
  await expect(close(db, first.request, "declined")).rejects.toThrow("action is not terminal");
  expect(await db.get(studioAssetGenerationSlotPath(ACCOUNT, LAYER, "cast"))).not.toBeNull();
  await terminal(db, first.request, { outcome: "not_submitted", operationId: null });
  const ended = await close(db, first.request, "declined");
  expect(ended).toMatchObject({ status: "declined", endedAtMs: NOW + 1 });
  expect(await db.get(studioAssetGenerationRequestPath(ACCOUNT, first.request.requestId))).toEqual(ended);
  expect(await db.get(studioAssetGenerationSlotPath(ACCOUNT, LAYER, "cast"))).toBeNull();
  expect((await issue(db, input())).created).toBe(false);
  const next = await issue(db, input("host", "new-request"));
  expect(next.request.assetRef.version).toBe(1);
  expect(next.request.requestId).not.toBe(first.request.requestId);
 });

 test("unknown and provisional liability cannot release a slot; finalized billed work can only be abandoned", async () => {
  const db = await world();
  const created = await issue(db, input());
  const id = await attachPendingOperation(db, created.request);
  await accountOperation(db, id, "pending");
  await terminal(db, created.request, { outcome: "held", reason: "submission_unknown", detail: "May have reached provider." });
  const unknown = await prepareActionOperationMembership(db, ACCOUNT, STUDIO_LIBRARY_PRODUCTION_ID, created.request.actionId);
  await expect(close(db, created.request, "abandoned", unknown)).rejects.toThrow("unsettled liability");
  await accountOperation(db, id, "metered_list_price");
  await expect(close(db, created.request, "abandoned", unknown)).rejects.toThrow("membership stale");
  const provisional = await prepareActionOperationMembership(db, ACCOUNT, STUDIO_LIBRARY_PRODUCTION_ID, created.request.actionId);
  await expect(close(db, created.request, "abandoned", provisional)).rejects.toThrow("unsettled liability");
  await accountOperation(db, id, "provider_billed");
  const settled = await prepareActionOperationMembership(db, ACCOUNT, STUDIO_LIBRARY_PRODUCTION_ID, created.request.actionId);
  await expect(close(db, created.request, "declined", settled)).rejects.toThrow("submitted work cannot be declined");
  expect((await close(db, created.request, "abandoned", settled)).status).toBe("abandoned");
  expect(await db.get(studioAssetGenerationSlotPath(ACCOUNT, LAYER, "cast"))).toBeNull();
 });
});
