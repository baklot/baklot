import type { MeasureOperation } from "@baklot/pipeline/src/hosted/studio/instruments/media/port.ts";

/** Measure whether a video file has decodable frames. */
export const probe: MeasureOperation = async (context) => {
 if (context.checks.some((check) => check !== "probe")) return { unavailable: "unsupported probe check" };
 if (context.files.length !== 1) return { unavailable: "probe requires one source" };
 const file = context.file("source");
 const run = await context.tool("ffprobe", "assembly-frame-count", { input: file.name });
 if (run.exitCode !== 0) return { unavailable: "ffprobe could not read the source" };
 const frames = Number(run.stdout.toString("utf8").trim());
 if (!Number.isSafeInteger(frames) || frames < 1) return { unavailable: "ffprobe did not report a frame count" };
 return context.checks.map((check) => ({
  check, result: "pass" as const, reasons: [], measured: {
   command: [run.line], input: [...context.files.map((item) => item.label), ...context.documents],
   sha256: file.digest, values: { frames }, ran: context.ranAt,
   tool: run.tool.id, toolVersion: run.tool.version, read: null,
  },
 }));
};
