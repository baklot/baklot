import { execFileSync } from "node:child_process";

export type CredentialTarget = "atlascloud" | "gemini" | "elevenlabs";

export interface CredentialTargetConfig {
  readonly service?: string | undefined;
  readonly account?: string | undefined;
  readonly envVars: readonly string[];
  readonly missingCode: string;
}

export const CREDENTIAL_TARGETS: Record<CredentialTarget, CredentialTargetConfig> = {
  atlascloud: {
    service: "backlot.atlascloud",
    account: "api-key",
    envVars: ["ATLASCLOUD_API_KEY", "ATLAS_API_KEY"],
    missingCode: "ATLAS_CREDENTIAL_MISSING",
  },
  gemini: {
    service: "backlot.gemini",
    account: "api-key",
    envVars: ["GEMINI_API_KEY"],
    missingCode: "GEMINI_CREDENTIAL_MISSING",
  },
  elevenlabs: {
    service: "backlot.elevenlabs",
    account: "api-key",
    envVars: ["ELEVENLABS_API_KEY"],
    missingCode: "ELEVENLABS_CREDENTIAL_MISSING",
  },
};

export class CredentialMissingError extends Error {
  readonly code: string;
  readonly target: string;

  constructor(target: string, code: string) {
    // Crucial: never log or expose secret values in error messages
    super(`Required credential for '${target}' is missing (${code}).`);
    this.name = "CredentialMissingError";
    this.target = target;
    this.code = code;
  }
}

export interface ResolveCredentialOptions {
  readonly explicitKey?: string | undefined;
  readonly disableKeychain?: boolean | undefined;
}

/**
 * Shared credential resolver for Keychain-held keys with env overrides per contract K8.
 * Never logs or exposes secret values.
 */
export function resolveCredential(
  target: CredentialTarget,
  options: ResolveCredentialOptions = {},
): string | undefined {
  if (options.explicitKey !== undefined) {
    const trimmed = options.explicitKey.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }

  const config = CREDENTIAL_TARGETS[target];
  if (!config) return undefined;

  // 1. Env vars override Keychain
  for (const envVar of config.envVars) {
    const val = process.env[envVar];
    if (val && val.trim().length > 0) {
      return val.trim();
    }
  }

  // 2. macOS Keychain
  if (!options.disableKeychain && config.service && config.account) {
    try {
      const keychainVal = execFileSync(
        "/usr/bin/security",
        ["find-generic-password", "-s", config.service, "-a", config.account, "-w"],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
      ).trim();
      if (keychainVal.length > 0) {
        return keychainVal;
      }
    } catch {
      // Keychain item not found or security binary unavailable
    }
  }

  return undefined;
}

/**
 * Requires a credential, throwing CredentialMissingError with a named refusal code if absent.
 */
export function requireCredential(
  target: CredentialTarget,
  options: ResolveCredentialOptions = {},
): string {
  const resolved = resolveCredential(target, options);
  if (!resolved) {
    const code = CREDENTIAL_TARGETS[target]?.missingCode ?? "CREDENTIAL_MISSING";
    throw new CredentialMissingError(target, code);
  }
  return resolved;
}
