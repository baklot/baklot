/**
 * Unit manifest contract.
 *
 * Why this split exists: renders are large, binary and regenerable, so git
 * tracks the small durable contract and the bytes live in the content-addressed
 * store. The manifest is
 * the small git-tracked contract declaring what was produced, while binary media
 * lives strictly in Backlot's content-addressed store outside git.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ArtifactDigest,
  ShotContract,
  ShotGateReport,
  ShotId,
} from "../../core/src/index.ts";
import type { ArtifactStore, StoredArtifact } from "../../core/src/ports.ts";

export interface ManifestAsset {
  readonly digest: ArtifactDigest;
  readonly mediaType: string;
  readonly durationFrames: number;
  readonly width: number;
  readonly height: number;
  readonly fps?: number | undefined;
  readonly hasAudio?: boolean | undefined;
}

export interface ManifestShot {
  readonly id: ShotId;
  readonly contract: ShotContract;
  readonly asset: ManifestAsset;
  readonly gateReport?: ShotGateReport | undefined;
}

export interface UnitManifest {
  readonly version: string;
  /** Delivery contract. Asset fields are observed metadata and must never be used as expectations. */
  readonly target: { readonly fps: number; readonly width: number; readonly height: number };
  readonly unitSlug?: string | undefined;
  readonly shots: readonly ManifestShot[];
  readonly auxiliaryAssets?: readonly ManifestAsset[] | undefined;
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
  readonly gateReports?: readonly ShotGateReport[] | undefined;
}

export interface ManifestVerificationIssue {
  readonly digest: ArtifactDigest;
  readonly shotId?: ShotId | undefined;
  readonly kind: "missing" | "drifted";
  readonly reason: string;
  readonly expectedDigest: ArtifactDigest;
  readonly actualDigest?: ArtifactDigest | undefined;
}

export interface ManifestVerificationResult {
  readonly valid: boolean;
  readonly missing: readonly ManifestVerificationIssue[];
  readonly drifted: readonly ManifestVerificationIssue[];
  readonly issues: readonly ManifestVerificationIssue[];
}

export interface ResolvedManifestAsset {
  readonly asset: ManifestAsset;
  readonly stored: StoredArtifact;
  readonly path: string;
  readonly bytes: Uint8Array;
}

export interface ResolvedManifestShot {
  readonly id: ShotId;
  readonly contract: ShotContract;
  readonly asset: ResolvedManifestAsset;
  readonly gateReport?: ShotGateReport | undefined;
}

export interface ResolvedManifest {
  readonly manifest: UnitManifest;
  readonly shots: readonly ResolvedManifestShot[];
  readonly assets: ReadonlyMap<ArtifactDigest, ResolvedManifestAsset>;
}

/**
 * Re-verify every referenced digest in the manifest against the content-addressed store.
 * Returns named missing and drifted entries, never a bare boolean.
 * A manifest whose assets have drifted is not usable.
 */
export async function verifyManifest(
  manifest: UnitManifest,
  store: ArtifactStore
): Promise<ManifestVerificationResult> {
  const missing: ManifestVerificationIssue[] = [];
  const drifted: ManifestVerificationIssue[] = [];

  const assetMap = new Map<ArtifactDigest, { asset: ManifestAsset; shotId?: ShotId | undefined }>();
  for (const shot of manifest.shots) {
    assetMap.set(shot.asset.digest, { asset: shot.asset, shotId: shot.id });
  }
  if (manifest.auxiliaryAssets) {
    for (const aux of manifest.auxiliaryAssets) {
      if (!assetMap.has(aux.digest)) {
        assetMap.set(aux.digest, { asset: aux });
      }
    }
  }

  for (const [digest, { shotId }] of assetMap.entries()) {
    const colonIndex = digest.indexOf(":");
    const algo = colonIndex > 0 ? digest.slice(0, colonIndex) : "sha256";
    const expectedHex = colonIndex > 0 ? digest.slice(colonIndex + 1) : digest;

    const stored = await store.get(digest);
    if (!stored || !fs.existsSync(stored.path)) {
      missing.push({
        digest,
        ...(shotId !== undefined ? { shotId } : {}),
        kind: "missing",
        reason: `Asset is not present in artifact store at digest ${digest}`,
        expectedDigest: digest,
      });
      continue;
    }

    try {
      const fileBytes = await fs.promises.readFile(stored.path);
      const actualHex = createHash(algo).update(fileBytes).digest("hex");
      if (actualHex !== expectedHex) {
        const actualDigest = `${algo}:${actualHex}` as ArtifactDigest;
        drifted.push({
          digest,
          ...(shotId !== undefined ? { shotId } : {}),
          kind: "drifted",
          reason: `Asset content on disk has drifted: expected ${digest}, actual ${actualDigest}`,
          expectedDigest: digest,
          actualDigest,
        });
      }
    } catch (err: unknown) {
      missing.push({
        digest,
        ...(shotId !== undefined ? { shotId } : {}),
        kind: "missing",
        reason: `Failed to read asset from store: ${(err as Error).message}`,
        expectedDigest: digest,
      });
    }
  }

  const issues = [...missing, ...drifted];
  return {
    valid: issues.length === 0,
    missing,
    drifted,
    issues,
  };
}

/**
 * Throw descriptive error if manifest verification failed.
 */
export function assertManifestValid(result: ManifestVerificationResult): void {
  if (!result.valid) {
    const details = result.issues
      .map((i) => `[${i.kind}] ${i.digest}${i.shotId ? ` (shot ${i.shotId})` : ""}: ${i.reason}`)
      .join("; ");
    throw new Error(`Manifest verification failed: ${details}`);
  }
}

/**
 * Fetch real bytes from the content-addressed store on demand for all assets in manifest.
 * Refuses manifests containing missing or drifted assets.
 */
export async function resolveManifest(
  manifest: UnitManifest,
  store: ArtifactStore
): Promise<ResolvedManifest> {
  const verification = await verifyManifest(manifest, store);
  if (!verification.valid) {
    const issueDescriptions = verification.issues
      .map((i) => `[${i.kind}] ${i.digest}${i.shotId ? ` (shot ${i.shotId})` : ""}: ${i.reason}`)
      .join(", ");
    throw new Error(`Cannot resolve manifest with invalid or drifted assets: ${issueDescriptions}`);
  }

  const resolvedAssets = new Map<ArtifactDigest, ResolvedManifestAsset>();
  for (const shot of manifest.shots) {
    if (!resolvedAssets.has(shot.asset.digest)) {
      const stored = (await store.get(shot.asset.digest))!;
      const bytes = await fs.promises.readFile(stored.path);
      resolvedAssets.set(shot.asset.digest, {
        asset: shot.asset,
        stored,
        path: stored.path,
        bytes,
      });
    }
  }

  if (manifest.auxiliaryAssets) {
    for (const aux of manifest.auxiliaryAssets) {
      if (!resolvedAssets.has(aux.digest)) {
        const stored = (await store.get(aux.digest))!;
        const bytes = await fs.promises.readFile(stored.path);
        resolvedAssets.set(aux.digest, {
          asset: aux,
          stored,
          path: stored.path,
          bytes,
        });
      }
    }
  }

  const resolvedShots: ResolvedManifestShot[] = manifest.shots.map((shot) => ({
    id: shot.id,
    contract: shot.contract,
    asset: resolvedAssets.get(shot.asset.digest)!,
    ...(shot.gateReport ? { gateReport: shot.gateReport } : {}),
  }));

  return {
    manifest,
    shots: resolvedShots,
    assets: resolvedAssets,
  };
}

/**
 * Read and validate a unit manifest from a JSON file.
 */
export async function readManifest(filePath: string): Promise<UnitManifest> {
  const content = await fs.promises.readFile(filePath, "utf8");
  const parsed = JSON.parse(content) as unknown;
  if (!parsed || typeof parsed !== "object") {
    throw new Error(`Invalid manifest file at ${filePath}: expected JSON object`);
  }
  const manifest = parsed as Partial<UnitManifest>;
  if (
    !manifest.target ||
    typeof manifest.target.fps !== "number" ||
    typeof manifest.target.width !== "number" ||
    typeof manifest.target.height !== "number"
  ) {
    throw new Error(`Invalid manifest file at ${filePath}: missing numeric target fps, width, or height`);
  }
  if (!Array.isArray(manifest.shots)) {
    throw new Error(`Invalid manifest file at ${filePath}: missing shots array`);
  }
  for (const [index, shot] of manifest.shots.entries()) {
    if (!shot || typeof shot !== "object") {
      throw new Error(`Invalid manifest shot at index ${index}: expected object`);
    }
    if (!shot.id) {
      throw new Error(`Invalid manifest shot at index ${index}: missing shot id`);
    }
    if (!shot.contract) {
      throw new Error(`Invalid manifest shot ${shot.id}: missing shot contract`);
    }
    if (!shot.asset || !shot.asset.digest) {
      throw new Error(`Invalid manifest shot ${shot.id}: missing asset or asset digest`);
    }
    if (!shot.asset.digest.startsWith("sha256:")) {
      throw new Error(
        `Invalid asset digest "${shot.asset.digest}" for shot ${shot.id}: must start with sha256:`
      );
    }
    if (
      typeof shot.asset.durationFrames !== "number" ||
      typeof shot.asset.width !== "number" ||
      typeof shot.asset.height !== "number"
    ) {
      throw new Error(
        `Invalid asset metadata for shot ${shot.id}: durationFrames, width, and height must be numbers`
      );
    }
  }

  return {
    version: typeof manifest.version === "string" ? manifest.version : "1.0.0",
    target: manifest.target,
    ...(manifest.unitSlug ? { unitSlug: manifest.unitSlug } : {}),
    shots: (manifest.shots as Array<ManifestShot & Record<string, unknown>>).map((s) => ({
      id: s.id,
      contract: s.contract,
      asset: s.asset,
      ...(s.gateReport ? { gateReport: s.gateReport as ShotGateReport } : {}),
    })),
    ...(manifest.auxiliaryAssets
      ? { auxiliaryAssets: manifest.auxiliaryAssets as ManifestAsset[] }
      : {}),
    ...(manifest.metadata ? { metadata: manifest.metadata } : {}),
    ...(manifest.gateReports ? { gateReports: manifest.gateReports as ShotGateReport[] } : {}),
  };
}

/**
 * Write a unit manifest to a JSON file.
 */
export async function writeManifest(
  filePath: string,
  manifest: UnitManifest
): Promise<void> {
  const dir = path.dirname(path.resolve(filePath));
  await fs.promises.mkdir(dir, { recursive: true });
  const json = JSON.stringify(manifest, null, 2);
  await fs.promises.writeFile(filePath, json, "utf8");
}
