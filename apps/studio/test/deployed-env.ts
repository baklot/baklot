import { generateKeyPairSync } from "node:crypto";

/** Fixture values for the deployed environment (L101). No real project, key or secret: every value is a test value. */
export const REVISION = "0123456789abcdef0123456789abcdef01234567";
export const MASTER = "projects/backlot-studio/secrets/studio-vault-master/versions/1";
export const RESEND = "projects/backlot-studio/secrets/studio-resend-key/versions/latest";
export const PUBLIC_KEY_PEM = String(generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ type: "spki", format: "pem" }));
export const PUBLIC_ORIGIN = "https://baklot-studio-123456789012.us-central1.run.app";

export type Env = Record<string, string | undefined>;

/** A complete, valid deployed environment, with the overrides applied on top. */
export function deployedEnv(overrides: Env = {}): Env {
  return {
    PORT: "8080",
    STUDIO_PUBLIC_ORIGIN: PUBLIC_ORIGIN,
    STUDIO_GCP_PROJECT: "backlot-studio",
    STUDIO_FIRESTORE_DATABASE: "studio",
    STUDIO_VAULT_MASTER_SECRET: MASTER,
    STUDIO_SOURCE_REVISION: REVISION,
    ...overrides,
  };
}
