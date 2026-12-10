import { describe, expect, test } from "bun:test";
import type { ArtifactDigest } from "../../../core/src/domain.ts";
import contractFixture from "../../../../contracts/studio/agent-candidate/valid-generation.json";
import { studioAgentCandidateSchema } from "../../../core/src/studio/agent-work.ts";
import { hostedArtifactPath, hostedArtifactProductionGrantPath } from "../../src/hosted/artifact-grants.ts";
import type { OwnedArtifact } from "../../src/hosted/artifact-registry-v2.ts";
import { agentCandidateHeadPath, agentCandidatePath } from "../../src/hosted/studio/agent-records.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import type { StudioMediaRuntime } from "../../src/hosted/studio/media-ports.ts";
import { claimStudioLoopRequest, readStudioLoopAnswer, recordStudioLoopAnswer, STUDIO_LOOP_ANSWER_FORMAT, STUDIO_LOOP_CLAIM_LEASE_MS, STUDIO_LOOP_GUARANTEE, STUDIO_LOOP_SEAM_JUMPS } from "../../src/hosted/studio/production-loop.ts";
import { readStudioProductionView } from "../../src/hosted/studio/controller.ts";
import { advanceStudioProduction } from "../../src/hosted/studio/production-work.ts";
import { studioStageCallPath } from "../../src/hosted/studio/stage-calls.ts";
import { ACCOUNT, ADDRESS, clock } from "./fixtures/produce-flow.ts";
import { DEPS, acceptedWorld, sendBackStage, takesMade, type World } from "./fixtures/l-prod-world.ts";
import { probePort, seamOutput } from "./fixtures/l-prod-technique-world.ts";

const CANDIDATE_ID = contractFixture.candidateId;
const ACT = { kind: "agent_request", stageId: "takes", candidateId: CANDIDATE_ID } as const;

/** The loop's file as the render port would leave it: owned by the account and granted to this production. */
async function ownLoop(world: World): Promise<string> {
  const digest = `sha256:${"a".repeat(64)}`;
  await world.db.transaction(async (tx) => {
    const owned = await tx.get<OwnedArtifact>(hostedArtifactPath(ACCOUNT, digest));
    const granted = await tx.get(hostedArtifactProductionGrantPath(ACCOUNT, digest, ADDRESS.productionId));
    if (owned === null) tx.create(hostedArtifactPath(ACCOUNT, digest), { digest, mediaType: "video/mp4", bytes: 4096, verifiedAtMs: clock() } satisfies OwnedArtifact);
    if (granted === null) tx.create(hostedArtifactProductionGrantPath(ACCOUNT, digest, ADDRESS.productionId), { digest, productionId: ADDRESS.productionId });
  });
  return digest;
}

/** Takes made, then a person's Send back on Takes with a note on SH02, then an agent's request that SH02 loops, answering it. */
async function loopAsked(seam: readonly number[]): Promise<{ readonly world: World; readonly rt: World["rt"]; readonly jobs: readonly { readonly command: string }[]; readonly digest: string }> {
  const world = await acceptedWorld();
  await takesMade(world, DEPS);
  const digest = await ownLoop(world);
  const callId = await sendBackStage(world.db, "takes", ["SH02"], world.release);
  const requested = new Date(clock() + 3_600_000).toISOString();
  await world.db.transaction(async (tx) => {
    const path = studioStageCallPath(ADDRESS, "takes", callId);
    const call = await tx.get<{ readonly createdAt: string }>(path);
    tx.set(path, { ...call, createdAt: requested });
    const candidate = studioAgentCandidateSchema.parse({
      ...contractFixture, productionId: ADDRESS.productionId, stageId: "takes", state: "current", createdAt: new Date(Date.parse(requested) + 1000).toISOString(),
      generation: { unit: "shot/SH02", steeringNote: "Make it loop.", requirements: [{ guarantee: STUDIO_LOOP_GUARANTEE, reason: "The shot plays on a loop." }] },
    });
    tx.set(agentCandidatePath(ADDRESS, candidate.candidateId), candidate);
    tx.set(agentCandidateHeadPath(ADDRESS, "takes"), { schemaVersion: 1, format: "studio-agent-candidate-head-v1", candidateId: candidate.candidateId });
  });
  const { port, jobs } = probePort({ seam: seamOutput(seam) });
  const media: StudioMediaRuntime = {
    store: {
      async stat(_address, found) {
        const stored = await world.runtime.artifacts.get(found as ArtifactDigest);
        return stored ? { digest: stored.digest, bytes: stored.bytes, mediaType: stored.mediaType, durationSeconds: null } : null;
      },
      async put() { throw new Error("unexpected media write"); },
      async putLayer() { throw new Error("unexpected media write"); },
      async statLayer() { throw new Error("unexpected media read"); },
      async readRangeLayer() { throw new Error("unexpected media read"); },
      async readRange() { throw new Error("unexpected media read"); },
      artifactStore() { return world.runtime.artifacts; },
    },
    tool: null, jobs: { async start() { return false; } }, async notify() { },
  };
  return { world, rt: { ...world.rt, media, tools: port }, jobs, digest };
}

describe("P7: the driver answers a request that a shot loops", () => {
  test("a calm seam: the loop is made on the request's act and published as the shot's next take, over the loop's file", async () => {
    const { rt, jobs, digest, world } = await loopAsked(Array<number>(228).fill(4));
    const stepped = await advanceStudioProduction(rt, ADDRESS, ACT, DEPS);
    expect(stepped.opened).toContain("loop:SH02");
    expect(stepped.held).toEqual([]);
    expect(jobs.map((job) => job.command)).toContain("ffmpeg/loop-seam");
    const stored = (await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "take/SH02/2" }))!;
    expect(stored.pointer.digest).toBe(digest);
    expect(stored.revision.origin).toBe("transform");
  }, 60_000);

  test("a still revision moving during the loop records a refusal and publishes no take", async () => {
    const { rt, world } = await loopAsked(Array<number>(228).fill(4));
    const source = await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "take/SH02/1" });
    const still = await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "shot-still/SH02/1" });
    const tools = rt.tools;
    if (source === null || still === null || still.revision.inputDigest === undefined || tools === undefined) throw new Error("missing loop fixture");
    const inputDigest = still.revision.inputDigest;
    let moved = false;
    const changingTools = {
      ...tools,
      async run(...args: Parameters<typeof tools.run>) {
        if (!moved && args[1].command === "ffmpeg/loop-palindrome") {
          moved = true;
          await writeStudioArtifact(world.db, {
            ...ADDRESS, artifactId: still.pointer.artifactId, type: "shot-still", baseRevision: still.pointer.revision,
            content: null, digest: still.pointer.digest, inputDigest,
            author: { kind: "person", accountId: ADDRESS.accountId }, origin: "human_edit", summary: "Changed the still",
            lineage: { from: "human_input" },
          }, { clock });
        }
        return tools.run(...args);
      },
    };
    const stepped = await advanceStudioProduction({ ...rt, tools: changingTools }, ADDRESS, ACT, DEPS);
    expect(moved).toBe(true);
    expect(stepped.opened).not.toContain("loop:SH02");
    expect(stepped.held).toEqual([expect.objectContaining({ reason: "decision_required", detail: "The loop's inputs changed while it was made." })]);
    expect(await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "take/SH02/2" })).toBeNull();
    expect(await readStudioLoopAnswer(world.db, ADDRESS, CANDIDATE_ID, "SH02", source.pointer.digest)).toMatchObject({ outcome: "refused", line: "The loop's inputs changed while it was made." });
  }, 60_000);

  test("a seam that jumps publishes nothing, holds the shot for a person, and a later work wake does not try it again", async () => {
    const seam = Array<number>(228).fill(4);
    seam[227] = 40;
    const { rt, jobs, world } = await loopAsked(seam);
    const stepped = await advanceStudioProduction(rt, ADDRESS, ACT, DEPS);
    expect(stepped.opened).not.toContain("loop:SH02");
    expect(stepped.held).toEqual([expect.objectContaining({ reason: "decision_required", detail: STUDIO_LOOP_SEAM_JUMPS })]);
    expect(await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "take/SH02/2" })).toBeNull();
    const tried = jobs.length;
    await advanceStudioProduction(rt, ADDRESS, { kind: "work_finished" }, DEPS);
    expect(jobs.length).toBe(tried);
    expect(await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "take/SH02/2" })).toBeNull();
  }, 60_000);

  test("no other act asks a loop again: a person's call, finished work and another request leave a request's loop alone", async () => {
    const seam = Array<number>(228).fill(4);
    seam[227] = 40;
    const { rt, jobs, world } = await loopAsked(seam);
    const others = [
      { kind: "stage_call", stageId: "takes", callId: "call_takes_back" },
      { kind: "work_finished" },
      { kind: "agent_request", stageId: "takes", candidateId: `cand_${"b".repeat(32)}` },
    ] as const;
    for (const act of others) await advanceStudioProduction(rt, ADDRESS, act, DEPS);
    expect(jobs).toEqual([]);
    expect(await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "take/SH02/2" })).toBeNull();
    // Its own act is the one that answers it, once.
    const stepped = await advanceStudioProduction(rt, ADDRESS, ACT, DEPS);
    expect(stepped.held).toEqual([expect.objectContaining({ detail: STUDIO_LOOP_SEAM_JUMPS })]);
    expect(jobs.length).toBeGreaterThan(0);
  }, 60_000);

  test("a second delivery of the same request does not render and measure its loop again: the outcome is kept", async () => {
    const seam = Array<number>(228).fill(4);
    seam[227] = 40;
    const { rt, jobs, world } = await loopAsked(seam);
    const first = await advanceStudioProduction(rt, ADDRESS, ACT, DEPS);
    expect(first.held).toEqual([expect.objectContaining({ detail: STUDIO_LOOP_SEAM_JUMPS })]);
    const rendered = jobs.length;
    expect(rendered).toBeGreaterThan(0);
    const again = await advanceStudioProduction(rt, ADDRESS, ACT, DEPS);
    expect(jobs.length).toBe(rendered);
    expect(again.held).toEqual([expect.objectContaining({ detail: STUDIO_LOOP_SEAM_JUMPS })]);
    expect(await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "take/SH02/2" })).toBeNull();
  }, 60_000);

  test("two workers handed the same request at once render it once: the claim is taken under the work fence before the render", async () => {
    const { rt, jobs, world } = await loopAsked(Array<number>(228).fill(4));
    await Promise.all([advanceStudioProduction(rt, ADDRESS, ACT, DEPS), advanceStudioProduction(rt, ADDRESS, ACT, DEPS)]);
    const loops = jobs.filter((job) => job.command === "ffmpeg/loop-palindrome");
    expect(loops).toHaveLength(1);
    expect((await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "take/SH02/2" }))?.pointer.type).toBe("take");
  }, 60_000);

  test("a claim past its lease is taken over by the next delivery, and the first worker's late completion writes nothing", async () => {
    const { rt, jobs, world } = await loopAsked(Array<number>(228).fill(4));
    let now = clock();
    const timed = { ...rt, clock: () => now };
    const state = (await readStudioProductionView(world.db, ADDRESS, world.release)).state;
    const source = state.artifacts.get("take/SH02/1")!;
    const key = { format: STUDIO_LOOP_ANSWER_FORMAT, candidateId: CANDIDATE_ID, shotId: "SH02", take: { artifactId: source.artifactId, revision: source.revision, digest: source.digest } } as const;
    const first = await claimStudioLoopRequest(timed, ADDRESS, null, key);
    expect(first).not.toBeNull();
    // A live claim is respected: the driver renders nothing for it.
    await advanceStudioProduction(timed, ADDRESS, ACT, DEPS);
    expect(jobs).toEqual([]);
    expect(await claimStudioLoopRequest(timed, ADDRESS, null, key)).toBeNull();
    // The worker exits. Past the lease the next delivery takes the claim over.
    now += STUDIO_LOOP_CLAIM_LEASE_MS + 1;
    const second = await claimStudioLoopRequest(timed, ADDRESS, null, key);
    expect(second).not.toBeNull();
    expect(second).not.toBe(first);
    // The first worker comes back late: it no longer owns the claim and answers nothing.
    expect(await recordStudioLoopAnswer(timed, ADDRESS, null, key, first!, { outcome: "published", line: "take/SH02/2" })).toBe(false);
    expect((await readStudioLoopAnswer(world.db, ADDRESS, CANDIDATE_ID, "SH02", source.digest))?.owner).toBe(second!);
    // The takeover's own lease runs out unfinished: a delivery then renders and publishes the loop.
    now += STUDIO_LOOP_CLAIM_LEASE_MS + 1;
    const stepped = await advanceStudioProduction(timed, ADDRESS, ACT, DEPS);
    expect(stepped.opened).toContain("loop:SH02");
    expect((await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "take/SH02/2" }))?.pointer.type).toBe("take");
    expect((await readStudioLoopAnswer(world.db, ADDRESS, CANDIDATE_ID, "SH02", source.digest))?.outcome).toBe("published");
  }, 60_000);

  test("a request that does not ask for a loop makes no loop", async () => {
    const { rt, jobs } = await loopAsked(Array<number>(228).fill(4));
    await rt.db.transaction(async (tx) => {
      const candidate = await tx.get<{ generation: { requirements: unknown[] } }>(agentCandidatePath(ADDRESS, CANDIDATE_ID));
      tx.set(agentCandidatePath(ADDRESS, CANDIDATE_ID), { ...candidate, generation: { ...candidate!.generation, requirements: [] } });
    });
    const stepped = await advanceStudioProduction(rt, ADDRESS, ACT, DEPS);
    expect(stepped.opened).not.toContain("loop:SH02");
    expect(jobs.map((job) => job.command)).not.toContain("ffmpeg/loop-palindrome");
  }, 60_000);
});
