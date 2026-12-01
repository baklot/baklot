import { loadDeliveryStyles } from "../deliv-styles.ts";
import { h } from "../dom.ts";
import { gateList } from "./delivery.ts";
import type { StudioClientStageModule } from "./generic.ts";

/**
 * Release: the four stages it depends on, each with its stage's stamp and word and opening that stage (the mock's
 * `ul.gate-list`). The Gate and Rights rows are under Measured by tools; the call itself (Release the film?) is the stage
 * page's call region.
 */
export const stage: StudioClientStageModule = {
  styles: loadDeliveryStyles,
  made({ view }) {
    const gates = gateList(view);
    if (gates === null) return null;
    return [h("div", { class: "made-doc glass-page delivery-doc", "data-artifact": true }, gates)];
  },
};
