import type { StudioConfig } from "./config.ts";
import { normalizeEmail } from "./identity.ts";

/** Listed accounts are owners; invitation-only accounts are members. */
export function studioStandingOf(config: StudioConfig, email: string): "owner" | "member" {
  return config.accounts.includes(normalizeEmail(email)) ? "owner" : "member";
}
