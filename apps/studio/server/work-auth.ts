import { createPublicKey, verify, type JsonWebKeyInput, type KeyObject } from "node:crypto";
import type { VendorFetch } from "./deps.ts";

export const GOOGLE_OIDC_CERTS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const TOKEN_LIMIT = 8 * 1024;
const UNKNOWN_KID_INTERVAL_MS = 60_000;
const CLOCK_SKEW_SECONDS = 60;

export interface SweeperKeys {
  key(kid: string): Promise<KeyObject | null>;
}

/** Google's response controls key lifetime. Missing max-age never caches key material. */
export function googleSweeperKeys(input: { readonly fetch: VendorFetch; readonly clock: () => number }): SweeperKeys {
  let cached = new Map<string, KeyObject>();
  let known = new Set<string>();
  let expiresAt = 0;
  let lastUnknownFetch: number | undefined;
  let pending: Promise<Map<string, KeyObject>> | undefined;

  async function refresh(): Promise<Map<string, KeyObject>> {
    const response = await input.fetch(GOOGLE_OIDC_CERTS_URL);
    if (!response.ok) throw new Error("Google signing keys unavailable");
    const body: unknown = await response.json();
    if (body === null || typeof body !== "object" || !("keys" in body) || !Array.isArray(body.keys)) {
      throw new Error("Google signing keys invalid");
    }
    const keys = new Map<string, KeyObject>();
    const duplicates = new Set<string>();
    for (const item of body.keys) {
      if (item === null || typeof item !== "object") continue;
      const jwk = item as JsonWebKeyInput["key"] & { kid?: unknown; alg?: unknown; use?: unknown };
      if (jwk.kty !== "RSA" || typeof jwk.kid !== "string" || jwk.kid.length === 0 || jwk.kid.length > 256 ||
        (jwk.alg !== undefined && jwk.alg !== "RS256") || (jwk.use !== undefined && jwk.use !== "sig")) continue;
      if (keys.has(jwk.kid) || duplicates.has(jwk.kid)) {
        keys.delete(jwk.kid);
        duplicates.add(jwk.kid);
        continue;
      }
      try {
        const key = createPublicKey({ key: jwk, format: "jwk" });
        if (key.asymmetricKeyType === "rsa") keys.set(jwk.kid, key);
      } catch {
        // A malformed key cannot authenticate a request.
      }
    }
    known = new Set(keys.keys());
    const control = response.headers.get("cache-control") ?? "";
    const match = /(?:^|,)\s*max-age\s*=\s*(\d+)\s*(?=,|$)/i.exec(control);
    const maxAge = match === null || /(?:^|,)\s*no-(?:store|cache)\s*(?:,|$)/i.test(control) ? 0 : Number(match[1]);
    const duration = Number.isSafeInteger(maxAge) && maxAge > 0 && Number.isSafeInteger(maxAge * 1000) ? maxAge * 1000 : 0;
    const now = input.clock();
    expiresAt = Number.isSafeInteger(now + duration) ? now + duration : now;
    cached = duration > 0 ? keys : new Map();
    return keys;
  }

  return {
    async key(kid) {
      if (typeof kid !== "string" || kid.length === 0 || kid.length > 256) return null;
      const now = input.clock();
      if (now < expiresAt) {
        const key = cached.get(kid);
        if (key !== undefined) return key;
      }
      const unknown = !known.has(kid);
      if (pending === undefined && unknown && lastUnknownFetch !== undefined && now - lastUnknownFetch < UNKNOWN_KID_INTERVAL_MS) return null;
      if (pending === undefined) {
        if (unknown) lastUnknownFetch = now;
        pending = refresh();
      }
      const current = pending;
      try {
        return (await current).get(kid) ?? null;
      } catch {
        return null;
      } finally {
        if (pending === current) pending = undefined;
      }
    },
  };
}

function decodeObject(segment: string): Record<string, unknown> | null {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) return null;
  try {
    const bytes = Buffer.from(segment, "base64url");
    if (bytes.toString("base64url") !== segment) return null;
    const value: unknown = JSON.parse(bytes.toString("utf8"));
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

export async function verifySweeperToken(token: string, options: {
  readonly audience: string;
  readonly email: string;
  readonly now: number;
  readonly keys: SweeperKeys;
}): Promise<boolean> {
  if (typeof token !== "string" || Buffer.byteLength(token, "utf8") > TOKEN_LIMIT || !Number.isFinite(options.now)) return false;
  const segments = token.split(".");
  if (segments.length !== 3) return false;
  const [encodedHeader, encodedPayload, encodedSignature] = segments as [string, string, string];
  const header = decodeObject(encodedHeader);
  const payload = decodeObject(encodedPayload);
  if (header === null || payload === null || header.alg !== "RS256" || typeof header.kid !== "string" || header.kid.length === 0 || header.kid.length > 256 ||
    !/^[A-Za-z0-9_-]+$/.test(encodedSignature)) return false;
  const signature = Buffer.from(encodedSignature, "base64url");
  if (signature.toString("base64url") !== encodedSignature) return false;
  const nowSeconds = options.now / 1000;
  if ((payload.iss !== "accounts.google.com" && payload.iss !== "https://accounts.google.com") ||
    payload.aud !== options.audience || payload.email !== options.email || payload.email_verified !== true ||
    typeof payload.exp !== "number" || !Number.isFinite(payload.exp) || payload.exp <= nowSeconds - CLOCK_SKEW_SECONDS ||
    typeof payload.iat !== "number" || !Number.isFinite(payload.iat) || payload.iat >= nowSeconds + CLOCK_SKEW_SECONDS) return false;
  try {
    const key = await options.keys.key(header.kid);
    return key !== null && key.asymmetricKeyType === "rsa" && verify("RSA-SHA256", Buffer.from(`${encodedHeader}.${encodedPayload}`), key, signature);
  } catch {
    return false;
  }
}
