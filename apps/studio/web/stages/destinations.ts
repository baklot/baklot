import { loadDeliveryStyles } from "../deliv-styles.ts";
import { h } from "../dom.ts";
import { genericBlock } from "../stage/blocks.ts";
import { destinationsArea } from "./delivery.ts";
import type { StudioClientStageModule } from "./generic.ts";

/**
 * Destinations: each place with the forms it takes, then Get a link: the plain line that the studio does not publish there, and the
 * delivery area under it, with the release line and each released file and its link (3.7). The heading goes before the server's first
 * read line; every block is drawn as the server sent it.
 */
export const stage: StudioClientStageModule = {
  styles: loadDeliveryStyles,
  made({ view, actions }) {
    const made = view.made;
    // The release and its links exist independently of the list of destinations.
    const area = destinationsArea(view, actions);
    if (made.kind !== "document" && (made.kind !== "nothing" || area === null)) return null;
    const blocks = made.kind === "document" ? made.blocks : [];
    const heading = area === null ? null : h("h3", { class: "made-heading" }, "Get a link");
    const read = blocks.findIndex((block) => block.type === "read");
    return [h(
      "div",
      { class: "made-doc glass-page delivery-doc", "data-artifact": true },
      blocks.map((block, index) => [index === read ? heading : null, genericBlock(block)]),
      read === -1 ? heading : null,
      area,
    )];
  },
};
