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
}

/**
 * Conservative maximum cost admitted before a KIE lip-sync submission.
 * Volcengine video-to-video-lip-sync typically consumes 100 credits (~50 cents)
 * in lite mode, and 150 credits (~75 cents) in pro mode.
 */
export function kieLipSyncMaxCostCents(mode = "lite", centsPerCredit = 0.5): number {
  const credits = mode === "pro" ? 150 : 100;
  return Math.round(credits * centsPerCredit);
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

  constructor(config: KieLipSyncConfig) {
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

    // Host both video and audio assets through the same TemporaryAssetHost
    const hostedVideo = await this.host.publish(
      req.video,
      `input_video_${req.video.digest.replace(/[^a-zA-Z0-9]/g, "_").slice(0, 24)}.mp4`
    );
    const hostedAudio = await this.host.publish(
      req.audio,
      `input_audio_${req.audio.digest.replace(/[^a-zA-Z0-9]/g, "_").slice(0, 24)}.mp3`
    );

    const mode = typeof req.settings["mode"] === "string" ? req.settings["mode"] : req.mode;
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

    const maxCents = kieLipSyncMaxCostCents(mode, this.client.centsPerCredit);

    return await this.client.createTask(this.model, input, idempotencyKey, maxCents);
  }

  async poll(providerJobId: string): Promise<GenerationOutcome> {
    return await this.client.poll(providerJobId);
  }

  async cancel(providerJobId: string): Promise<void> {
    return await this.client.cancel(providerJobId);
  }
}
