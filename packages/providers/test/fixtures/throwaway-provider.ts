import type {
  GenerationOutcome,
  GenerationRequest,
  Submission,
  VideoGenerator,
} from "../../../core/src/ports.ts";
import type { ProviderDescriptor } from "../../src/registry.ts";

export const THROWAWAY_PROVIDER_DESCRIPTOR: ProviderDescriptor = {
  id: "throwaway-minimal-video",
  label: "Throwaway Minimal Video Generator",
  capability: "video",
  models: ["throwaway/minimal-v1"],
  credential: "NONE",
  capabilities: {
    textToVideo: true,
  },
};

/**
 * Throwaway minimal provider used for acceptance testing the provider boundary.
 * Declares the absolute smallest plausible capability set: text-to-video only.
 */
export class ThrowawayVideoGenerator implements VideoGenerator {
  readonly id = THROWAWAY_PROVIDER_DESCRIPTOR.id;
  readonly models = THROWAWAY_PROVIDER_DESCRIPTOR.models;

  maxShotSeconds(_model: string): number {
    return 5;
  }

  async submit(
    _model: string,
    _req: GenerationRequest,
    _idempotencyKey: string
  ): Promise<Submission> {
    return {
      providerJobId: "throwaway-job-123",
      maxCents: 10,
    };
  }

  async poll(_providerJobId: string): Promise<GenerationOutcome> {
    return {
      kind: "ready",
      bytes: new Uint8Array([0, 1, 2, 3]),
      mediaType: "video/mp4",
      costCents: 10,
    };
  }

  async cancel(_providerJobId: string): Promise<void> {}
}
