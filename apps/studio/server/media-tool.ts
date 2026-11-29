import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileSystemArtifactStore } from "../../../packages/core/src/store.ts";
import type { IsolatedMediaPort } from "../../../packages/bridge/src/isolated-media.ts";
import type { ArtifactDigest } from "../../../packages/core/src/domain.ts";
import type { StudioMediaStore, StudioReviewMediaTool } from "../../../packages/pipeline/src/hosted/studio/media-ports.ts";

/** The engine has checked the production's grant before the decoder reads the program. */
export function isolatedReviewMediaTool(client: IsolatedMediaPort, store: StudioMediaStore): StudioReviewMediaTool {
  return {
    derive({ owner, program, parts, rate, windows, guard, send }) {
      return client.reviewMedia({ sourceDigest: program.digest as ArtifactDigest, programMediaType: program.mediaType, rate, windows, ...(parts === undefined ? {} : { parts: parts.map(({ digest, mediaType }) => ({ digest, mediaType })) }) }, store.artifactStore(owner, guard, { reviewSend: send }), send);
    },
    async listeningRough({ owner, request, guard, send }) {
      if (!client.listeningRough) throw new Error("The isolated listening rough renderer is unavailable");
      return client.listeningRough(request, store.artifactStore(owner, guard), send);
    },
    async transcribe({ source, measuredDurationMs, send }) {
      const dir = await mkdtemp(join(tmpdir(), "studio-transcription-"));
      try {
        return await client.transcribe({
          sourceDigest: source.digest as ArtifactDigest,
          mediaType: source.mediaType,
          measuredSourceDurationMs: measuredDurationMs,
        }, new FileSystemArtifactStore(dir), send);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    master({ program, master }, out) {
      return client.master({ ...master, sourceDigest: program.digest as ArtifactDigest }, out);
    },
  };
}
