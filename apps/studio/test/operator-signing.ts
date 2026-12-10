import { randomBytes, sign, type KeyObject } from "node:crypto";
import { isoCBOR } from "@simplewebauthn/server/helpers";
import { OPERATOR_PROOF_PATH, OPERATOR_UID_SIGNING_LABEL, operatorSigningMessage, type OperatorPasskey } from "../server/operator-proof.ts";

export function operatorPasskeyOf(input: { readonly credentialId: string; readonly publicKey: KeyObject }): OperatorPasskey {
  const jwk = input.publicKey.export({ format: "jwk" });
  if (jwk.kty !== "EC" || jwk.crv !== "P-256" || typeof jwk.x !== "string" || typeof jwk.y !== "string") throw new Error("the proof passkey must be a P-256 public key");
  const key = new Map<number, number | Uint8Array>([[1, 2], [3, -7], [-1, 1], [-2, new Uint8Array(Buffer.from(jwk.x, "base64url"))], [-3, new Uint8Array(Buffer.from(jwk.y, "base64url"))]]);
  return { credentialId: input.credentialId, publicKey: Buffer.from(isoCBOR.encode(key)).toString("base64url"), algorithm: -7 };
}

export function operatorProofRequest(input: { readonly privateKey: KeyObject; readonly passkey: OperatorPasskey; readonly timestamp: number; readonly origin: string; readonly nonce?: string; readonly databaseUid?: string }): { readonly method: "POST"; readonly path: string; readonly headers: Readonly<Record<string, string>>; readonly body: string } {
  const timestamp = String(input.timestamp);
  const nonce = input.nonce ?? randomBytes(32).toString("base64url");
  const body = JSON.stringify({ passkey: { credentialId: input.passkey.credentialId, publicKey: input.passkey.publicKey, algorithm: input.passkey.algorithm } });
  const message = operatorSigningMessage({ audience: input.origin, ...(input.databaseUid === undefined ? {} : { databaseUid: input.databaseUid }), method: "POST", path: OPERATOR_PROOF_PATH, timestamp, nonce, body: Buffer.from(body, "utf8") }, input.databaseUid === undefined ? undefined : OPERATOR_UID_SIGNING_LABEL);
  return { method: "POST", path: OPERATOR_PROOF_PATH, headers: { "content-type": "application/json", "x-operator-timestamp": timestamp, "x-operator-nonce": nonce, "x-operator-signature": sign(null, Buffer.from(message, "utf8"), input.privateKey).toString("base64url") }, body };
}
