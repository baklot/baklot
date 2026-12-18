import { describe, expect, test } from "bun:test";
import type { StudioPerson } from "../../src/hosted/studio/contract.ts";
import { loadStudioBindingState } from "../../src/hosted/studio/controller.ts";
import { studioUnsupportedVoiceSettings } from "../../src/hosted/studio/production-audio.ts";
import { studioAudioCallItems, studioHeardBackWords, studioMinutesSeconds } from "../../src/hosted/studio/production-audio-stage.ts";
import { advanceStudioProduction } from "../../src/hosted/studio/production-work.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import type { StudioBlock } from "../../src/hosted/studio/stage-view.ts";
import type { StudioStageContext } from "../../src/hosted/studio/stages/generic.ts";
import { STUDIO_STAGE_MODULES } from "../../src/hosted/studio/stages/index.ts";
import { ACCOUNT, ADDRESS, person } from "./fixtures/produce-flow.ts";
import { DEPS, WORK, type World } from "./fixtures/l-prod-world.ts";
import { acceptAudioInputs, audioWorld, bytesOf, finishMediaAction, holdMediaAction, noteAudioStage, writeMedia } from "./fixtures/l-prod-audio-world.ts";

type Stage = "voice" | "score" | "sound";

async function contextOf(world: World, stageId: Stage, viewer: StudioPerson = person(ACCOUNT)): Promise<StudioStageContext> {
  return {
    rt: world.rt, address: ADDRESS, person: viewer, reads: { release: world.release, agentGrants: [] }, definition: loadStudioStageRegistry().byId[stageId],
    timeZone: "UTC",
    artifacts: [], primary: null, binding: await loadStudioBindingState(world.db, ADDRESS, world.release), placement: null, effective: null, madeBy: null,
  };
}

async function tableOf(world: World, stage: Stage): Promise<{ readonly head: readonly string[]; readonly rows: readonly (readonly string[])[] }> {
  const made = await STUDIO_STAGE_MODULES[stage].made(await contextOf(world, stage));
  if (made.kind !== "table") throw new Error(`the stage made ${made.kind}`);
  const block = made.blocks.find((item: StudioBlock) => item.type === "table");
  if (block === undefined || block.type !== "table") throw new Error("no table block");
  return block;
}

describe("P5: the pages of Narration, Music and Sound effects", () => {
  test("a line says what it is, how it stands, and how it was made once it is", async () => {
    const world = await audioWorld();
    await acceptAudioInputs(world);
    // The seeded take is out of date after the cast changed: the table says so and does not call it recorded.
    expect((await tableOf(world, "voice")).rows).toEqual([["Line 1", "The room is bright.", "Not checked yet", "Out of date"]]);
    const queued = (await advanceStudioProduction(world.rt, ADDRESS, WORK, DEPS)).enqueued[0]!;
    expect((await tableOf(world, "voice")).rows[0]![3]).toBe("Being made");
    await finishMediaAction(world, queued);
    const done = await tableOf(world, "voice");
    expect(done.head).toEqual(["Line", "What is said", "Heard back", "State"]);
    expect(done.rows[0]![3]).toMatch(/^Recorded with .+ on .+$/);
  });

  test("a take kept from the animatic says so, and a held job shows its reason", async () => {
    const world = await audioWorld();
    await writeMedia(world, "scratch-narration/l1", "scratch-narration", bytesOf("the animatic's line"));
    expect(await studioAudioCallItems(await contextOf(world, "voice"), "dialogue-voice", "accept")).toEqual([]);
    await acceptAudioInputs(world);
    await advanceStudioProduction(world.rt, ADDRESS, WORK, DEPS);
    expect((await tableOf(world, "voice")).rows[0]![3]).toBe("Kept from the animatic");
    const held = await audioWorld();
    await acceptAudioInputs(held);
    await holdMediaAction(held, (await advanceStudioProduction(held.rt, ADDRESS, WORK, DEPS)).enqueued[0]!, "spend_refused", "The key's cap is reached.");
    expect((await tableOf(held, "voice")).rows[0]![3]).toBe("Held: The key's cap is reached.");
  });

  test("Music and Sound effects tables have the words of the specification", async () => {
    const world = await audioWorld({ sound: true });
    await acceptAudioInputs(world);
    for (let turn = 0; turn < 4; turn += 1) {
      const stepped = await advanceStudioProduction(world.rt, ADDRESS, WORK, DEPS);
      if (stepped.enqueued[0] !== undefined) await finishMediaAction(world, stepped.enqueued[0]);
    }
    const music = await tableOf(world, "score");
    expect(music.head).toEqual(["Cue", "From", "To", "State"]);
    expect(music.rows[0]!.slice(0, 2)).toEqual(["Cue 1", "0:00"]);
    expect(music.rows[0]![3]).toMatch(/^Made with .+ on .+$/);
    const sound = await tableOf(world, "sound");
    expect(sound.head).toEqual(["Scene", "What it sounds like", "State"]);
    expect(sound.rows[0]!.slice(0, 2)).toEqual(["s1", "Rain on the window"]);
  });

  test("times are minutes and seconds of the program", () => {
    expect(studioMinutesSeconds(0, 24)).toBe("0:00");
    expect(studioMinutesSeconds(24 * 75, 24)).toBe("1:15");
  });

  test("the words heard back come from the check on that line's take, and a check that has not looked says so", () => {
    const unit = { take: { artifactId: "voice-take/l1/2" }, current: true } as unknown as Parameters<typeof studioHeardBackWords>[0];
    const check = (result: "pass" | "fail" | "held") => [{
      gate: "technical", evidenceId: "e", check: {
        instrument: "audio-duration-transcript-continuity", check: "words", result, reasons: result === "fail" ? ["Missed: bright"] : [],
        measured: { command: [], input: ["voice-take/l1/2 revision 1"], sha256: `sha256:${"a".repeat(64)}`, values: {}, ran: "2026-11-12T00:00:00.000Z", tool: "x", toolVersion: "1", read: null },
      },
    }] as unknown as Parameters<typeof studioHeardBackWords>[1];
    expect(studioHeardBackWords(unit, [])).toBe("Not checked yet");
    expect(studioHeardBackWords(unit, check("held"))).toBe("Not checked yet");
    expect(studioHeardBackWords(unit, check("pass"))).toBe("Every word");
    expect(studioHeardBackWords(unit, check("fail"))).toBe("Missed: bright");
  });
});

describe("P5: what a Send back starts is priced from the units it would remake", () => {
  const starts = async (world: World, stage: Stage, call: "accept" | "send_back") => STUDIO_STAGE_MODULES[stage].starts!(await contextOf(world, stage), call, null);

  test("Accept starts nothing; Send back on a note pinned to a line starts that line, one operation whatever its length", async () => {
    const world = await audioWorld();
    await noteAudioStage(world, "voice", { kind: "time", ms: 0, sourceCueId: "l1" }, "Slower.");
    expect(await starts(world, "voice", "accept")).toEqual([]);
    // Spend authority C-A: each priced item names the unit it starts.
    expect(await starts(world, "voice", "send_back")).toEqual([{ stageId: "voice", operationClass: "final-voice", subject: "line/l1", quantity: 1, attempts: 1 }]);
  });

  test("a note pinned to nothing asks for every cue and every bed; no note starts nothing", async () => {
    const world = await audioWorld({ sound: true });
    expect(await starts(world, "score", "send_back")).toEqual([]);
    await noteAudioStage(world, "score", null, "Brighter.");
    await noteAudioStage(world, "sound", null, "Softer.");
    // Spend authority C-A: the priced items name the cue and scene they start.
    expect(await starts(world, "score", "send_back")).toEqual([{ stageId: "score", operationClass: "score", subject: "cue/1", quantity: 1, attempts: 1 }]);
    expect(await starts(world, "sound", "send_back")).toEqual([{ stageId: "sound", operationClass: "sound-effect", subject: "scene/s1", quantity: 1, attempts: 1 }]);
  });
});

describe("P5: a voice setting the route does not take is said before it holds a line", () => {
  const blocksOf = async (world: World) => {
    const made = await STUDIO_STAGE_MODULES.voice.made(await contextOf(world, "voice"));
    if (made.kind !== "table") throw new Error(`the stage made ${made.kind}`);
    return made.blocks;
  };

  test("the page names the setting and the line, and says the line will hold", async () => {
    const world = await audioWorld({ voiceSettings: { stability: 0.5, use_speaker_boost: true } });
    const warning = (await blocksOf(world)).find((block) => block.type === "read" && block.text.includes("not supported by the route"));
    const text = warning !== undefined && warning.type === "read" ? warning.text : "";
    expect(text).toContain("will hold the line");
    expect(text).toContain("Line 1: stability)");
    expect(text).not.toContain("use_speaker_boost");
  });

  test("the page warns when the chosen model refuses a setting the default model takes", async () => {
    const world = await audioWorld({ voiceModel: "eleven_v3", voiceSettings: { clone_strength: 0.4 } });
    const warning = (await blocksOf(world)).find((block) => block.type === "read" && block.text.includes("will hold the line"));
    expect(warning?.type === "read" ? warning.text : "").toContain("Line 1: clone_strength)");
  });

  test("a setting the route takes says nothing", async () => {
    const world = await audioWorld();
    expect((await blocksOf(world)).some((block) => block.type === "read" && block.text.includes("not supported by the route"))).toBe(false);
  });

  test("each route names its own refusals", () => {
    expect(studioUnsupportedVoiceSettings("elevenLabs", { stability: 0.5, use_speaker_boost: true, clone_strength: 0.4 })).toEqual(["stability"]);
    expect(studioUnsupportedVoiceSettings("elevenLabs", { clone_strength: 0.4 }, "eleven_v3")).toEqual(["clone_strength"]);
    expect(studioUnsupportedVoiceSettings("elevenLabs", { clone_strength: 7 })).toEqual(["clone_strength"]);
    expect(studioUnsupportedVoiceSettings("atlasCloud", { stability: 0.5, apply_text_normalization: "on", style: 1 })).toEqual(["style"]);
    expect(studioUnsupportedVoiceSettings("elevenLabs", null)).toEqual([]);
  });
});
