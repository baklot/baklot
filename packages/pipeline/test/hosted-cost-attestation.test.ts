import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../src/hosted/memory-state.ts";
import { CostAttestationRepository, costAttestationDigest, costAttestationSigningBytes } from "../src/hosted/cost-attestation.ts";
import type { VerifiedCostAttestationStatement } from "../src/hosted/cost-attestation.ts";
import type { ProviderOperation } from "../src/hosted/operation-state.ts";

function fixture() {
 const db = new MemoryStateDatabase();
 const keys = generateKeyPairSync("ed25519");
 const repo = new CostAttestationRepository(db, "account", { billingVerifier: keys.publicKey });
 const operation: ProviderOperation = {
  id: "operation-test-1",
  productionId: "film",
  parentActionId: "action-1",
  logicalStepId: "shot/1/generation/0",
  inputBindingDigest: "input-digest",
  provider: "fal.flux",
  model: "fal-ai/flux/dev",
  credentialRevision: 2,
  requestDigest: "request-digest",
  quoteDigest: "quote-digest",
  maximumMicros: 25000,
  state: "result_ready",
  dispatchNonce: "nonce-1234",
  providerJobId: "job-fal-1",
  acknowledgementDigest: "ack-digest",
  resultDigest: "result-digest",
  costEvidenceDigest: null,
  actualMicros: null,
 };
 const statement: VerifiedCostAttestationStatement = {
  schema: 1,
  accountId: "account",
  operationId: operation.id,
  dispatchNonce: operation.dispatchNonce!,
  providerJobId: operation.providerJobId,
  provider: operation.provider,
  model: operation.model,
  credentialRevision: operation.credentialRevision,
  actualMicros: 24000,
  invoiceReference: "INV-2026-FAL-001",
  invoiceDate: "2026-11-05T00:00:00.000Z",
  signerId: "billingVerifier",
 };
 const signed = (value: VerifiedCostAttestationStatement) => ({
  statement: value,
  signature: sign(null, costAttestationSigningBytes(value), keys.privateKey).toString("base64"),
 });
 return { db, repo, operation, statement, signed, keys };
}

describe("verified cost attestation repository", () => {
 test("installs and verifies authentic signed cost evidence matching operation", async () => {
  const f = fixture();
  const attestation = f.signed(f.statement);
  const digest = await f.repo.install(attestation);
  expect(digest).toBe(costAttestationDigest(attestation));

  const actualMicros = await f.db.transaction((tx) =>
   f.repo.verifyCostInTransaction(tx, f.operation, digest, "result"),
  );
  expect(actualMicros).toBe(24000);
 });

 test("rejects forged signatures, wrong signer, and account mismatches", async () => {
  const f = fixture();
  const attestation = f.signed(f.statement);
  const forged = { ...attestation, statement: { ...f.statement, actualMicros: 1000 } };
  await expect(f.repo.install(forged)).rejects.toThrow("invalid cost attestation signature");

  const unknownSigner = f.signed({ ...f.statement, signerId: "untrusted" });
  await expect(f.repo.install(unknownSigner)).rejects.toThrow("untrusted cost attestation signer");

  const wrongAccount = f.signed({ ...f.statement, accountId: "other" });
  await expect(f.repo.install(wrongAccount)).rejects.toThrow("account conflict");
 });

 test("rejects binding mismatches between operation and attestation", async () => {
  const f = fixture();
  const digest = await f.repo.install(f.signed(f.statement));

  // Operation ID mismatch
  await expect(
   f.db.transaction((tx) =>
    f.repo.verifyCostInTransaction(tx, { ...f.operation, id: "operation-other" }, digest, "result"),
   ),
  ).rejects.toThrow("binding conflict");

  // Nonce mismatch
  await expect(
   f.db.transaction((tx) =>
    f.repo.verifyCostInTransaction(tx, { ...f.operation, dispatchNonce: "nonce-other" }, digest, "result"),
   ),
  ).rejects.toThrow("binding conflict");

  // Provider mismatch
  await expect(
   f.db.transaction((tx) =>
    f.repo.verifyCostInTransaction(tx, { ...f.operation, provider: "kie.video" }, digest, "result"),
   ),
  ).rejects.toThrow("binding conflict");

  // Job ID mismatch
  await expect(
   f.db.transaction((tx) =>
    f.repo.verifyCostInTransaction(tx, { ...f.operation, providerJobId: "job-other" }, digest, "result"),
   ),
  ).rejects.toThrow("binding conflict");
 });

 test("zero-cost attestation does not prove non-submission", async () => {
  const f = fixture();
  const zeroDigest = await f.repo.install(f.signed({ ...f.statement, actualMicros: 0 }));
  await expect(
   f.db.transaction((tx) => f.repo.verifyCostInTransaction(tx, f.operation, zeroDigest, "not_submitted")),
  ).rejects.toThrow("does not prove non-submission");
  expect(await f.db.transaction((tx) => f.repo.verifyCostInTransaction(tx, f.operation, zeroDigest, "result"))).toBe(0);
 });
});
