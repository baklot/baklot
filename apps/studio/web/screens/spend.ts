import type { StudioSpendPage } from "../../../../packages/pipeline/src/hosted/studio/spend.ts";
import type { SessionView, StudioProductionFrameView } from "../api.ts";
import { h } from "../dom.ts";
import { providersApi } from "../providers-api.ts";
import { passkeyRefusal } from "../refusals.ts";
import { workspaceHead } from "../review/notes-calls.ts";
import { stagePath } from "../stage/head.ts";
import { signWithPasskey } from "../webauthn.ts";
import { ruleRow } from "./providers.ts";
import { spendBlock } from "./studio.ts";

/** The settle step's operation ids go to the server in batches of at most this many. */
const SETTLE_BATCH = 50;

/** Reads the page again, with a line of notice the server wrote (the settle answer's line). */
export type ReloadSpend = (notice: string) => Promise<void>;

/**
 * Keys & spend (L-PROV 8.6, R11): the production's spend against its budget, the keys it ran on, its spend by stage and
 * by category, and the runs still reserved that wait for the owner to settle them. Every amount, label and line is the
 * server's: the client holds the rules' names, the column names and the two lines about keys. The notice line stays after
 * the settle section has gone, so the answer is read where the section was.
 */
export function spendScreen(frame: StudioProductionFrameView, view: StudioSpendPage, session: SessionView, reload: ReloadSpend, notice = ""): HTMLElement {
  const status = h("p", { class: "frame-notice glass-pane status-line", role: "status", id: "spend-status" }, notice);
  const amount = (text: string) => h("span", { class: "num" }, text);
  return h(
    "div",
    { class: "frame-content spend-page" },
    workspaceHead(frame, "Keys & spend", null),
    h(
      "div",
      { class: "glass-pane page-list" },
      spendBlock(view.headline),
      h(
        "div",
        { class: "rules" },
        ruleRow("Spent", amount(view.amounts.spent)),
        ruleRow("Reserved for work in progress", amount(view.amounts.reserved)),
        ruleRow("Budget", amount(view.amounts.budget)),
        ruleRow("Left", amount(view.amounts.left)),
        ruleRow(view.keysLabel, view.keysLine),
      ),
      h("p", null, "Generation runs on this account's own provider keys. There is no shared platform key."),
      h("p", null, "Each generation reserves its quoted cost before it runs and settles what the provider charged after it."),
      h("p", { class: "spend-link" }, h("a", { href: "/account/limits" }, "Spending limits")),
      view.empty !== null ? h("p", { class: "spend-empty" }, view.empty) : [
        h("h2", { id: "by-stage-title" }, "By stage"),
        h("div", { class: "scrolltable" }, h(
          "table",
          { class: "ledger by-stage", "aria-labelledby": "by-stage-title" },
          h("thead", null, h("tr", null, ["Stage", "Spent", "Reserved"].map((column) => h("th", { scope: "col" }, column)))),
          h("tbody", null, view.byStage.map((row) => h(
            "tr",
            { "data-stage": row.stage?.id },
            h("th", { scope: "row" }, row.stage === null ? row.label : h("a", { href: stagePath(view.productionId, row.stage.id) }, row.label)),
            h("td", { "data-label": "Spent", class: "num" }, row.spent),
            h("td", { "data-label": "Reserved", class: "num" }, row.reserved),
          ))),
          h("tfoot", null, h(
            "tr",
            null,
            h("th", { scope: "row" }, "Total"),
            h("td", { "data-label": "Spent", class: "num" }, view.amounts.spent),
            h("td", { "data-label": "Reserved", class: "num" }, view.amounts.reserved),
          )),
        )),
        view.byStageRoundingNote === null ? null : h("p", { class: "meta" }, view.byStageRoundingNote),
        h("h2", { id: "by-category-title" }, "By category"),
        h("div", { class: "scrolltable" }, h(
          "table",
          { class: "ledger by-category", "aria-labelledby": "by-category-title" },
          h("thead", null, h("tr", null, ["Category", "Spent", "Reserved"].map((column) => h("th", { scope: "col" }, column)))),
          h("tbody", null, view.byCategory.map((row) => h(
            "tr",
            { "data-category": row.category ?? undefined },
            h("th", { scope: "row" }, row.label),
            h("td", { "data-label": "Spent", class: "num" }, row.spent),
            h("td", { "data-label": "Reserved", class: "num" }, row.reserved),
          ))),
        )),
        view.byCategoryRoundingNote === null ? null : h("p", { class: "meta" }, view.byCategoryRoundingNote),
        view.note === null ? null : h("p", { class: "meta" }, view.note),
      ],
    ),
    view.toSettle.length === 0 ? null : settleSection(view, status, session, reload),
    status,
  );
}

/** The runs whose most they could cost stays reserved, what each is and why, and the one passkey-confirmed settle. */
function settleSection(view: StudioSpendPage, status: HTMLElement, session: SessionView, reload: ReloadSpend): HTMLElement {
  const button = h("button", { type: "button", class: "lit", "data-primary": true, "data-action": "settle", "aria-describedby": "spend-status" }, "Settle at the amounts reserved");
  button.addEventListener("click", () => void settle(view, status, session, reload));
  return h(
    "section",
    { class: "glass-pane page-list settle", "aria-labelledby": "settle-title" },
    h("h2", { id: "settle-title" }, "Waiting for you to settle"),
    h("p", null, "The most these runs could cost stays reserved until you settle them."),
    h("div", { class: "scrolltable" }, h(
      "table",
      { class: "ledger settle-table", "aria-labelledby": "settle-title" },
      h("thead", null, h("tr", null, ["What ran", "Provider", "Reserved", "Why"].map((column) => h("th", { scope: "col" }, column)))),
      h("tbody", null, view.toSettle.map((row) => h(
        "tr",
        { "data-operation": row.operationId },
        h("th", { scope: "row" }, row.what),
        h("td", { "data-label": "Provider" }, row.providerName),
        h("td", { "data-label": "Reserved", class: "num" }, row.reserved),
        h("td", { "data-label": "Why" }, row.whyLine),
      ))),
    )),
    view.toSettle.some((row) => row.why === "unverified") ? h("p", { class: "hint" }, "Charge the full reserved amount and close this job. The provider never confirmed whether it failed or finished, so nothing is refunded and the job is not sent again.") : null,
    h("div", { class: "actions" }, button),
    h("p", { class: "hint" }, "Settling asks for your passkey. It records the reserved amounts as spent."),
  );
}

async function settle(view: StudioSpendPage, status: HTMLElement, session: SessionView, reload: ReloadSpend): Promise<void> {
  status.textContent = "Waiting for your passkey.";
  try {
    const operationIds = view.toSettle.slice(0, SETTLE_BATCH).map((row) => row.operationId);
    const started = await providersApi.settleOptions(session.csrfToken, view.productionId, operationIds);
    const response = await signWithPasskey(started.webAuthnChallenge);
    const answer = await providersApi.settle(session.csrfToken, view.productionId, started.challengeId, response);
    await reload(answer.line);
  } catch (error) {
    status.textContent = passkeyRefusal(error);
  }
}
