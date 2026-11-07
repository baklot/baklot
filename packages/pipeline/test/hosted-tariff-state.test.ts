import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../src/hosted/memory-state.ts";
import { TariffRepository, tariffSigningBytes } from "../src/hosted/tariff-state.ts";
import type { VerifiedTariffStatement } from "../src/hosted/tariff-state.ts";

const evidenceDigest = `sha256:${"a".repeat(64)}`;
function fixture() {
 const db = new MemoryStateDatabase();
 const keys = generateKeyPairSync("ed25519");
 const repo = new TariffRepository(db, "account", { verifier: keys.publicKey }, () => 1000);
 const statement: VerifiedTariffStatement = { schema: 1, accountId: "account", provider: "kie.video", model: "model", revision: 1, capability: "video", maximumMicros: 1000, coverage: "all-provider-accepted-requests", validFromMs: 0, validUntilMs: 2000, evidenceUrl: "https://provider.example/pricing", evidenceDigest, signerId: "verifier" };
 const signed = (value: VerifiedTariffStatement) => ({ statement: value, signature: sign(null, tariffSigningBytes(value), keys.privateKey).toString("base64") });
 return { db, repo, statement, signed };
}
describe("trusted hosted tariff records", () => {
 test("only a signed account-scoped versioned tariff becomes current", async () => {
  const s = fixture(); await s.repo.install(s.signed(s.statement), 0);
  const current = await s.db.transaction((tx) => s.repo.currentInTransaction(tx, "kie.video", "model"));
  expect(current.statement.maximumMicros).toBe(1000);
  await expect(s.repo.install(s.signed(s.statement), 0)).rejects.toThrow("revision conflict");
  await s.repo.install(s.signed({ ...s.statement, revision: 2, maximumMicros: 1500 }), 1);
  expect((await s.db.transaction((tx) => s.repo.currentInTransaction(tx, "kie.video", "model"))).statement.revision).toBe(2);
 });
 test("tampering, missing signer, wrong account and incomplete coverage are refused", async () => {
  const s = fixture(); const signed = s.signed(s.statement);
  await expect(s.repo.install({ ...signed, statement: { ...s.statement, maximumMicros: 1 } }, 0)).rejects.toThrow("signature");
  await expect(s.repo.install(s.signed({ ...s.statement, signerId: "unknown" }), 0)).rejects.toThrow("signer");
  await expect(s.repo.install(s.signed({ ...s.statement, accountId: "other" }), 0)).rejects.toThrow("account conflict");
  await expect(s.repo.install(s.signed({ ...s.statement, coverage: "estimate" as VerifiedTariffStatement["coverage"] }), 0)).rejects.toThrow("invalid");
  await expect(s.db.transaction((tx) => s.repo.currentInTransaction(tx, "kie.video", "model"))).rejects.toThrow("unavailable");
 });
 test("review rates are covered by the versioned signature", async () => {
  const s = fixture();
  const statement: VerifiedTariffStatement = { ...s.statement, schema: 2, capability: "review", reviewRates: { serviceTier: "default", inputMicrosPerMillion: 100, outputMicrosPerMillion: 200 } };
  const signed = s.signed(statement);
  if (signed.statement.schema !== 2) throw new Error("expected review tariff");
  await expect(s.repo.install({ ...signed, statement: { ...signed.statement, reviewRates: { ...signed.statement.reviewRates, inputMicrosPerMillion: 1 } } }, 0)).rejects.toThrow("signature");
  await s.repo.install(signed, 0);
  const loaded = await s.db.transaction(tx => s.repo.currentInTransaction(tx, statement.provider, statement.model));
  expect(loaded.statement.schema).toBe(2);
 });
 test("review model capacity and its documentation are covered by the signature", async () => {
  const s = fixture();
  const statement: VerifiedTariffStatement = { ...s.statement, schema: 3, capability: "review", reviewRates: { serviceTier: "default", inputMicrosPerMillion: 100, outputMicrosPerMillion: 200 }, reviewCapacity: { contextTokens: 10000, maxOutputTokens: 1000, maxImageTokens: 500, requestOverheadTokens: 200, evidenceUrl: "https://provider.example/model-capacity", evidenceDigest } };
  const signed = s.signed(statement);
  if (signed.statement.schema !== 3) throw new Error("expected capacity tariff");
  await expect(s.repo.install({ ...signed, statement: { ...signed.statement, reviewCapacity: { ...signed.statement.reviewCapacity, contextTokens: 99999 } } }, 0)).rejects.toThrow("signature");
  await expect(s.repo.install(s.signed({ ...signed.statement, reviewCapacity: { ...signed.statement.reviewCapacity, evidenceUrl: "http://provider.example/capacity" } }), 0)).rejects.toThrow("capacity evidence");
  await s.repo.install(signed, 0);
 });
 test("expired or unverified source is refused and a different route cannot reuse it", async () => {
  const s = fixture();
  await expect(s.repo.install(s.signed({ ...s.statement, validUntilMs: 999 }), 0)).rejects.toThrow("expired");
  await expect(s.repo.install(s.signed({ ...s.statement, evidenceUrl: "http://provider.example/" }), 0)).rejects.toThrow("URL");
  await s.repo.install(s.signed(s.statement), 0);
  await expect(s.db.transaction((tx) => s.repo.currentInTransaction(tx, "kie.video", "different"))).rejects.toThrow("unavailable");
 });
});
