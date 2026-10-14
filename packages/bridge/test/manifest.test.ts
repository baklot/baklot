import { describe, expect, it, beforeEach, afterEach } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  readManifest,
  writeManifest,
  verifyManifest,
  resolveManifest,
  type UnitManifest,
} from "../src/manifest.ts";
import { FileSystemArtifactStore } from "../../core/src/store.ts";
import type {
  ArtifactDigest,
  ShotContract,
  ShotGateReport,
  ShotId,
  SceneId,
  DepartmentId,
} from "../../core/src/index.ts";

function createDummyContract(id: string): ShotContract {
  return {
    id: id as ShotId,
    sceneId: "scene-1" as SceneId,
    ordinal: 1,
    narrativePurpose: "Establish protagonist in the rain",
    requiredVisible: ["protagonist walking in heavy rain"],
    prohibited: ["sunshine", "dry ground"],
    canonRefs: [],
    targetFrames: 120,
    handleFrames: 12,
    requiredDepartments: ["weather" as DepartmentId, "lighting" as DepartmentId],
    waivedDepartments: [],
    permittedSubstitutions: [],
    narrationCueId: null,
  };
}

describe("UnitManifest", () => {
  let tmpDir: string;
  let store: FileSystemArtifactStore;

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "backlot-manifest-test-"));
    store = new FileSystemArtifactStore(tmpDir);
  });

  afterEach(async () => {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  it("refuses a manifest with no delivery target", async () => {
    const manifestPath = path.join(tmpDir, "missing-target.json");
    await fs.promises.writeFile(manifestPath, JSON.stringify({ version: "1.0.0", shots: [] }));
    expect(readManifest(manifestPath)).rejects.toThrow("missing numeric target fps, width, or height");
  });

  it("writes and reads back a valid manifest", async () => {
    const manifestPath = path.join(tmpDir, "manifest.json");
    const manifest: UnitManifest = {
      version: "1.0.0",
      target: { fps: 24, width: 1920, height: 1080 },
      unitSlug: "unit-shot-01",
      shots: [
        {
          id: "shot-01" as ShotId,
          contract: createDummyContract("shot-01"),
          asset: {
            digest: "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" as ArtifactDigest,
            mediaType: "video/mp4",
            durationFrames: 120,
            width: 1920,
            height: 1080,
            fps: 24,
          },
        },
      ],
    };

    await writeManifest(manifestPath, manifest);
    const read = await readManifest(manifestPath);

    expect(read.version).toBe("1.0.0");
    expect(read.unitSlug).toBe("unit-shot-01");
    expect(read.shots.length).toBe(1);
    expect(read.shots[0]?.id).toBe("shot-01" as ShotId);
    expect(read.shots[0]?.asset.durationFrames).toBe(120);
  });

  it("resolves manifest assets on demand from the store", async () => {
    const rawContent = new TextEncoder().encode("fake video bytes for testing");
    const stored = await store.put(rawContent, "video/mp4");

    const manifest: UnitManifest = {
      version: "1.0.0",
      target: { fps: 24, width: 1920, height: 1080 },
      shots: [
        {
          id: "shot-01" as ShotId,
          contract: createDummyContract("shot-01"),
          asset: {
            digest: stored.digest,
            mediaType: "video/mp4",
            durationFrames: 120,
            width: 1920,
            height: 1080,
          },
        },
      ],
    };

    const resolved = await resolveManifest(manifest, store);
    expect(resolved.shots.length).toBe(1);
    expect(resolved.shots[0]?.id).toBe("shot-01" as ShotId);
    expect(resolved.shots[0]?.asset.bytes).toEqual(rawContent);
    expect(resolved.shots[0]?.asset.path).toBe(stored.path);
  });

  it("verifyManifest verifies valid assets and returns valid true", async () => {
    const rawContent = new TextEncoder().encode("content for verification");
    const stored = await store.put(rawContent, "video/mp4");

    const manifest: UnitManifest = {
      version: "1.0.0",
      target: { fps: 24, width: 1920, height: 1080 },
      shots: [
        {
          id: "shot-01" as ShotId,
          contract: createDummyContract("shot-01"),
          asset: {
            digest: stored.digest,
            mediaType: "video/mp4",
            durationFrames: 120,
            width: 1920,
            height: 1080,
          },
        },
      ],
    };

    const result = await verifyManifest(manifest, store);
    expect(result.valid).toBe(true);
    expect(result.missing.length).toBe(0);
    expect(result.drifted.length).toBe(0);
    expect(result.issues.length).toBe(0);
  });

  it("verifyManifest names missing assets rather than returning a bare boolean", async () => {
    const nonExistentDigest = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as ArtifactDigest;

    const manifest: UnitManifest = {
      version: "1.0.0",
      target: { fps: 24, width: 1920, height: 1080 },
      shots: [
        {
          id: "shot-missing" as ShotId,
          contract: createDummyContract("shot-missing"),
          asset: {
            digest: nonExistentDigest,
            mediaType: "video/mp4",
            durationFrames: 120,
            width: 1920,
            height: 1080,
          },
        },
      ],
    };

    const result = await verifyManifest(manifest, store);
    expect(result.valid).toBe(false);
    expect(result.missing.length).toBe(1);
    expect(result.missing[0]?.digest).toBe(nonExistentDigest);
    expect(result.missing[0]?.shotId).toBe("shot-missing" as ShotId);
    expect(result.missing[0]?.kind).toBe("missing");
    expect(result.drifted.length).toBe(0);
  });

  it("verifyManifest names drifted assets rather than returning false", async () => {
    const originalContent = new TextEncoder().encode("pristine original asset content");
    const stored = await store.put(originalContent, "video/mp4");

    // Tamper with file on disk to simulate corruption or silent overwrite
    const corruptedContent = new TextEncoder().encode("corrupted and drifted asset content");
    await fs.promises.writeFile(stored.path, corruptedContent);

    const manifest: UnitManifest = {
      version: "1.0.0",
      target: { fps: 24, width: 1920, height: 1080 },
      shots: [
        {
          id: "shot-drifted" as ShotId,
          contract: createDummyContract("shot-drifted"),
          asset: {
            digest: stored.digest,
            mediaType: "video/mp4",
            durationFrames: 120,
            width: 1920,
            height: 1080,
          },
        },
      ],
    };

    const result = await verifyManifest(manifest, store);

    // Assert that verifyManifest returned a structured object naming the drifted asset
    expect(result.valid).toBe(false);
    expect(result.drifted.length).toBe(1);
    const driftedIssue = result.drifted[0]!;
    expect(driftedIssue.digest).toBe(stored.digest);
    expect(driftedIssue.shotId).toBe("shot-drifted" as ShotId);
    expect(driftedIssue.kind).toBe("drifted");
    expect(driftedIssue.expectedDigest).toBe(stored.digest);

    const actualExpectedHash = createHash("sha256").update(corruptedContent).digest("hex");
    expect(driftedIssue.actualDigest).toBe(`sha256:${actualExpectedHash}` as ArtifactDigest);
    expect(driftedIssue.reason).toContain("Asset content on disk has drifted");
  });

  it("resolveManifest refuses to resolve when assets have drifted", async () => {
    const originalContent = new TextEncoder().encode("original content");
    const stored = await store.put(originalContent, "video/mp4");

    // Mutate on disk
    await fs.promises.writeFile(stored.path, new TextEncoder().encode("drifted content"));

    const manifest: UnitManifest = {
      version: "1.0.0",
      target: { fps: 24, width: 1920, height: 1080 },
      shots: [
        {
          id: "shot-01" as ShotId,
          contract: createDummyContract("shot-01"),
          asset: {
            digest: stored.digest,
            mediaType: "video/mp4",
            durationFrames: 120,
            width: 1920,
            height: 1080,
          },
        },
      ],
    };

    expect(resolveManifest(manifest, store)).rejects.toThrow(/drifted/);
  });

  it("writes and reads back a manifest carrying ShotGateReport", async () => {
    const sampleReport: ShotGateReport = {
      shotId: "shot-01" as ShotId,
      artifactDigest: "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" as ArtifactDigest,
      measuresDigest: "sha256:meas01" as ArtifactDigest,
      window: null,
      decision: "accepted",
      outcomes: [
        {
          gate: "technical",
          status: "pass",
          decides: true,
          causes: [],
          failures: [],
          citations: [],
          configDigest: null,
          reportDigest: null,
          costCents: 0,
        },
      ],
      arming: [],
      corrections: [],
      reviewStripDigest: "sha256:strip01" as ArtifactDigest,
      costCents: 0,
    };

    const manifestPath = path.join(tmpDir, "manifest-with-report.json");
    const manifest: UnitManifest = {
      version: "1.0.0",
      target: { fps: 24, width: 1920, height: 1080 },
      shots: [
        {
          id: "shot-01" as ShotId,
          contract: createDummyContract("shot-01"),
          asset: {
            digest: "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" as ArtifactDigest,
            mediaType: "video/mp4",
            durationFrames: 120,
            width: 1920,
            height: 1080,
            fps: 24,
          },
          gateReport: sampleReport,
        },
      ],
      gateReports: [sampleReport],
    };

    await writeManifest(manifestPath, manifest);
    const read = await readManifest(manifestPath);
    expect(read.shots[0]?.gateReport).toBeDefined();
    expect(read.shots[0]?.gateReport?.decision).toBe("accepted");
    expect(read.shots[0]?.gateReport?.reviewStripDigest).toBe("sha256:strip01" as ArtifactDigest);
    expect(read.gateReports?.length).toBe(1);
    expect(read.gateReports?.[0]?.shotId).toBe("shot-01" as ShotId);
  });
});
