import type { MasterRequest, MasterOutcome } from "../../../../bridge/src/inspection/master-contract.ts";
import type { StudioMediaOwner, StudioStoredMedia } from "./media-ports.ts";
import type { ArtifactStore } from "../../../../core/src/ports.ts";

export interface StudioDeliverySigner {
  stat(digest: string): Promise<{ readonly generation: string; readonly bytes: number } | null>;
  hash(digest: string, generation: string): Promise<string | null>;
  sign(input: { readonly digest: string; readonly generation: string; readonly filename: string; readonly mediaType: string; readonly expiresAtMs: number }): Promise<string>;
}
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
