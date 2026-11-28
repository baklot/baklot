import type { SessionView, StudioStageView } from "../api.ts";
import { h } from "../dom.ts";
import { mountStagePlayer } from "../player/mount.ts";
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
   * The content of What was made, as the one element that carries `data-artifact`, or null when nothing was made. The stage
   * page draws the stage's Change form beside it (`stage/change.ts`).
   */
  readonly made: (ctx: StudioStageModuleContext) => readonly HTMLElement[] | null;
  /** The stage's own lazy sheet, in before the stage is drawn (main.ts), so app.css carries none of it. */
  readonly styles?: () => Promise<void>;
}

/**
 * The generic entry: the generic blocks of a document, table or checks; each card's line of a board; the player for
 * picture and sound (`mountStagePlayer`). It draws only what the server sent.
 */
export const genericStage: StudioClientStageModule = {
  made({ view, actions }) {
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
        return [mountStagePlayer(view, actions)];
    }
  },
};
