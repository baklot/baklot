/**
 * The operator's side of the proof session (L75). The runner makes a P-256 passkey for the proof account, signs the request
 * with the operator's Ed25519 private key, and posts it to the route. The route checks the same message this file builds
 * (operatorSigningMessage), so the two cannot drift.
 */
import { randomBytes, sign, type KeyObject } from "node:crypto";
import { isoCBOR } from "@simplewebauthn/server/helpers";
import type { VendorFetch } from "../server/deps.ts";
import { OPERATOR_PROOF_PATH, operatorSigningMessage, type OperatorPasskey } from "../server/operator-proof.ts";

const ES256 = -7;

/** A signed request, ready to send: the method, the path, the headers, and the exact body the signature covers. */
export interface OperatorProofRequest {
  readonly method: "POST";
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface OperatorProofReply {
  readonly status: number;
  readonly body: unknown;
}

/** The COSE_Key (base64url) of a P-256 public key, as the route stores it. Other keys are refused. */
export function cosePublicKeyOf(publicKey: KeyObject): string {
  const jwk = publicKey.export({ format: "jwk" });
  if (jwk.kty !== "EC" || jwk.crv !== "P-256" || typeof jwk.x !== "string" || typeof jwk.y !== "string") {
    throw new Error("the proof passkey must be a P-256 public key");
  }
  const key = new Map<number, number | Uint8Array>([
    [1, 2],
    [3, ES256],
    [-1, 1],
    [-2, new Uint8Array(Buffer.from(jwk.x, "base64url"))],
    [-3, new Uint8Array(Buffer.from(jwk.y, "base64url"))],
  ]);
  return Buffer.from(isoCBOR.encode(key)).toString("base64url");
}

/** The passkey body the route accepts for a credential made from this public key. */
export function operatorPasskeyOf(input: { readonly credentialId: string; readonly publicKey: KeyObject }): OperatorPasskey {
  return { credentialId: input.credentialId, publicKey: cosePublicKeyOf(input.publicKey), algorithm: ES256 };
}

/**
 * Signs one proof-session request for the studio at `origin`. The timestamp is decimal epoch milliseconds, the nonce is 32
 * random bytes in base64url, and the signature is Ed25519 over the canonical message, in base64url. The message names the
 * studio's public origin as its audience, so the request is good for that deployment alone.
 */
export function operatorProofRequest(input: {
  readonly privateKey: KeyObject;
  readonly passkey: OperatorPasskey;
  readonly timestamp: number;
  /** The studio's public origin, for example https://studio.baklot.ai: the audience the signature names. */
  readonly origin: string;
  readonly nonce?: string;
}): OperatorProofRequest {
  const timestamp = String(input.timestamp);
  const nonce = input.nonce ?? randomBytes(32).toString("base64url");
  const body = JSON.stringify({ passkey: { credentialId: input.passkey.credentialId, publicKey: input.passkey.publicKey, algorithm: input.passkey.algorithm } });
  const message = operatorSigningMessage({ audience: input.origin, method: "POST", path: OPERATOR_PROOF_PATH, timestamp, nonce, body: Buffer.from(body, "utf8") });
  const signature = sign(null, Buffer.from(message, "utf8"), input.privateKey).toString("base64url");
  return {
    method: "POST",
    path: OPERATOR_PROOF_PATH,
    headers: {
      "content-type": "application/json",
      "x-operator-timestamp": timestamp,
      "x-operator-nonce": nonce,
      "x-operator-signature": signature,
    },
    body,
  };
}

/** Posts the signed request to a studio and returns the reply. The caller reads the cookie from a 200 body. */
export async function requestOperatorProofSession(input: {
  readonly baseUrl: string;
  readonly privateKey: KeyObject;
  readonly passkey: OperatorPasskey;
  readonly now?: number;
  readonly fetch?: VendorFetch;
}): Promise<OperatorProofReply> {
  const request = operatorProofRequest({ privateKey: input.privateKey, passkey: input.passkey, timestamp: input.now ?? Date.now(), origin: new URL(input.baseUrl).origin });
  const send = input.fetch ?? ((url, init) => fetch(url, init));
  const response = await send(new URL(request.path, input.baseUrl), { method: request.method, headers: request.headers, body: request.body });
  const text = await response.text();
  return { status: response.status, body: text === "" ? null : (JSON.parse(text) as unknown) };
}
