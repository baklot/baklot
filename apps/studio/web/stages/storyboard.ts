import type { StudioBoard } from "../api.ts";
import { h } from "../dom.ts";
import type { StudioClientStageModule } from "./generic.ts";

type BoardCard = StudioBoard["cards"][number];


/**
 * One shot that has a sketch, or will have one: the sketch on the grading surround labelled as a sketch, then the shot's
 * id with its length, what it shows and its kind (the mock's board tile). A shot still waiting for its sketch keeps the
 * surround with only its id on it, so the board never shows a picture that is not there.
 */
function boardTile(card: BoardCard): HTMLElement {
  const frame = card.sketch === null
    ? h("div", { class: "no-sketch", "data-shot": card.shotId }, h("p", { class: "no-sketch-id" }, card.shotId))
    : h(
      "div",
      { class: "frame", "data-shot": card.shotId },
      h("img", {
        src: card.sketch.url, alt: `${card.shotId} sketch`, width: 1024, height: 576,
        "data-anchor-artifact": card.sketch.artifactId, "data-anchor-revision": card.sketch.revision, "data-anchor-digest": card.sketch.digest,
      }),
      h("span", { class: "study-tag" }, "Sketch"),
    );
  const shows = card.line;
  // The caption's parts are block elements with a space between them, in the markup itself: the sheet that lays them out is lazy, and
  // a board drawn without it still reads as "SH01 12 frames The room is bright. Must show: the room", not as one run of words.
  const parts = [
    h("div", { class: "board-title" }, card.shotId, " ", h("span", null, `${card.frames} frames`)),
    shows === "" ? null : h("div", { class: "board-text" }, shows),
    card.clauses.length === 0 ? null : h("div", { class: "board-must" }, h("strong", null, "Must show: "), card.clauses.join("; ")),
    card.label === "" ? null : h("div", { class: "small" }, card.label),
  ].filter((part): part is HTMLDivElement => part !== null);
  return h(
    "li",
    null,
    h(
      "figure",
      null,
      frame,
      h("figcaption", { class: "board-caption" }, parts.flatMap((part, index) => (index === 0 ? [part] : [" ", part]))),
    ),
  );
}

/**
 * Why a run of shots has no picture, in the words of the prohibition that keeps each out. One reason shared by the run is
 * said once; shots with different reasons each say their own.
 */
function exclusionReasons(cards: readonly BoardCard[]): HTMLElement[] {
  const reasons = cards.map((card) => card.exclusion ?? "No sketch.");
  if (new Set(reasons).size === 1) return [h("p", null, reasons[0]!)];
  return cards.map((card, index) => h("p", { "data-shot": card.shotId }, `${card.shotId}: ${reasons[index]}`));
}

/**
 * A run of shots that may not be sketched, in their board order, as one row across the board (the mock's
 * `board-exclusions`): each shot opens to what it must show and its line, which is the frame a person judges, then why
 * there is no picture.
 */
function exclusionRow(cards: readonly BoardCard[]): HTMLElement {
  return h(
    "li",
    { class: "board-exclusions" },
    h(
      "div",
      { class: "toolbar" },
      cards.map((card) =>
        h(
          "details",
          { "data-shot": card.shotId },
          h("summary", null, card.shotId),
          h(
            "dl",
            { class: "shot-contract" },
            card.clauses.length === 0 ? null : [h("dt", null, "Must show"), h("dd", null, h("ul", { class: "clauses" }, card.clauses.map((clause) => h("li", null, clause))))],
            card.line === "" ? null : [h("dt", null, "Line"), h("dd", { class: "read" }, card.line)],
          ),
        )),
    ),
    exclusionReasons(cards),
  );
}

/**
 * The board in its viewer, as the mock draws it: every shot in board order as a tile, and each run of shots that may not
 * be sketched folded into one exclusions row where it falls. Returns the list items.
 */
export function boardItems(cards: readonly BoardCard[]): HTMLElement[] {
  const items: HTMLElement[] = [];
  for (let index = 0; index < cards.length; index++) {
    const card = cards[index]!;
    if (!card.textOnly) {
      items.push(boardTile(card));
      continue;
    }
    const run = [card];
    while (index + 1 < cards.length && cards[index + 1]!.textOnly) run.push(cards[++index]!);
    items.push(exclusionRow(run));
  }
  return items;
}

/**
 * Storyboard: the board on the grading surround, as the mock's `ol.board.viewer`. The greenlight is the stage's Accept,
 * with the passkey, in the stage's call region; the board gate's checks are under Measured by tools.
 */
export const stage: StudioClientStageModule = {
  made({ view }) {
    if (view.made.kind !== "board") return null;
    const cards = view.made.board.cards;
    return [h("ol", { class: "board viewer", "data-artifact": true, "aria-label": `Storyboard, ${cards.length} ${cards.length === 1 ? "shot" : "shots"}` }, boardItems(cards))];
  },
};
