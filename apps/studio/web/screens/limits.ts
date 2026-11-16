import type { StudioBudgetRow, StudioLimitsProduction, StudioLimitsView } from "../../../../packages/pipeline/src/hosted/studio/views.ts";
import { api, type LimitsForm, type SessionView } from "../api.ts";
import { h } from "../dom.ts";
import { passkeyRefusal } from "../refusals.ts";
import { signWithPasskey } from "../webauthn.ts";
import { stamp } from "./parts.ts";

const MICROS_PER_USD = 1_000_000;

/**
 * Screen 4, spending limits. The ledger shows what is set, spent and reserved. The form is one owner act with four targets
 * for one production: the account budget, that production's budget, its pages budget and the change cap per request. Saving
 * asks for the owner's passkey, and applies all four or none. Amounts are typed in dollars with up to six decimal places.
 * A field with no limit set starts empty, so no zero limit is saved by accident.
 */
export function limitsScreen(view: StudioLimitsView, session: SessionView, refresh: (notice: string) => void, notice = ""): HTMLElement {
  return h(
    "div",
    { class: "account limits" },
    h(
      "header",
      { class: "screen-head glass-rail stacked" },
      h("h1", { id: "limits-title" }, "Spending limits"),
      h("p", { class: "lead" }, "Each limit caps spending on changes made with your own model key. Saving limits asks for your passkey."),
      h("p", { class: "status-line", role: "status" }, notice),
    ),
    h("section", { class: "ledger-pane glass-pane", "aria-label": "Budgets" }, table(view)),
    view.productions.length === 0
      ? h("section", { class: "glass-pane note-pane" }, h("p", { class: "empty" }, "Create a production to set its budgets."))
      : form(view, session, refresh),
  );
}

function table(view: StudioLimitsView): HTMLElement {
  const rows: Node[] = [
    budgetRow("Account budget", view.account),
    h(
      "tr",
      null,
      h("th", { scope: "row" }, "Change cap per request"),
      h("td", { "data-label": "Limit", class: "num" }, view.changeCapMicros === null ? "Not set" : usd(view.changeCapMicros)),
      h("td", { "data-label": "Spent" }, ""),
      h("td", { "data-label": "Reserved" }, ""),
    ),
  ];
  for (const production of view.productions) {
    rows.push(budgetRow(`${titleOf(production)} · production`, production.budget));
    rows.push(budgetRow(`${titleOf(production)} · pages`, production.pages));
  }
  return h(
    "table",
    { class: "ledger limits-table" },
    h("caption", { class: "sr-only" }, "Budgets, spent and reserved"),
    h("thead", null, h("tr", null, h("th", { scope: "col" }, "Budget"), h("th", { scope: "col" }, "Limit"), h("th", { scope: "col" }, "Spent"), h("th", { scope: "col" }, "Reserved"))),
    h("tbody", null, rows),
  );
}

function budgetRow(label: string, row: StudioBudgetRow): HTMLElement {
  return h(
    "tr",
    null,
    h("th", { scope: "row" }, label),
    h("td", { "data-label": "Limit", class: "num" }, row.breached ? h("span", { class: "with-status" }, money(row.limitMicros), " ", stamp("failed"), " Breached") : money(row.limitMicros)),
    h("td", { "data-label": "Spent", class: "num" }, money(row.spentMicros)),
    h("td", { "data-label": "Reserved", class: "num" }, money(row.reservedMicros)),
  );
}

function form(view: StudioLimitsView, session: SessionView, refresh: (notice: string) => void): HTMLElement {
  const first = view.productions[0];
  const select = h("select", { id: "limits-production", name: "productionId" }, view.productions.map((production) => h("option", { value: production.productionId }, titleOf(production))));
  const account = input("limits-account", "Account budget (USD)", dollarsText(view.account.limitMicros));
  const production = input("limits-production-budget", "Production budget (USD)", dollarsText(first?.budget.limitMicros ?? null));
  const pages = input("limits-pages-budget", "Pages budget (USD)", dollarsText(first?.pages.limitMicros ?? null));
  const cap = input("limits-cap", "Change cap per request (USD)", dollarsText(view.changeCapMicros));
  const status = h("p", { class: "status-line", role: "status", id: "limits-status" });
  select.addEventListener("change", () => {
    const chosen = view.productions.find((entry) => entry.productionId === select.value);
    production.input.value = dollarsText(chosen?.budget.limitMicros ?? null);
    pages.input.value = dollarsText(chosen?.pages.limitMicros ?? null);
  });
  const formElement = h(
    "form",
    { class: "limits-form glass-pane", novalidate: true, "data-action": "save-limits" },
    h("div", null, h("label", { for: "limits-production" }, "Production"), select),
    account.field,
    production.field,
    pages.field,
    cap.field,
    h("div", { class: "actions" }, h("button", { type: "submit", class: "lit", "data-primary": true }, "Save limits"), h("span", { class: "meta" }, "Saving asks for your passkey.")),
    status,
  );
  formElement.addEventListener("submit", (event) => {
    event.preventDefault();
    void save(select.value, { account: account.input, production: production.input, pages: pages.input, cap: cap.input }, status, session, refresh);
  });
  return formElement;
}

async function save(
  productionId: string,
  fields: { readonly account: HTMLInputElement; readonly production: HTMLInputElement; readonly pages: HTMLInputElement; readonly cap: HTMLInputElement },
  status: HTMLElement,
  session: SessionView,
  refresh: (notice: string) => void,
): Promise<void> {
  const accountBudgetMicros = microsOf(fields.account.value);
  const productionBudgetMicros = microsOf(fields.production.value);
  const pagesBudgetMicros = microsOf(fields.pages.value);
  const changeInterpretationCapMicroUsd = microsOf(fields.cap.value);
  if (accountBudgetMicros === null || productionBudgetMicros === null || pagesBudgetMicros === null) {
    status.textContent = "Enter each budget in dollars, with up to six decimal places.";
    return;
  }
  if (changeInterpretationCapMicroUsd === null || changeInterpretationCapMicroUsd < 1) {
    status.textContent = "The change cap must be more than $0.";
    return;
  }
  const form: LimitsForm = { productionId, accountBudgetMicros, productionBudgetMicros, pagesBudgetMicros, changeInterpretationCapMicroUsd };
  status.textContent = "Waiting for your passkey.";
  try {
    const started = await api.limitsOptions(session.csrfToken, form);
    const response = await signWithPasskey(started.webAuthnChallenge);
    await api.limitsSave(session.csrfToken, started.challengeId, response);
    refresh("Limits saved.");
  } catch (error) {
    status.textContent = passkeyRefusal(error);
  }
}

function input(id: string, text: string, value: string): { readonly field: HTMLElement; readonly input: HTMLInputElement } {
  const element = h("input", { id, name: id, type: "text", inputmode: "decimal", autocomplete: "off", spellcheck: "false", value });
  return { field: h("div", null, h("label", { for: id }, text), element), input: element };
}

/** A budget in micro-USD as dollars, up to six decimal places with trailing zeros removed. Null is the empty field. */
export function dollarsText(micros: number | null): string {
  if (micros === null) return "";
  return (micros / MICROS_PER_USD).toFixed(6).replace(/\.?0+$/, "");
}

/** Dollars typed by the owner as micro-USD. Null when the text is not a non-negative amount with up to six decimals. */
export function microsOf(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d+(\.\d{1,6})?$/.test(trimmed)) return null;
  return Math.round(Number(trimmed) * MICROS_PER_USD);
}

function money(micros: number | null): string {
  return micros === null ? "Not set" : usd(micros);
}

function usd(micros: number): string {
  return `$${(micros / MICROS_PER_USD).toFixed(4)}`;
}

function titleOf(production: StudioLimitsProduction): string {
  return production.title ?? production.productionId;
}
