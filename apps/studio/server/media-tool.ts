import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileSystemArtifactStore } from "../../../packages/core/src/store.ts";
import type { IsolatedMediaPort } from "../../../packages/bridge/src/isolated-media.ts";
import type { ArtifactDigest } from "../../../packages/core/src/domain.ts";
import type { StudioMediaStore } from "../../../packages/pipeline/src/hosted/studio/media-store.ts";
import type { StudioReviewMediaTool } from "../../../packages/pipeline/src/hosted/studio/review-media.ts";

/** The engine has checked the production's grant before the decoder reads the program. */
export function isolatedReviewMediaTool(client: IsolatedMediaPort, store: StudioMediaStore): StudioReviewMediaTool {
  return {
    derive({ owner, program, rate, windows, guard }) {
      return client.reviewMedia({ sourceDigest: program.digest as ArtifactDigest, programMediaType: program.mediaType, rate, windows }, store.artifactStore(owner, guard));
    },
    async transcribe({ source, measuredDurationMs }) {
      const dir = await mkdtemp(join(tmpdir(), "studio-transcription-"));
      try {
        return await client.transcribe({
          sourceDigest: source.digest as ArtifactDigest,
          mediaType: source.mediaType,
          measuredSourceDurationMs: measuredDurationMs,
        }, new FileSystemArtifactStore(dir));
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}
