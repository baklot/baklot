import { api, type StudioBlock, type StudioStageView } from "../api.ts";
import { h } from "../dom.ts";
import { stageRefusal } from "../refusals.ts";
import type { StageScreenActions } from "../screens/stage.ts";
import { linkedLine, stagePath } from "../stage/head.ts";

type StillsBlock = Extract<StudioBlock, { readonly type: "stills" }>;
type StillCard = StillsBlock["cards"][number];

/** The words that send the person to Shot review when a shot's tries are used (L-PROD 7.3). */
const ON_SHOT_REVIEW = "Shot review";

/**
 * A shot's contract as the mock draws it (`dl.shot-contract`): each row's label, then its value. A value of several lines
 * (`Must show`, `Must not show`) keeps one line to a clause.
 */
export function shotContract(rows: readonly (readonly [string, string])[]): HTMLElement {
  return h("dl", { class: "shot-contract" }, rows.map(([label, value]) => [
    h("dt", null, label),
    h("dd", null, value.includes("\n") ? h("ul", { class: "contract-lines" }, value.split("\n").map((line) => h("li", null, line))) : value),
  ]));
}

/**
 * The stamp, word and line of a still or a shot. The word is text beside a coloured edge, never a picture of one. A held
 * shot whose tries are used names Shot review, and that name opens it.
 */
export function shotState(view: StudioStageView, stamp: string, word: string, line: string): HTMLElement {
  const links = line.includes(ON_SHOT_REVIEW) && view.stage.id !== "shot-review"
    ? [{ text: ON_SHOT_REVIEW, path: stagePath(view.productionId, "shot-review") }] : [];
  return h("p", { class: "shot-state" }, h("span", { class: "stamp", "data-status": stamp }, word), h("span", { class: "shot-state-line" }, linkedLine(line, links)));
}

/**
 * A held step's Try again (L-PROD 7.3): the person's own call that starts the shot's held still or take again. The press names the hold
 * the card showed, so a hold that moved is refused and the page is read again; the page is read again after a call that was accepted.
 */
function retryRegion(view: StudioStageView, card: StillCard, retry: NonNullable<StillCard["retry"]>, actions: StageScreenActions): HTMLElement {
  const alert = h("p", { class: "call-alert", role: "alert", hidden: true });
  const button = h("button", { type: "button", class: "lit", "data-action": "try-again", "data-shot": card.shotId, disabled: retry.price.kind === "held" }, "Try again");
  const price = h("p", { class: "call-then", "data-starts": "try-again" }, retry.price.line);
  button.addEventListener("click", () => {
    if (retry.price.kind === "held") return;
    button.disabled = true;
    void api.retryHeldStep(view.productionId, retry.stageId, { shotId: card.shotId, retryId: retry.retryId, ...(retry.price.kind === "priced" ? { priceDigest: retry.price.digest } : {}) }).then(() => actions.reload()).catch((error: unknown) => {
      alert.textContent = stageRefusal(error);
      alert.hidden = false;
      button.disabled = false;
    });
  });
  return h("div", { class: "shot-retry" }, price, h("div", { class: "toolbar" }, button), alert);
}

function stillCard(view: StudioStageView, card: StillCard, actions: StageScreenActions): HTMLElement {
  const id = `still-${card.shotId}`;
  return h(
    "article",
    { class: "still-card glass-pane", "aria-labelledby": id, "data-shot": card.shotId, "data-status": card.stamp },
    h("h3", { id, class: "code" }, card.shotId),
    card.says === "" ? null : h("p", { class: "read still-says" }, card.says),
    card.still === null && card.sketch === null ? null : h(
      "div",
      { class: "still-pair" },
      card.still === null ? null : h("figure", { class: "still-frame" },
        h("img", { src: card.still.url, alt: `${card.shotId} still`, "data-anchor-artifact": card.still.artifactId, "data-anchor-revision": card.still.revision, "data-anchor-digest": card.still.digest })),
      card.sketch === null ? null : h("figure", { class: "still-frame still-sketch" },
        h("img", { src: card.sketch.url, alt: `${card.shotId} sketch` }),
        h("figcaption", { class: "tag" }, "Sketch")),
    ),
    shotContract(card.contract),
    shotState(view, card.stamp, card.word, card.line),
    view.viewer.kind !== "owner" || card.retry == null ? null : retryRegion(view, card, card.retry, actions),
    h("p", { class: "meta" }, `${card.tries}. ${card.source}`),
    view.viewer.kind === "owner" && card.shotHref !== undefined ? h("p", { class: "meta" }, h("a", { href: card.shotHref }, "All phases of this shot")) : null,
    card.earlier.length === 0 ? null : h(
      "details",
      { class: "still-earlier" },
      h("summary", null, `Sent back before (${card.earlier.length})`),
      h("ul", { class: "still-earlier-list" }, card.earlier.map((item) => h(
        "li",
        null,
        h("img", { src: item.still.url, alt: `${card.shotId} still sent back on ${item.date}` }),
        h("p", { class: "read" }, `Sent back on ${item.date}: ${item.reason}`),
      ))),
    ),
  );
}

/**
 * Sources' still round (L-PROD 7.3): the line over the cards, then one card to a shot in plan order. A still a person can
 * pin a note to carries its anchor attributes, so the stage page puts L-F's region picker under it.
 */
export function stillsBlock(view: StudioStageView, block: StillsBlock, actions: StageScreenActions): HTMLElement {
  return h(
    "section",
    { class: "still-round", "aria-label": view.stage.id === "takes" ? "Held takes" : "Stills", "data-round": block.round === null ? null : block.round.version },
    h("p", { class: "still-round-line read" }, block.line),
    block.cards.length === 0 ? null : h("div", { class: "still-cards" }, block.cards.map((card) => stillCard(view, card, actions))),
  );
}
