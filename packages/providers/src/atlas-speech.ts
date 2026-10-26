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

export interface AtlasSpeechRequest {
  readonly model: string;
  readonly text: string;
  readonly voice: string;
  readonly stability: number;
  readonly applyTextNormalization?: string | undefined;
  readonly idempotencyKey?: string | undefined;
}

export interface AtlasSpeechResult {
  readonly bytes: Uint8Array;
  readonly mediaType: string;
  readonly predictionId: string;
  readonly outputUrl: string;
  readonly settledCents: number;
  readonly rawResponse: unknown;
}

export interface AtlasSpeechConfig extends AtlasClientConfig {
  readonly client?: AtlasClient | undefined;
}

export class AtlasSpeechGenerator {
  readonly id = "atlas-speech";
  readonly client: AtlasClient;
  private readonly fetchFn: FetchFn;

  constructor(config: AtlasSpeechConfig = {}) {
    this.client = config.client ?? new AtlasClient(config);
    this.fetchFn = config.fetchFn ?? globalThis.fetch;
  }

  private buildBody(request: AtlasSpeechRequest): Record<string, unknown> {
    if (typeof request.text !== "string" || request.text.trim().length === 0) {
      throw new RangeError("Atlas speech text must be non-empty");
    }
    if (request.text.length > 5000) {
      throw new RangeError(
        `Atlas speech text exceeds 5000 characters maximum, got ${request.text.length}`,
      );
    }
    if (typeof request.voice !== "string" || request.voice.trim().length === 0) {
      throw new RangeError("Atlas speech voice must be a non-empty string");
    }
    if (typeof request.stability !== "number" || request.stability < 0 || request.stability > 1) {
      throw new RangeError(
        `Atlas speech stability must be a number between 0 and 1, got ${request.stability}`,
      );
    }
    return {
      model: request.model,
      text: request.text,
      voice: request.voice,
      stability: request.stability,
      apply_text_normalization: request.applyTextNormalization ?? "auto",
    };
  }

  async quote(request: AtlasSpeechRequest): Promise<AtlasCalculateQuote> {
    const body = this.buildBody(request);
    return this.client.calculate(body as unknown as AtlasCalculateInput, {
      endpointId: "atlas.audio",
    });
  }

  async generate(request: AtlasSpeechRequest): Promise<AtlasSpeechResult> {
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

    if (!done.outputs || done.outputs.length === 0 || !done.outputs[0]) {
      throw new AtlasError(
        200,
        "EMPTY_OUTPUTS",
        `Atlas speech task ${done.predictionId} completed but returned no outputs`,
      );
    }

    const outputUrl = done.outputs[0];
    const download = await this.fetchFn(outputUrl);
    if (!download.ok) {
      throw new AtlasError(
        download.status,
        "DOWNLOAD_FAILED",
        `Failed to download audio from ${outputUrl}: HTTP ${download.status}`,
      );
    }

    const bytes = new Uint8Array(await download.arrayBuffer());
    if (bytes.length === 0) {
      throw new AtlasError(200, "EMPTY_AUDIO", `Prediction ${done.predictionId} returned empty audio`);
    }

    let settledDollars = atlasSettledPriceDollars(done.rawResponse);
    if (settledDollars === undefined) {
      for (let i = 0; i < 3; i++) {
        await Bun.sleep(1000);
        const finalStatus = await this.client.poll(
          atlasPollTarget(submission.rawResponse, submission.predictionId),
          { endpointId: "atlas.audio" },
        );
        settledDollars = atlasSettledPriceDollars(finalStatus.rawResponse);
        if (settledDollars !== undefined) break;
      }
    }

    if (settledDollars === undefined) {
      throw new AtlasError(
        200,
        "MISSING_SETTLED_PRICE",
        `Atlas speech task ${done.predictionId} completed but reported no settled price`,
      );
    }
    const settledCents = Math.round(settledDollars * 100 * 1000) / 1000;

    return {
      bytes,
      mediaType: download.headers.get("content-type") ?? "audio/mpeg",
      predictionId: done.predictionId,
      outputUrl,
      settledCents,
      rawResponse: done.rawResponse,
    };
  }
}
