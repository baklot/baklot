import { validateDirectionBook } from "../../../../../core/src/studio/documents/direction-book.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import { studioNothingMade, type StudioBlock } from "../stage-view.ts";
import type { StudioStageModule } from "./generic.ts";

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
  const blocks: StudioBlock[] = [{ type: "rows", rows }];
  if (book.rules.length > 0) blocks.push({ type: "heading", text: "Rules" }, { type: "list", items: book.rules });
  if (book.shotDefaults.length > 0) blocks.push({ type: "heading", text: "Shot defaults" }, { type: "list", items: book.shotDefaults });
  return { kind: "document", madeBy: ctx.madeBy, blocks };
 },
};
