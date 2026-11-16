import type {
  GenerationOutcome,
  LipSyncGenerator,
  LipSyncRequest,
  Submission,
  TemporaryAssetHost,
} from "../../core/src/ports.ts";
import { KieError, type KieConfig } from "./kie.ts";
import { KieJobClient } from "./kie-job.ts";

export class MissingLipSyncSourceError extends Error {
  readonly code = "MISSING_LIPSYNC_SOURCE";

  constructor(message: string) {
    super(message);
    this.name = "MissingLipSyncSourceError";
  }
}

export interface KieLipSyncConfig extends KieConfig {
  readonly host: TemporaryAssetHost;
  readonly client?: KieJobClient | undefined;
  /** Caller-supplied admission ceiling when no documented bound is available. */
  readonly maxCostCents?: number;
}

/** Legacy lite estimate, not a provider-committed maximum. Basic needs a separately supplied bound. */
export function kieLipSyncMaxCostCents(mode = "lite", centsPerCredit = 0.5): number {
  if (mode !== "lite") throw new Error("KIE lip-sync estimate is only available for lite mode");
  return Math.round(100 * centsPerCredit);
}

/**
 * Video-to-audio lip-sync generator backed by Volcengine on KIE.ai.
 *
 * Uses a single TemporaryAssetHost to upload both the driving video and audio
 * content-addressed artifacts, then dispatches volcengine/video-to-video-lip-sync
 * through KIE /api/v1/jobs/createTask.
 */
export class KieLipSyncGenerator implements LipSyncGenerator {
  readonly id = "kie-lipsync";
  readonly model = "volcengine/video-to-video-lip-sync";

  private readonly host: TemporaryAssetHost;
  private readonly client: KieJobClient;
  private readonly maxCostCents: number | undefined;

  constructor(config: KieLipSyncConfig) {
    this.maxCostCents = config.maxCostCents;
    if (!config.host) {
      throw new Error("KieLipSyncGenerator requires a TemporaryAssetHost");
    }
    this.host = config.host;
    this.client = config.client ?? new KieJobClient(config);
  }

  async submit(req: LipSyncRequest, idempotencyKey: string): Promise<Submission> {
    const key = this.client.apiKey;
    if (!key) {
      throw new KieError(401, "UNAUTHORIZED", "KIE_API_KEY is not configured", "");
    }

    if (!req.video || !req.video.path) {
      throw new MissingLipSyncSourceError("Missing required video artifact for lip-sync generation");
    }

    if (!req.audio || !req.audio.path) {
      throw new MissingLipSyncSourceError("Missing required audio artifact for lip-sync generation");
    }

    const mode = req.settings["mode"] === undefined ? req.mode : req.settings["mode"];
    if (req.mode === "pro" || (mode !== "lite" && mode !== "basic")) throw new Error("Unsupported KIE lip-sync mode");
    if (mode === "basic" && (!Number.isFinite(this.maxCostCents) || this.maxCostCents! <= 0)) throw new Error("KIE basic lip-sync requires an admission bound");
    // Host both video and audio assets through the same TemporaryAssetHost
    const hostedVideo = await this.host.publish(
      req.video,
      `input_video_${req.video.digest.replace(/[^a-zA-Z0-9]/g, "_").slice(0, 24)}.mp4`
    );
    const hostedAudio = await this.host.publish(
      req.audio,
      `input_audio_${req.audio.digest.replace(/[^a-zA-Z0-9]/g, "_").slice(0, 24)}.mp3`
    );

    const separateVocal =
      typeof req.settings["separate_vocal"] === "boolean"
        ? req.settings["separate_vocal"]
        : true;
    const openScenedet =
      typeof req.settings["open_scenedet"] === "boolean"
        ? req.settings["open_scenedet"]
        : false;

    const input: Record<string, unknown> = {
      video_url: hostedVideo.url,
      audio_url: hostedAudio.url,
      mode,
      separate_vocal: separateVocal,
      open_scenedet: openScenedet,
    };

    for (const [k, v] of Object.entries(req.settings)) {
      if (!(k in input)) {
        input[k] = v;
      }
    }

    const maxCents = mode === "basic" ? this.maxCostCents! : kieLipSyncMaxCostCents(mode, this.client.centsPerCredit);

    return await this.client.createTask(this.model, input, idempotencyKey, maxCents);
  }

  async poll(providerJobId: string): Promise<GenerationOutcome> {
    return await this.client.poll(providerJobId);
  }

  async cancel(providerJobId: string): Promise<void> {
    return await this.client.cancel(providerJobId);
  }
}
