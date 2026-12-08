import type { StudioBlock } from "../api.ts";
import { h } from "../dom.ts";
import { genericBlock } from "../stage/blocks.ts";
import type { StudioClientStageModule } from "./generic.ts";
import { shotEditor, shotStrip, type ShotEdit } from "../l-prod/phases.ts";
import { loadShotsStyles } from "../shots-styles.ts";
import type { StudioCandidatePreview } from "../../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import type { StageScreenActions } from "../screens/stage.ts";
import type { SessionView, StudioStageView } from "../api.ts";

type ShotsBlock = Extract<StudioBlock, { readonly type: "shots" }>;

const SHOT_HEAD = ["Shot", "Scene", "Line", "Seconds", "Shows"] as const;

/** The shot list as a ledger: one row per shot in its order, each cell as the server sent it. */
function shotTable(block: ShotsBlock): HTMLElement {
  return h(
    "div",
    { class: "scrolltable" },
    h(
      "table",
      { class: "ledger shot-list" },
      h("thead", null, h("tr", null, SHOT_HEAD.map((cell) => h("th", { scope: "col" }, cell)))),
      h(
        "tbody",
        null,
        block.rows.map((row) =>
          h(
            "tr",
            null,
            h("th", { scope: "row", "data-label": "Shot" }, h("span", { class: "code" }, row.shot)),
            h("td", { "data-label": "Scene" }, h("span", { class: "code" }, row.scene)),
            h("td", { "data-label": "Line" }, h("span", { class: "code" }, row.line)),
            h("td", { "data-label": "Seconds", class: "num" }, row.seconds),
            h("td", { "data-label": "Shows", class: "read" }, row.shows),
          ),
        ),
      ),
    ),
  );
}

function designedList(block: ShotsBlock, editOf: (shot: string) => ShotEdit | null): HTMLElement {
  return h("div", { class: "shot-plan-design" },
    block.forecastLine === undefined ? null : h("p", { class: "forecast-line" }, block.forecastLine),
    h("ol", { class: "shot-rows" }, block.rows.map((row) => {
      const design = row.design;
      const edit = design === undefined ? null : editOf(row.shot);
      const actions = edit === null || design === undefined ? null : shotEditor(row.shot, design.add, edit);
      const header = [h("span", { class: "shot-row-id code" }, row.shot), h("span", { class: "shot-row-shows" }, row.shows)];
      return h("li", { class: "shot-row", "data-shot": row.shot },
        h("div", { class: "shot-row-head" }, design?.href == null ? h("div", { class: "shot-row-link" }, header) : h("a", { class: "shot-row-link", href: design.href }, header),
          h("dl", { class: "shot-facts" }, ([["Scene", row.scene], ["Line", row.line], ["Seconds", row.seconds]] as const)
            .filter(([, value]) => value !== "").map(([label, value]) => h("div", null, h("dt", null, label), h("dd", null, value))))),
        design === undefined ? null : shotStrip(row.shot, design.phases, actions === null ? {} : { remove: actions.remove }),
        actions?.add, actions?.composer);
    })));
}

/** Render the quoted prospective document without adding an acceptance or writing a change. */
export function proposedShotList(view: StudioStageView, candidate: StudioCandidatePreview, actions: StageScreenActions): HTMLElement | null {
  if (candidate.shotPlan === undefined || view.viewer.kind !== "owner") return null;
  return h("div", { class: "candidate-doc glass-page has-edge shot-plan", "data-status": "pending", "data-candidate-content": true },
    designedList(candidate.shotPlan, () => ({ productionId: view.productionId, hold: null,
      mode: { kind: "note", candidateId: candidate.candidateId, viewDigest: candidate.viewDigest, reload: () => actions.reload() } })));
}

/** Shot list: the shots as a table. The plan checks are under Measured by tools, drawn by the stage page. */
export const stage: StudioClientStageModule = {
  styles: loadShotsStyles,
  made({ view, session, actions }) {
    const made = view.made;
    if (made.kind !== "table" && made.kind !== "document") return null;
    const drawn = made.blocks.map((block) => {
      if (block.type !== "shots") return genericBlock(block);
      if (view.viewer.kind !== "owner" || !block.rows.some((row) => row.design !== undefined)) return shotTable(block);
      const change = view.change;
      return designedList(block, (id) => {
        const target = change?.targets.find((item) => item.artifactId === `shot-contract/${id}`);
        return change === null || target === undefined ? null : acceptedEdit(view.productionId, change.hold, target, session, actions);
      });
    });
    return [h("div", { class: "made-doc glass-page shot-plan", "data-artifact": true }, drawn)];
  },
};

function acceptedEdit(productionId: string, hold: string | null, target: { readonly artifactId: string; readonly baseRevision: number },
  session: SessionView, actions: StageScreenActions): ShotEdit {
  return { productionId, hold, mode: { kind: "change", artifactId: target.artifactId, baseRevision: target.baseRevision, csrf: session.csrfToken, go: actions.go } };
}
