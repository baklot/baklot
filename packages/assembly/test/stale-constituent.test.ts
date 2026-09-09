import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ArtifactDigest, ShotId } from "../../core/src/domain.ts";
import type { AssemblyRequest } from "../../core/src/ports.ts";
import { RemotionAssembler } from "../src/assemble.ts";
import { TestArtifactStore } from "./test-store.ts";

describe("stale constituent refusal", () => {
  let tmpDir: string;
  let store: TestArtifactStore;

  beforeEach(async () => {
    tmpDir = path.join(process.cwd(), "node_modules", `.tmp-stale-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await fs.mkdir(tmpDir, { recursive: true });
    store = new TestArtifactStore(path.join(tmpDir, "store"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  it("refuses assembly when a constituent is stale and names the offending shot id", async () => {
    // Put valid video clips into the store for Shot S01 and Shot S02
    const s01 = await store.put(new Uint8Array([10, 20, 30, 40]), "video/mp4");
    const s02 = await store.put(new Uint8Array([50, 60, 70, 80]), "video/mp4");

    // Deliberately corrupt S02 on disk without updating its digest!
    // The file exists on disk, but its bytes no longer match the digest.
    await store.corrupt(s02.digest, new Uint8Array([99, 99, 99, 99]));

    // S02 is now stale: store.verify(s02.digest) returns false
    const s02Verify = await store.verify(s02.digest);
    expect(s02Verify).toBe(false);

    const assembler = new RemotionAssembler(store);

    const req: AssemblyRequest = {
      productionId: "prod-stale-test",
      shots: [
        {
          shotId: "shot-01" as ShotId,
          digest: s01.digest,
          inFrame: 0,
          outFrame: 30,
        },
        {
          shotId: "shot-02-tampered" as ShotId,
          digest: s02.digest,
          inFrame: 0,
          outFrame: 30,
        },
      ],
      narration: [],
      music: null,
      captionsDigest: null,
      fps: 30,
      width: 320,
      height: 240,
    };

    const outcome = await assembler.assemble(req);

    // MUST refuse with kind: "incomplete", listing shot-02-tampered under stale
    expect(outcome.kind).toBe("incomplete");
    if (outcome.kind === "incomplete") {
      expect(outcome.stale).toContain("shot-02-tampered" as ShotId);
      expect(outcome.stale.length).toBe(1);
      expect(outcome.missing.length).toBe(0);
    }
  });

  it("refuses assembly when a constituent is missing and names the offending shot id", async () => {
    const s01 = await store.put(new Uint8Array([1, 2, 3]), "video/mp4");
    const assembler = new RemotionAssembler(store);

    const req: AssemblyRequest = {
      productionId: "prod-missing-test",
      shots: [
        {
          shotId: "shot-01-good" as ShotId,
          digest: s01.digest,
          inFrame: 0,
          outFrame: 30,
        },
        {
          shotId: "shot-02-absent" as ShotId,
          digest: "sha256:0000000000000000000000000000000000000000000000000000000000000000" as ArtifactDigest,
          inFrame: 0,
          outFrame: 30,
        },
      ],
      narration: [],
      music: null,
      captionsDigest: null,
      fps: 30,
      width: 320,
      height: 240,
    };

    const outcome = await assembler.assemble(req);

    expect(outcome.kind).toBe("incomplete");
    if (outcome.kind === "incomplete") {
      expect(outcome.missing).toContain("shot-02-absent" as ShotId);
      expect(outcome.missing.length).toBe(1);
      expect(outcome.stale.length).toBe(0);
    }
  });
});
