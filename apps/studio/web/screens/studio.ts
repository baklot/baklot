import type { StudioGateView, StudioHomeItem, StudioHomeList } from "../../../../packages/pipeline/src/hosted/studio/views.ts";
import { drawnStatus, stamp } from "./parts.ts";
import { h } from "../dom.ts";

/** Screen 5, the studio home: each production as a strip with its script, plan, gates and greenlight. */
export function studioScreen(list: StudioHomeList): HTMLElement {
  const head = h(
    "div",
    { class: "board-head" },
    h("h1", null, "Studio"),
    h("a", { class: "button primary", href: "/studio/new", "data-primary": true }, "New production"),
  );
  if (list.items.length === 0) return h("div", { class: "studio" }, head, h("p", { class: "empty" }, "No studio productions yet."));
  return h(
    "div",
    { class: "studio" },
    head,
    h(
      "div",
      { class: "strip-head", "aria-hidden": "true" },
      h("span"),
      h("span", null, "Production"),
      h("span", null, "Script"),
      h("span", null, "Plan"),
      h("span", null, "Plan gate"),
      h("span", null, "Board gate"),
      h("span", null, "Greenlight"),
    ),
    h("ol", { class: "strips" }, list.items.map(strip)),
  );
}

function strip(item: StudioHomeItem): HTMLElement {
  return h(
    "li",
    { class: "strip", "data-status": drawnStatus(item.planGate.status) },
    h("span", { class: "tab", "aria-hidden": "true" }),
    h(
      "div",
      { class: "prod" },
      h("h2", null, h("a", { href: `/studio/${encodeURIComponent(item.productionId)}/pages` }, item.title)),
      h("p", { class: "pid" }, item.productionId),
    ),
    h(
      "dl",
      { class: "fields" },
      field("Script", `revision ${item.scriptRevision}`),
      field("Plan", item.planRevision === null ? "none yet" : `revision ${item.planRevision}`),
      field("Plan gate", planGateCell(item.planGate)),
      field("Board gate", stamp(item.boardGate.status)),
      field("Greenlight", stamp(item.greenlight.status)),
    ),
  );
}

/** The plan gate's stamp, and beside it the agent row's line (screen 5 with the agent row). */
function planGateCell(gate: StudioGateView): HTMLElement {
  return h("span", { class: "plan-gate-cell" }, stamp(gate.status), gate.agent === null ? null : h("span", { class: "agent-note", "data-agent-state": gate.agent.state }, gate.agent.text));
}

function field(term: string, value: Node | string): HTMLElement {
  return h("div", null, h("dt", null, term), h("dd", null, value));
}
