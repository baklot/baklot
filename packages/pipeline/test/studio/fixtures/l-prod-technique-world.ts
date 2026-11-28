/** The take, the tool port and the seam output the production techniques' tests run on (moved from l-prod-techniques.test.ts). */
import type { ArtifactDigest } from "../../../../core/src/domain.ts";
import { validateStudioRenderJob } from "../../../../core/src/studio/render-job.ts";
import type { StudioRenderJob, StudioRenderOutcome, StudioToolPort } from "../../../src/hosted/studio/agent-ports.ts";
import type { StudioMediaRuntime } from "../../../src/hosted/studio/media-ports.ts";
import { loadStudioToolRegistry, studioToolArgvTemplate } from "../../../src/hosted/studio/tools.ts";
import { lockIntent, passAllShots, runtimeOf, seedWorld, takeRefs } from "./produce-flow.ts";

const tools = loadStudioToolRegistry();

export async function acceptedTake() {
  const { db, release } = await seedWorld();
  await lockIntent(db, release);
  const generation = runtimeOf(release, async (work) => work());
  await passAllShots(db, generation, release);
  const take = (await takeRefs(db, ["SH02"])).SH02!;
  const media: StudioMediaRuntime = {
    store: {
      async stat(_address, digest) {
        const stored = await generation.artifacts.get(digest as ArtifactDigest);
        return stored ? { digest: stored.digest, bytes: stored.bytes, mediaType: stored.mediaType, durationSeconds: null } : null;
      },
      async put() { throw new Error("unexpected media write"); },
      async putLayer() { throw new Error("unexpected media write"); },
      async statLayer() { throw new Error("unexpected media read"); },
      async readRangeLayer() { throw new Error("unexpected media read"); },
      async readRange() { throw new Error("unexpected media read"); },
      artifactStore() { return generation.artifacts; },
    },
    tool: null, jobs: { async start() { return false; } }, async notify() { },
  };
  return { db, release, take, media };
}

export function probePort(options: {
  readonly frames?: string; readonly loopFrames?: string; readonly rate?: string;
  readonly width?: number; readonly height?: number; readonly wrongArgv?: boolean;
  readonly seam?: string; readonly takeEnvelope?: string; readonly voiceEnvelope?: string;
  readonly during?: (job: StudioRenderJob) => Promise<void>;
} = {}) {
  const jobs: StudioRenderJob[] = [];
  const port: StudioToolPort = {
    async run(_address, job, _owner, expectedEpoch) {
      if (expectedEpoch !== null) throw new Error("the render port received an epoch these flows never pass");
      jobs.push(job);
      const checked = validateStudioRenderJob(job, tools.commands);
      if (!checked.valid) throw new Error("the actual tool registry refused the job");
      const command = tools.commandsById[job.command];
      if (!command) throw new Error("missing command");
      const template = studioToolArgvTemplate(command, job.inputs.map((input) => input.mediaType));
      const argv = template.map((part) => typeof part === "string" ? part :
        ["input", "output"].includes(command.params[part.param]!.kind) ? `/workspace/${String(job.params[part.param])}` : String(job.params[part.param]));
      if (options.wrongArgv) argv[argv.indexOf("-enable_drefs") + 1] = "1";
      await options.during?.(job);
      const frames = job.params.input === "loop.mp4" ? options.loopFrames ?? String(2 * Number(options.frames ?? "120") - 12) : options.frames ?? "120";
      const values: StudioRenderOutcome["values"] = job.command === "ffprobe/streams"
        ? { streams: [{ codec_type: "video", nb_frames: frames, avg_frame_rate: options.rate ?? "24/1", width: options.width ?? 320, height: options.height ?? 180 }], format: { duration: "5.0" } }
        : job.command === "ffmpeg/loop-seam" ? { stdout: options.seam ?? "" }
          : job.command === "ffmpeg/audio-envelope" ? { stdout: job.params.input === "take.mp4" ? options.takeEnvelope ?? "" : options.voiceEnvelope ?? "" } : {};
      return {
        schemaVersion: 1, jobId: job.jobId, status: "ok", reason: null,
        outputs: job.command === "ffmpeg/loop-palindrome" ? [{ name: "loop.mp4", digest: `sha256:${"a".repeat(64)}`, bytes: 4096, mediaType: "video/mp4" }] : [],
        values, tool: { id: command.tool, version: tools.byId[command.tool]!.version }, argv, wallMs: 1,
      };
    },
  };
  return { port, jobs };
}

export function seamOutput(values: readonly number[]): string {
  return values.map((value, index) => `frame:${index}    pts:${index}       pts_time:${index / 24}\nlavfi.signalstats.YMAX=${value}\n`).join("");
}

