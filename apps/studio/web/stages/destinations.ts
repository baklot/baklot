import { loadDeliveryStyles } from "../deliv-styles.ts";
import { h } from "../dom.ts";
import { deliveryArea, deliveryOf, documentBlocks } from "./delivery.ts";
import type { StudioClientStageModule } from "./generic.ts";

/**
 * Destinations: each place with the forms it takes, the plain line that the studio does not publish there, then the
 * release line and each released file. No link is offered here.
 */
export const stage: StudioClientStageModule = {
  styles: loadDeliveryStyles,
  made({ view }) {
    if (view.made.kind !== "document") return null;
    const delivery = deliveryOf(view);
    return [h("div", { class: "made-doc glass-page delivery-doc", "data-artifact": true }, documentBlocks(view), delivery === null ? null : deliveryArea(delivery))];
  },
};
