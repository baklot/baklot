import type { StudioShotFloorPlan, StudioShotPhaseDetail, StudioShotView } from "../../../../packages/pipeline/src/hosted/studio/shot-phases.ts";
import { h, svg } from "../dom.ts";
import { shotContract } from "../l-prod/blocks.ts";
import { phaseState, shotEditor, shotStrip } from "../l-prod/phases.ts";
import { shotsPath } from "../paths.ts";
import { stagePath } from "../stage/head.ts";
import { shotFacts } from "./shots.ts";

/** The contract stores positions in metres, not a room size. Fit the diagram to those positions without inventing walls. */
function floorPlan(shot: string, diagram: StudioShotFloorPlan): HTMLElement {
  const marks = [diagram.camera.at, ...(diagram.camera.to === undefined ? [] : [diagram.camera.to]),
    ...diagram.subjects.flatMap(({ at, path }) => [at, ...(path?.map((mark) => mark.to) ?? [])])];
  const left = Math.min(...marks.map(([x]) => x));
  const right = Math.max(...marks.map(([x]) => x));
  const top = Math.min(...marks.map(([, y]) => y));
  const bottom = Math.max(...marks.map(([, y]) => y));
  // Normalize very large ranges before subtracting. Both axes share a scale, so screen direction stays readable.
  const unit = Math.max(Math.abs(left), Math.abs(right), Math.abs(top), Math.abs(bottom), 1);
  const extent = Math.max(right / unit - left / unit, bottom / unit - top / unit, 1 / unit);
  const at = ([x, y]: readonly [number, number]): [number, number] => [32 + (x / unit - left / unit) / extent * 256, 32 + (y / unit - top / unit) / extent * 256];
  const ns = "http://www.w3.org/2000/svg";
  const root = document.createElementNS(ns, "svg");
  root.setAttribute("viewBox", "0 0 320 320");
  root.setAttribute("class", "floor-plan");
  root.setAttribute("role", "img");
  root.setAttribute("aria-label", `Floor plan of ${shot}`);
  const mark = (tag: string, attrs: Record<string, string | number>, text?: string) => {
    const item = document.createElementNS(ns, tag);
    for (const [key, value] of Object.entries(attrs)) item.setAttribute(key, String(value));
    if (text !== undefined) item.textContent = text;
    root.append(item);
  };
  for (let offset = 32; offset <= 288; offset += 32) {
    mark("line", { class: "plan-grid", x1: 0, x2: 320, y1: offset, y2: offset });
    mark("line", { class: "plan-grid", x1: offset, x2: offset, y1: 0, y2: 320 });
  }
  const [cx, cy] = at(diagram.camera.at);
  const [from, to] = [diagram.subjects.find(({ id }) => id === diagram.axis?.a), diagram.subjects.find(({ id }) => id === diagram.axis?.b)];
  if (from !== undefined && to !== undefined) {
    const [x1, y1] = at(from.at), [x2, y2] = at(to.at);
    mark("line", { class: "plan-axis", x1, y1, x2, y2 });
  }
  if (diagram.camera.to !== undefined) {
    const [x2, y2] = at(diagram.camera.to);
    mark("line", { class: "plan-aim", x1: cx, y1: cy, x2, y2 });
  }
  diagram.subjects.forEach((subject, index) => {
    const [x, y] = at(subject.at);
    if (subject.path?.length) mark("polyline", { class: "plan-path", points: [subject.at, ...subject.path.map((step) => step.to)].map((point) => at(point).join(",")).join(" ") });
    mark("circle", { class: "plan-subject", cx: x, cy: y, r: 10 });
    mark("text", { class: "plan-key", x, y, "text-anchor": "middle", "dominant-baseline": "central" }, String(index + 1));
  });
  mark("rect", { class: "plan-camera", x: cx - 8, y: cy - 6, width: 16, height: 12, rx: 2 });
  const position = ([x, y]: readonly [number, number]) => `(${x}, ${y}) m`;
  return h("figure", { class: "plan-figure" }, root, h("figcaption", { class: "plan-key-list" },
    h("ol", null, diagram.subjects.map((subject, index) => h("li", null,
      h("span", { class: "plan-key-mark", "aria-hidden": "true" }, String(index + 1)), `${subject.label} ${position(subject.at)}`,
      subject.path?.length ? h("ul", null, subject.path.map(({ atFrame, to }) => h("li", null, `Frame ${atFrame}: ${position(to)}`))) : null))),
    h("p", null, `Camera ${position(diagram.camera.at)}${diagram.camera.to === undefined ? "" : ` toward ${position(diagram.camera.to)}`}`),
    diagram.axis === null || from === undefined || to === undefined ? null : h("p", null, `Axis of action: ${from.label} to ${to.label}. Camera on the ${diagram.axis.side}.`),
    diagram.crossesLine ? h("p", null, "Crosses the line of action.") : null));
}

function phaseOutput(shotId: string, phase: StudioShotPhaseDetail): HTMLElement | null {
  const output = phase.output;
  if (output === null) return null;
  switch (output.kind) {
    case "image": return h("figure", { class: "viewer phase-viewer" }, h("img", { class: "frame", src: output.media.url, alt: `${shotId} ${phase.label.toLowerCase()}`, width: 960, height: 540, loading: "lazy" }));
    case "video": return h("figure", { class: "viewer phase-viewer" }, h("video", { class: "frame", src: output.media.url,
      controls: true, playsinline: true, preload: "metadata", "aria-label": `${shotId} ${phase.label.toLowerCase()}` }));
    case "rows": return shotContract(output.rows);
    case "text": return h("div", { class: "words-only" }, h("p", { class: "code" }, shotId), h("p", { class: "read" }, output.text));
    case "plan": return floorPlan(shotId, output.diagram);
  }
}

export function shotScreen(view: StudioShotView, csrf: string, go: (path: string) => void): HTMLElement {
  const shot = view.shot;
  const edit = shotEditor(shot.shotId, view.add, { productionId: view.productionId, hold: view.change.hold,
    mode: { kind: "change", artifactId: view.change.artifactId, baseRevision: view.change.baseRevision, csrf, go } });
  const nav = h("nav", { class: "shot-nav", "aria-label": "Shots" }, h("a", { href: shotsPath(view.productionId) }, "All shots"),
    shot.previous === null ? null : h("a", { rel: "prev", href: shotsPath(view.productionId, shot.previous) }, "Previous ", h("span", { class: "code" }, shot.previous)),
    shot.next === null ? null : h("a", { rel: "next", href: shotsPath(view.productionId, shot.next) }, "Next ", h("span", { class: "code" }, shot.next), svg("chevron")));
  const contract = h("details", { class: "contract-fold", open: matchMedia("(min-width: 1101px)").matches },
    h("summary", null, h("h2", { id: "shot-contract-h" }, "What the shot must do")), shotContract(shot.contract));
  const phases = view.phases.map((phase) => {
    const id = `phase-${phase.element}`;
    const output = phaseOutput(shot.shotId, phase);
    const href = phase.waiting?.href ?? stagePath(view.productionId, phase.stage.id);
    return h("section", { id, class: "phase-section glass-pane has-edge", "data-status": phase.stamp, "data-element": phase.element, "data-state": phase.state, "aria-labelledby": `${id}-h`, tabindex: "-1" },
      h("div", { class: "phase-section-head" }, h("h2", { id: `${id}-h` }, phase.label), phaseState(phase, false)),
      h("div", { class: output === null ? "phase-section-body" : "phase-section-body has-output", "data-output": phase.output?.kind },
        output === null ? null : h("div", { class: "phase-output" }, output),
        h("div", { class: "phase-facts" }, phase.output?.kind === "text" ? null : h("p", { class: "phase-line" }, phase.line),
          phase.reason === null ? null : h("blockquote", { class: "phase-reason read" }, phase.reason),
          phase.price === null ? null : h("p", { class: "phase-price" }, phase.price.line),
          phase.checks.length === 0 ? null : h("div", { class: "phase-checks" }, h("h3", null, "Checks"), h("ul", null, phase.checks.map((check) =>
            h("li", null, h("span", null, check.label), h("span", { class: "stamp", "data-status": check.stamp }, check.word))))),
          h("div", { class: "toolbar" }, h("a", { class: phase.waiting === null ? "button" : "button lit", href }, phase.waiting?.label ?? `Open ${phase.stage.label}`),
            phase.kind === "chosen" ? edit.remove(phase) : null))));
  });
  return h("div", { class: "shot-page", "data-shot": shot.shotId },
    h("header", { class: "shot-head glass-pane has-edge", "data-status": shot.waiting > 0 ? "waiting_human" : "pending" }, nav,
      h("h1", { tabindex: "-1", class: "code" }, shot.shotId), h("p", { class: "shot-shows read" }, shot.shows),
      shotFacts([["Scene", shot.scene], ["Seconds", shot.seconds], ["Source", shot.source]]), shotStrip(shot.shotId, view.phases, { phaseLinks: true })),
    h("div", { class: "shot-body" }, h("div", { class: "shot-phases" }, phases),
      h("aside", { class: "shot-phase-aside glass-pane", "aria-labelledby": "shot-contract-h" }, contract,
        h("div", { class: "aside-add" }, edit.add, edit.composer))));
}
