import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Firestore } from "@google-cloud/firestore";
import { CredentialVault, type CredentialRecord, type CredentialRepository } from "./hosted-vault/credential-vault.ts";
import { CLD_CREDENTIAL_VAULT_SHA256, createHostedCredentialReader } from "./hosted-credentials.ts";
import { MemoryStateDatabase } from "../../pipeline/src/hosted/memory-state.ts";
import { BudgetRepository } from "../../pipeline/src/hosted/budget-state.ts";
import { ProductionRepository } from "../../pipeline/src/hosted/production-state.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, OperationRepository } from "../../pipeline/src/hosted/operation-state.ts";

describe("hosted worker credential reader", () => {
 test("canonical codec remains pinned", async () => {
  const source = await readFile(new URL("./hosted-vault/credential-vault.ts", import.meta.url));
  expect(createHash("sha256").update(source).digest("hex")).toBe(CLD_CREDENTIAL_VAULT_SHA256);
 });
 test("requires exact account, lease, operation and revision, including rotation during decrypt", async () => {
  const records = new Map<string, CredentialRecord>();
  const repository: CredentialRepository = { read: async id => records.get(id), compareAndSet: async (id, revision, record) => { if ((records.get(id)?.revision ?? 0) !== revision) return false; records.set(id, record); return true; } };
  const baseMaster = { getMaster: async () => ({ material: Buffer.alloc(32, 17), version: "1" }) };
  const vault = new CredentialVault(repository, baseMaster, async (account: string) => account);
  await vault.save("account", "kie", "account-secret"); await vault.save("other", "kie", "other-secret");
  const state = new MemoryStateDatabase(); const budget = new BudgetRepository(state, "account");
  const productions = new ProductionRepository(state, "account", { maxClockSkewMs: 0 });
  await budget.createAccountBudget(100); await productions.create("film", null); await budget.createProductionBudget("film", 100);
  await productions.enqueue({ productionId: "film", expectedRevision: 0, nextStatus: "active", nextState: null, action: { id: "action", kind: "shot-generation", paid: false, payload: null } });
  await state.transaction(async (tx) => { const path = hostedActionOperationIndexPath("account", "action"); if (!await tx.get(path)) tx.create(path, emptyActionOperationIndex("film", "action")); });
  const lease = await productions.claim("film", "action", 1, "worker", "claim", 60_000); if (!lease) throw new Error("claim failed");
  const operations = new OperationRepository(state, "account", { maxClockSkewMs: 0, authority: { quote: async () => ({ provider: "kie.video", model: "model", credentialRevision: 1, requestDigest: "request", quoteDigest: "quote", maximumMicros: 50 }), dispatch: async () => { }, cost: async () => 0 } });
  const { operation } = await operations.beginOperation({ productionId: "film", expectedRevision: 1, lease, logicalStepId: "shot", inputBindingDigest: "binding" });
  const settings = { accountId: "account", productionId: "film", expectedRevision: 1, lease, state, firestore: {} as Firestore, projectId: "project", masterSecretName: "master", maxClockSkewMs: 0, repository };
  const read = createHostedCredentialReader({ ...settings, master: baseMaster });
  expect(await read("kie.video", 1, operation.id)).toBe("account-secret");
  expect(await read("kie.video", 2, operation.id)).toBeNull();
  expect(await read("kie.music", 1, operation.id)).toBeNull();
  expect(await read("kie.video", 1, "wrong")).toBeNull();
  let rotated = false;
  const rotatingMaster = { getMaster: async () => { if (!rotated) { rotated = true; await vault.save("account", "kie", "new-secret"); } return { material: Buffer.alloc(32, 17), version: "1" }; } };
  expect(await createHostedCredentialReader({ ...settings, master: rotatingMaster })("kie.video", 1, operation.id)).toBeNull();
  expect(await read("kie.video", 1, operation.id)).toBeNull();
 });
});
