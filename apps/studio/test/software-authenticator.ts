import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";

/** What a ceremony signs: the challenge the server issued (base64url) and the origin and relying party it names. */
export interface CeremonyInput {
  readonly challenge: string;
  readonly rpId: string;
  readonly origin: string;
  /** Sets the user-verified flag. Defaults to true. */
  readonly userVerified?: boolean;
}

export interface AssertionInput extends CeremonyInput {
  /** The signature counter to report. Defaults to the next value for this authenticator. */
  readonly counter?: number;
  /** The user handle the assertion reports (the account id the studio enrolled the credential under), as text. Omitted: none is reported. */
  readonly userHandle?: string;
}

const FLAG_USER_PRESENT = 0x01;
const FLAG_USER_VERIFIED = 0x04;
const FLAG_ATTESTED = 0x40;

/**
 * A software authenticator for tests: an EC P-256 key (ES256) with "none" attestation, following the WebAuthn wire
 * format. It signs whatever challenge, origin and relying party the test gives it, so a test can make it lie.
 */
export class SoftwareAuthenticator {
  readonly credentialId: string;
  private readonly privateKey: KeyObject;
  private readonly cosePublicKey: Buffer;
  private signatures = 0;

  constructor() {
    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    this.privateKey = pair.privateKey;
    const spki = pair.publicKey.export({ type: "spki", format: "der" });
    const point = spki.subarray(spki.length - 65);
    if (point[0] !== 0x04) throw new Error("expected an uncompressed P-256 point");
    this.cosePublicKey = encodeCbor(
      new CborMap([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, point.subarray(1, 33)],
        [-3, point.subarray(33, 65)],
      ]),
    );
    this.credentialId = randomBytes(32).toString("base64url");
  }

  register(input: CeremonyInput): RegistrationResponseJSON {
    const clientDataJSON = clientData("webauthn.create", input);
    const credentialIdBytes = Buffer.from(this.credentialId, "base64url");
    const attestedCredential = Buffer.concat([Buffer.alloc(16), uint16(credentialIdBytes.length), credentialIdBytes, this.cosePublicKey]);
    const authenticatorData = Buffer.concat([rpIdHash(input.rpId), Buffer.from([flags(input, true)]), uint32(0), attestedCredential]);
    const attestationObject = encodeCbor(
      new CborMap([
        ["fmt", "none"],
        ["attStmt", new CborMap([])],
        ["authData", authenticatorData],
      ]),
    );
    return {
      id: this.credentialId,
      rawId: this.credentialId,
      type: "public-key",
      authenticatorAttachment: "platform",
      clientExtensionResults: {},
      response: {
        clientDataJSON: clientDataJSON.toString("base64url"),
        attestationObject: attestationObject.toString("base64url"),
        transports: ["internal"],
      },
    };
  }

  assert(input: AssertionInput): AuthenticationResponseJSON {
    const counter = input.counter ?? ++this.signatures;
    const clientDataJSON = clientData("webauthn.get", input);
    const authenticatorData = Buffer.concat([rpIdHash(input.rpId), Buffer.from([flags(input, false)]), uint32(counter)]);
    const signedData = Buffer.concat([authenticatorData, createHash("sha256").update(clientDataJSON).digest()]);
    return {
      id: this.credentialId,
      rawId: this.credentialId,
      type: "public-key",
      authenticatorAttachment: "platform",
      clientExtensionResults: {},
      response: {
        clientDataJSON: clientDataJSON.toString("base64url"),
        authenticatorData: authenticatorData.toString("base64url"),
        signature: sign("sha256", signedData, this.privateKey).toString("base64url"),
        ...(input.userHandle === undefined ? {} : { userHandle: Buffer.from(input.userHandle, "utf8").toString("base64url") }),
      },
    };
  }
}

function clientData(type: "webauthn.create" | "webauthn.get", input: CeremonyInput): Buffer {
  return Buffer.from(JSON.stringify({ type, challenge: input.challenge, origin: input.origin, crossOrigin: false }), "utf8");
}

function rpIdHash(rpId: string): Buffer {
  return createHash("sha256").update(rpId, "utf8").digest();
}

function flags(input: CeremonyInput, attested: boolean): number {
  const userVerified = input.userVerified ?? true;
  return FLAG_USER_PRESENT | (userVerified ? FLAG_USER_VERIFIED : 0) | (attested ? FLAG_ATTESTED : 0);
}

function uint16(value: number): Buffer {
  const out = Buffer.alloc(2);
  out.writeUInt16BE(value);
  return out;
}

function uint32(value: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value);
  return out;
}

/** The CBOR subset the WebAuthn structures use: unsigned and negative integers, byte and text strings, and maps. */
class CborMap {
  constructor(readonly entries: ReadonlyArray<readonly [number | string, CborValue]>) { }
}

type CborValue = number | string | Uint8Array | CborMap;

function encodeCbor(value: CborValue): Buffer {
  if (typeof value === "number") return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (typeof value === "string") {
    const bytes = Buffer.from(value, "utf8");
    return Buffer.concat([head(3, bytes.length), bytes]);
  }
  if (value instanceof Uint8Array) return Buffer.concat([head(2, value.length), value]);
  const parts: Buffer[] = [head(5, value.entries.length)];
  for (const [key, entry] of value.entries) parts.push(encodeCbor(key), encodeCbor(entry));
  return Buffer.concat(parts);
}

function head(major: number, argument: number): Buffer {
  const prefix = major << 5;
  if (argument < 24) return Buffer.from([prefix | argument]);
  if (argument < 0x100) return Buffer.from([prefix | 24, argument]);
  if (argument < 0x10000) {
    const out = Buffer.alloc(3);
    out[0] = prefix | 25;
    out.writeUInt16BE(argument, 1);
    return out;
  }
  const out = Buffer.alloc(5);
  out[0] = prefix | 26;
  out.writeUInt32BE(argument, 1);
  return out;
}
