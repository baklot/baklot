/**
 * A production's Shared page (L-ASSETS section 5.6, the mock's Shared workspace page), in the production's frame: where
 * the production sits, as the path of projects above it; what it takes from each of them that shares something, nearest
 * last, each asset with the version it takes, where it has verifiably been used and anything waiting on it; and what the
 * production adds of its own.
 */

import type { StudioProductionFrameView } from "../api.ts";
import {
  OWN_PROJECT_ID, acceptedVersion, assetPath, joinWords, projectPath,
  type ProductionSharedView, type SharedProject, type SharedTaken,
} from "../api-shared.ts";
import { h, type Child } from "../dom.ts";
import { workspaceHead } from "../review/notes-calls.ts";
import { ruleRow } from "../stage/blocks.ts";
import { stagePath } from "../stage/head.ts";

/** A project as a group's heading names it: the person's own work in lower case, as the sentence it ends reads. */
function fromName(project: SharedProject): string {
  return project.projectId === OWN_PROJECT_ID ? "your own work" : project.title;
}

/**
 * One shared asset as this production takes it: its link, the version it takes and what waits on it, the stages that
 * used it, a version waiting for the owner's call, a newer accepted version of a released production, and a withdrawn grant.
 */
function takenRow(taken: SharedTaken, view: ProductionSharedView): HTMLElement {
  const accepted = acceptedVersion(taken.state);
  const status = taken.state.kind === "waiting" && accepted === null ? "Waiting for your call." : taken.state.kind === "sent_back" && accepted === null ? "Sent back." : "";
  const tail = [status, taken.usedOn.length === 0 && taken.version !== null ? "No verified uses recorded." : ""].filter((words) => words !== "").join(" ");
  return h(
    "li",
    null,
    h("p", null, taken.link ? h("a", { href: assetPath(taken.asset) }, taken.name) : taken.name, taken.version === null ? null : ` · version ${taken.version}`, tail === "" ? null : ` · ${tail}`),
    taken.usedOn.length === 0
      ? null
      : h("p", null, "Used on ", taken.usedOn.map((stage, index) => [index === 0 ? null : ", ", h("a", { href: stagePath(view.productionId, stage.id) }, stage.label)])),
    taken.state.kind === "waiting" && accepted !== null ? h("p", null, `Version ${taken.state.version} is waiting for your call.`) : null,
    view.released && accepted !== null && taken.version !== null && accepted > taken.version ? h("p", null, "A newer version is accepted.") : null,
    taken.state.kind === "withdrawn" ? h("p", null, `Uses a rights grant that was withdrawn on ${taken.state.on}.`) : null,
  );
}

export function productionSharedScreen(frame: StudioProductionFrameView, view: ProductionSharedView): HTMLElement {
  const links = view.partOf.map((project, index) => [index === 0 ? null : h("span", { class: "sep", "aria-hidden": "true" }, "/"), h("a", { href: projectPath(project.projectId) }, project.title)]);
  const where = h("div", { class: "rules" }, ruleRow("Part of", h("span", { class: "path-links" }, links)));
  const groups = view.groups.filter((group) => group.assets.length > 0);
  const page = (lead: string | null, ...content: Child[]): HTMLElement =>
    h("div", { class: "frame-content assets-page" }, workspaceHead(frame, "Shared", lead), h("div", { class: "glass-pane page-list" }, where, content));
  const adds = (): Child[] => [
    h("h2", null, `This ${view.noun} adds`),
    view.adds.length === 0 ? h("p", null, "Nothing yet.") : h("div", { class: "rules" }, view.adds.map((add) => ruleRow(add.label, add.text))),
  ];
  // With nothing inherited, the page keeps its one line, and still lists what the production adds of its own.
  if (groups.length === 0) return page(null, h("p", null, `Nothing is shared with this ${view.noun} yet.`), view.adds.length === 0 ? null : adds());

  const continuity = view.continuity;
  const named = groups.map((group) => (continuity !== null && group.from.projectId === continuity.projectId ? `the ${continuity.kind}` : fromName(group.from)));
  return page(
    `What this ${view.noun} takes from ${joinWords(named)}, and what it adds.`,
    groups.map((group) => [
      h(
        "div",
        { class: "part-head shared-from" },
        h("h2", null, "From ", h("a", { href: projectPath(group.from.projectId) }, fromName(group.from))),
        group.from.kind === "client" ? null : h("p", { class: "meta" }, group.from.kindWord),
      ),
      h("ul", { class: "ruled text-rows" }, group.assets.map((taken) => takenRow(taken, view))),
    ]),
    adds(),
  );
}
