import { h } from "../dom.ts";
import { stillsBlock } from "../l-prod/blocks.ts";
import { mountStagePlayer } from "../player/mount.ts";
import { genericBlock } from "../stage/blocks.ts";
import { genericStage, type StudioClientStageModule } from "./generic.ts";

export const stage: StudioClientStageModule = {
  made(ctx) {
    const made = ctx.view.made;
    if (made.kind === "player") {
      const held = made.blocks.filter((block) => block.type === "stills");
      return [mountStagePlayer(ctx.view, ctx.actions), ...held.map((block) => stillsBlock(ctx.view, block, ctx.actions))];
    }
    if (made.kind !== "table" && made.kind !== "document") return genericStage.made(ctx);
    return [h("div", { class: "made-doc glass-page", "data-artifact": true },
      made.blocks.map((block) => block.type === "stills" ? stillsBlock(ctx.view, block, ctx.actions) : genericBlock(block)))];
  },
};
