import { describe, expect, test } from "bun:test";
import { hostedArtifactPath, hostedArtifactProductionGrantPath } from "../../src/hosted/artifact-grants.ts";
import type { OwnedArtifact } from "../../src/hosted/artifact-registry-v2.ts";
import type { StateDatabase } from "../../src/hosted/production-state.ts";
import { readStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { claimStudioLoopRequest, publishStudioLoop, STUDIO_LOOP_ANSWER_FORMAT, STUDIO_LOOP_CLAIM_LEASE_MS, STUDIO_LOOP_SEAM_JUMPS, type StudioLoopKey } from "../../src/hosted/studio/production-loop.ts";
import { readStudioProductionRead, type StudioProductionRead } from "../../src/hosted/studio/production-read.ts";
import type { StudioRuntime } from "../../src/hosted/studio/contract.ts";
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

/** The claim a driver holds before it renders: the key of the request's loop of the shot's current take, and the owner token it was given. */
async function claimed(rt: StudioRuntime, read: StudioProductionRead): Promise<{ readonly key: StudioLoopKey; readonly owner: string }> {
  const source = read.view.state.artifacts.get("take/SH02/1")!;
  const key: StudioLoopKey = { format: STUDIO_LOOP_ANSWER_FORMAT, candidateId: "cand_1", shotId: "SH02", take: { artifactId: source.artifactId, revision: source.revision, digest: source.digest } };
  const owner = await claimStudioLoopRequest(rt, ADDRESS, null, key);
  if (owner === null) throw new Error("the claim was not granted");
  return { key, owner };
}

describe("P7: a loop is published as the shot's next take", () => {
  test("a calm seam makes take 2 from take 1, over the loop's file, and nothing accepts it", async () => {
    const { db, release, take, media } = await acceptedTake();
    const digest = await ownLoop(db);
    const series = Array<number>(228).fill(4);
    const { port, jobs } = probePort({ seam: seamOutput(series) });
    const rt = { ...runtimeOver(db, null), release, media, tools: port };
    const read = await readStudioProductionRead(rt, ADDRESS, { release, agentGrants: [] });
    const made = await publishStudioLoop(rt, ADDRESS, read, "SH02", null, await claimed(rt, read));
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
    expect(await publishStudioLoop(rt, ADDRESS, read, "SH02", null, await claimed(rt, read))).toEqual({ kind: "refused", line: STUDIO_LOOP_SEAM_JUMPS });
    expect(await readStudioArtifact(db, { ...ADDRESS, artifactId: "take/SH02/2" })).toBeNull();
  });

  test("a shot that is not in the production is refused before the tool is called", async () => {
    const { db, release, media } = await acceptedTake();
    const { port, jobs } = probePort();
    const rt = { ...runtimeOver(db, null), release, media, tools: port };
    const read = await readStudioProductionRead(rt, ADDRESS, { release, agentGrants: [] });
    expect(await publishStudioLoop(rt, ADDRESS, read, "SH99", null, { key: { format: STUDIO_LOOP_ANSWER_FORMAT, candidateId: "cand_1", shotId: "SH99", take: { artifactId: "take/SH99/1", revision: 1, digest: `sha256:${"b".repeat(64)}` } }, owner: "none" })).toEqual({ kind: "refused", line: "The shot has no current take to loop." });
    expect(jobs).toEqual([]);
  });

  test("a worker whose claim was taken over publishes no take, and the worker that holds the claim does", async () => {
    const { db, release, media } = await acceptedTake();
    const digest = await ownLoop(db);
    const { port } = probePort({ seam: seamOutput(Array<number>(228).fill(4)) });
    let now = clock();
    const rt = { ...runtimeOver(db, null), release, media, tools: port, clock: () => now };
    const read = await readStudioProductionRead(rt, ADDRESS, { release, agentGrants: [] });
    const first = await claimed(rt, read);
    // The first worker stalls past its lease; the next delivery takes the claim over.
    now += STUDIO_LOOP_CLAIM_LEASE_MS + 1;
    const second = await claimStudioLoopRequest(rt, ADDRESS, null, first.key);
    expect(second).not.toBeNull();
    // It then finishes its render and goes to publish: the take is not written, and the request's loop is still the new owner's to answer.
    expect(await publishStudioLoop(rt, ADDRESS, read, "SH02", null, first)).toEqual({ kind: "lost" });
    expect(await readStudioArtifact(db, { ...ADDRESS, artifactId: "take/SH02/2" })).toBeNull();
    expect(await publishStudioLoop(rt, ADDRESS, read, "SH02", null, { key: first.key, owner: second! })).toEqual({ kind: "published", artifactId: "take/SH02/2" });
    expect((await readStudioArtifact(db, { ...ADDRESS, artifactId: "take/SH02/2" }))!.pointer.digest).toBe(digest);
  });
});
