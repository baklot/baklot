/** The creation options the server sends (L71): binary fields travel as base64url strings. */
export interface CreationOptionsJSON {
  readonly challenge: string;
  readonly user: { readonly id: string; readonly name: string; readonly displayName: string };
  readonly excludeCredentials?: readonly { readonly id: string; readonly type: "public-key"; readonly transports?: AuthenticatorTransport[] }[];
  readonly [key: string]: unknown;
}

/** A refusal of the browser's own ceremony: the person cancelled, or the authenticator cannot do it. */
export class PasskeyCancelled extends Error {
  constructor() {
    super("passkey cancelled");
    this.name = "PasskeyCancelled";
  }
}

/** Runs the browser's registration ceremony and returns the JSON the server verifies. */
export async function createPasskey(options: CreationOptionsJSON): Promise<Record<string, unknown>> {
  if (!("credentials" in navigator) || navigator.credentials === undefined) throw new PasskeyCancelled();
  const publicKey: PublicKeyCredentialCreationOptions = {
    ...(options as unknown as Omit<PublicKeyCredentialCreationOptions, "challenge" | "user" | "excludeCredentials">),
    challenge: fromBase64Url(options.challenge),
    user: { ...options.user, id: fromBase64Url(options.user.id) },
    excludeCredentials: (options.excludeCredentials ?? []).map((entry) => ({ ...entry, id: fromBase64Url(entry.id) })),
  };
  let credential: Credential | null;
  try {
    credential = await navigator.credentials.create({ publicKey });
  } catch {
    throw new PasskeyCancelled();
  }
  if (!(credential instanceof PublicKeyCredential)) throw new PasskeyCancelled();
  const response = credential.response as AuthenticatorAttestationResponse;
  return {
    id: credential.id,
    rawId: toBase64Url(credential.rawId),
    type: credential.type,
    authenticatorAttachment: credential.authenticatorAttachment ?? undefined,
    clientExtensionResults: credential.getClientExtensionResults(),
    response: {
      clientDataJSON: toBase64Url(response.clientDataJSON),
      attestationObject: toBase64Url(response.attestationObject),
      transports: typeof response.getTransports === "function" ? response.getTransports() : undefined,
    },
  };
}

/**
 * Runs the browser's assertion ceremony over the server's challenge (L71): a key save or removal, or a limits change, is
 * confirmed by the owner's passkey with user verification. Returns the JSON the server verifies.
 */
export async function signWithPasskey(challenge: string): Promise<Record<string, unknown>> {
  if (!("credentials" in navigator) || navigator.credentials === undefined) throw new PasskeyCancelled();
  let credential: Credential | null;
  try {
    credential = await navigator.credentials.get({ publicKey: { challenge: fromBase64Url(challenge), userVerification: "required", timeout: 300_000 } });
  } catch {
    throw new PasskeyCancelled();
  }
  if (!(credential instanceof PublicKeyCredential)) throw new PasskeyCancelled();
  const response = credential.response as AuthenticatorAssertionResponse;
  return {
    id: credential.id,
    rawId: toBase64Url(credential.rawId),
    type: credential.type,
    authenticatorAttachment: credential.authenticatorAttachment ?? undefined,
    clientExtensionResults: credential.getClientExtensionResults(),
    response: {
      clientDataJSON: toBase64Url(response.clientDataJSON),
      authenticatorData: toBase64Url(response.authenticatorData),
      signature: toBase64Url(response.signature),
      userHandle: response.userHandle === null ? undefined : toBase64Url(response.userHandle),
    },
  };
}

export function fromBase64Url(value: string): ArrayBuffer {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes.buffer;
}

export function toBase64Url(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
