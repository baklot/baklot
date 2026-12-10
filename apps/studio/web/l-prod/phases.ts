import type { StudioShotOfferRow, StudioShotPhase } from "../../../../packages/pipeline/src/hosted/studio/shot-phases.ts";
import { api, type StudioLineLink } from "../api.ts";
import { h, replaceChildren } from "../dom.ts";
import { requestPath } from "../paths.ts";
import { changeRefusal, stageRefusal } from "../refusals.ts";
import { linkedLine } from "../stage/head.ts";

export type ShotEdit = {
  readonly productionId: string;
  readonly mode: { readonly kind: "note"; readonly candidateId: string; readonly viewDigest: string; readonly reload: () => Promise<void> }
    | { readonly kind: "change"; readonly artifactId: string; readonly baseRevision: number; readonly csrf: string; readonly go: (path: string) => void };
  readonly hold: string | null;
};

/** The same words and status stamp as the opened phase; only the waiting word leads to a call. */
export function phaseState(phase: StudioShotPhase, linkWaiting: boolean): HTMLElement {
  const stamp = h("span", { class: "stamp", "data-status": phase.stamp }, phase.word);
  return h("p", { class: "phase-state" }, linkWaiting && phase.waiting !== null
    ? h("a", { class: "phase-act", href: phase.waiting.href, "aria-label": phase.waiting.label }, stamp) : stamp);
}

/** Sketch and Still first, the chosen elements in the middle, and the Take at the other end, as on the approved shot strip. */
export function shotStrip(shotId: string, phases: readonly StudioShotPhase[], options: {
  readonly phaseLinks?: boolean;
  readonly remove?: (phase: StudioShotPhase) => HTMLButtonElement;
} = {}): HTMLElement {
  const cell = (phase: StudioShotPhase) => h(
    "div", { class: "phase-cell", role: "listitem", "data-kind": phase.kind, "data-element": phase.element, "data-state": phase.state, "data-waiting": phase.waiting?.what },
    phase.kind === "chosen" ? null : h("div", { class: phase.thumb === null ? "phase-pic is-empty" : "phase-pic", "aria-hidden": phase.thumb === null ? "true" : undefined },
      phase.thumb === null ? null : h("img", { src: phase.thumb.url, alt: `${shotId} ${phase.label.toLowerCase()}`, width: 320, height: 180, loading: "lazy" })),
    h("p", { class: "phase-label" }, options.phaseLinks ? h("a", { href: `#phase-${phase.element}` }, phase.label) : phase.label),
    phaseState(phase, !options.phaseLinks),
    phase.reason === null ? null : h("p", { class: "phase-reason" }, phase.reason),
    phase.state === "held" || phase.state === "failed" || phase.state === "stale" ? h("p", { class: "phase-reason" }, phase.line) : null,
    phase.price === null ? null : h("p", { class: "phase-price" }, phase.price.line),
    phase.kind === "chosen" ? options.remove?.(phase) : null,
  );
  return h("div", { class: "shot-strip", role: "list", "aria-label": `${shotId} phases` },
    phases.filter((phase) => phase.kind === "fixed").map(cell),
    h("div", { class: "strip-chosen", role: "none" }, phases.filter((phase) => phase.kind === "chosen").map(cell)),
    phases.filter((phase) => phase.kind === "picture").map(cell));
}

/** Owns only the local composer. Its submit uses the existing proposal note or change-quote route. */
export function shotEditor(shotId: string, offered: readonly StudioShotOfferRow[], edit: ShotEdit) {
  const composer = h("div", { class: "shot-composer" });
  const disclosure = h("details", { class: "shot-add" });
  const prepare = (operation: "Add" | "Remove", label: string, opener: HTMLElement) => {
    disclosure.open = false;
    const id = `shot-edit-${edit.mode.kind}-${shotId}`;
    const ask = `${operation} ${label}`;
    const prefix = `${shotId}: ${ask}.`;
    const text = h("textarea", { id, rows: 2, maxlength: Math.max(0, 1999 - [...prefix].length), name: "text" });
    const submit = h("button", { class: "lit", type: "submit" }, edit.mode.kind === "note" ? "Pin note" : "Change");
    const cancel = h("button", { class: "quiet", type: "button" }, "Cancel");
    const alert = h("p", { class: "call-alert", role: "alert", hidden: true });
    const form = h("form", { class: "shot-edit-form", "data-action": edit.mode.kind === "note" ? "shot-note" : "shot-change" },
      h("p", { class: "composer-pin" }, prefix), h("label", { for: id }, "What should change?"), text,
      h("div", { class: "toolbar" }, submit, cancel), alert);
    const say = (line: string, links: readonly StudioLineLink[] = []) => {
      replaceChildren(alert, linkedLine(line, links));
      alert.hidden = false;
      submit.disabled = false;
    };
    cancel.addEventListener("click", () => {
      composer.replaceChildren();
      if (operation === "Add") disclosure.open = true;
      opener.focus();
    });
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (edit.hold !== null) return;
      submit.disabled = true;
      alert.hidden = true;
      const body = [prefix, text.value.trim()].filter(Boolean).join("\n");
      const mode = edit.mode;
      if (mode.kind === "note") {
        void api.pinCandidateNote(edit.productionId, "shot-plan", { candidateId: mode.candidateId, viewDigest: mode.viewDigest, body })
          .then(() => mode.reload()).catch((error: unknown) => say(stageRefusal(error)));
        return;
      }
      void api.quoteChange(mode.csrf, edit.productionId, { stageId: "shot-plan", artifactId: mode.artifactId, baseRevision: mode.baseRevision, text: body })
        .then((result) => result.kind === "quoted" ? mode.go(requestPath(edit.productionId, "shot-plan", result.requestId)) : say(result.line, result.links))
        .catch((error: unknown) => say(changeRefusal(error)));
    });
    composer.replaceChildren(form);
    text.focus();
  };
  const menu = [...offered].sort((a, b) => Number(b.available) - Number(a.available));
  disclosure.append(h("summary", null, "Add"), h("div", { class: "add-panel" },
    edit.hold === null ? null : h("p", { class: "phase-line" }, edit.hold),
    h("ul", { class: "add-offer" }, menu.map((item) => {
      const label = h("span", { class: "add-label" }, item.label);
      const sentence = h("span", { class: "add-sentence" }, item.sentence);
      if (!item.available) return h("li", { class: "add-unavailable" }, label, sentence, h("span", { class: "add-why" }, item.why));
      const button = h("button", { class: "add-choice", type: "button", disabled: edit.hold !== null, "data-add-element": item.element },
        label, sentence, item.price === null ? null : h("span", { class: "add-price" }, item.price));
      button.addEventListener("click", () => prepare("Add", item.label, button));
      return h("li", null, button);
    }))));
  return {
    add: offered.length === 0 ? null : disclosure,
    composer,
    remove: (phase: StudioShotPhase) => {
      const button = h("button", { type: "button", class: "quiet phase-remove", disabled: edit.hold !== null, "aria-label": `Remove ${phase.label} from ${shotId}` }, "Remove");
      button.addEventListener("click", () => prepare("Remove", phase.label, button));
      return button;
    },
  };
}
