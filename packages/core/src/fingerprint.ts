import { createHash } from "node:crypto";
import type { ArtifactDigest, GenerationFingerprint } from "./domain.ts";

/**
 * Computes sha256 digest over bytes or string in standard format: sha256:<hex>.
 */
export function digestBytes(bytes: Uint8Array | ArrayBuffer | string): ArtifactDigest {
  const hash = createHash("sha256");
  if (typeof bytes === "string") {
    hash.update(bytes, "utf8");
  } else if (bytes instanceof Uint8Array) {
    hash.update(bytes);
  } else {
    hash.update(Buffer.from(bytes));
  }
  return `sha256:${hash.digest("hex")}` as ArtifactDigest;
}

export interface ContextDigestParts {
  readonly digests: readonly (string | ArtifactDigest)[];
  readonly rubricVersion?: string | undefined;
  readonly rubricIdentifier?: string | undefined;
}

/**
 * Computes digest over an ordered list of digests plus a rubric identifier.
 */
export function contextDigest(
  partsOrDigests: ContextDigestParts | readonly (string | ArtifactDigest)[],
  maybeRubricId?: string
): ArtifactDigest {
  let digests: readonly (string | ArtifactDigest)[];
  let rubricId: string;

  if (Array.isArray(partsOrDigests)) {
    digests = partsOrDigests;
    rubricId = maybeRubricId ?? "";
  } else {
    digests = partsOrDigests.digests;
    rubricId = partsOrDigests.rubricIdentifier ?? partsOrDigests.rubricVersion ?? "";
  }

  const canonical = JSON.stringify({
    digests: [...digests].map(String),
    rubricId,
  });
  return digestBytes(canonical);
}

export interface GenerationFingerprintInput {
  readonly canonVersion: string;
  readonly prompt: string;
  readonly negativePrompt?: string | null | undefined;
  readonly model: string;
  readonly settings?: Record<string, unknown> | undefined;
  readonly seed?: number | string | null | undefined;
  readonly referenceDigests?: readonly (string | ArtifactDigest)[] | undefined;
  readonly frames: number;
  readonly fps: number;
  readonly width: number;
  readonly height: number;
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalizeJsonValue);
  }
  const obj = value as Record<string, unknown>;
  const sortedKeys = Object.keys(obj).sort();
  const sortedObj: Record<string, unknown> = {};
  for (const k of sortedKeys) {
    sortedObj[k] = canonicalizeJsonValue(obj[k]);
  }
  return sortedObj;
}

/**
 * Computes GenerationFingerprint over resolved inputs.
 * Hash over canon version, prompt, negative prompt, model, sorted settings entries,
 * seed, SORTED reference digests, frames, fps, width, height.
 * Canonical JSON serialization with sorted keys ensures key order in settings does not alter hash.
 */
export function generationFingerprint(input: GenerationFingerprintInput): GenerationFingerprint {
  const canonicalPayload = {
    canonVersion: input.canonVersion,
    prompt: input.prompt,
    negativePrompt: input.negativePrompt ?? null,
    model: input.model,
    settings: canonicalizeJsonValue(input.settings ?? {}),
    seed: input.seed ?? null,
    referenceDigests: [...(input.referenceDigests ?? [])].map(String).sort(),
    frames: input.frames,
    fps: input.fps,
    width: input.width,
    height: input.height,
  };

  const serialized = JSON.stringify(canonicalPayload);
  const hash = createHash("sha256").update(serialized, "utf8").digest("hex");
  return `sha256:${hash}` as GenerationFingerprint;
}
