import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../src/hosted/memory-state.ts";
import { publishHostedProviderAsset, verifyPreparedProviderAssetBundleInTransaction, type PreparedProviderAssetBundle } from "../src/hosted/provider-asset.ts";
import type { PreparedHostedControllerSnapshot } from "../src/hosted/controller-paged.ts";
import type { ArtifactStore } from "../../core/src/ports.ts";

const lease = { productionId: "film", actionId: "action", owner: "worker", claimId: "claim", epoch: 1, expiresAtMs: 10_000 };
const fakeStore: ArtifactStore = { get: async () => null, verify: async () => false, put: async () => { throw new Error("unexpected put"); } };

describe("hosted provider asset authority", () => {
 test("rejects malformed digests and missing controller authority before publishing", async () => {
  const db = new MemoryStateDatabase();
  const options = { db, accountId: "account", productionId: "film", lease, expectedRevision: 1, maxClockSkewMs: 0, minValidityMs: 100, allowedHosts: ["storage.googleapis.com"], clock: () => 100 };
  let publishes = 0;
  const publisher = async () => { publishes++; return { url: "https://storage.googleapis.com/test", expiresAtMs: 1000 }; };
  await expect(publishHostedProviderAsset(options, "not-a-digest", fakeStore, publisher)).rejects.toThrow();
  await expect(publishHostedProviderAsset(options, `sha256:${"a".repeat(64)}`, fakeStore, publisher)).rejects.toThrow();
  await expect(db.transaction(tx => verifyPreparedProviderAssetBundleInTransaction(tx, options, {} as PreparedHostedControllerSnapshot, {} as PreparedProviderAssetBundle))).rejects.toThrow("not prepared");
  expect(publishes).toBe(0);
 });
});
