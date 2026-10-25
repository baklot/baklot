/**
 * Image generation port interfaces.
 *
 * Provides a uniform contract for plate staging, reference stills,
 * and previz frames across image generation providers.
 */

export interface ImageRequest {
  readonly prompt: string;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly aspectRatio?: string | undefined;
  readonly seed?: number | undefined;
  readonly negativePrompt?: string | undefined;
  readonly model?: string | undefined;
}

export interface ImageResult {
  readonly bytes: Uint8Array;
  readonly mediaType: string;
  readonly width: number;
  readonly height: number;
  readonly costCents: number;
}

export interface ImageGenerator {
  readonly id: string;
  generate(req: ImageRequest): Promise<ImageResult>;
  /** The most one generate() call for this request costs, in cents, known before the call so a spend cap can refuse it. */
  maxCostCents(req: ImageRequest): Promise<number>;
}
