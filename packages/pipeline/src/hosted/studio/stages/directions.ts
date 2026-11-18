import { validateDirections } from "../../../../../core/src/studio/documents/directions.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import { studioNothingMade } from "../stage-view.ts";
import type { StudioStageModule } from "./generic.ts";

export const stage: StudioStageModule = {
 async made(ctx) {
  const content = ctx.effective?.content ?? ctx.primary?.content ?? null;
  if (content == null || ctx.madeBy === null) return studioNothingMade();
  const directions = validateDirections(content);
  if (!directions.valid) throw new StateValueIntegrityError("the directions do not match their document schema");
  const { alternatives, chosen } = directions.value;
  const ordered = Object.entries(alternatives).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  if (chosen === undefined) {
   return { kind: "document", madeBy: ctx.madeBy, blocks: [
    { type: "heading", text: "Directions to choose from" },
    { type: "list", items: ordered.map(([, alternative]) => alternative.text) },
   ] };
  }
  const others = ordered.filter(([key]) => key !== chosen).map(([, alternative]) => alternative.text);
  return { kind: "document", madeBy: ctx.madeBy, blocks: [
   { type: "quote", text: alternatives[chosen]!.text },
   ...(others.length === 0 ? [] : [
    { type: "heading" as const, text: "The other directions" },
    { type: "list" as const, items: others },
   ]),
  ] };
 },
};
