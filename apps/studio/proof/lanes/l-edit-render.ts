import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { jobDirectory, signatureTake } from "../../../../packages/assembly/test/program-fixtures.ts";
import { withArtifactScope } from "../../../../packages/core/src/gcs-store.ts";
import type { StudioEditorialRender } from "../../../../packages/core/src/studio/editorial-render.ts";
import type { StudioProgramPlan } from "../../../../packages/core/src/studio/program-render.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { studioDigest } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import { readEditorialRender, requestEditorialRender } from "../../../../packages/pipeline/src/hosted/studio/editorial/renders.ts";
import { runWorkContinuation } from "../fixtures/work-continuation.ts";
import type { LaneStack } from "../lanes.ts";

export const name = "l-edit-render";

const FPS = 30, WIDTH = 320, HEIGHT = 180;
const RENDER_TIMEOUT_MS = 120_000;
const SCOPE_MS = 10 * 60 * 1000;
/** Three takes, generated with the renderer's own fixture shapes. The cut keeps 114 frames after one dissolve. */
const TAKES = [
  { artifactId: "l-edit-render-take-a", seconds: 1, base: 16, step: 3, period: 64, outFrame: 30 },
  { artifactId: "l-edit-render-take-b", seconds: 2, base: 100, step: 2, period: 60, outFrame: 60 },
  { artifactId: "l-edit-render-take-c", seconds: 1, base: 30, step: 5, period: 40, outFrame: 30 },
] as const;

interface Staged {
  readonly artifactId: string;
  readonly revision: number;
  readonly digest: string;
  readonly bytes: number;
}

function requireThat(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
async function get<T>(page: LaneStack["session"]["page"], path: string): Promise<T> {
  return page.evaluate(async (target) => {
    const response = await fetch(target, { credentials: "same-origin", headers: { accept: "application/json" } });
    if (!response.ok) throw new Error(`${target}: HTTP ${response.status}`);
    return response.json();
  }, path) as Promise<T>;
}
function pause(ms: number): Promise<void> {
  const ticked = Promise.withResolvers<void>();
  setTimeout(ticked.resolve, ms);
  return ticked.promise;
}

/** The cut plan over the staged takes. The first join is a cut; the second is a six-frame dissolve. */
function cutPlan(staged: readonly Staged[]): StudioProgramPlan {
  return {
    schemaVersion: 1, kind: "cut", profile: "cut-v1", fps: FPS, width: WIDTH, height: HEIGHT, frames: 114,
    picture: {
      items: staged.map((take, index) => ({ id: String.fromCharCode(97 + index), input: take.digest, inFrame: 0, outFrame: TAKES[index]!.outFrame, grade: null })),
      joins: [{ after: 0, method: "cut", frames: 0 }, { after: 1, method: "dissolve", frames: 6 }],
      titles: [],
    },
    sound: null, textFree: false,
    measure: { frames: true, loudness: false, stems: false, levels: false, joins: false, spans: [], pauses: [], probe: [] },
    archive: null,
    inputs: staged.map((take) => ({ digest: take.digest, mediaType: "video/mp4", bytes: take.bytes })),
  } as StudioProgramPlan;
}

/** Waits for the in-process job to leave its queued and running states. */
async function awaitSettled(read: () => Promise<StudioEditorialRender | null>): Promise<StudioEditorialRender> {
  const deadline = Date.now() + RENDER_TIMEOUT_MS;
  for (;;) {
    const record = await read();
    requireThat(record !== null, "the render record is missing");
    if (record.state === "finished" || record.state === "failed") return record;
    if (Date.now() >= deadline) throw new Error(`the render is still ${record.state} after ${RENDER_TIMEOUT_MS} ms`);
    await pause(200);
  }
}

export async function run(stack: LaneStack): Promise<readonly string[]> {
  const { local, session, accountId, productionId } = stack;
  const address = { accountId, productionId };
  const media = local.deps.media;
  const editorial = local.deps.editorial;
  requireThat(media !== undefined && editorial !== undefined, "the local stack has no editorial renders");
  const dir = jobDirectory();
  try {
    // Three takes go into the production's media store, each recorded as a take artifact.
    const owner = { ...address, unitId: "cut", operation: "l-edit-render" };
    const staged: Staged[] = [];
    for (const take of TAKES) {
      const file = join(dir, `${take.artifactId}.mp4`);
      signatureTake(file, take.seconds, take.base, take.step, take.period);
      const stored = await withArtifactScope({ untilMs: Date.now() + SCOPE_MS }, () => media!.store.put(owner, readFileSync(file), "video/mp4"));
      const current = await readStudioArtifact(local.deps.db, { ...address, artifactId: take.artifactId });
      const written = await writeStudioArtifact(local.deps.db, {
        ...address, artifactId: take.artifactId, type: "take", baseRevision: current?.pointer.revision ?? null, content: null,
        digest: stored.digest, author: { kind: "person", accountId }, origin: "human_edit", summary: take.artifactId, lineage: { from: "human_input" },
      }, { clock: () => local.deps.clock.now() });
      staged.push({ artifactId: take.artifactId, revision: written.revision, digest: stored.digest, bytes: stored.bytes });
    }

    // The render is requested through the engine with the cut plan. The local job runs it in this process.
    const refs = staged.map(({ artifactId, revision, digest }) => ({ artifactId, revision, digest }));
    const requested = await requestEditorialRender(
      { db: local.deps.db, clock: () => local.deps.clock.now(), media: { store: media!.store }, editorial: editorial! },
      address,
      {
        kind: "cut", subject: { stageId: "cut", version: 1, candidateId: null }, plan: cutPlan(staged), inputs: refs,
        writes: { artifactId: "cut-proxy", inputs: refs, inputDigest: studioDigest(refs) }, timeline: null,
      },
    );
    await awaitSettled(() => readEditorialRender(local.deps.db, address, requested.renderId));

    // The record is read back through the stage API, in the browser session.
    const path = `/api/studio/productions/${encodeURIComponent(productionId)}/renders/${requested.renderId}`;
    const read = await get<StudioEditorialRender>(session.page, path);
    requireThat(read.state === "finished", `the stage API reports ${read.state}`);
    const facts = read.outcome?.facts;
    requireThat(facts !== null && facts !== undefined && facts.width !== null && facts.height !== null && facts.videoCodec !== null, "the read-back has no picture facts");

    const external = session.nonLoopbackRequests().length + local.vendor.refused();
    requireThat(external === 0, `the lane made ${external} non-loopback requests`);

    // The deployed work job and editorial job entries, on their own stack, with no page open: hosted agent work records a First cut.
    const continued = await runWorkContinuation();
    requireThat(continued.workState === "done" && continued.render?.state === "finished" && continued.render.outcome?.status === "ok", "the recorded cut's render did not finish from the work job");
    requireThat(continued.launches === 1, `the work job launched the render ${continued.launches} times`);
    requireThat(continued.terminalWrites >= 1 && continued.missingFeed.length === 0, `the editorial job's terminal render write did not reach the live feed (${continued.terminalWrites} terminal writes, ${continued.missingFeed.length} feed entries missing)`);
    requireThat(continued.mailed.length === 1, `review-open mail reached ${continued.mailed.length} reviewers`);
    requireThat(continued.renderRouteRequests.length === 0, `the run reached the render route ${continued.renderRouteRequests.length} times`);
    requireThat(continued.reelMade && continued.staleReelRevision !== null && continued.reelRevision !== null && continued.reelRevision > continued.staleReelRevision, "the work job's finishing act did not make the out-of-date Takes reel again");
    requireThat(continued.googleReads === 0 && continued.renderClientCalls === 0 && continued.remoteConnects.length === 0, `the work job reached outside the process: ${continued.googleReads} Google credential reads, ${continued.renderClientCalls} render worker calls, ${continued.remoteConnects.length} remote sockets`);
    const withoutPort = await runWorkContinuation({ editorialGroup: false });
    requireThat(withoutPort.workState === "done" && /^cand_/.test(withoutPort.candidateId), "the work job without the editorial group did not record its candidate");
    requireThat(withoutPort.render === null && withoutPort.launches === 0, "a work job without the editorial group still started a render");

    return [
      `cut render: ${facts.frames} frames at ${facts.fps} a second, ${facts.width} by ${facts.height}, ${facts.videoCodec}`,
      "read through the stage API: finished",
      `network: ${external} non-loopback requests`,
      `work job: a hosted First cut was recorded and its render ${continued.render.state} (${continued.render.outcome?.facts?.frames ?? "?"} frames) with no stage page open, launched ${continued.launches} time from the work job`,
      `live feed: the render's terminal write was written ${continued.terminalWrites} time and every write of the editorial job has its entry`,
      `reel: the out-of-date Takes reel went from revision ${continued.staleReelRevision} to ${continued.reelRevision} through the job's own render tool; ${continued.googleReads} Google credential reads, ${continued.renderClientCalls} render worker calls, ${continued.remoteConnects.length} sockets to other hosts`,
      `render route: ${continued.renderRouteRequests.length} requests reached it of ${continued.served.length} the run sent`,
      `review mail: ${continued.mailed.length} review-open mail sent to the reviewer through the work job's mail binding`,
      "negative control: without STUDIO_EDITORIAL_JOB in the work job's environment the candidate was recorded and no render started",
    ];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
