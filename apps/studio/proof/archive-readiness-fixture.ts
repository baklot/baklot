import { generateKeyPairSync } from "node:crypto";
import { buildStudioWriterAttestation, type StudioWriterAttestation } from "../../../packages/pipeline/src/hosted/studio/hold-writer-cutover.ts";

/** Test input only. This value is not a rollout receipt and must never be written outside local memory. */
export const TEST_READINESS = {
  format: "studio-change-send-readiness-v2",
  sourceRevision: "a".repeat(40),
  verifiedAt: "2026-11-18T00:00:00.000Z",
  coverage: { changeSends: true, reviewMedia: true },
  evidence: { kind: "legacy_inventory", writerDrain: "test-only-drain", inventory: "test-only-inventory" },
};

/** A key pair made for this process alone and written nowhere: the local proof's stand-in for the operator's key, and for another writer's. */
const keyPair = () => generateKeyPairSync("ed25519", { publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
const PROOF_OPERATOR = keyPair();
const PROOF_OTHER = keyPair();

/** What the local stack under proof is configured with, as a deployed runtime is by STUDIO_HOLD_ATTESTATION_PUBLIC_KEY. */
export const PROOF_ATTESTATION_PUBLIC_KEY = PROOF_OPERATOR.publicKey.trim();

/** The image the local stack under proof reports, as a deployed runtime does through STUDIO_IMAGE_DIGEST. */
export const PROOF_IMAGE_DIGEST = `sha256:${"c".repeat(64)}`;
/** Another rollout's image: the same commit built and pushed by another deploy. */
export const PROOF_OTHER_IMAGE_DIGEST = `sha256:${"d".repeat(64)}`;

/**
 * Test input only. The document the real attestation reader accepts for the named store and the deployment the runtime
 * serves, built by the real builder and signed with the proof's own key, with placeholder evidence: no deploy drained and no
 * inventory was run. It is not an attestation of anything and must never be written outside local memory.
 */
export function simulatedWriterAttestation(
  database: string,
  revision: string,
  signedBy: "the proof's operator key" | "another key" = "the proof's operator key",
  image: string = PROOF_IMAGE_DIGEST,
): StudioWriterAttestation {
  return buildStudioWriterAttestation({
    database,
    drain: { deployRunId: "1", revision, image },
    inventory: { runId: "2", digest: `sha256:${"b".repeat(64)}`, productions: 0 },
    writtenBy: "simulated attestation for a local proof; nothing was drained or inventoried",
    at: "2026-11-18T00:00:00.000Z",
  }, (signedBy === "another key" ? PROOF_OTHER : PROOF_OPERATOR).privateKey);
}
