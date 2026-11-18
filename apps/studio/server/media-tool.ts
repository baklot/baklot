import type { IsolatedMediaPort } from "../../../packages/bridge/src/isolated-media.ts";
import type { ArtifactDigest } from "../../../packages/core/src/domain.ts";
import type { StudioMediaStore, StudioReviewMediaTool } from "../../../packages/pipeline/src/hosted/studio/media-ports.ts";

/** The engine has checked the production's grant before the decoder reads the program. */
export function isolatedReviewMediaTool(client: IsolatedMediaPort, store: StudioMediaStore): StudioReviewMediaTool {
  return {
    derive({ owner, program, rate, windows, guard }) {
      return client.reviewMedia({ sourceDigest: program.digest as ArtifactDigest, programMediaType: program.mediaType, rate, windows }, store.artifactStore(owner, guard));
    },
  };
}
