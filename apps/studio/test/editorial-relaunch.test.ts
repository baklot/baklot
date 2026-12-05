import { describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeStudioArtifact } from "../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { readStudioProductionView } from "../../../packages/pipeline/src/hosted/studio/controller.ts";
import { rederiveStudioEditDecision } from "../../../packages/pipeline/src/hosted/studio/edit-decision.ts";
import { readEditorialRender, RESTART_AFTER_MS } from "../../../packages/pipeline/src/hosted/studio/editorial/renders.ts";
import { graphStateOf } from "../../../packages/pipeline/src/hosted/studio/evaluation.ts";
import { studioArtifactInputDigest } from "../../../packages/pipeline/src/hosted/studio/graph.ts";
import { EDITORIAL_LINE_IDS, EDITORIAL_SHOT_IDS, makeEditorialFixture } from "../proof/fixtures/editorial.ts";
import { seedEditorialProduction } from "../proof/fixtures/editorial-seed.ts";
import type { LaneStack } from "../proof/lanes.ts";
import { startStudioLocalStack, type StudioLocalStack } from "../server/local-stack.ts";
import { signIn } from "./agent-support.ts";
import { testBundleDirectory } from "./bundle.ts";
import { loopbackRequest } from "./support.ts";

/**
 * The local leg of the editorial relaunch, on the path the deployed studio takes. The stack's editorial launcher refuses the first start, as a deployed launch that Cloud Run
 * refused. A render requested through the stage's render route answers `started: false` and stays queued. The stack's clock moves past RESTART_AFTER_MS, and the mounted sweep
 * (`local.sweep()`, the route the scheduler calls) starts it again through `runStudioEditorialJob`, the entry the deployed job runs. Without the sweep nothing starts it.
 */

const ACCOUNT = "editorial-relaunch-local";
const TIMEOUT_MS = 600_000;

/** A JSON answer as a plain object, or a failed test. */
function objectOf(body: string): Readonly<Record<string, unknown>> {
  const value: unknown = JSON.parse(body);
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("the answer is not an object");
  return Object.fromEntries(Object.entries(value));
}

describe("a render the local launcher refused is started again by the mounted sweep", () => {
  test("the stage route answers started: false, the record stays queued, and the sweep after RESTART_AFTER_MS finishes it; without the sweep it stays queued", async () => {
    const dir = await mkdtemp(join(tmpdir(), "editorial-relaunch-local-"));
    const time = { now: Date.now() };
    const logged: string[] = [];
    const log = spyOn(console, "log").mockImplementation((...args: unknown[]) => { logged.push(args.join(" ")); });
    let stack: StudioLocalStack | undefined;
    try {
      stack = await startStudioLocalStack({ bundleDir: await testBundleDirectory(), clock: { now: () => time.now }, testOnlyEditorialLaunchRefusals: 1 });
      const { db } = stack.deps;
      const fixture = await makeEditorialFixture(dir);
      const seeded = await seedEditorialProduction({ local: stack, accountId: ACCOUNT } as unknown as LaneStack, fixture);
      const owner = { kind: "person" as const, accountId: seeded.accountId };
      const timeline = { schemaVersion: 1, fps: 30,
        items: EDITORIAL_SHOT_IDS.map((shotId) => ({ kind: "take", shotId, take: seeded.takes[shotId], inFrame: 0, outFrame: 45 })),
        transitions: EDITORIAL_SHOT_IDS.slice(1).map((to, index) => {
          const from = EDITORIAL_SHOT_IDS[index];
          if (from === undefined) throw new Error("a transition has no preceding shot");
          return { from, to, method: "cut", frames: 0, audioRelation: "none" };
        }) };
      const binding = async (id: string) => {
        const view = await readStudioProductionView(db, seeded, seeded.release);
        const input = studioArtifactInputDigest(graphStateOf(view.state), id);
        if (!input.ok) throw new Error(input.reasons.join("; "));
        return input.digest;
      };
      await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...seeded, artifactId: "timeline", type: "timeline", baseRevision: null, content: timeline, author: owner, origin: "human_edit", summary: "First cut", inputDigest: await binding("timeline") });
      const sound = { schemaVersion: 2, duckRampFrames: 6, intentionalSilences: [], placements: {
        ...Object.fromEntries(EDITORIAL_LINE_IDS.map((line, index) => [line, { kind: "voice", artifact: seeded.voices[line], anchor: { shotId: EDITORIAL_SHOT_IDS[index], offsetFrames: 0 },
          sourceInFrame: 0, durationInFrames: 45, volume: 1, duckTo: 0.25, fadeInFrames: 0, fadeOutFrames: 0 }])),
        score: { kind: "score", artifact: seeded.score, anchor: { shotId: "SH001", offsetFrames: 0 }, sourceInFrame: 0, durationInFrames: 135, volume: 0.5, fadeInFrames: 0, fadeOutFrames: 0 },
        bed: { kind: "bed", artifact: seeded.bed, anchor: { shotId: "SH001", offsetFrames: 0 }, sourceInFrame: 0, durationInFrames: 90, volume: 0.5, fadeInFrames: 0, fadeOutFrames: 0, loop: false },
      } };
      await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...seeded, artifactId: "sound-edit", type: "sound-edit", baseRevision: null, content: sound, author: owner, origin: "human_edit", summary: "First sound edit", inputDigest: await binding("sound-edit") });
      await rederiveStudioEditDecision(db, seeded);

      const session = await signIn(stack.deps, seeded.accountId);
      const stage = `/api/studio/productions/${seeded.productionId}/stages/cut`;
      const view = await loopbackRequest(stack.port, { method: "GET", path: stage, headers: { cookie: session.cookie } });
      expect(view.status).toBe(200);
      const viewDigest = objectOf(view.body)["viewDigest"];
      if (typeof viewDigest !== "string") throw new Error("the stage view has no digest");
      const body = Buffer.from(JSON.stringify({ viewDigest }));
      const posted = await loopbackRequest(stack.port, { method: "POST", path: `${stage}/render`, headers: {
        cookie: session.cookie, "x-csrf-token": session.csrf, origin: stack.deps.config.publicOrigin, "content-type": "application/json", "content-length": String(body.length),
      }, body });
      expect(posted.status).toBe(200);
      const answer = objectOf(posted.body);
      // The launcher refused the one start the request made: the render is queued and nothing runs it.
      expect(answer["started"]).toBe(false);
      const renderIds = answer["renderIds"];
      if (!Array.isArray(renderIds) || renderIds.length === 0 || typeof renderIds[0] !== "string") throw new Error("the render route named no render");
      const renderId: string = renderIds[0];
      const stateOf = async (): Promise<string | undefined> => (await readEditorialRender(db, seeded, renderId))?.state;
      expect(await stateOf()).toBe("queued");

      // A sweep before the interval has passed starts nothing. It delivers what the seed left owed, which asks for the render again, and a young queued record is not started by that.
      await stack.sweep();
      expect(await stateOf()).toBe("queued");
      expect(logged.filter((line) => line.startsWith("studio editorial relaunch:"))).toEqual([]);

      // Negative control: the clock passes RESTART_AFTER_MS and nothing sweeps. A refused launch is not started again by time passing.
      time.now += RESTART_AFTER_MS + 1_000;
      expect(await stateOf()).toBe("queued");

      // The sweep finds the production in discovery (the request opened it), asks the editorial port, and the render runs through the job entry.
      // Closing the stack waits for every job it started, so the record is read once the render has ended.
      const sweep = await stack.sweep();
      expect(sweep.productions).toBeGreaterThanOrEqual(1);
      expect(logged).toContain(`studio editorial relaunch: ${seeded.productionId} 1 started, 0 refused`);
      const closing = stack;
      stack = undefined;
      await closing.close();
      const record = await readEditorialRender(db, seeded, renderId);
      expect(record?.state).toBe("finished");
      expect(record?.outcome?.status).toBe("ok");
    } finally {
      log.mockRestore();
      await stack?.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, TIMEOUT_MS);
});
