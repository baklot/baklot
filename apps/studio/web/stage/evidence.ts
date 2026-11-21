import type { StudioStageMeasurement, StudioStageRead, StudioStageView } from "../api.ts";
import { h } from "../dom.ts";
import { linkedLine } from "./head.ts";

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

/** How it was checked: what tools measured and what agents read, in two lists that never mix. */
export function stageEvidence(view: EvidenceView, unchecked: string | null = null, details: HTMLElement | null = null): HTMLElement {
  return h(
    "section",
    { class: "stage-evidence glass-pane", "aria-labelledby": "ev-h" },
    h("h2", { id: "ev-h" }, "How it was checked"),
    unchecked !== null && view.tools.length === 0 && view.agents.length === 0 ? h("p", { class: "evidence-empty" }, unchecked) : h(
      "div",
      { class: "evidence-cols" },
      h("div", { class: "evidence-tools" }, h("h3", null, "Measured by tools"), view.tools.length === 0 ? h("p", { class: "evidence-empty" }, view.empty.tools) : h("ul", null, view.tools.map(toolFinding))),
      h("div", { class: "evidence-agents" }, h("h3", null, "Read by agents"), view.agents.length === 0 ? h("p", { class: "evidence-empty" }, view.empty.agents) : h("ul", null, view.agents.map(agentRead))),
    ),
    details,
  );
}
