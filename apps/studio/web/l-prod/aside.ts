import type { StudioBlock, StudioStageView } from "../api.ts";
import { type Child, h, replaceChildren } from "../dom.ts";
import { shotContract, shotState } from "./blocks.ts";

type ShotDetails = Extract<StudioBlock, { readonly type: "shot-details" }>;
type ShotDetail = ShotDetails["shots"][number];

/** The words of the aside before a clip is selected (the mock's `#shot-aside`). */
export const SELECT_A_CLIP = "Select a clip in the timeline to see what its shot has to show.";
const NO_READ = "No read yet.";

/** What the player sends when a person selects a clip: the clip's item id is the shot's id on the takes reel. */
interface SelectDetail {
  readonly kind?: unknown;
  readonly item?: unknown;
}

/** The shot a `player:select` names, or null when the selection is not a clip of a shot the block carries. */
export function selectedShot(detail: unknown, shots: readonly ShotDetail[]): ShotDetail | null {
  if (detail === null || typeof detail !== "object") return null;
  const { kind, item } = detail as SelectDetail;
  if (kind !== "timeline" || typeof item !== "string") return null;
  return shots.find((shot) => shot.shotId === item) ?? null;
}

function shotBody(view: StudioStageView, shot: ShotDetail): Child[] {
  return [
    h("h3", null, `${shot.shotId}: what the shot has to show`),
    shot.still === null ? null : h("figure", { class: "still-frame" },
      h("img", { src: shot.still.url, alt: `${shot.shotId} still` }),
      h("figcaption", { class: "viewer-caption" }, "The approved still")),
    shotContract(shot.contract),
    shot.checks.length === 0 ? null : [h("h4", null, "What the checks found"), h("ul", { class: "shot-checks" }, shot.checks.map((line) => h("li", null, line)))],
    h("h4", null, "What the picture reviewer read"),
    h("p", { class: "read" }, shot.read ?? NO_READ),
    shotState(view, shot.stamp, shot.word, shot.line),
    h("p", { class: "meta" }, shot.tries),
  ];
}

/**
 * Shot review's aside (L-PROD 7.3, the mock's `div.shot-aside#shot-aside`): what the selected clip's shot has to show,
 * fed by the `shot-details` block. It follows the `player:select` the stage's player sends, so it is a live region the
 * person's selection drives, and it says how to fill it until a clip is selected.
 */
export function shotAside(view: StudioStageView, block: ShotDetails, player: HTMLElement): HTMLElement {
  const aside = h("div", { class: "shot-aside glass-page", id: "shot-aside", "aria-live": "polite" }, h("p", null, SELECT_A_CLIP));
  player.addEventListener("player:select", (event) => {
    const shot = selectedShot((event as CustomEvent<unknown>).detail, block.shots);
    if (shot === null) replaceChildren(aside, h("p", null, SELECT_A_CLIP));
    else replaceChildren(aside, shotBody(view, shot));
  });
  return aside;
}
