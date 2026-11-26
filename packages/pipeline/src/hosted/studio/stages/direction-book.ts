import { validateDirectionBook } from "../../../../../core/src/studio/documents/direction-book.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import { readStudioArtifact } from "../artifact-store.ts";
import { studioMediaRef } from "../media-store.ts";
import { studioPocStudyCurrent, studioPocStudyInputs } from "../poc-study-currency.ts";
import { studioNothingMade, type StudioBlock } from "../stage-view.ts";
import type { StudioStageContext, StudioStageModule } from "./generic.ts";
import { studioStudySentBackSince } from "../study-feedback.ts";

/**
 * The look as a picture (the mock's direction-book sketch): the latest proof-of-concept study that is current, the sketch
 * made from the chosen direction, with the words Proof of concept gives it. A study carries no graph inputs, so it is
 * current when the direction, premise and constraints it recorded are the ones in force now; a sketch of a look that has
 * since changed is not shown as the look. None when no current study is an image.
 */
async function lookSketch(ctx: StudioStageContext): Promise<StudioBlock | null> {
 const media = ctx.rt.media;
 if (media === undefined) return null;
 const inForce = studioPocStudyInputs(ctx.binding.artifacts);
 if (inForce === null) return null;
 const studies = [...ctx.binding.artifacts.values()]
  .filter((item) => item.type === "poc-study" && /^poc-study\/[1-9][0-9]*$/.test(item.artifactId))
  .sort((a, b) => Number(b.artifactId.split("/")[1]) - Number(a.artifactId.split("/")[1]));
 for (const study of studies) {
  const record = await readStudioArtifact(ctx.rt.db, { ...ctx.address, artifactId: study.artifactId });
  if (record === null || !studioPocStudyCurrent(record.revision.inputs ?? [], inForce)) continue;
  // Sent back after it was made: the study is rejected and its replacement is the look, not this sketch.
  if (await studioStudySentBackSince(ctx.rt, ctx.address, "proof-of-concept", record.revision.createdAt)) continue;
  const stored = await media.store.stat(ctx.address, study.digest);
  if (stored === null || !stored.mediaType.startsWith("image/")) continue;
  return {
   type: "sketch", shotId: study.artifactId,
   media: studioMediaRef({ productionId: ctx.address.productionId, stageId: "direction-book", artifactId: study.artifactId, revision: study.revision, digest: study.digest, kind: "image" }),
   caption: `Study ${study.artifactId.split("/")[1]}, from the chosen direction and the premise`,
  };
 }
 return null;
}

export const stage: StudioStageModule = {
 async made(ctx) {
  const content = ctx.effective?.content ?? ctx.primary?.content ?? null;
  if (content === null || ctx.madeBy === null) return studioNothingMade();
  const checked = validateDirectionBook(content);
  if (!checked.valid) throw new StateValueIntegrityError("the direction book does not match its document schema");
  const book = checked.value;
  const rows: [string, string][] = [["Look", book.look]];
  if (book.gradeIntent !== undefined) rows.push(["Grade", book.gradeIntent]);
  rows.push(["Camera", book.cameraLanguage.join("; ")], ["Shot types", book.shotTypes.join(", ")]);
  const sketch = await lookSketch(ctx);
  const blocks: StudioBlock[] = [...(sketch === null ? [] : [sketch]), { type: "rows", rows }];
  if (book.rules.length > 0) blocks.push({ type: "heading", text: "Rules" }, { type: "list", items: book.rules });
  if (book.shotDefaults.length > 0) blocks.push({ type: "heading", text: "Shot defaults" }, { type: "list", items: book.shotDefaults });
  return { kind: "document", madeBy: ctx.madeBy, blocks };
 },
};
