import ffmpegFixture from "../../../contracts/studio/tool/valid-ffmpeg.json";
import transcriptionFixture from "../../../contracts/studio/tool-command-set/valid-transcription.json";
import reviewCommands from "../../../contracts/studio/tool-commands/l-f.json";
import passageCommands from "../../../contracts/studio/tool-commands/l-ij.json";
import agentCommands from "../../../contracts/studio/tool-commands/l-agents.json";
import assetCommands from "../../../contracts/studio/tool-commands/l-assets.json";
import productionCommands from "../../../contracts/studio/tool-commands/l-prod.json";
import { validateStudioTool, type StudioTool } from "../../core/src/studio/tool.ts";
import type { StudioToolCommand } from "../../core/src/studio/tool-command.ts";
import type { StudioToolRegistry } from "../../pipeline/src/hosted/studio/tools.ts";

/** Test-only commands used by the worker boundary tests. */
export function renderFixtureRegistry(): StudioToolRegistry {
 const checked = validateStudioTool(ffmpegFixture);
 if (!checked.valid) throw new Error("invalid ffmpeg test fixture");
 const tool: StudioTool = checked.value;
 // t2-r1: synthetic probe tool for render-worker boundary tests.
 const probe: StudioTool = { ...tool, id: "ffprobe", name: "ffprobe", executables: ["ffprobe"] };
 const blender: StudioTool = { ...tool, id: "blender", name: "blender", executables: ["blender"] };
 const imagemagick: StudioTool = { ...tool, id: "imagemagick", name: "imagemagick", executables: ["magick"] };
 const potrace: StudioTool = { ...tool, id: "potrace", name: "potrace", executables: ["potrace"] };
 const param = (kind: StudioToolCommand["params"][string]["kind"], min: number | null = null, max: number | null = null) => ({ kind, pattern: null, min, max });
 const commands: StudioToolCommand[] = [
  { tool: "ffmpeg", id: "version", argv: ["ffmpeg", "-version"], params: {}, does: "Read the executable version.", timeoutMs: 5000 },
  { tool: "ffprobe", id: "streams", argv: ["ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", { param: "input" }], params: { input: param("input") }, does: "Inspect test media streams.", timeoutMs: 20000 },
  { tool: "ffprobe", id: "shared-picture-dimensions", argv: ["ffprobe", "-v", "error", "-protocol_whitelist", "file,pipe", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=s=x:p=0", { param: "input" }], params: { input: param("input") }, does: "Read picture dimensions.", timeoutMs: 20000 },
  { tool: "imagemagick", id: "shared-mark-raster", argv: ["magick", { param: "input" }, { param: "output" }], params: { input: { ...param("input"), pattern: "^[A-Za-z0-9][A-Za-z0-9._-]*\\.svg$" }, output: { ...param("output"), pattern: "^[A-Za-z0-9][A-Za-z0-9._-]*\\.png$" } }, does: "Rasterize a test mark.", timeoutMs: 20000 },
  { tool: "ffprobe", id: "version", argv: ["ffprobe", "-version"], params: {}, does: "Read the probe version.", timeoutMs: 5000 },
  { tool: "blender", id: "version", argv: ["blender", "--background", "--factory-startup", "--disable-autoexec", "-noaudio", "--version"], params: {}, does: "Read the renderer version.", timeoutMs: 5000 },
  { tool: "imagemagick", id: "version", argv: ["magick", "-version"], params: {}, does: "Read the rasterizer version.", timeoutMs: 5000 },
  { tool: "potrace", id: "version", argv: ["potrace", "--version"], params: {}, does: "Read the tracer version.", timeoutMs: 5000 },
  { tool: "ffmpeg", id: "image-to-video", argv: ["ffmpeg", "-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe", "-loop", "1", "-framerate", { param: "fps" }, "-i", { param: "input" }, "-vf", { param: "filter" }, "-frames:v", { param: "frames" }, "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-y", { param: "output" }], params: { input: param("input"), output: param("output"), fps: param("number", 1, 120), frames: param("number", 1, 1000000), filter: { ...param("filter"), pattern: "^[A-Za-z0-9_=:,()/+.* -]+$" } }, does: "Encode a test image.", timeoutMs: 20000 },
  // t2-w1: the passage path probes a clip and extracts its final frame.
  reviewCommands.commands.find((command) => command.id === "review-count") as StudioToolCommand,
  passageCommands.commands[0] as StudioToolCommand,
  transcriptionFixture.commands[0] as StudioToolCommand,
  ...agentCommands.commands.filter((command) => ["audio-duration", "contact-sheet", "trim", "speed", "crop", "reframe", "colour", "normalize-model"].includes(command.id)) as StudioToolCommand[],
  ...assetCommands.commands.filter((command) => ["shared-mark-scale", "shared-picture-frame", "shared-product-duration", "shared-product-reference", "shared-product-samples"].includes(command.id)) as StudioToolCommand[],
  ...productionCommands.commands.filter((command) => ["reel-picture-segment", "reel-audio-segment", "still-hold", "source-conform"].includes(command.id)) as StudioToolCommand[],
 ];
 const tools = [tool, probe, blender, imagemagick, potrace];
 return { tools, commands, byId: Object.fromEntries(tools.map((item) => [item.id, item])), commandsById: Object.fromEntries(commands.map((command) => [`${command.tool}/${command.id}`, command])) };
}
