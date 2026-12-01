import type { MasterRequest, MasterOutcome } from "../../../../bridge/src/inspection/master-contract.ts";
import type { StudioMediaOwner, StudioStoredMedia } from "./media-ports.ts";
import type { ArtifactStore } from "../../../../core/src/ports.ts";

export interface StudioDeliverySigner {
  stat(digest: string): Promise<{ readonly generation: string; readonly bytes: number } | null>;
  hash(digest: string, generation: string): Promise<string | null>;
  sign(input: { readonly digest: string; readonly generation: string; readonly filename: string; readonly mediaType: string; readonly expiresAtMs: number }): Promise<string>;
}
/**
 * Dispatch is at-least-once, work is exactly-once. `start` may be called more than once for one work id (a slow first dispatch can still succeed after
 * a later advance started the same id once its claim lapsed). A job that finds the work already claimed by a live worker, or already settled, exits
 * without doing or writing anything: the claim in `runStudioDeliveryWork` is the only thing that lets one worker run it.
 */
export interface StudioDeliveryJobs {
  start(target: { readonly accountId: string; readonly productionId: string; readonly workId: string }): Promise<boolean>;
}
export interface StudioMasterTool {
  master(input: { readonly owner: StudioMediaOwner; readonly program: StudioStoredMedia; readonly master: MasterRequest }, out: ArtifactStore): Promise<MasterOutcome>;
}
export interface StudioDeliveryRuntime {
  readonly signer: StudioDeliverySigner | null;
  readonly jobs: StudioDeliveryJobs;
  readonly tool: StudioMasterTool | null;
}
