import { api, ApiError, type StudioStageMeasurement, type StudioStageRead, type StudioStageView } from "../api.ts";
import { h } from "../dom.ts";
import { stageRefusal } from "../refusals.ts";
import type { StageScreenActions } from "../screens/stage.ts";
import { linkedLine } from "./head.ts";

/** Check the cut again's button, and what it says while a press is sent. */
export const CHECK_THE_CUT_AGAIN = "Check the cut again";
export const CHECKING_THE_CUT = "Checking the cut now.";

/**
 * Check the cut again: the owner's offer, on Continuity and Cut review, to run the cut's free check once more after the
 * studio's tool for it changed. The server's line says what is offered, or why it waits while other work runs; only an
 * offer has the button. A press holds the button with aria-disabled, so it keeps the keyboard, sends the view digest and
 * the offer's digest once, and then reads the stage again: what the check found is the next read's to say, never the
 * press's. A refusal is said by that read; a press that got no answer says so here and gives the button back. What it
 * says under the button is scrolled into view, so a press made from the keyboard at the bottom edge still shows it.
 * Nothing else is asked for: no poll, no render.
 */
export function cutRecheck(view: StudioStageView, actions: StageScreenActions): HTMLElement | null {
  const recheck = view.viewer.kind === "owner" && "recheck" in view ? view.recheck ?? null : null;
  const stageId = view.stage.id;
  if (recheck === null || (stageId !== "continuity" && stageId !== "cut-review")) return null;
  const line = h("p", { class: "cut-recheck-line" }, recheck.line);
  if (recheck.state === "busy") return h("div", { class: "cut-recheck", "data-recheck": "busy" }, line);
  const button = h("button", { type: "button", class: "lit", "data-action": "recheck-cut", "data-focus-key": `recheck-cut:${recheck.digest}` }, CHECK_THE_CUT_AGAIN);
  const status = h("p", { class: "cut-recheck-status", role: "status" });
  const alert = h("p", { class: "call-alert", role: "alert", hidden: true });
  const host = h("div", { class: "cut-recheck", "data-recheck": "offered" }, line, h("div", { class: "toolbar" }, button), status, alert);
  button.addEventListener("click", () => {
    if (button.getAttribute("aria-disabled") === "true") return;
    button.setAttribute("aria-disabled", "true");
    alert.hidden = true;
    status.textContent = CHECKING_THE_CUT;
    status.scrollIntoView({ block: "nearest" });
    void api.recheckCut(view.productionId, stageId, { viewDigest: view.viewDigest, recheckDigest: recheck.digest }).then(
      () => (host.isConnected ? actions.reload() : undefined),
      (error: unknown) => {
        if (error instanceof ApiError) return host.isConnected ? actions.reload(stageRefusal(error)) : undefined;
        status.textContent = "";
        alert.textContent = stageRefusal(error);
        alert.hidden = false;
        button.removeAttribute("aria-disabled");
        alert.scrollIntoView({ block: "nearest" });
        return undefined;
      },
    );
  });
  return host;
}

/** The word a measurement's stamp carries. */
const TOOL_WORD: Readonly<Record<StudioStageMeasurement["status"], string>> = { passed: "Passed", held: "Held", failed: "Failed", pending: "Not measured" };

/** A tool's measurement: what it measured, its stamp and value, and the tool when its name is not the lead. */
function toolFinding(tool: StudioStageMeasurement): HTMLElement {
  return h(
    "li",
    { class: "finding" },
    h("div", { class: "finding-head" }, h("p", { class: "finding-lead" }, tool.lead), h("span", { class: "stamp", "data-status": tool.status }, TOOL_WORD[tool.status])),
    h("p", { class: "finding-value" }, tool.value),
    tool.tool === tool.lead ? null : h("p", { class: "finding-tool" }, tool.tool),
  );
}

/** An agent's read: waiting for its agent, or its read with its stamp and any answer. */
function agentRead(read: StudioStageRead): HTMLElement {
  if (read.waiting !== null) {
    return h("li", { class: "agent-read", "data-read-state": read.waiting.state }, h("p", { class: "agent-role" }, read.role), h("p", null, linkedLine(read.waiting.text, read.waiting.links)));
  }
  return h(
    "li",
    { class: "agent-read" },
    h("div", { class: "finding-head" }, h("p", { class: "agent-role" }, read.role), h("span", { class: "stamp", "data-status": read.status }, read.status === "pending" ? read.detail.decides === false && read.read !== "" ? "Does not decide" : "Not read yet." : read.status === "held" ? "Concern" : "No concerns")),
    h("p", { class: "read" }, read.read),
    read.answered === null ? null : h("p", { class: "answered" }, `Answered: ${read.answered}`),
  );
}

type EvidenceView = Pick<StudioStageView, "tools" | "agents"> & {
  readonly empty: Pick<StudioStageView["empty"], "tools" | "agents">;
};

/**
 * How it was checked: what tools measured and what agents read, in two lists that never mix. `offer` (Check the cut
 * again) sits above both, once.
 */
export function stageEvidence(view: EvidenceView, unchecked: string | null = null, details: HTMLElement | null = null, offer: HTMLElement | null = null): HTMLElement {
  return h(
    "section",
    { class: "stage-evidence glass-pane", "aria-labelledby": "ev-h" },
    h("h2", { id: "ev-h" }, "How it was checked"),
    offer,
    unchecked !== null && view.tools.length === 0 && view.agents.length === 0 ? h("p", { class: "evidence-empty" }, unchecked) : h(
      "div",
      { class: "evidence-cols" },
      h("div", { class: "evidence-tools" }, h("h3", null, "Measured by tools"), view.tools.length === 0 ? h("p", { class: "evidence-empty" }, view.empty.tools) : h("ul", null, view.tools.map(toolFinding))),
      h("div", { class: "evidence-agents" }, h("h3", null, "Read by agents"), view.agents.length === 0 ? h("p", { class: "evidence-empty" }, view.empty.agents) : h("ul", null, view.agents.map(agentRead))),
    ),
    details,
  );
}
