import type { SessionView, StudioStageView } from "../api.ts";
import { h } from "../dom.ts";
import type { StageScreenActions } from "../screens/stage.ts";
import { genericBlock } from "../stage/blocks.ts";

/** What a client stage module is given to draw its stage's work. */
export interface StudioStageModuleContext {
  readonly view: StudioStageView;
  readonly session: SessionView;
  readonly actions: StageScreenActions;
}

/** One stage's client module. A lane replaces the generic entry of a stage it owns with its own (section 10.1). */
export interface StudioClientStageModule {
  /**
   * The content of What was made, as the one element that carries `data-artifact`, or null when nothing was made. A stage
   * with a change scope puts its Change form (with `data-change-control`) after the content, in the same element list.
   */
  readonly made: (ctx: StudioStageModuleContext) => readonly HTMLElement[] | null;
}

/**
 * The generic entry: the generic blocks of a document, table or checks; each card's line of a board; each version of a
 * picture. It draws only what the server sent.
 */
export const genericStage: StudioClientStageModule = {
  made({ view }) {
    const made = view.made;
    switch (made.kind) {
      case "not_applicable":
      case "nothing":
        return null;
      case "document":
      case "table":
      case "checks":
        return [h("div", { class: "made-doc glass-page", "data-artifact": true }, made.blocks.map(genericBlock))];
      case "board":
        return [h("div", { class: "made-doc glass-page", "data-artifact": true }, h("ul", { class: "made-list" }, made.board.cards.map((card) => h("li", null, h("strong", null, card.shotId), ` ${card.label}`, h("p", { class: "read" }, card.line)))))];
      case "player":
        return [h("div", { class: "made-doc glass-page", "data-artifact": true }, h("ul", { class: "made-list" }, made.player.timelines.map((timeline) => h("li", null, timeline.label))))];
    }
  },
};
