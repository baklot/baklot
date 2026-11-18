import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../src/hosted/memory-state.ts";
import { TariffRepository, tariffSigningBytes, validateSignedTariff } from "../src/hosted/tariff-state.ts";
import type { SignedTariff, VerifiedTariffStatement } from "../src/hosted/tariff-state.ts";

const evidenceDigest = `sha256:${"a".repeat(64)}`;
function fixture() {
 const db = new MemoryStateDatabase();
 const keys = generateKeyPairSync("ed25519");
 const repo = new TariffRepository(db, "account", { verifier: keys.publicKey }, () => 1000);
 const statement: VerifiedTariffStatement = { schema: 1, accountId: "account", provider: "kie.video", model: "model", revision: 1, capability: "video", maximumMicros: 1000, coverage: "all-provider-accepted-requests", validFromMs: 0, validUntilMs: 2000, evidenceUrl: "https://provider.example/pricing", evidenceDigest, signerId: "verifier" };
 const signed = (value: VerifiedTariffStatement) => ({ statement: value, signature: sign(null, tariffSigningBytes(value), keys.privateKey).toString("base64") });
 return { db, repo, statement, signed, keys };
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
 test("currentRevision reads 0 with no record, then each installed revision", async () => {
  const s = fixture();
  expect(await s.repo.currentRevision("kie.video", "model")).toBe(0);
  await s.repo.install(s.signed(s.statement), 0);
  expect(await s.repo.currentRevision("kie.video", "model")).toBe(1);
  await s.repo.install(s.signed({ ...s.statement, revision: 2, maximumMicros: 1500 }), 1);
  expect(await s.repo.currentRevision("kie.video", "model")).toBe(2);
  expect(await s.repo.currentRevision("kie.video", "other")).toBe(0);
 });
 test("a batch reads every target before writing and leaves earlier targets untouched on a later revision conflict", async () => {
  const s = fixture();
  const first = s.signed(s.statement);
  const later = s.signed({ ...s.statement, model: "later" });
  await s.repo.install(later, 0);
  await expect(s.db.transaction(tx => s.repo.installBatchInTransaction(tx, [
   { tariff: first, expectedRevision: 0 },
   { tariff: later, expectedRevision: 0 },
  ]))).rejects.toThrow("revision conflict");
  expect(await s.repo.currentRevision("kie.video", "model")).toBe(0);
  expect(await s.repo.currentRevision("kie.video", "later")).toBe(1);
  await expect(s.db.transaction(tx => s.repo.currentInTransaction(tx, "kie.video", "model"))).rejects.toThrow("unavailable");

  const laterNext = s.signed({ ...s.statement, model: "later", revision: 2 });
  await s.db.transaction(tx => s.repo.installBatchInTransaction(tx, [
   { tariff: first, expectedRevision: 0 },
   { tariff: laterNext, expectedRevision: 1 },
  ]));
  expect(await s.repo.currentRevision("kie.video", "model")).toBe(1);
  expect(await s.repo.currentRevision("kie.video", "later")).toBe(2);
 });
 test("a batch rejects duplicate targets and later invalid statements without writing earlier entries", async () => {
  const s = fixture();
  const first = s.signed(s.statement);
  const later = s.signed({ ...s.statement, model: "later" });
  await expect(s.db.transaction(tx => s.repo.installBatchInTransaction(tx, [
   { tariff: first, expectedRevision: 0 },
   { tariff: first, expectedRevision: 0 },
  ]))).rejects.toThrow("duplicate tariff target");
  await expect(s.db.transaction(tx => s.repo.installBatchInTransaction(tx, [
   { tariff: first, expectedRevision: 0 },
   { tariff: { ...later, statement: { ...later.statement, maximumMicros: 1 } }, expectedRevision: 0 },
  ]))).rejects.toThrow("signature");
  await expect(s.db.transaction(tx => s.repo.installBatchInTransaction(tx, [
   { tariff: first, expectedRevision: 0 },
   { tariff: s.signed({ ...s.statement, model: "later", accountId: "other" }), expectedRevision: 0 },
  ]))).rejects.toThrow("account conflict");
  expect(await s.repo.currentRevision("kie.video", "model")).toBe(0);
  expect(await s.repo.currentRevision("kie.video", "later")).toBe(0);
 });
 test("validateSignedTariff refuses what install refuses on its own checks, with the same error", async () => {
  const s = fixture();
  const other = generateKeyPairSync("ed25519").privateKey;
  const cases: [string, SignedTariff][] = [
   ["tampered payload", { ...s.signed(s.statement), statement: { ...s.statement, maximumMicros: 1 } }],
   ["untrusted signer", s.signed({ ...s.statement, signerId: "unknown" })],
   ["signed by another key", { statement: s.statement, signature: sign(null, tariffSigningBytes(s.statement), other).toString("base64") }],
   ["expired", s.signed({ ...s.statement, validUntilMs: 999 })],
   ["non-https evidence", s.signed({ ...s.statement, evidenceUrl: "http://provider.example/" })],
  ];
  for (const [name, tariff] of cases) {
   let validation = "";
   try { validateSignedTariff(tariff, { verifier: s.keys.publicKey }, 1000); } catch (error) { validation = error instanceof Error ? error.message : String(error); }
   let installation = "";
   try { await s.repo.install(tariff, 0); } catch (error) { installation = error instanceof Error ? error.message : String(error); }
   expect({ name, refused: validation !== "", installation }).toEqual({ name, refused: true, installation: validation });
  }
  // The account and the revision are install's own checks: validation passes, and install refuses the account.
  const foreign = s.signed({ ...s.statement, accountId: "other" });
  expect(() => validateSignedTariff(foreign, { verifier: s.keys.publicKey }, 1000)).not.toThrow();
  await expect(s.repo.install(foreign, 0)).rejects.toThrow("account conflict");
 });
});
