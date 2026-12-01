import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { StudioTechnique } from "../../../core/src/studio/technique.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { loadStudioToolRegistry, readStudioToolRegistry, studioRepeatedInput, studioRepeatedInputName, studioToolArgvTemplate, validateStudioCommandSafety } from "../../src/hosted/studio/tools.ts";
import { buildStudioTechniqueRegistry, loadStudioTechniqueRegistry, selectTechnique, studioGuaranteeStatus, type StudioTechniqueAvailability, type StudioTechniqueJob, type StudioTechniqueResult } from "../../src/hosted/studio/techniques.ts";
import { readStudioTechniqueRun, runTechnique, studioTechniqueRunCurrent } from "../../src/hosted/studio/technique-runner.ts";
import { ADDRESS, countingWrites, runtimeOver } from "./fixtures/change-harness.ts";

const root = fileURLToPath(new URL("../../../../contracts/studio/", import.meta.url));
const read = (path: string): unknown => JSON.parse(readFileSync(join(root, path), "utf8")) as unknown;
const tools = loadStudioToolRegistry();
const guarantees = read("guarantees.json");
const roles = new Set(["brand", "editor", "art-director"]);
const availability: StudioTechniqueAvailability = { toolAvailable: () => true, modelPrice: async () => ({ kind: "priced", totalMicros: 0 }) };
function technique(id: string, kind: "tools_only" | "with_model", extra = false): StudioTechnique {
  return {
    schemaVersion: 1, id, name: id, sentence: id, kind,
    steps: kind === "tools_only"
      ? [{ does: "Read the streams", tool: "ffprobe", command: "streams", operationClass: null, person: false }]
      : [{ does: "Make a change", tool: null, command: null, operationClass: "still-edit", person: false }],
    guarantees: [
      { id: "operation-exact", checkedBy: { kind: "instrument", id: "technique-operation-exact" } },
      ...(extra ? [{ id: "edit-stays-in-place" as const, checkedBy: { kind: "instrument" as const, id: "technique-edit-stays-in-place" } }] : []),
    ],
    inputs: [], stages: ["cut"], neverFor: [], owner: "l-agents", implementation: { module: `techniques/${id}.ts`, export: "run", asks: ["turntable"] },
  };
}
const toolTechnique = technique("z-tools", "tools_only");
const modelTechnique = technique("a-model", "with_model", true);
const registry = () => buildStudioTechniqueRegistry([modelTechnique, toolTechnique], guarantees, tools, roles);
const digest = `sha256:${"a".repeat(64)}`;
const job: StudioTechniqueJob = { stage: "cut", commercial: true, ask: { kind: "turntable", product: { artifactId: "product/test", revision: 1, digest }, assembly: "none" }, requirements: [{ guarantee: "operation-exact", from: { kind: "stage" } }] };

describe("tool and technique registries", () => {
  test("loads the shipped records once and keeps unbuilt instruments pending", () => {
    expect(loadStudioToolRegistry()).toBe(tools);
    expect(loadStudioTechniqueRegistry()).toBe(loadStudioTechniqueRegistry());
    for (const id of ["mechanical-fix", "edit-by-note", "turntable", "stage-real-product", "composite-real-product", "place-the-mark", "assemble-listening-rough", "sketch-each-shot"]) {
      expect(Object.hasOwn(loadStudioTechniqueRegistry().byId, id)).toBe(true);
    }
    const sketch = loadStudioTechniqueRegistry().byId["sketch-each-shot"]!;
    expect(sketch.guarantees).toEqual([
      { id: "sketch-per-shot", checkedBy: { kind: "instrument", id: "board-index" } },
      { id: "sketch-keeps-the-look", checkedBy: { kind: "agent", role: "art-director" } },
    ]);
    expect(sketch.stages).toEqual(["proof-of-concept", "storyboard"]);
    const unregistered = { isRegistered: () => false, isArmed: () => true };
    const unarmed = { isRegistered: () => true, isArmed: () => false };
    const armed = { isRegistered: () => true, isArmed: () => true };
    const vocabulary = registry().guarantees;
    expect(studioGuaranteeStatus("starts-on-still", { kind: "instrument", id: "technique-starts-on-still" }, unregistered, vocabulary)).toBe("pending");
    expect(studioGuaranteeStatus("starts-on-still", { kind: "instrument", id: "technique-starts-on-still" }, unarmed, vocabulary)).toBe("pending");
    expect(studioGuaranteeStatus("starts-on-still", { kind: "instrument", id: "technique-starts-on-still" }, armed, vocabulary)).toBe("guaranteed");
    expect(studioGuaranteeStatus("still-approved-first", { kind: "admission" }, unregistered, vocabulary)).toBe("guaranteed");
    expect(studioGuaranteeStatus("starts-on-still", { kind: "admission" }, armed, vocabulary)).toBe("pending");
    expect(studioGuaranteeStatus("starts-on-still", { kind: "instrument", id: "another-check" }, armed, vocabulary)).toBe("pending");
  });
  test("refuses missing sources, unknown tools, another executable and duplicate commands at load", () => {
    const dir = mkdtempSync(join(tmpdir(), "studio-registry-"));
    try {
      mkdirSync(join(dir, "tools")); mkdirSync(join(dir, "tool-commands"));
      const tool = structuredClone(tools.byId.ffprobe!);
      const command = structuredClone(tools.commandsById["ffprobe/streams"]!);
      const set = { schemaVersion: 1, lane: "lane-one", commands: [command] };
      const toolPath = join(dir, "tools/ffprobe.json"), commandPath = join(dir, "tool-commands/lane-one.json");
      const save = () => { writeFileSync(toolPath, JSON.stringify(tool)); writeFileSync(commandPath, JSON.stringify(set)); };
      save(); expect(readStudioToolRegistry(dir).commands).toHaveLength(1);
      tool.commercialUse.source = "missing.md"; save(); expect(() => readStudioToolRegistry(dir)).toThrow("commercial-use source");
      tool.commercialUse.source = tools.byId.ffprobe!.commercialUse.source;
      if (!tool.licence) throw new Error("expected licence");
      tool.licence.source.record = "missing.md"; save(); expect(() => readStudioToolRegistry(dir)).toThrow("licence or version source");
      tool.licence.source.record = tools.byId.ffprobe!.licence!.source.record;
      command.tool = "unknown"; save(); expect(() => readStudioToolRegistry(dir)).toThrow("unknown tool");
      command.tool = "ffprobe"; command.argv[0] = "ffmpeg"; save(); expect(() => readStudioToolRegistry(dir)).toThrow("executable is not declared");
      command.argv[0] = "ffprobe"; save();
      writeFileSync(join(dir, "tool-commands/lane-two.json"), JSON.stringify({ ...set, lane: "lane-two" }));
      expect(() => readStudioToolRegistry(dir)).toThrow("duplicate command");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  test("admits only the fixed SVG-to-PNG mark rasterizer grammar", () => {
    const dir = mkdtempSync(join(tmpdir(), "studio-mark-registry-"));
    try {
      mkdirSync(join(dir, "tools")); mkdirSync(join(dir, "tool-commands"));
      writeFileSync(join(dir, "tools/imagemagick.json"), JSON.stringify(tools.byId.imagemagick));
      const original = tools.commandsById["imagemagick/shared-mark-raster"]!;
      const save = (command: typeof original) => writeFileSync(join(dir, "tool-commands/lane-one.json"), JSON.stringify({ schemaVersion: 1, lane: "lane-one", commands: [command] }));
      // The shipped registry holds 95 commands, the sum of the tool-commands files: the editorial, assembly, production and sound review
      // commands main held (81), the four mark placement commands in tool-commands/l-agents.json
      // (imagemagick/mark-raster-transparent, imagemagick/distort-perspective, imagemagick/composite-mark and opencv/trace-overlap),
      // the passage still command (ffmpeg/passage-still), and the nine delivery master commands in tool-commands/l-deliv.json.
      expect(tools.commands).toHaveLength(95);
      for (const id of ["imagemagick/mark-raster-transparent", "imagemagick/distort-perspective", "imagemagick/composite-mark", "opencv/trace-overlap"]) expect(tools.commandsById[id]).toBeDefined();
      save(original);
      expect(readStudioToolRegistry(dir).commands).toHaveLength(1);
      const noPattern = structuredClone(original);
      noPattern.params.input!.pattern = null;
      const wrongOutput = structuredClone(original);
      wrongOutput.params.output!.pattern = "^[A-Za-z0-9][A-Za-z0-9._-]*\\.svg$";
      const script = structuredClone(original);
      script.argv.splice(1, 0, "-script");
      const swapped = structuredClone(original);
      swapped.argv = ["magick", { param: "output" }, { param: "input" }];
      for (const command of [noPattern, wrongOutput, script, swapped]) {
        save(command);
        expect(() => readStudioToolRegistry(dir)).toThrow("fixed SVG and PNG grammar");
      }
      const other = structuredClone(original);
      other.id = "other-raster";
      save(other);
      expect(() => readStudioToolRegistry(dir)).toThrow("no safe argument grammar");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  test("loads the seven production profiles with fixed repeated-input names and bounds", () => {
    const repeated = {
      "reel-picture-segment": { min: 1, max: 15, name: "take-%d.mp4" },
      "reel-picture-join": { min: 2, max: 16, name: "segment-%d.mp4" },
      "reel-audio-segment": { min: 1, max: 15, name: "clip-%d.audio" },
      "reel-audio-join": { min: 2, max: 16, name: "segment-%d.m4a" },
    } as const;
    for (const id of [...Object.keys(repeated), "loop-palindrome", "loop-seam", "audio-envelope"]) {
      const command = tools.commandsById[`ffmpeg/${id}`]!;
      expect(command).toBeDefined();
      expect(command.timeoutMs).toBe(600000);
      expect(command.params.graph).toEqual({ kind: "filter", pattern: "^[A-Za-z0-9_:=,.;()/\\[\\]-]+$", min: null, max: null });
      expect(studioRepeatedInput(command)).toEqual(repeated[id as keyof typeof repeated] ?? null);
      const altered = structuredClone(command);
      altered.argv.splice(1, 0, "-protocol_whitelist", "file,pipe");
      expect(() => validateStudioCommandSafety(altered)).toThrow("fixed input grammar");
      if (Object.hasOwn(repeated, id)) {
        const wrongName = structuredClone(command);
        wrongName.params.input!.pattern = "^anything$";
        expect(() => validateStudioCommandSafety(wrongName)).toThrow("fixed name grammar");
      }
    }
    expect(studioRepeatedInputName("take-%d.mp4", 0)).toBe("take-0.mp4");
    expect(studioRepeatedInputName("take-%d.mp4", 15)).toBe("take-15.mp4");
    for (const [name, index] of [["take-%d.mp4", -1], ["take-%d.mp4", 16], ["take-%d.mp4", 1.5], ["take.mp4", 0], ["%d-%d.mp4", 0]] as const) {
      expect(() => studioRepeatedInputName(name, index)).toThrow();
    }
  });
  test("loads the still hold and licensed footage cut with fixed decoders, one input and one output name", () => {
    const hold = tools.commandsById["ffmpeg/still-hold"]!;
    const conform = tools.commandsById["ffmpeg/source-conform"]!;
    for (const command of [hold, conform]) {
      expect(command).toBeDefined();
      expect(command.timeoutMs).toBe(600000);
      expect(command.params.graph).toEqual({ kind: "filter", pattern: "^[A-Za-z0-9_:=,.;()/\\[\\]-]+$", min: null, max: null });
      expect(studioRepeatedInput(command)).toBeNull();
      const altered = structuredClone(command);
      altered.argv.splice(1, 0, "-report");
      expect(() => validateStudioCommandSafety(altered)).toThrow("fixed input grammar");
      const noWhitelist = structuredClone(command);
      noWhitelist.argv.splice(noWhitelist.argv.indexOf("-protocol_whitelist"), 2);
      expect(() => validateStudioCommandSafety(noWhitelist)).toThrow("fixed input grammar");
    }
    expect(hold.params.output).toEqual({ kind: "output", pattern: "^hold\\.mp4$", min: null, max: null });
    expect(conform.params.output).toEqual({ kind: "output", pattern: "^conformed\\.mp4$", min: null, max: null });
    const tail = ["-filter_complex", { param: "graph" }, "-map", "[out]", "-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-y", { param: "output" }];
    expect(studioToolArgvTemplate(hold, ["image/png"])).toEqual([
      "ffmpeg", "-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "file,pipe", "-loop", "1",
      "-format_whitelist", "image2", "-codec_whitelist", "png", "-f", "image2", "-pattern_type", "none", "-c:v", "png",
      "-i", { param: "input" }, ...tail,
    ]);
    expect(studioToolArgvTemplate(hold, ["image/jpeg"])).toContain("mjpeg");
    expect(studioToolArgvTemplate(hold, ["image/webp"])).toContain("webp");
    expect(() => studioToolArgvTemplate(hold, ["video/mp4"])).toThrow("unsupported media type");
    expect(() => studioToolArgvTemplate(hold, ["image/png", "image/png"])).toThrow("invalid media input count");
    expect(studioToolArgvTemplate(conform, ["video/mp4"])).toEqual([
      "ffmpeg", "-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "file,pipe",
      "-format_whitelist", "mov", "-f", "mov", "-enable_drefs", "0", "-use_absolute_path", "0",
      "-i", { param: "input" }, ...tail,
    ]);
    expect(() => studioToolArgvTemplate(conform, ["image/png"])).toThrow("unsupported media type");
    expect(() => studioToolArgvTemplate(conform, ["audio/mp4"])).toThrow("unsupported media type");
  });
  test("expands one safe demuxer profile per repeated input and preserves single-file profiles", () => {
    const audio = tools.commandsById["ffmpeg/reel-audio-segment"]!;
    expect(studioToolArgvTemplate(audio, ["audio/wav", "audio/mpeg", "audio/flac", "audio/mp4"])).toEqual([
      "ffmpeg", "-nostdin", "-v", "error", "-xerror",
      "-protocol_whitelist", "file,pipe", "-format_whitelist", "wav", "-f", "wav", "-i", { param: "input", file: 0 },
      "-protocol_whitelist", "file,pipe", "-format_whitelist", "mp3", "-f", "mp3", "-i", { param: "input", file: 1 },
      "-protocol_whitelist", "file,pipe", "-format_whitelist", "flac", "-f", "flac", "-i", { param: "input", file: 2 },
      "-protocol_whitelist", "file,pipe", "-format_whitelist", "mov", "-f", "mov", "-enable_drefs", "0", "-use_absolute_path", "0", "-i", { param: "input", file: 3 },
      "-filter_complex", { param: "graph" }, "-map", "[out]", "-vn", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", "-y", { param: "output" },
    ]);
    for (const mediaTypes of [[], Array(16).fill("audio/wav"), ["audio/ogg"], ["audio/wav", undefined]]) {
      expect(() => studioToolArgvTemplate(audio, mediaTypes)).toThrow();
    }
    const join = tools.commandsById["ffmpeg/reel-audio-join"]!;
    expect(() => studioToolArgvTemplate(join, ["audio/mp4"])).toThrow("invalid media input count");
    expect(() => studioToolArgvTemplate(join, ["audio/mp4", "audio/wav"])).toThrow("unsupported media type");
    const maxJoin = studioToolArgvTemplate(join, Array(16).fill("audio/mp4"));
    expect(maxJoin.filter(part => part === "-i")).toHaveLength(16);
    expect(maxJoin).toContainEqual({ param: "input", file: 15 });
    expect(() => studioToolArgvTemplate(join, Array(17).fill("audio/mp4"))).toThrow("invalid media input count");
    const seam = tools.commandsById["ffmpeg/loop-seam"]!;
    expect(studioToolArgvTemplate(seam, ["video/mp4"])).toEqual([
      "ffmpeg", "-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "file,pipe",
      "-format_whitelist", "mov", "-f", "mov", "-enable_drefs", "0", "-use_absolute_path", "0",
      "-i", { param: "input" }, "-filter_complex", { param: "graph" }, "-map", "[out]", "-f", "null", "-",
    ]);
    expect(() => studioToolArgvTemplate(seam, ["video/mp4", "video/mp4"])).toThrow("invalid media input count");
    expect(() => studioToolArgvTemplate(seam, ["audio/mp4"])).toThrow("unsupported media type");
    const envelope = tools.commandsById["ffmpeg/audio-envelope"]!;
    for (const mediaType of ["audio/wav", "audio/x-wav", "audio/mpeg", "audio/flac", "audio/x-flac", "audio/mp4", "video/mp4"]) {
      expect(studioToolArgvTemplate(envelope, [mediaType])).toContain("-format_whitelist");
    }
    expect(() => studioToolArgvTemplate(envelope, ["audio/ogg"])).toThrow("unsupported media type");
    const unprofiled = tools.commandsById["imagemagick/shared-mark-raster"]!;
    expect(studioToolArgvTemplate(unprofiled, [])).toEqual(unprofiled.argv);
  });
  test("keeps every render media reader closed to its reviewed argv", () => {
    const dir = mkdtempSync(join(tmpdir(), "studio-media-registry-"));
    try {
      mkdirSync(join(dir, "tools")); mkdirSync(join(dir, "tool-commands"));
      for (const id of ["ffmpeg", "ffprobe"]) writeFileSync(join(dir, `tools/${id}.json`), JSON.stringify(tools.byId[id]));
      const save = (command: typeof tools.commands[number]) => writeFileSync(join(dir, "tool-commands/lane-one.json"), JSON.stringify({ schemaVersion: 1, lane: "lane-one", commands: [command] }));
      const keys = ["ffprobe/shared-picture-dimensions", "ffprobe/shared-product-duration", "ffmpeg/shared-mark-scale", "ffmpeg/shared-picture-frame", "ffmpeg/shared-product-reference", "ffmpeg/shared-product-samples", "ffprobe/streams", "ffprobe/audio-duration", "ffmpeg/transcribe-audio", "ffmpeg/contact-sheet", "ffmpeg/image-to-video", "ffmpeg/encode-turntable", "ffmpeg/trim", "ffmpeg/speed", "ffmpeg/crop", "ffmpeg/reframe", "ffmpeg/colour"];
      for (const key of keys) {
        const original = structuredClone(tools.commandsById[key]!);
        save(original); expect(readStudioToolRegistry(dir).commands).toHaveLength(1);
        const extra = structuredClone(original);
        extra.argv.splice(1, 0, "-report");
        save(extra); expect(() => readStudioToolRegistry(dir)).toThrow(/fixed (?:input|frame and output) grammar/);
        const noWhitelist = structuredClone(original);
        const index = noWhitelist.argv.indexOf("-protocol_whitelist");
        if (index >= 0) {
          noWhitelist.argv.splice(index, 2);
          save(noWhitelist); expect(() => readStudioToolRegistry(dir)).toThrow(/fixed (?:input|frame and output) grammar/);
        }
        if (original.tool === "ffmpeg") {
          const stdin = structuredClone(original);
          stdin.argv.splice(stdin.argv.indexOf("-nostdin"), 1);
          save(stdin); expect(() => readStudioToolRegistry(dir)).toThrow(/fixed (?:input|frame and output) grammar/);
        }
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  test("rejects unbounded parameter declarations during registry load", () => {
    const dir = mkdtempSync(join(tmpdir(), "studio-command-bounds-"));
    try {
      mkdirSync(join(dir, "tools")); mkdirSync(join(dir, "tool-commands"));
      writeFileSync(join(dir, "tools/ffmpeg.json"), JSON.stringify(tools.byId.ffmpeg));
      const number = structuredClone(tools.commandsById["ffmpeg/image-to-video"]!);
      const text = structuredClone(tools.commandsById["ffmpeg/transcribe-audio"]!);
      const filter = structuredClone(number);
      const time = structuredClone(number);
      number.params.fps!.min = null; number.params.fps!.max = null;
      text.params.format!.pattern = null;
      filter.params.filter!.pattern = null;
      time.params.seek = { kind: "time", pattern: null, min: null, max: null };
      time.argv.splice(1, 0, "-ss", { param: "seek" });
      const save = (command: typeof number) => writeFileSync(join(dir, "tool-commands/lane-one.json"), JSON.stringify({ schemaVersion: 1, lane: "lane-one", commands: [command] }));
      save(structuredClone(tools.commandsById["ffmpeg/image-to-video"]!));
      expect(readStudioToolRegistry(dir).commands).toHaveLength(1);
      for (const command of [number, text, filter, time]) {
        save(command);
        expect(() => readStudioToolRegistry(dir)).toThrow(/needs a pattern|needs finite minimum and maximum/);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  test("rejects interpreter code and text-typed filters while loading", () => {
    const dir = mkdtempSync(join(tmpdir(), "studio-command-grammar-"));
    try {
      mkdirSync(join(dir, "tools")); mkdirSync(join(dir, "tool-commands"));
      writeFileSync(join(dir, "tools/ffmpeg.json"), JSON.stringify(tools.byId.ffmpeg));
      writeFileSync(join(dir, "tools/opencv.json"), JSON.stringify(tools.byId.opencv));
      const parameter = { kind: "text", pattern: ".+", min: null, max: null };
      const commands = [
        { tool: "opencv", id: "run-code", argv: ["python3", "-c", { param: "code" }], params: { code: parameter }, does: "Run code", timeoutMs: 1000 },
        { tool: "ffmpeg", id: "text-filter", argv: ["ffmpeg", "-vf", { param: "filter" }], params: { filter: parameter }, does: "Filter", timeoutMs: 1000 },
      ];
      for (const command of commands) {
        writeFileSync(join(dir, "tool-commands/lane-one.json"), JSON.stringify({ schemaVersion: 1, lane: "lane-one", commands: [command] }));
        expect(() => readStudioToolRegistry(dir)).toThrow("no safe argument grammar");
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  test("refuses unknown technique references but not unregistered instruments", () => {
    expect(registry().techniques).toHaveLength(2);
    expect(() => buildStudioTechniqueRegistry([{ ...toolTechnique, steps: [{ ...toolTechnique.steps[0]!, tool: "missing" }] }], guarantees, tools, roles)).toThrow("unknown tool");
    expect(() => buildStudioTechniqueRegistry([{ ...toolTechnique, steps: [{ ...toolTechnique.steps[0]!, command: "missing" }] }], guarantees, tools, roles)).toThrow("unknown command");
    expect(() => buildStudioTechniqueRegistry([{ ...toolTechnique, guarantees: [{ id: "operation-exact", checkedBy: { kind: "measurement", tool: "ffprobe", command: "missing" } }] }], guarantees, tools, roles)).toThrow("unknown measurement");
    expect(() => buildStudioTechniqueRegistry([{ ...toolTechnique, guarantees: [{ id: "operation-exact", checkedBy: { kind: "agent", role: "missing" } }] }], guarantees, tools, roles)).toThrow("unknown role");
    expect(() => buildStudioTechniqueRegistry([{ ...toolTechnique, stages: ["missing"] }], guarantees, tools, roles)).toThrow("technique:");
    expect(() => buildStudioTechniqueRegistry([{ ...modelTechnique, steps: [{ ...modelTechnique.steps[0]!, operationClass: "missing" }] }], guarantees, tools, roles)).toThrow("technique:");
    expect(() => buildStudioTechniqueRegistry([{ ...toolTechnique, guarantees: [{ id: "missing", checkedBy: { kind: "admission" } }] }], guarantees, tools, roles)).toThrow("technique:");
  });
  test("rejects checker substitution and reserves admission for still approval", () => {
    for (const checkedBy of [{ kind: "admission" }, { kind: "instrument", id: "another-check" }] as const) {
      const changed = { ...toolTechnique, guarantees: [{ id: "starts-on-still", checkedBy }] };
      expect(() => buildStudioTechniqueRegistry([changed], guarantees, tools, roles)).toThrow("checker disagrees with the vocabulary");
    }
    const wrongAdmission = { ...toolTechnique, guarantees: [{ id: "operation-exact", checkedBy: { kind: "admission" } }] };
    expect(() => buildStudioTechniqueRegistry([wrongAdmission], guarantees, tools, roles)).toThrow("checker disagrees with the vocabulary");
    const correct = { ...toolTechnique, guarantees: [{ id: "starts-on-still", checkedBy: { kind: "instrument", id: "technique-starts-on-still" } }] };
    expect(buildStudioTechniqueRegistry([correct], guarantees, tools, roles).techniques).toHaveLength(1);
  });
  test("selects tools before a cheaper model and reruns when an agent adds a guarantee", async () => {
    const first = await selectTechnique(job, registry(), availability);
    expect(first.kind === "selected" && first.technique.id).toBe("z-tools");
    const added = await selectTechnique({ ...job, requirements: [...job.requirements!, { guarantee: "edit-stays-in-place", from: { kind: "agent", role: "brand", reason: "Keep the rest still." } }] }, registry(), availability);
    expect(added.kind === "selected" && added.technique.id).toBe("a-model");
    const held = await selectTechnique({ ...job, showsClientMark: true }, registry(), availability);
    expect(held.kind).toBe("held");
    if (held.kind === "held") {
      expect(held.reason).toBe("no_technique");
      expect(held.missing).toBe("The client's mark is the client's own, exactly.");
      expect(held.line).toContain(held.missing);
    }
  });
  test("uses the supplied model price and respects commercial eligibility", async () => {
    const secondModel = { ...technique("b-model", "with_model"), steps: [{ does: "Review", tool: null, command: null, operationClass: "model-review" as const, person: false }] };
    const models = buildStudioTechniqueRegistry([modelTechnique, secondModel], guarantees, tools, roles);
    const priced: StudioTechniqueAvailability = { toolAvailable: () => true, modelPrice: async (operation) => ({ kind: "priced", totalMicros: operation === "still-edit" ? 50 : 10 }) };
    const chosen = await selectTechnique(job, models, priced);
    expect(chosen.kind === "selected" && chosen.technique.id).toBe("b-model");
    const restricted = {
      ...tools,
      byId: { ...tools.byId, ffprobe: { ...tools.byId.ffprobe!, commercialUse: { value: "conditional" as const, condition: "Licence required.", met: false, source: tools.byId.ffprobe!.commercialUse.source } } },
    };
    const one = buildStudioTechniqueRegistry([toolTechnique], guarantees, restricted, roles);
    expect((await selectTechnique(job, one, availability)).kind).toBe("held");
    const nonCommercial = await selectTechnique({ ...job, commercial: false }, one, availability);
    expect(nonCommercial.kind === "selected" && nonCommercial.technique.id).toBe("z-tools");
    const unavailable = await selectTechnique(job, registry(), { ...availability, toolAvailable: () => false });
    expect(unavailable.kind === "selected" && unavailable.technique.id).toBe("a-model");
  });
  test("records the chosen run and does not promote an unarmed measurement", async () => {
    const db = new MemoryStateDatabase();
    const result = await runTechnique(runtimeOver(db, null), ADDRESS, {
      ...job, registry: registry(), availability, controls: { isRegistered: () => false, isArmed: () => false },
      implementations: {
        "z-tools": {
          module: "techniques/z-tools.ts", export: "run", digest, run: async () => ({
            tools: [{ id: "ffprobe", version: tools.byId.ffprobe!.version, argv: ["ffprobe", "-version"] }], models: [],
            measurements: [{ guarantee: "operation-exact", status: "passed" }], outputs: [{ artifactId: "take/shot1", revision: 1, digest: `sha256:${"a".repeat(64)}` }],
          })
        }
      }, expectedEpoch: null
    });
    expect(result.kind).toBe("recorded");
    if (result.kind === "recorded") {
      expect(result.run.techniqueId).toBe("z-tools");
      expect(result.run.measurements[0]!.status).toBe("pending");
      expect(await readStudioTechniqueRun(db, ADDRESS, result.run.runId)).toEqual(result.run);
      const implementation = { module: "techniques/z-tools.ts", export: "run", digest, run: async () => ({ tools: [], models: [], measurements: [], outputs: [] }) };
      expect(studioTechniqueRunCurrent(result.run, registry(), { "z-tools": implementation })).toBe(true);
      expect(studioTechniqueRunCurrent({ ...result.run, implementationDigest: `sha256:${"b".repeat(64)}` }, registry(), { "z-tools": implementation })).toBe(false);
      const { implementationDigest: _legacyDigest, ...legacy } = result.run;
      expect(studioTechniqueRunCurrent(legacy, registry(), { "z-tools": implementation })).toBe(false);
      expect(await readStudioTechniqueRun(db, { ...ADDRESS, productionId: "other" }, result.run.runId)).toBeNull();
    }
  });
  test("requires command-backed measurement evidence before persisting", async () => {
    const measured = { ...toolTechnique, guarantees: [{ id: "operation-exact", checkedBy: { kind: "measurement", tool: "ffprobe", command: "streams" } }] };
    const measuredRegistry = buildStudioTechniqueRegistry([measured], guarantees, tools, roles);
    const argv = ["ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", "-protocol_whitelist", "file,pipe", "-format_whitelist", "wav", "-f", "wav", "/workspace/audio.wav"];
    const valid: StudioTechniqueResult = {
      tools: [{ id: "ffprobe", version: tools.byId.ffprobe!.version, argv }], models: [],
      measurements: [{ guarantee: "operation-exact", tool: "ffprobe", command: "streams", argv, values: { duration: 1 }, status: "passed" }],
      outputs: [],
    };
    const invalid: StudioTechniqueResult[] = [
      { ...valid, tools: [], measurements: [{ guarantee: "operation-exact", status: "passed" }] },
      { ...valid, measurements: [{ ...valid.measurements[0]!, command: "audio-duration" }] },
      { ...valid, measurements: [{ ...valid.measurements[0]!, values: {} }] },
      { ...valid, tools: [] },
      { ...valid, tools: [{ ...valid.tools[0]!, version: "wrong" }] },
      { ...valid, tools: [{ ...valid.tools[0]!, argv: ["ffprobe", "-version"] }] },
      { ...valid, tools: [{ ...valid.tools[0]!, argv: ["ffprobe", "-version"] }], measurements: [{ ...valid.measurements[0]!, argv: ["ffprobe", "-version"] }] },
    ];
    const observed = countingWrites(new MemoryStateDatabase());
    const execute = (result: StudioTechniqueResult) => runTechnique(runtimeOver(observed.db, null), ADDRESS, {
      ...job, registry: measuredRegistry, availability, controls: { isRegistered: () => true, isArmed: () => true },
      implementations: { "z-tools": { module: "techniques/z-tools.ts", export: "run", digest, run: async () => result } }, expectedEpoch: null
    });
    for (const candidate of invalid) {
      await expect(execute(candidate)).rejects.toThrow(/measurement (evidence|execution) missing or mismatched/);
      expect(observed.writes()).toBe(0);
    }
    const recorded = await execute(valid);
    expect(recorded.kind).toBe("recorded");
    if (recorded.kind === "recorded") expect(recorded.run.measurements[0]!.status).toBe("passed");
    const failed = await execute({ ...valid, measurements: [{ ...valid.measurements[0]!, status: "failed", values: {} }] });
    expect(failed.kind === "recorded" && failed.failed).toBe(true);
    if (failed.kind === "recorded") expect(failed.run.measurements[0]!.status).toBe("failed");
  });
  test("matches only allowed expanded media profiles and pinned mark evidence", async () => {
    const observed = countingWrites(new MemoryStateDatabase());
    const execute = (tool: string, command: string, argv: string[], recordArgv = argv, version = tools.byId[tool]!.version) => {
      const measured = { ...toolTechnique, guarantees: [{ id: "operation-exact", checkedBy: { kind: "measurement", tool, command } }] };
      const measuredRegistry = buildStudioTechniqueRegistry([measured], guarantees, tools, roles);
      return runTechnique(runtimeOver(observed.db, null), ADDRESS, {
        ...job, registry: measuredRegistry, availability, controls: { isRegistered: () => true, isArmed: () => true },
        implementations: {
          "z-tools": {
            module: "techniques/z-tools.ts", export: "run", digest, run: async () => ({
              tools: [{ id: tool, version, argv: recordArgv }], models: [],
              measurements: [{ guarantee: "operation-exact", tool, command, argv, values: { frame: 12 }, status: "passed" }], outputs: [],
            })
          }
        }, expectedEpoch: null
      });
    };
    const video = ["ffmpeg", "-nostdin", "-y", "-protocol_whitelist", "file,pipe", "-format_whitelist", "mov", "-f", "mov", "-enable_drefs", "0", "-use_absolute_path", "0", "-i", "/workspace/take.mp4", "-vf", "select=eq(n\\,12)", "-vframes", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1"];
    const wrongProfile = ["ffmpeg", "-nostdin", "-y", "-protocol_whitelist", "file,pipe", "-format_whitelist", "png_pipe", "-codec_whitelist", "png", "-f", "png_pipe", "-i", "/workspace/take.mp4", "-vf", "select=eq(n\\,12)", "-vframes", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1"];
    const extra = [...video]; extra.splice(1, 0, "-report");
    const unpinned = [...video]; unpinned.splice(unpinned.indexOf("-enable_drefs"), 2);
    for (const argv of [wrongProfile, extra, unpinned]) {
      await expect(execute("ffmpeg", "shared-picture-frame", argv)).rejects.toThrow("measurement execution missing or mismatched");
      expect(observed.writes()).toBe(0);
    }
    await expect(execute("ffmpeg", "shared-picture-frame", video, [...video, "-report"])).rejects.toThrow("measurement execution missing or mismatched");
    await expect(execute("ffmpeg", "shared-picture-frame", video, video, "wrong")).rejects.toThrow("measurement execution missing or mismatched");
    expect(observed.writes()).toBe(0);
    expect((await execute("ffmpeg", "shared-picture-frame", video)).kind).toBe("recorded");
    const mark = ["magick", "rsvg:/workspace/mark.svg", "/workspace/mark.png"];
    for (const coder of ["/workspace/mark.svg", "svg:/workspace/mark.svg", "rsvg:mark.svg"]) {
      await expect(execute("imagemagick", "shared-mark-raster", [mark[0]!, coder, mark[2]!])).rejects.toThrow("measurement execution missing or mismatched");
    }
    expect((await execute("imagemagick", "shared-mark-raster", mark)).kind).toBe("recorded");
  });
  test("keeps admission-backed results as status-only records", async () => {
    const admitted = { ...toolTechnique, guarantees: [{ id: "still-approved-first", checkedBy: { kind: "admission" } }] };
    const admittedRegistry = buildStudioTechniqueRegistry([admitted], guarantees, tools, roles);
    const db = new MemoryStateDatabase();
    const result = await runTechnique(runtimeOver(db, null), ADDRESS, {
      stage: "cut", commercial: true, ask: job.ask, requirements: [{ guarantee: "still-approved-first", from: { kind: "stage" } }],
      registry: admittedRegistry, availability, controls: { isRegistered: () => false, isArmed: () => false },
      implementations: {
        "z-tools": {
          module: "techniques/z-tools.ts", export: "run", digest, run: async () => ({
            tools: [], models: [], measurements: [{ guarantee: "still-approved-first", status: "passed" }], outputs: [],
          })
        }
      }, expectedEpoch: null
    });
    expect(result.kind).toBe("recorded");
    if (result.kind === "recorded") expect(result.run.measurements[0]!.status).toBe("passed");
  });
});
