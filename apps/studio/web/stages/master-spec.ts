import { loadDeliveryStyles } from "../deliv-styles.ts";
import { h } from "../dom.ts";
import { deliveryAgain, documentBlocks, fileList } from "./delivery.ts";
import type { StudioClientStageModule } from "./generic.ts";

/**
 * Master format: each format the masters must meet as its heading and rows, the masters' line, then the files the
 * masters made. Each master's format check is under Measured by tools.
 */
export const stage: StudioClientStageModule = {
  styles: loadDeliveryStyles,
  made({ view, actions }) {
    const again = deliveryAgain(view, actions, view.made.kind !== "document");
    if (view.made.kind !== "document") return again === null ? null : [again];
    return [h("div", { class: "made-doc glass-page delivery-doc", "data-artifact": true }, documentBlocks(view), fileList(view), again)];
  },
};
