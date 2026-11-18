import type { StudioBoard } from "../api.ts";
import { h } from "../dom.ts";
import { flag } from "../screens/parts.ts";
import type { StudioClientStageModule } from "./generic.ts";

type BoardCard = StudioBoard["cards"][number];

/** The words a text-only card carries (the mock's `cardTextOnly`). */
const TEXT_ONLY = "Text-only: generated imagery is prohibited";

/**
 * One card: the shot as text is the frame being judged, a neutral card in the neutral surround. Its head (shot, kind,
 * frames), the text-only flag when imagery is prohibited, its sketch when there is one, its clauses and its line.
 */
function boardCard(card: BoardCard, index: number): HTMLElement {
  const id = `card-shot-${index}`;
  return h(
    "article",
    { class: "text-card", "aria-labelledby": id, "data-text-only": card.textOnly },
    h("p", { class: "card-head" }, h("span", { id, class: "card-shot" }, card.shotId), card.label === "" ? null : h("span", null, card.label), h("span", null, `${card.frames} frames`)),
    card.textOnly ? flag(TEXT_ONLY) : null,
    card.sketch === null || card.textOnly ? null : h("img", { class: "card-sketch", src: card.sketch.url, alt: `Sketch of ${card.shotId}`, "data-anchor-artifact": card.sketch.artifactId, "data-anchor-revision": card.sketch.revision, "data-anchor-digest": card.sketch.digest }),
    card.clauses.length === 0 ? null : h("ul", { class: "clauses read" }, card.clauses.map((clause) => h("li", null, clause))),
    card.line === "" ? null : h("p", { class: "card-line read" }, card.line),
  );
}

/**
 * Storyboard: the board in its viewer. The greenlight is the stage's Accept, with the passkey, in the stage's call region;
 * the board gate's checks are under Measured by tools.
 */
export const stage: StudioClientStageModule = {
  made({ view }) {
    if (view.made.kind !== "board") return null;
    return [
      h(
        "section",
        { class: "viewer board-viewer glass-page", "data-artifact": true, "aria-labelledby": "board-title" },
        h("h3", { id: "board-title" }, "Board"),
        h("div", { class: "board-cards" }, view.made.board.cards.map(boardCard)),
      ),
    ];
  },
};
