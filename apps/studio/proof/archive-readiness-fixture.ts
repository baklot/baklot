/** Test input only. This value is not a rollout receipt and must never be written outside local memory. */
export const TEST_READINESS = {
  format: "studio-change-send-readiness-v2",
  sourceRevision: "a".repeat(40),
  verifiedAt: "2026-11-18T00:00:00.000Z",
  coverage: { changeSends: true, reviewMedia: true },
  evidence: { kind: "legacy_inventory", writerDrain: "test-only-drain", inventory: "test-only-inventory" },
};
