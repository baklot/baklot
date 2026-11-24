import { buildStudioWriterAttestation, type StudioWriterAttestation } from "../../../packages/pipeline/src/hosted/studio/hold-writer-cutover.ts";

/** Test input only. This value is not a rollout receipt and must never be written outside local memory. */
export const TEST_READINESS = {
  format: "studio-change-send-readiness-v2",
  sourceRevision: "a".repeat(40),
  verifiedAt: "2026-11-18T00:00:00.000Z",
  coverage: { changeSends: true, reviewMedia: true },
  evidence: { kind: "legacy_inventory", writerDrain: "test-only-drain", inventory: "test-only-inventory" },
};

/**
 * Test input only. The document the real attestation reader accepts for the named store and the revision the runtime
 * serves, built by the real builder, with placeholder evidence: no deploy drained and no inventory was run. It is not an
 * attestation of anything and must never be written outside local memory.
 */
export function simulatedWriterAttestation(database: string, revision: string): StudioWriterAttestation {
  return buildStudioWriterAttestation({
    database,
    drain: { deployRunId: "1", revision },
    inventory: { runId: "2", digest: `sha256:${"b".repeat(64)}`, productions: 0 },
    writtenBy: "simulated attestation for a local proof; nothing was drained or inventoried",
    at: "2026-11-18T00:00:00.000Z",
  });
}
