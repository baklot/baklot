import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { buildStudioWriterAttestation, parseStudioWriterAttestation, studioWriterAttestationHolds } from "../../src/hosted/studio/hold-writer-cutover.ts";

test("an empty writer inventory never attests a deployment", () => {
 const { privateKey, publicKey } = generateKeyPairSync("ed25519");
 const signingKey = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
 const verificationKey = publicKey.export({ type: "spki", format: "pem" }).toString();
 const revision = "a".repeat(40);
 const image = `sha256:${"b".repeat(64)}`;
 const inventory = { protocol: "studio-hold-protocol-v1", writers: ["writer-a"] };
 const raw = buildStudioWriterAttestation({ database: "example-store", drain: { deployRunId: "1", revision, image, rollout: `c${revision.slice(0, 12)}-1-1` }, inventory: { runId: "1", digest: image, productions: 0 }, writtenBy: "operator", at: "2026-01-01T00:00:00.000Z", holdWriterInventory: inventory }, signingKey);
 expect(parseStudioWriterAttestation(raw)).toBeNull();
 expect(parseStudioWriterAttestation(raw, { ...inventory, writers: [] })).toBeNull();
 expect(parseStudioWriterAttestation(raw, inventory)).not.toBeNull();
 const identity = { database: "example-store", sourceRevision: revision, imageDigest: image, rolloutId: `c${revision.slice(0, 12)}-1-1`, attestationPublicKey: verificationKey };
 expect(studioWriterAttestationHolds(raw, identity)).toBe(false);
 expect(studioWriterAttestationHolds(raw, { ...identity, holdWriterInventory: inventory })).toBe(true);
});
