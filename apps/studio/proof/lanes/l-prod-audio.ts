/**
 * Lane l-prod-audio: Narration, Music and Sound effects, from the accepted inputs to a take of every line, cue and scene and the audio
 * checks, run in process on F3 with no vendor reached and nothing paid. Stood in and said so: the vendor's result (the driver's media
 * job is finished by writing the result the engine would write) and the audio checks (each free check passes). What is proven is what
 * the driver asks for, in what order, on whose voice, and what the stages say of it. The price a Send back prints against what admission
 * reserves is proven in production-audio-spend.test.ts, which runs the real media job.
 */
import { outstandingStudioActions } from "../../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { loadStudioBindingState } from "../../../../packages/pipeline/src/hosted/studio/controller.ts";
import { STUDIO_GATE_ACTION_KIND } from "../../../../packages/pipeline/src/hosted/studio/kind.ts";
import { advanceStudioProduction } from "../../../../packages/pipeline/src/hosted/studio/production-work.ts";
import { loadStudioStageRegistry } from "../../../../packages/pipeline/src/hosted/studio/stage-registry.ts";
import type { StudioBlock } from "../../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import type { StudioStageContext } from "../../../../packages/pipeline/src/hosted/studio/stages/generic.ts";
import { STUDIO_STAGE_MODULES } from "../../../../packages/pipeline/src/hosted/studio/stages/index.ts";
import { ACCOUNT, ADDRESS, person } from "../../../../packages/pipeline/test/studio/fixtures/produce-flow.ts";
import { DEPS, WORK, type World } from "../../../../packages/pipeline/test/studio/fixtures/l-prod-world.ts";
import { acceptAudioInputs, audioWorld, finishMediaAction, mediaPayloadOf, noteAudioStage } from "../../../../packages/pipeline/test/studio/fixtures/l-prod-audio-world.ts";
import { DESKTOP_VIEWPORT, measureStudioPage, STUDIO_VIEWPORTS } from "../measure.ts";
import type { LaneStack } from "../lanes.ts";

export const name = "l-prod-audio";

type Stage = "voice" | "score" | "sound";
const STAGES: readonly Stage[] = ["voice", "score", "sound"];

function requireThat(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

async function contextOf(world: World, stageId: Stage): Promise<StudioStageContext> {
  return {
    rt: world.rt, address: ADDRESS, person: person(ACCOUNT), reads: { release: world.release, agentGrants: [] }, definition: loadStudioStageRegistry().byId[stageId],
    timeZone: "UTC",
    artifacts: [], primary: null, binding: await loadStudioBindingState(world.db, ADDRESS, world.release), placement: null, effective: null, madeBy: null,
  };
}

async function tableOf(world: World, stage: Stage): Promise<readonly (readonly string[])[]> {
  const made = await STUDIO_STAGE_MODULES[stage].made(await contextOf(world, stage));
  requireThat(made.kind === "table", `${stage} made ${made.kind}`);
  const block = made.blocks.find((item: StudioBlock) => item.type === "table");
  requireThat(block !== undefined && block.type === "table", `${stage} has no table`);
  return block.rows;
}

/** One call of the driver, then the job it queued finished: the way finished work brings the next call. */
async function makeNext(world: World, audioChecks: { n: number }): Promise<string | null> {
  const counting: NonNullable<typeof DEPS.runGates> = async (rt, address, epoch) => {
    for (const action of await outstandingStudioActions(rt.db, address)) {
      const payload = action.kind === STUDIO_GATE_ACTION_KIND ? action.payload : null;
      if (payload !== null && typeof payload === "object" && !Array.isArray(payload) && payload["unitId"] === "audio") audioChecks.n += 1;
    }
    await DEPS.runGates!(rt, address, epoch);
  };
  const stepped = await advanceStudioProduction(world.rt, ADDRESS, WORK, { ...DEPS, runGates: counting });
  const actionId = stepped.enqueued[0];
  if (actionId === undefined) return stepped.opened.length === 0 ? null : "";
  const payload = await mediaPayloadOf(world, actionId);
  await finishMediaAction(world, actionId);
  return `${payload.operationClass}:${payload.unit.kind}/${payload.unit.id}:${payload.result.artifactId}`;
}

export async function run(stack: LaneStack): Promise<readonly string[]> {
  const lines: string[] = [];
  const world = await audioWorld({ sound: true });
  const idle = await advanceStudioProduction(world.rt, ADDRESS, WORK, DEPS);
  requireThat(idle.enqueued.length === 0, "the driver made audio before its inputs were accepted");
  await acceptAudioInputs(world);

  // A: every line, then every cue, then every scene, one at a time, each on its own class; the audio checks once, when the takes are settled.
  const audioChecks = { n: 0 };
  const made: string[] = [];
  for (let turn = 0; turn < 12; turn += 1) {
    const next = await makeNext(world, audioChecks);
    if (next === null) break;
    if (next !== "") made.push(next);
  }
  requireThat(JSON.stringify(made.map((item) => item.split(":").slice(0, 2).join(":"))) === JSON.stringify(["final-voice:narration/l1", "score:score/cue-1", "sound-effect:sound/s1"]),
    `the driver made ${made.join(", ")}`);
  requireThat(audioChecks.n === 1, `the audio checks ran ${audioChecks.n} times`);
  lines.push(`made in order: ${made.join("; ")}; the audio checks ran once, after the last take (stood in: each free check passes)`);

  // B: each stage's table says what each unit is, how it was made and where it stands.
  for (const stage of STAGES) {
    const rows = await tableOf(world, stage);
    requireThat(rows.length > 0 && rows.every((row) => row.every((cell) => cell !== "")), `${stage} drew ${JSON.stringify(rows)}`);
    lines.push(`${stage} table: ${rows.map((row) => row.join(" | ")).join(" / ")}`);
  }

  // C: a note on each stage asks the units it names, priced as the driver then makes them.
  for (const stage of STAGES) {
    await noteAudioStage(world, stage, stage === "voice" ? { kind: "time", ms: 0, sourceCueId: "l1" } : null, "Again, please.");
    const items = await STUDIO_STAGE_MODULES[stage].starts!(await contextOf(world, stage), "send_back", null);
    requireThat(items.length > 0, `${stage} priced no start for its note`);
    lines.push(`${stage} Send back starts ${items.length} ${items.length === 1 ? "operation" : "operations"} of ${items[0]!.operationClass}`);
  }

  // D: the three pages in the signed-in browser, on the stack's starter production, at every viewport the studio measures.
  const { page } = stack.session;
  const origin = stack.local.origin;
  for (const stageId of STAGES) {
    await page.goto(`${origin}/studio/${encodeURIComponent(stack.productionId)}/${stageId}`, { waitUntil: "load" });
    await page.waitForSelector(`main[data-screen="${stageId}"][data-ready="true"]`);
    const title = await page.evaluate(() => document.querySelector(".stage-head h1")?.textContent?.trim() ?? "");
    for (const viewport of STUDIO_VIEWPORTS) {
      await page.setViewportSize(viewport);
      const measured = await measureStudioPage(page, { keyboard: true });
      requireThat(measured.failures.length === 0, `${stageId} at ${viewport.width}x${viewport.height}: ${measured.failures.join("; ")}`);
    }
    requireThat(title !== "", `${stageId} drew no title`);
    lines.push(`${title} page measured at ${STUDIO_VIEWPORTS.length} viewports with the keyboard`);
  }
  await page.setViewportSize(DESKTOP_VIEWPORT);

  const external = stack.session.nonLoopbackRequests().length + stack.local.vendor.refused();
  requireThat(external === 0, `the lane made ${external} non-loopback requests`);
  lines.push(`network: ${external} non-loopback requests`);
  return lines;
}
