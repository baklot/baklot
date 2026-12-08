import { ElementsUnsupportedError, type GenerationRequest, type Submission } from "../../core/src/ports.ts";
import { SandClient, SandError, type SandCreate, type SandFetch, type SandTransport } from "./sand-client.ts";

export const SAND_MAGI_2 = "magi-2";

export interface SandVideoConfig {
  readonly apiKey: string;
  readonly resolveAssetUrl: (digest: string) => Promise<string>;
  /** The caller owns output URL validation and safe downloading. No credentials accompany this URL. */
  readonly downloadMedia: (url: string) => Promise<{ readonly bytes: Uint8Array; readonly mediaType: string }>;
  readonly fetchFn?: SandFetch;
  readonly transport?: SandTransport;
}

export interface SandVideoPrepareConfig {
  readonly credentialMode: "prepare";
  readonly resolveAssetUrl: (digest: string) => Promise<string>;
}

export type SandVideoResult =
  | { readonly kind: "pending" }
  | { readonly kind: "failed"; readonly reason: string; readonly retryable: false }
  | { readonly kind: "ready"; readonly bytes: Uint8Array; readonly mediaType: string; readonly costCents: null };

/** Wire adapter only; registration and spend authorization are separate integration work. */
export class SandVideoGenerator {
  readonly id = "sand-video";
  readonly models = [SAND_MAGI_2] as const;
  private readonly client: SandClient | null;
  constructor(private readonly config: SandVideoConfig | SandVideoPrepareConfig) {
    this.client = "credentialMode" in config ? null : new SandClient(config.apiKey, config.fetchFn, config.transport);
  }

  maxShotSeconds(model: string): number {
    if (model !== SAND_MAGI_2) throw new SandError(400, "UNSUPPORTED_MODEL", "Unsupported Sand model");
    return 30;
  }

  async prepareSubmission(model: string, req: GenerationRequest): Promise<SandCreate> {
    if (model !== SAND_MAGI_2) throw new SandError(400, "UNSUPPORTED_MODEL", "Unsupported Sand model");
    if (req.elements?.length) throw new ElementsUnsupportedError(this.id);
    if (req.negativePrompt) throw new SandError(400, "UNSUPPORTED_NEGATIVE_PROMPT", "Sand does not document a negative prompt parameter");
    if (req.referenceImages.length !== 1) throw new SandError(400, "FIRST_FRAME_REQUIRED", "Sand video requires exactly one approved first frame");
    const duration = req.frames / req.fps;
    if (!Number.isInteger(duration) || duration < 4 || duration > 30) throw new SandError(400, "INVALID_DURATION", "Sand duration must be an integer from 4 to 30 seconds");
    const ratios = [[21, 9], [16, 9], [4, 3], [1, 1], [3, 4], [9, 16]] as const;
    const match = ratios.find(([w, h]) => req.width * h === req.height * w);
    if (!match) throw new SandError(400, "INVALID_RATIO", "Sand requires a supported aspect ratio");
    if (Math.min(req.width, req.height) !== 1080) throw new SandError(400, "INVALID_RESOLUTION", "Sand requires 1080p dimensions");
    for (const key of Object.keys(req.settings)) if (key !== "generate_audio") throw new SandError(400, "INVALID_SETTING", `Unsupported Sand setting '${key}'`);
    const audio = req.settings["generate_audio"] ?? true;
    if (typeof audio !== "boolean") throw new SandError(400, "INVALID_AUDIO", "generate_audio must be boolean");
    const image = await this.config.resolveAssetUrl(req.referenceImages[0]!);
    let parsed: URL;
    try { parsed = new URL(image); } catch { throw new SandError(400, "INVALID_IMAGE_URL", "First frame must have an HTTPS URL"); }
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) throw new SandError(400, "INVALID_IMAGE_URL", "First frame must have an HTTPS URL without credentials");
    if (req.seed !== null && (!Number.isInteger(req.seed) || req.seed < -1 || req.seed > 4294967295)) throw new SandError(400, "INVALID_SEED", "Invalid Sand seed");
    const prompt = req.prompt;
    const content: SandCreate["content"] = [
      ...(prompt.trim() ? [{ type: "text" as const, text: prompt }] : []),
      { type: "image_url", role: "first_frame", image_url: { url: image } },
    ];
    return { model: SAND_MAGI_2, content, duration, ratio: `${match[0]}:${match[1]}`, resolution: "1080p", generate_audio: audio, ...(req.seed === null ? {} : { seed: req.seed }) };
  }

  async submit(model: string, req: GenerationRequest): Promise<Submission> {
    if (this.client === null) throw new SandError(401, "MISSING_KEY", "Sand API key is required");
    const body = await this.prepareSubmission(model, req);
    return { providerJobId: await this.client.create(body), maxCents: null };
  }

  async poll(id: string): Promise<SandVideoResult> {
    if (this.client === null || "credentialMode" in this.config) throw new SandError(401, "MISSING_KEY", "Sand API key is required");
    const task = await this.client.get(id);
    if (task.status === "queued" || task.status === "running") return { kind: "pending" };
    if ("code" in task) return { kind: "failed", reason: `${task.code}: ${task.message}`, retryable: false };
    if (task.status !== "succeeded") throw new SandError(502, "INVALID_STATUS", "Sand returned an unknown task status");
    const media = await this.config.downloadMedia(task.videoUrl);
    return { kind: "ready", ...media, costCents: null };
  }
}
