import type { PlaceHooks } from "../focus-carry.ts";
import type { StudioProductionFrameView } from "../api.ts";
import { h } from "../dom.ts";
import { STUDIO_AUX_LINKS, type StudioAuxLink } from "./aux.ts";
import { openAllStages } from "./dialogs.ts";
import { dayWords } from "../stage/records.ts";
import { followOnLine, type StudioPauseHooks } from "./pause.ts";

/**
 * The production's frame: the ten phases down the left and the work to their right. `content` is what the page shows in
 * the work column (a stage, a proposal, or the list of stages when the address names none). A paused production says so
 * over every page of it, except Review waiting work, whose own head says it (`showPaused` false). An active production
 * whose approved work set more going says how much waits, over every page of it, with its owner's Pause and review.
 */
export function frameShell(frame: StudioProductionFrameView, stageId: string | null, content: HTMLElement, showPaused: boolean, pause: StudioPauseHooks): HTMLElement {
  return h("div", { class: "shell" }, rail(frame, stageId), h("div", { class: "work", id: "work" }, importedLine(frame), frame.paused && showPaused ? pausedLine(frame) : null, followOnLine(frame, pause), content));
}

/** What every page of an imported production says first: where it came from, and that nothing on it can change or spend. */
export function importedLine(frame: StudioProductionFrameView): HTMLElement | null {
  const imported = "imported" in frame ? frame.imported : undefined;
  if (imported === undefined) return null;
  return h("p", { class: "import-banner glass-pane", "data-imported": true }, `Imported from ${imported.sourceWords} on ${dayWords(imported.importedAt)}. Nothing here can change or spend. A call you make here records your review and starts nothing.`);
}

/**
 * A paused production's line: the Held stamp, what the pause means, and for the owner alone the way to the work that
 * waits. A member reads the status only: Review waiting work is the owner's, and nothing of what waits reaches them.
 */
export function pausedLine(frame: StudioProductionFrameView): HTMLElement {
  const owner = frame.viewer.kind === "owner";
  return h(
    "p",
    { class: "paused-line glass-pane has-edge", "data-status": "held", "data-paused": true, role: "status" },
    h("span", { class: "stamp", "data-status": "held" }, "Production paused"),
    h("span", null, owner ? "Nothing on it starts until you resume it." : "Nothing on it starts until its owner resumes it."),
    owner ? h("a", { href: `/studio/${encodeURIComponent(frame.productionId)}/resume` }, "Review waiting work") : null,
  );
}

/**
 * The rail: Close phases (the drawer's, at narrow widths), All stages, then each phase as a disclosure of its stages, open
 * for the phase of the stage shown. Each stage link carries its status mark; the word is for assistive technology.
 */
export function rail(frame: StudioProductionFrameView, stageId: string | null, links: readonly StudioAuxLink[] = STUDIO_AUX_LINKS): HTMLElement {
  const close = h("button", { type: "button", class: "quiet close-rail", "data-focus-key": "close-rail" }, "Close phases");
  close.addEventListener("click", () => setRailOpen(false, true));
  const all = h("button", { type: "button", class: "all-stages", "data-focus-key": "all-stages" }, "All stages");
  all.addEventListener("click", () => openAllStages(frame));
  const shots = !("shots" in frame) || frame.shots === undefined ? null : h("div", { class: "rail-links", "aria-label": "Shots" },
    h("a", { href: frame.shots.href, "aria-current": location.pathname === frame.shots.href || location.pathname.startsWith(`${frame.shots.href}/`) ? "page" : undefined },
      frame.shots.waiting === 0 ? "Shots" : `Shots · ${frame.shots.waiting} waiting`));
  const phases = frame.phases.map((phase) => h(
    "details",
    { class: "rail-links", "aria-label": phase.name, open: phase.stages.some((stage) => stage.id === stageId) },
    h("summary", null, h("span", { class: "rail-number" }, phase.number), phase.name),
    phase.stages.map((stage) => h(
      "a",
      { href: `/studio/${encodeURIComponent(frame.productionId)}/${encodeURIComponent(stage.id)}`, "aria-current": stage.id === stageId ? "page" : undefined },
      h("span", { class: "stamp rail-stamp", "data-status": stage.stamp }, h("span", { class: "visually-hidden" }, stage.word)),
      h("span", { class: "rail-label" }, stage.label),
    )),
  ));
  const visible = links.filter((link) => link.for === "everyone" || frame.viewer.kind === "owner"
    || (link.for === "owner-and-delegate" && frame.viewer.kind === "member" && frame.viewer.role === "delegate"));
  const group = (name: StudioAuxLink["group"]) => visible.filter((link) => link.group === name)
    .sort((a, b) => a.order - b.order)
    .map((link) => {
      const href = `/studio/${encodeURIComponent(frame.productionId)}/${link.path}`;
      return h("a", { href, "aria-current": window.location.pathname === href ? "page" : undefined }, link.label);
    });
  const notes = group("notes");
  const workspace = group("workspace");
  const checkpoints = group("checkpoints");
  const current = (link: HTMLElement) => link.getAttribute("aria-current") === "page";
  const checkpointSection = checkpoints.length === 0 ? null : h("details",
    { class: "rail-links", "aria-label": "Checkpoints", open: checkpoints.some(current) },
    h("summary", null, "Checkpoints"), checkpoints);
  const workspaceSection = workspace.length === 0 && checkpointSection === null ? null : h("details",
    { class: "rail-links", "aria-label": "Workspace", open: workspace.some(current) || checkpoints.some(current) },
    h("summary", null, "Workspace"), workspace, checkpointSection);
  const aux = notes.length === 0 && workspaceSection === null ? null : h("div", { class: "aux" },
    notes.length === 0 ? null : h("div", { class: "rail-links", "aria-label": "Library and notes" }, notes),
    workspaceSection);
  return h("nav", { class: "rail glass-rail", id: "rail", "aria-label": "Phases" }, h("div", { class: "rail-scroll" }, close, all, shots, h("div", { class: "phase-list" }, phases), aux));
}

/** Wires the top bar's Phases toggle: at 700px and below the rail is a drawer it opens and closes. */
export function bindPhasesToggle(toggle: HTMLButtonElement): void {
  toggle.addEventListener("click", () => setRailOpen(toggle.getAttribute("aria-expanded") !== "true", false));
}

/** Escape closes an open drawer and returns focus to the toggle. A dialog's own Escape is the dialog's. */
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || document.querySelector("dialog[open]") !== null) return;
  if (document.querySelector(".rail.open") !== null) setRailOpen(false, true);
});

function setRailOpen(open: boolean, focusToggle: boolean): void {
  const toggle = document.querySelector<HTMLButtonElement>(".phase-toggle");
  document.getElementById("rail")?.classList.toggle("open", open);
  toggle?.setAttribute("aria-expanded", String(open));
  if (open) document.querySelector<HTMLElement>("#rail .close-rail")?.focus({ preventScroll: true });
  else if (focusToggle) toggle?.focus({ preventScroll: true });
}

/**
 * What a page drawn in place has to carry for the rail, taken before the draw: whether the Phases drawer is open and how far its pane
 * is scrolled. After the draw the drawer is opened again and the pane scrolled back, and the control focus returns to is kept inside the
 * pane's view by moving the pane, never the page.
 */
export function railPlace(): PlaceHooks {
  const rail = document.getElementById("rail");
  const open = rail?.classList.contains("open") === true;
  const scrolled = rail?.querySelector(".rail-scroll")?.scrollTop ?? 0;
  return {
    reopen: () => {
      const next = document.getElementById("rail");
      if (open) {
        next?.classList.add("open");
        document.querySelector(".phase-toggle")?.setAttribute("aria-expanded", "true");
      }
      const pane = next?.querySelector(".rail-scroll");
      if (pane instanceof HTMLElement) pane.scrollTop = scrolled;
    },
    focused: (element) => {
      const pane = element.closest(".rail-scroll");
      if (!(pane instanceof HTMLElement)) return;
      const inner = element.getBoundingClientRect();
      const outer = pane.getBoundingClientRect();
      if (inner.top < outer.top) pane.scrollTop -= outer.top - inner.top;
      else if (inner.bottom > outer.bottom) pane.scrollTop += inner.bottom - outer.bottom;
    },
  };
}
