import type { Lease } from "../production-state.ts";

/**
 * The claim a generation caller holds: the lease its claim issued and the production revision the claim read. It lives
 * apart from generation.ts so that model-call.ts and provider-asset.ts can name it without importing the generation
 * runtime, which the front-door facade must not reach (front-door.test.ts).
 */
export interface StudioGenerationClaim {
  readonly lease: Lease;
  readonly expectedRevision: number;
}
