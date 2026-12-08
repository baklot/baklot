import type { StudioShotsView } from "../../../../packages/pipeline/src/hosted/studio/shot-phases.ts";
import { h } from "../dom.ts";
import { shotStrip } from "../l-prod/phases.ts";
import { shotsPath } from "../paths.ts";
import { stagePath } from "../stage/head.ts";

export function shotsScreen(view: StudioShotsView): HTMLElement {
  const path = shotsPath(view.productionId);
  const filter = (value: StudioShotsView["filter"], label: string) => h("a", {
    class: "button", href: value === "all" ? path : `${path}?filter=waiting`, "aria-current": view.filter === value ? "page" : undefined,
  }, label, value === "waiting" ? h("span", { class: "filter-count num" }, String(view.waiting.shots)) : null);
  const count = view.waiting.shots;
  return h("div", { class: "shots-page frame-content" },
    h("header", { class: "page-head glass-pane shots-head" },
      h("h1", { tabindex: "-1" }, "Shots"), h("p", { class: "stage-purpose" }, "Every shot across its phases."),
      view.accepted ? h("div", { class: "waiting-summary", "data-waiting-shots": count },
        count === 0 ? h("p", { class: "waiting-lead" }, "Nothing waits for you.") : h("p", { class: "waiting-lead" },
          h("span", { class: "stamp", "data-status": "waiting_human" }, "Waiting for you"),
          h("span", { class: "waiting-count" }, h("span", { class: "num" }, String(count)), count === 1 ? " shot" : " shots")),
        count === 0 ? null : h("ul", { class: "waiting-items" }, view.waiting.items.map((item) => h("li", null,
          h("a", { href: item.href }, item.label), h("span", { class: "waiting-n num" }, String(item.count)), h("span", { class: "waiting-where" }, item.stage.label))))) : null,
      view.accepted ? h("nav", { class: "shots-filter", "aria-label": "Show" }, filter("all", "All shots"), filter("waiting", "Waiting for you")) : null),
    !view.accepted ? h("p", { class: "frame-notice glass-pane" }, "Shots appear here once you accept the ", h("a", { href: stagePath(view.productionId, "shot-plan") }, "Shot list"), ".")
     : h("section", { class: "glass-page shots-list", "aria-label": view.filter === "waiting" ? "Shots waiting for you" : "All shots" },
      view.shots.length === 0 ? h("p", { class: "notes-empty" }, view.filter === "waiting" ? "Nothing waits for you." : "No shots on this list.")
       : h("ol", { class: "shot-rows" }, view.shots.map((row) => h("li", { class: "shot-row", "data-shot": row.shotId, "data-waiting": row.waiting > 0 },
        h("div", { class: "shot-row-head" }, h("a", { class: "shot-row-link", href: row.href },
          h("span", { class: "shot-row-id code" }, row.shotId), h("span", { class: "shot-row-shows" }, row.shows)),
          shotFacts([["Scene", row.scene], ["Seconds", row.seconds], ["Source", row.source]])),
        shotStrip(row.shotId, row.phases))))));
}

export function shotFacts(pairs: readonly (readonly [string, string])[]): HTMLElement {
  return h("dl", { class: "shot-facts" }, pairs.map(([label, value]) =>
    h("div", null, h("dt", null, label), h("dd", { class: label === "Scene" || label === "Line" ? "code" : null }, value))));
}
