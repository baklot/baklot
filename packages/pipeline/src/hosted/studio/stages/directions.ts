import { validateDirections } from "../../../../../core/src/studio/documents/directions.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import type { StudioStageContext, StudioStageModule } from "./generic.ts";

function contentOf(ctx: StudioStageContext) {
 return ctx.primary?.content ?? null;
}

export const stage: StudioStageModule = {
 async made(ctx) {
  const content = contentOf(ctx);
  if (content == null || ctx.madeBy === null) return { kind: "nothing" };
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
