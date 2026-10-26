import {
  AtlasClient,
  AtlasError,
  atlasPollTarget,
  atlasSettledPriceDollars,
  type AtlasCalculateInput,
  type AtlasCalculateQuote,
  type AtlasClientConfig,
  type FetchFn,
} from "./atlas-client.ts";

export interface AtlasMusicRequest {
  readonly model: string;
  readonly style: string;
  readonly negativeTags?: string | undefined;
  readonly title?: string | undefined;
  readonly duration: number;
  readonly idempotencyKey?: string | undefined;
}

export interface AtlasMusicTrack {
  readonly bytes: Uint8Array;
  readonly mediaType: string;
  readonly outputUrl: string;
}

export interface AtlasMusicResult {
  readonly bytes: Uint8Array;
  readonly mediaType: string;
  readonly predictionId: string;
  readonly outputUrl: string;
  readonly outputUrls: readonly string[];
  readonly tracks: readonly AtlasMusicTrack[];
  readonly settledCents: number;
  readonly rawResponse: unknown;
}

export interface AtlasMusicConfig extends AtlasClientConfig {
  readonly client?: AtlasClient | undefined;
}

export class AtlasMusicGenerator {
  readonly id = "atlas-music";
  readonly client: AtlasClient;
  private readonly fetchFn: FetchFn;

  constructor(config: AtlasMusicConfig = {}) {
    this.client = config.client ?? new AtlasClient(config);
    this.fetchFn = config.fetchFn ?? globalThis.fetch;
  }

  private buildBody(request: AtlasMusicRequest): Record<string, unknown> {
    // Atlas's chirp endpoint takes whole seconds and rejects a fractional duration.
    if (!Number.isSafeInteger(request.duration) || request.duration <= 0) {
      throw new RangeError(`Atlas music duration must be a positive whole number of seconds, got ${request.duration}`);
    }
    return {
      model: request.model,
      custom: true,
      instrumental: true,
      style: request.style,
      negative_tags: request.negativeTags ?? "",
      title: request.title ?? "cue",
      duration: request.duration,
      variety: "off",
    };
  }

  async quote(request: AtlasMusicRequest): Promise<AtlasCalculateQuote> {
    const body = this.buildBody(request);
    return this.client.calculate(body as unknown as AtlasCalculateInput, {
      endpointId: "atlas.audio",
    });
  }

  async generate(request: AtlasMusicRequest): Promise<AtlasMusicResult> {
    const body = this.buildBody(request);
    const submission = await this.client.submit(
      "/api/v1/model/generateAudio",
      body,
      {
        endpointId: "atlas.audio",
        idempotencyKey: request.idempotencyKey,
      },
    );

    const done = await this.client.pollUntilDone(
      atlasPollTarget(submission.rawResponse, submission.predictionId),
      { endpointId: "atlas.audio" },
    );

    const outputUrls = (done.outputs ?? []).filter(
      (u): u is string => typeof u === "string" && u.trim().length > 0,
    );
    if (outputUrls.length === 0) {
      throw new AtlasError(
        200,
        "EMPTY_OUTPUTS",
        `Atlas audio task ${done.predictionId} completed but returned no outputs`,
      );
    }

    const tracks: AtlasMusicTrack[] = [];
    for (const url of outputUrls) {
      const download = await this.fetchFn(url);
      if (!download.ok) {
        throw new AtlasError(
          download.status,
          "DOWNLOAD_FAILED",
          `Failed to download audio from ${url}: HTTP ${download.status}`,
        );
      }

      const trackBytes = new Uint8Array(await download.arrayBuffer());
      if (trackBytes.length === 0) {
        throw new AtlasError(
          200,
          "EMPTY_AUDIO",
          `Prediction ${done.predictionId} returned empty audio from ${url}`,
        );
      }

      tracks.push({
        bytes: trackBytes,
        mediaType: download.headers.get("content-type") ?? "audio/mpeg",
        outputUrl: url,
      });
    }

    let settledDollars = atlasSettledPriceDollars(done.rawResponse);
    if (settledDollars === undefined) {
      await Bun.sleep(1000);
      const finalCheck = await this.client.poll(done.predictionId, { endpointId: "atlas.audio" });
      settledDollars = atlasSettledPriceDollars(finalCheck.rawResponse);
    }
    if (settledDollars === undefined) {
      throw new AtlasError(
        200,
        "MISSING_SETTLED_PRICE",
        `Atlas audio task ${done.predictionId} completed but reported no settled price`,
      );
    }
    const settledCents = Math.round(settledDollars * 100 * 1000) / 1000;

    const firstTrack = tracks[0]!;
    return {
      bytes: firstTrack.bytes,
      mediaType: firstTrack.mediaType,
      predictionId: done.predictionId,
      outputUrl: firstTrack.outputUrl,
      outputUrls,
      tracks,
      settledCents,
      rawResponse: done.rawResponse,
    };
  }
}
