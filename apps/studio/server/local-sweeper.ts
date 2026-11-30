import { generateKeyPairSync, sign } from "node:crypto";
import type { VendorFetchMount } from "./deps.ts";
import { GOOGLE_OIDC_CERTS_URL } from "./work-auth.ts";

/** The scheduler identity the local stack accepts. It names no real service account. */
const LOCAL_SWEEPER_EMAIL = "studio-sweeper@local-studio.iam.gserviceaccount.com";
const KEY_ID = "local-sweeper-key";
const TOKEN_LIFETIME_SECONDS = 300;

/**
 * The scheduler's sign-in, in process. The deployed route verifies a Google-signed token against Google's published keys
 * (`googleSweeperKeys`, `verifySweeperToken`); the local stack runs those unchanged, with a key of its own behind a wire fake for the
 * host that serves them. Nothing here weakens the route's check: a token signed by any other key is refused.
 */
export interface StudioLocalSweeper {
  readonly email: string;
  /** The wire fake that answers Google's certificate request with this sweeper's public key. */
  readonly certs: VendorFetchMount;
  /** A token the route accepts for this audience at this time. */
  token(audience: string, nowMs: number): string;
}

export function createLocalSweeper(): StudioLocalSweeper {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: KEY_ID, alg: "RS256", use: "sig" };
  const certsUrl = new URL(GOOGLE_OIDC_CERTS_URL);
  return {
    email: LOCAL_SWEEPER_EMAIL,
    certs: {
      host: certsUrl.hostname,
      fetch: async (input) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        if (url.pathname !== certsUrl.pathname) return new Response("not found", { status: 404 });
        return Response.json({ keys: [jwk] }, { headers: { "cache-control": "max-age=300" } });
      },
    },
    token(audience, nowMs) {
      const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const seconds = Math.floor(nowMs / 1000);
      const data = `${encode({ alg: "RS256", kid: KEY_ID, typ: "JWT" })}.${encode({
        iss: "https://accounts.google.com", aud: audience, email: LOCAL_SWEEPER_EMAIL, email_verified: true,
        iat: seconds, exp: seconds + TOKEN_LIFETIME_SECONDS,
      })}`;
      return `${data}.${sign("RSA-SHA256", Buffer.from(data), privateKey).toString("base64url")}`;
    },
  };
}
