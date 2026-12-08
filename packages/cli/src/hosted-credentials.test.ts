import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Firestore } from "@google-cloud/firestore";
import { CredentialVault, type CredentialRecord, type CredentialRepository } from "./hosted-vault/credential-vault.ts";
import { CLD_CREDENTIAL_VAULT_SHA256, createHostedCredentialReader, createHostedSettlementCredentialReader } from "./hosted-credentials.ts";
import { MemoryStateDatabase } from "../../pipeline/src/hosted/memory-state.ts";
import { BudgetRepository } from "../../pipeline/src/hosted/budget-state.ts";
import { ProductionRepository, hostedActionPath, hostedProductionPath, type Action, type Production } from "../../pipeline/src/hosted/production-state.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, OperationRepository, operationTransportDigest } from "../../pipeline/src/hosted/operation-state.ts";
import { hostedCredentialDocumentId } from "../../pipeline/src/hosted/credential-identity.ts";

describe("hosted worker credential reader", () => {
 test("canonical codec remains pinned apart from the Sand provider registration", async () => {
  const source = await readFile(new URL("./hosted-vault/credential-vault.ts", import.meta.url), "utf8");
  const added = '"openai", "oxen", "sand"] as const;';
  expect(source.split(added)).toHaveLength(2);
  const canonical = source.replace(added, '"openai", "oxen"] as const;');
  expect(createHash("sha256").update(canonical).digest("hex")).toBe(CLD_CREDENTIAL_VAULT_SHA256);
 });
 test("requires exact account, lease, operation and revision, including rotation during decrypt", async () => {
  const records = new Map<string, CredentialRecord>();
  const repository: CredentialRepository = { read: async id => records.get(id), compareAndSet: async (id, revision, record) => { if ((records.get(id)?.revision ?? 0) !== revision) return false; records.set(id, record); return true; } };
  const baseMaster = { getMaster: async () => ({ material: Buffer.alloc(32, 17), version: "1" }) };
  const vault = new CredentialVault(repository, baseMaster, async (account: string) => account);
  await vault.save("account", "kie", "account-secret"); await vault.save("other", "kie", "other-secret");
  const state = new MemoryStateDatabase(); const budget = new BudgetRepository(state, "account");
  const productions = new ProductionRepository(state, "account", { maxClockSkewMs: 0 });
  await productions.create("film", null); await budget.createProductionBudget("film", 100);
  await productions.enqueue({ productionId: "film", expectedRevision: 0, nextStatus: "active", nextState: null, action: { id: "action", kind: "shot-generation", paid: false, payload: null } });
  await state.transaction(async (tx) => { const path = hostedActionOperationIndexPath("account", "action"); if (!await tx.get(path)) tx.create(path, emptyActionOperationIndex("film", "action")); });
  const lease = await productions.claim("film", "action", 1, "worker", "claim", 60_000); if (!lease) throw new Error("claim failed");
  const operations = new OperationRepository(state, "account", { maxClockSkewMs: 0, authority: { quote: async () => ({ provider: "kie.video", model: "model", credentialRevision: 1, requestDigest: "request", quoteDigest: "quote", maximumMicros: 50 }), dispatch: async () => { }, cost: async () => ({ basis: "proven_not_submitted", micros: 0, evidenceDigest: "none" }) } });
  const { operation } = await operations.beginOperation({ productionId: "film", expectedRevision: 1, lease, logicalStepId: "shot", inputBindingDigest: "binding" });
  const settings = { accountId: "account", productionId: "film", expectedRevision: 1, lease, state, firestore: {} as Firestore, projectId: "project", masterSecretName: "master", maxClockSkewMs: 0, repository };
  const read = createHostedCredentialReader({ ...settings, master: baseMaster });
  expect(await read("kie.video", 1, operation.id)).toBe("account-secret");
  expect(await read("kie.video", 2, operation.id)).toBeNull();
  expect(await read("kie.music", 1, operation.id)).toBeNull();
  expect(await read("kie.video", 1, "wrong")).toBeNull();
  const setFence = async (status: Production["status"], kind: string) => state.transaction(async (tx) => {
   const production = await tx.get<Production>(hostedProductionPath("account", "film"));
   const action = await tx.get<Action>(hostedActionPath("account", "action"));
   if (!production || !action) throw new Error("credential fence fixture missing");
   tx.set(hostedProductionPath("account", "film"), { ...production, status });
   tx.set(hostedActionPath("account", "action"), { ...action, kind });
  });
  await setFence("awaiting_review", "shot-generation");
  expect(await read("kie.video", 1, operation.id)).toBeNull();
  await setFence("awaiting_review", "model_review");
  expect(await read("kie.video", 1, operation.id)).toBe("account-secret");
  await setFence("active", "model_review");
  expect(await read("kie.video", 1, operation.id)).toBeNull();
  await setFence("active", "shot-generation");
  let rotated = false;
  const rotatingMaster = { getMaster: async () => { if (!rotated) { rotated = true; await vault.save("account", "kie", "new-secret"); } return { material: Buffer.alloc(32, 17), version: "1" }; } };
  expect(await createHostedCredentialReader({ ...settings, master: rotatingMaster })("kie.video", 1, operation.id)).toBeNull();
  expect(await read("kie.video", 1, operation.id)).toBeNull();
 });
 test.each([
  ["atlas.video", "atlasCloud"],
  ["atlas.image", "atlasCloud"],
  ["atlas.audio", "atlasCloud"],
  ["atlas.3d", "atlasCloud"],
  ["elevenlabs.sfx", "elevenLabs"],
  ["fal.queue", "fal"],
  ["oxen.video", "oxen"],
  ["oxen.video.poll", "oxen"],
  ["oxen", "oxen"],
  ["sand.video", "sand"],
  ["sand.video.poll", "sand"],
  ["sand", "sand"],
  ["openai.chat", "openai"],
  ["openai.vision", "openai"],
  ["kie", "kie"],
  ["atlasCloud", "atlasCloud"],
  ["fal", "fal"],
  ["elevenLabs", "elevenLabs"],
 ] as const)("retrieves only the reserved %s account credential", async (provider, vaultProvider) => {
  const records = new Map<string, CredentialRecord>();
  const repository: CredentialRepository = { read: async id => records.get(id), compareAndSet: async (id, revision, record) => { if ((records.get(id)?.revision ?? 0) !== revision) return false; records.set(id, record); return true; } };
  const master = { getMaster: async () => ({ material: Buffer.alloc(32, 17), version: "1" }) };
  const vault = new CredentialVault(repository, master, async (account: string) => account);
  await vault.save("account", vaultProvider, "account-selected-key");
  await vault.save("other", vaultProvider, "other-account-key");
  const state = new MemoryStateDatabase(), budget = new BudgetRepository(state, "account");
  const productions = new ProductionRepository(state, "account", { maxClockSkewMs: 0 });
  await productions.create("film", null); await budget.createProductionBudget("film", 100);
  await productions.enqueue({ productionId: "film", expectedRevision: 0, nextStatus: "active", nextState: null, action: { id: "action", kind: "shot-generation", paid: false, payload: null } });
  await state.transaction(async (tx) => { const path = hostedActionOperationIndexPath("account", "action"); if (!await tx.get(path)) tx.create(path, emptyActionOperationIndex("film", "action")); });
  const lease = await productions.claim("film", "action", 1, "worker", "claim", 60_000);
  if (!lease) throw new Error("claim failed");
  const operations = new OperationRepository(state, "account", { maxClockSkewMs: 0, authority: { quote: async () => ({ provider, model: "model", credentialRevision: 1, requestDigest: "request", quoteDigest: "quote", maximumMicros: 50 }), dispatch: async () => { }, cost: async () => ({ basis: "proven_not_submitted", micros: 0, evidenceDigest: "none" }) } });
  const { operation } = await operations.beginOperation({ productionId: "film", expectedRevision: 1, lease, logicalStepId: "shot", inputBindingDigest: "binding" });
  const read = createHostedCredentialReader({ accountId: "account", productionId: "film", expectedRevision: 1, lease, state, firestore: {} as Firestore, projectId: "project", masterSecretName: "master", maxClockSkewMs: 0, repository, master });
  expect(await read(provider, 1, operation.id)).toBe("account-selected-key");
  expect(await read(provider, 2, operation.id)).toBeNull();
  expect(await read(provider, 1, "another-operation")).toBeNull();
  const wrongProvider = provider === "atlas.video" ? "openai.chat" : "atlas.video";
  expect(await read(wrongProvider, 1, operation.id)).toBeNull();
  await vault.save("account", vaultProvider, "rotated-key");
  expect(await read(provider, 1, operation.id)).toBeNull();
 });
 test("settlement credential reader resolves for result_ready and metered_list_price settled operations", async () => {
  const records = new Map<string, CredentialRecord>();
  const repository: CredentialRepository = { read: async id => records.get(id), compareAndSet: async (id, revision, record) => { if ((records.get(id)?.revision ?? 0) !== revision) return false; records.set(id, record); return true; } };
  const master = { getMaster: async () => ({ material: Buffer.alloc(32, 17), version: "1" }) };
  const vault = new CredentialVault(repository, master, async (account: string) => account);
  await vault.save("account", "fal", "fal-settle-key");

  const state = new MemoryStateDatabase(), budget = new BudgetRepository(state, "account");
  const productions = new ProductionRepository(state, "account", { maxClockSkewMs: 0 });
  await productions.create("film", null); await budget.createProductionBudget("film", 100);
  await productions.enqueue({ productionId: "film", expectedRevision: 0, nextStatus: "active", nextState: null, action: { id: "action", kind: "shot-generation", paid: false, payload: null } });
  await state.transaction(async (tx) => {
   const path = hostedActionOperationIndexPath("account", "action");
   if (!await tx.get(path)) tx.create(path, emptyActionOperationIndex("film", "action"));
   tx.set(`providerCredentials/${hostedCredentialDocumentId("account", "fal")}`, { schema: 1, state: "active", revision: 1 });
  });
  const lease = await productions.claim("film", "action", 1, "worker", "claim", 60_000);
  if (!lease) throw new Error("claim failed");

  const transport = { endpointId: "fal.flux", url: "https://example.com", method: "POST", bodyDigest: "b" };
  const transportDigest = operationTransportDigest(transport);
  const operations = new OperationRepository(state, "account", {
   maxClockSkewMs: 0,
   authority: {
    quote: async () => ({ provider: "fal.flux", model: "fal-ai/flux/schnell", credentialRevision: 1, requestDigest: "b", quoteDigest: "q", maximumMicros: 50, transportDigest }),
    dispatch: async () => { },
    cost: async (_tx, _o, d) => ({ basis: "metered_list_price", micros: 30, evidenceDigest: d }),
   },
  });
  const { operation } = await operations.beginOperation({ productionId: "film", expectedRevision: 1, lease, logicalStepId: "shot", inputBindingDigest: "b" });
  const permit = await operations.authorizeDispatch({ productionId: "film", expectedRevision: 1, lease, operationId: operation.id });
  await operations.consumeDispatch({ permit, productionId: "film", expectedRevision: 1, lease, transport });
  await operations.recordAcknowledgement(permit, "fal-job-1", "ack");
  await operations.recordResultPendingCost(permit, "result-digest");

  const settlementReader = createHostedSettlementCredentialReader({
   accountId: "account",
   state,
   firestore: {} as Firestore,
   projectId: "project",
   masterSecretName: "master",
   repository,
   master,
  });

  // 1. result_ready operation resolves credential
  expect(await settlementReader("fal.flux", 1, operation.id)).toBe("fal-settle-key");
  expect(await settlementReader("fal.flux", 2, operation.id)).toBeNull(); // wrong revision
  expect(await settlementReader("kie.video", 1, operation.id)).toBeNull(); // wrong provider

  // 2. Settle as metered_list_price
  await operations.recordResultAndAccount(permit, "result-digest", "sha256:metered-fal");
  // metered_list_price settled operation STILL resolves credential for first-party billing reconciliation!
  expect(await settlementReader("fal.flux", 1, operation.id)).toBe("fal-settle-key");

  // 3. Settle as provider_billed (late bill)
  const billedAuthority = {
   quote: async () => { throw new Error("no quote"); },
   dispatch: async () => { },
   cost: async (_tx: unknown, _o: unknown, d: string) => ({ basis: "provider_billed" as const, micros: 35, evidenceDigest: d }),
  };
  const opsBilled = new OperationRepository(state, "account", { maxClockSkewMs: 0, authority: billedAuthority });
  await opsBilled.recordResultAndAccount(permit, "result-digest", "sha256:fal-final-bill");

  // Once provider_billed, settlement credential reader returns null (already billed!)
  expect(await settlementReader("fal.flux", 1, operation.id)).toBeNull();
 });
});
