import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { programCommandSet } from "../../src/hosted/studio/program-commands.ts";
import { loadStudioToolRegistry, validateStudioCommandSafety } from "../../src/hosted/studio/tools.ts";

const DECLARATION = fileURLToPath(new URL("../../../../contracts/studio/tool-commands/l-edit.json", import.meta.url));

describe("l-edit declared commands", () => {
  test("the committed declaration is exactly the reviewed grammar's document", () => {
    const expected = `${JSON.stringify(programCommandSet(), null, 2)}\n`;
    expect(readFileSync(DECLARATION, "utf8")).toBe(expected);
  });

  test("the registry loads every l-edit command through the safety grammar", () => {
    const ids = loadStudioToolRegistry().commands.filter((command) => command.id.startsWith("l-edit-")).map((command) => `${command.tool}/${command.id}`);
    // The registry keeps each file's declaration order, and L-EDIT 4.8 lists the commands in this order.
    expect(ids).toEqual([
      "ffprobe/l-edit-probe", "ffmpeg/l-edit-picture-piece", "ffmpeg/l-edit-picture-dissolve", "ffmpeg/l-edit-picture-join",
      "ffmpeg/l-edit-picture-titles", "ffmpeg/l-edit-sound-mix", "ffmpeg/l-edit-mux", "ffmpeg/l-edit-audio-copy", "ffmpeg/l-edit-ebur128",
      "ffmpeg/l-edit-signalstats", "ffmpeg/l-edit-scdet", "ffmpeg/l-edit-astats", "ffmpeg/l-edit-silencedetect", "ffmpeg/l-edit-filters",
    ]);
  });

  test("a declared l-edit command whose argv differs from its reviewed grammar is refused", () => {
    const declared = loadStudioToolRegistry().commandsById["ffmpeg/l-edit-mux"]!;
    const altered = { ...declared, argv: [...declared.argv, "-y"] };
    expect(() => validateStudioCommandSafety(altered)).toThrow("l-edit-mux: argv differs from its reviewed grammar");
  });
});
