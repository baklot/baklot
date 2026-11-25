import type { StudioBlock } from "../api.ts";
import { h } from "../dom.ts";
import { shotAside } from "../l-prod/aside.ts";
import { shotContract, shotState } from "../l-prod/blocks.ts";
import { mountStagePlayer } from "../player/mount.ts";
import { genericBlock } from "../stage/blocks.ts";
import { genericStage, type StudioClientStageModule } from "./generic.ts";

type ShotDetails = Extract<StudioBlock, { readonly type: "shot-details" }>;

/**
 * Shot review (L-PROD 7.3): the takes reel in the player with the aside its selected clip fills. While the reel is still
 * being put together there is no clip to select, so each shot's state is listed under the server's line instead.
 */
export const stage: StudioClientStageModule = {
  made(ctx) {
    const { view, actions } = ctx;
    const made = view.made;
    if (made.kind === "player") {
      const details = made.blocks.find((block): block is ShotDetails => block.type === "shot-details");
      const player = mountStagePlayer(view, actions);
      return details === undefined ? [player] : [player, shotAside(view, details, player)];
    }
    if (made.kind !== "table" && made.kind !== "document") return genericStage.made(ctx);
    const drawn = made.blocks.map((block) => block.type !== "shot-details" ? genericBlock(block) : h(
      "ul",
      { class: "shot-list-states", "aria-label": "Shots" },
      block.shots.map((shot) => h(
        "li",
        { class: "still-card glass-pane", "data-shot": shot.shotId, "data-status": shot.stamp },
        h("h3", { class: "code" }, shot.shotId),
        shotContract(shot.contract),
        shotState(view, shot.stamp, shot.word, shot.line),
        h("p", { class: "meta" }, shot.tries),
      )),
    ));
    return [h("div", { class: "made-doc glass-page l-prod-shot-review", "data-artifact": true }, drawn)];
  },
};
