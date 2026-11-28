import { describe, expect, test } from "bun:test";
import { hostedArtifactPath, hostedArtifactProductionGrantPath } from "../../src/hosted/artifact-grants.ts";
import type { OwnedArtifact } from "../../src/hosted/artifact-registry-v2.ts";
import type { StateDatabase } from "../../src/hosted/production-state.ts";
import { readStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { publishStudioLoop, STUDIO_LOOP_SEAM_JUMPS } from "../../src/hosted/studio/production-loop.ts";
import { readStudioProductionRead } from "../../src/hosted/studio/production-read.ts";
import { runtimeOver } from "./fixtures/change-harness.ts";
import { acceptedTake, probePort, seamOutput } from "./fixtures/l-prod-technique-world.ts";
import { ACCOUNT, ADDRESS, clock } from "./fixtures/produce-flow.ts";

/** The loop's file as the render port would leave it: owned by the account and granted to this production. */
async function ownLoop(db: StateDatabase): Promise<string> {
  const digest = `sha256:${"a".repeat(64)}`;
  await db.transaction(async (tx) => {
    const owned = await tx.get<OwnedArtifact>(hostedArtifactPath(ACCOUNT, digest));
    const granted = await tx.get(hostedArtifactProductionGrantPath(ACCOUNT, digest, ADDRESS.productionId));
    if (owned === null) tx.create(hostedArtifactPath(ACCOUNT, digest), { digest, mediaType: "video/mp4", bytes: 4096, verifiedAtMs: clock() } satisfies OwnedArtifact);
    if (granted === null) tx.create(hostedArtifactProductionGrantPath(ACCOUNT, digest, ADDRESS.productionId), { digest, productionId: ADDRESS.productionId });
  });
  return digest;
}

describe("P7: a loop is published as the shot's next take", () => {
  test("a calm seam makes take 2 from take 1, over the loop's file, and nothing accepts it", async () => {
    const { db, release, take, media } = await acceptedTake();
    const digest = await ownLoop(db);
    const series = Array<number>(228).fill(4);
    const { port, jobs } = probePort({ seam: seamOutput(series) });
    const rt = { ...runtimeOver(db, null), release, media, tools: port };
    const read = await readStudioProductionRead(rt, ADDRESS, { release, agentGrants: [] });
    const made = await publishStudioLoop(rt, ADDRESS, read, "SH02", null);
    expect(made).toEqual({ kind: "published", artifactId: "take/SH02/2" });
    expect(jobs.map((job) => job.command)).toEqual(["ffprobe/streams", "ffmpeg/loop-palindrome", "ffprobe/streams", "ffmpeg/loop-seam"]);
    const stored = (await readStudioArtifact(db, { ...ADDRESS, artifactId: "take/SH02/2" }))!;
    expect(stored.pointer.digest).toBe(digest);
    expect(stored.revision).toMatchObject({ origin: "transform", inputs: [{ artifactId: take.artifactId, revision: take.revision, digest: take.digest }] });
  });

  test("a seam that jumps writes nothing, and says so", async () => {
    const { db, release, media } = await acceptedTake();
    await ownLoop(db);
    const series = Array<number>(228).fill(4);
    series[227] = 40;
    const { port } = probePort({ seam: seamOutput(series) });
    const rt = { ...runtimeOver(db, null), release, media, tools: port };
    const read = await readStudioProductionRead(rt, ADDRESS, { release, agentGrants: [] });
    expect(await publishStudioLoop(rt, ADDRESS, read, "SH02", null)).toEqual({ kind: "refused", line: STUDIO_LOOP_SEAM_JUMPS });
    expect(await readStudioArtifact(db, { ...ADDRESS, artifactId: "take/SH02/2" })).toBeNull();
  });

  test("a shot that is not in the production is refused before the tool is called", async () => {
    const { db, release, media } = await acceptedTake();
    const { port, jobs } = probePort();
    const rt = { ...runtimeOver(db, null), release, media, tools: port };
    const read = await readStudioProductionRead(rt, ADDRESS, { release, agentGrants: [] });
    expect(await publishStudioLoop(rt, ADDRESS, read, "SH99", null)).toEqual({ kind: "refused", line: "The shot has no current take to loop." });
    expect(jobs).toEqual([]);
  });
});
