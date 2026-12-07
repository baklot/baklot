import ffmpegFixture from "../../../contracts/studio/tool/valid-ffmpeg.json";
import transcriptionFixture from "../../../contracts/studio/tool-command-set/valid-transcription.json";
import { validateStudioTool, type StudioTool } from "../../core/src/studio/tool.ts";
import type { StudioToolCommand } from "../../core/src/studio/tool-command.ts";
import type { StudioToolRegistry } from "../../pipeline/src/hosted/studio/tools.ts";

/** Test-only commands. The public starter's production registry remains empty. */
export function renderFixtureRegistry(): StudioToolRegistry {
 const checked = validateStudioTool(ffmpegFixture);
 if (!checked.valid) throw new Error("invalid ffmpeg test fixture");
 const tool: StudioTool = checked.value;
 // t2-r1: synthetic probe tool for render-worker boundary tests.
 const probe: StudioTool = { ...tool, id: "ffprobe", name: "ffprobe", executables: ["ffprobe"] };
 const param = (kind: StudioToolCommand["params"][string]["kind"], min: number | null = null, max: number | null = null) => ({ kind, pattern: null, min, max });
 const commands: StudioToolCommand[] = [
  { tool: "ffmpeg", id: "version", argv: ["ffmpeg", "-version"], params: {}, does: "Read the executable version.", timeoutMs: 5000 },
  { tool: "ffprobe", id: "streams", argv: ["ffprobe", "-v", "error", "-show_streams", "-of", "json", { param: "input" }], params: { input: param("input") }, does: "Inspect test media streams.", timeoutMs: 20000 },
  { tool: "ffmpeg", id: "image-to-video", argv: ["ffmpeg", "-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe", "-loop", "1", "-framerate", { param: "fps" }, "-i", { param: "input" }, "-vf", { param: "filter" }, "-frames:v", { param: "frames" }, "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-y", { param: "output" }], params: { input: param("input"), output: param("output"), fps: param("number", 1, 120), frames: param("number", 1, 1000000), filter: { ...param("filter"), pattern: "^[A-Za-z0-9_=:,()/+.* -]+$" } }, does: "Encode a test image.", timeoutMs: 20000 },
  transcriptionFixture.commands[0] as StudioToolCommand,
 ];
 return { tools: [tool, probe], commands, byId: { [tool.id]: tool, [probe.id]: probe }, commandsById: Object.fromEntries(commands.map((command) => [`${command.tool}/${command.id}`, command])) };
}
