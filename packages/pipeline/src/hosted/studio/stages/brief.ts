import { validateBrief } from "../../../../../core/src/studio/documents/brief.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import { readStudioCommission } from "../change-scope.ts";
import { loadStudioStageRegistry } from "../stage-registry.ts";
import type { StudioStageContext, StudioStageModule } from "./generic.ts";

function contentOf(ctx: StudioStageContext) {
 return ctx.primary?.content;
}

export const stage: StudioStageModule = {
 async made(ctx) {
  const content = contentOf(ctx);
  const { formWords, storyWords } = loadStudioStageRegistry().frame;
  if (content !== undefined) {
   if (ctx.madeBy === null) return { kind: "nothing" };
   const brief = validateBrief(content);
   if (!brief.valid) throw new StateValueIntegrityError("the brief does not match its document schema");
   const value = brief.value;
   return {
    kind: "document",
    madeBy: ctx.madeBy,
    blocks: [{ type: "rows", rows: [
     ["Title", value.title],
     ["Asked for", value.purpose],
     ["About", value.subject],
     ["Why it should exist", value.reason],
     ["The call it supports", value.decision],
     ["Scope", value.scope],
     ["Form", `${formWords[value.form]}, ${storyWords[value.story]}`],
    ] }],
   };
  }

  const commission = await readStudioCommission(ctx.rt.db, ctx.address);
  if (commission === null) return { kind: "nothing" };
  const account = commission.createdBy.accountId === ctx.person.accountId
   ? null
   : await ctx.rt.db.get<{ readonly format: string; readonly email: string }>(`studioAccounts/${commission.createdBy.accountId}`);
  const name = commission.createdBy.accountId === ctx.person.accountId
   ? "you"
   : account?.format === "studio-account-v1" && typeof account.email === "string" ? account.email : "a person";
  return {
   kind: "document",
   madeBy: { maker: { kind: "person", name }, at: commission.createdAt },
   blocks: [{ type: "rows", rows: [
    ["Title", commission.title],
    ["Form", `${formWords[commission.form]}, ${storyWords[commission.story]}`],
    ["Asked for", commission.ask],
   ] }],
  };
 },
};
