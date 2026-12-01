import { describe, expect, test } from "bun:test";
import type { Json } from "../../src/hosted/production-state.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import type { StudioPerson } from "../../src/hosted/studio/contract.ts";
import { loadStudioBindingState } from "../../src/hosted/studio/controller.ts";
import { studioClassCeiling } from "../../src/hosted/studio/spend.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import type { StudioStageContext } from "../../src/hosted/studio/stages/generic.ts";
import { STUDIO_STAGE_MODULES } from "../../src/hosted/studio/stages/index.ts";
import type { StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { ACCOUNT, ADDRESS, person } from "./fixtures/produce-flow.ts";
import type { World } from "./fixtures/l-prod-world.ts";
import { acceptAudioInputs, audioWorld, finishMediaAction, noteAudioStage, pressSendBack } from "./fixtures/l-prod-audio-world.ts";
import { audioCatalog, setCaps, startedByDriver, step } from "./fixtures/l-prod-audio-spend.ts";

type Stage = "voice" | "score" | "sound";
const STAGES: readonly Stage[] = ["voice", "score", "sound"];
const CLASS = { voice: "final-voice", score: "score", sound: "sound-effect" } as const;
/** A cap that holds any one operation of the sourced rates. The printed ceiling is this for each operation the call starts. */
const CAP = 5_000_000;
const ANCHOR: Record<Stage, Record<string, Json> | null> = { voice: { kind: "time", ms: 0, sourceCueId: "l1" }, score: null, sound: null };

async function contextOf(world: World, stageId: Stage, viewer: StudioPerson = person(ACCOUNT)): Promise<StudioStageContext> {
  return {
    rt: world.rt, address: ADDRESS, person: viewer, reads: { release: world.release, agentGrants: [] }, definition: loadStudioStageRegistry().byId[stageId],
    timeZone: "UTC",
    artifacts: [], primary: null, binding: await loadStudioBindingState(world.db, ADDRESS, world.release), placement: null, effective: null, madeBy: null,
  };
}

/** F3 with the audio stages' inputs accepted and every line, cue and bed made once, the keys and the audio caps set. Nothing is noted yet. */
async function madeWorld(): Promise<World> {
  const world = await audioWorld({ sound: true });
  const rt: StudioRuntime = { ...world.rt, catalog: audioCatalog().entries };
  const armed: World = { ...world, rt };
  await setCaps(armed, { "final-voice": CAP, score: CAP, "sound-effect": CAP });
  await acceptAudioInputs(armed);
  for (let turn = 0; turn < 8; turn += 1) {
    const stepped = await step(armed);
    if (stepped.enqueued[0] === undefined) break;
    await finishMediaAction(armed, stepped.enqueued[0]);
  }
  return armed;
}

describe("P5: the price printed before a Send back covers what admission reserves when it is pressed", () => {
  for (const stage of STAGES) {
    test(`${stage}: one enumerated item for each reservation the driver then makes, and the ceiling covers their sum`, async () => {
      const world = await madeWorld();
      expect(await STUDIO_STAGE_MODULES[stage].starts!(await contextOf(world, stage), "send_back", null)).toEqual([]);
      await noteAudioStage(world, stage, ANCHOR[stage], "Again, please.");
      const items = await STUDIO_STAGE_MODULES[stage].starts!(await contextOf(world, stage), "send_back", null);
      expect(items.length).toBeGreaterThan(0);
      expect(items.every((item) => item.operationClass === CLASS[stage] && item.stageId === stage)).toBe(true);
      const ceiling = await studioClassCeiling(world.rt, ADDRESS, items);
      if (ceiling.kind !== "priced") throw new Error(`the ceiling is ${JSON.stringify(ceiling)}`);
      await pressSendBack(world, stage);
      const started = await startedByDriver(world);
      expect(started.map((entry) => entry.operationClass)).toEqual(items.map((item) => item.operationClass));
      expect(started.filter((entry) => entry.held !== null)).toEqual([]);
      const total = started.reduce((sum, entry) => sum + entry.maximumMicros!, 0);
      expect(total).toBeGreaterThan(0);
      expect(total).toBeLessThanOrEqual(ceiling.maximumMicros);
      expect(ceiling.maximumMicros).toBe(CAP * items.length);
      for (const entry of started) expect(entry.maximumMicros).toBeLessThanOrEqual(CAP);
    });
  }

  test("a note pinned to nothing starts every unit of the stage, and the driver reserves for each", async () => {
    const world = await madeWorld();
    await noteAudioStage(world, "sound", null, "Softer.");
    const items = await STUDIO_STAGE_MODULES.sound.starts!(await contextOf(world, "sound"), "send_back", null);
    await pressSendBack(world, "sound");
    expect((await startedByDriver(world)).map((entry) => entry.operationClass)).toEqual(items.map((item) => item.operationClass));
  });

  test("Accept and a Send back with no note start nothing: the enumerator is empty and the driver reserves nothing", async () => {
    const world = await madeWorld();
    for (const stage of STAGES) {
      expect(await STUDIO_STAGE_MODULES[stage].starts!(await contextOf(world, stage), "accept", null)).toEqual([]);
      expect(await STUDIO_STAGE_MODULES[stage].starts!(await contextOf(world, stage), "send_back", null)).toEqual([]);
    }
    expect(await startedByDriver(world)).toEqual([]);
  });

  test("without a cap the ceiling is held, not free, and admission holds the same work", async () => {
    const world = await madeWorld();
    await noteAudioStage(world, "voice", ANCHOR.voice, "Again, please.");
    await setCaps(world, { "final-voice": 0 });
    await world.db.transaction(async (tx) => {
      const settings = await tx.get<{ readonly revision: number; readonly classes: Record<string, unknown> }>(operationClassSettingsPath(ACCOUNT));
      const { "final-voice": _dropped, ...classes } = settings!.classes;
      tx.set(operationClassSettingsPath(ACCOUNT), { schemaVersion: 1, revision: settings!.revision + 1, classes } as unknown as Json);
    });
    const items = await STUDIO_STAGE_MODULES.voice.starts!(await contextOf(world, "voice"), "send_back", null);
    expect(await studioClassCeiling(world.rt, ADDRESS, items)).toMatchObject({ kind: "held", reason: "spend_refused" });
    await pressSendBack(world, "voice");
    const started = await startedByDriver(world);
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ operationClass: "final-voice", maximumMicros: null });
    expect(started[0]!.held).not.toBeNull();
  });
});
