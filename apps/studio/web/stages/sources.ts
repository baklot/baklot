import { h } from "../dom.ts";
import { stillsBlock } from "../l-prod/blocks.ts";
import { genericBlock } from "../stage/blocks.ts";
import type { StudioClientStageModule } from "./generic.ts";

/**
 * Sources (L-PROD 7.3): the still round, one card to a shot, then the ledger of every file the film is made from and its
 * digest check. The still decision is the stage's call, drawn by the stage page.
 */
export const stage: StudioClientStageModule = {
  made({ view }) {
    const made = view.made;
    if (made.kind !== "table" && made.kind !== "document") return null;
    const drawn = made.blocks.map((block) => (block.type === "stills" ? stillsBlock(view, block) : genericBlock(block)));
    return [h("div", { class: "made-doc glass-page l-prod-sources", "data-artifact": true }, drawn)];
  },
};
