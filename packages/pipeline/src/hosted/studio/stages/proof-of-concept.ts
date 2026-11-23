import { studioMediaRef } from "../media-store.ts";
import { studioNothingMade, type StudioBlock } from "../stage-view.ts";
import type { StudioStageModule } from "./generic.ts";

export const stage: StudioStageModule = {
 async made(ctx) {
  if (ctx.rt.media === undefined || ctx.madeBy === null) return studioNothingMade();
  const media = ctx.rt.media;
  const studies = ctx.artifacts.filter(({ revision }) => /^poc-study\/[1-9][0-9]*$/.test(revision.artifactId))
   .sort((a, b) => Number(b.revision.artifactId.split("/")[1]) - Number(a.revision.artifactId.split("/")[1]));
  const blocks: StudioBlock[] = [];
  for (const { revision } of studies) {
   const stored = await media.store.stat(ctx.address, revision.digest);
   if (stored === null || !stored.mediaType.startsWith("image/")) continue;
   const number = revision.artifactId.split("/")[1];
   blocks.push({
    type: "sketch", shotId: revision.artifactId,
    media: studioMediaRef({ productionId: ctx.address.productionId, stageId: "proof-of-concept", artifactId: revision.artifactId, revision: revision.revision, digest: revision.digest, kind: "image" }),
    caption: `Study ${number}, from the chosen direction and the premise`,
   });
  }
  return blocks.length === 0 ? studioNothingMade() : { kind: "document", madeBy: ctx.madeBy, blocks };
 },
};
