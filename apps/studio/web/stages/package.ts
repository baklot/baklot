import { loadDeliveryStyles } from "../deliv-styles.ts";
import { h } from "../dom.ts";
import { mountStagePlayer } from "../player/mount.ts";
import { deliveryAgain, fileList, openTimelineFile, timelineName } from "./delivery.ts";
import type { StudioClientStageModule } from "./generic.ts";

/**
 * Handoff: the player on the handoff, Open the timeline file (its dialog shows the file and saves it when asked), and the
 * files the handoff carries. What the handoff holds is the player's list, which the stage page draws beneath.
 */
export const stage: StudioClientStageModule = {
  styles: loadDeliveryStyles,
  made({ view, actions }) {
    const again = deliveryAgain(view, actions, view.made.kind !== "player");
    if (view.made.kind !== "player") return again === null ? null : [again];
    const player = mountStagePlayer(view, actions);
    const name = timelineName(view);
    const revision = view.version;
    let open: HTMLElement | null = null;
    if (name !== null && revision !== null) {
      open = h("button", { type: "button", "data-action": "open-timeline" }, "Open the timeline file");
      open.addEventListener("click", () => void openTimelineFile(view, name, revision));
    }
    return [
      player,
      h("div", { class: "made-doc glass-page delivery-doc" }, open === null ? null : h("div", { class: "toolbar" }, open), fileList(view), again),
    ];
  },
};
