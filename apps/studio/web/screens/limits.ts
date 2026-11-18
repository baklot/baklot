import type { LimitsForm, StudioLimitsView } from "../../../../packages/pipeline/src/hosted/studio/limits-view.ts";
import type { SessionView } from "../api.ts";
import { h, svg } from "../dom.ts";
import { providersApi } from "../providers-api.ts";
import { limitsRefusal } from "../refusals.ts";
import { signWithPasskey } from "../webauthn.ts";

const MICROS_PER_USD = 1_000_000;

/**
 * The production budget's rule as the server keeps it: a blank field sends nothing, and 0 is a limit like any other, which
 * the server reads as not set and accepts only while the production has spent and reserved nothing.
 */
const PRODUCTION_BUDGET_HINT = "Blank keeps the current budget. 0 unsets it if nothing is spent or reserved yet, and then nothing can be spent.";

type StageField = StudioLimitsView["fields"]["stages"][number]["stages"][number];
type CapField = StudioLimitsView["fields"]["caps"][number];

/** What the limits page does beyond its own form: read itself again with a notice, or open another production's limits. */
export interface LimitsActions {
  reload(notice: string): Promise<void>;
  choose(productionId: string): void;
}

/** One field of the form: its input, the value the server last sent for it, and where a changed value goes. */
interface Field {
  readonly input: HTMLInputElement;
  readonly current: string;
  readonly currentMicros: number | null;
  readonly cap: boolean;
  readonly apply: (micros: number) => void;
}

/** The form as it is built: each target left null or absent is left as it is (L-PROV 8.5). */
interface Draft {
  productionBudgetMicros: number | null;
  stageBudgets: Partial<Record<StageField["id"], number>>;
  caps: Partial<Record<CapField["operationClass"], number>>;
}

/**
 * Spending limits (L-PROV 8.5). The ledger shows each budget and cap as the server states it: its limit, spent and
 * reserved, and a breached budget's stamp. The form saves the production's budget, its stage budgets and the per-job caps
 * as one owner act, confirmed by the owner's passkey. Only fields whose text was changed are sent, so a blank field keeps
 * its limit. Amounts are typed in dollars with up to six decimal places; every amount the page shows is the server's.
 */
export function limitsScreen(view: StudioLimitsView, session: SessionView, actions: LimitsActions, notice = ""): HTMLElement {
  return h(
    "div",
    { class: "account limits" },
    h(
      "header",
      { class: "screen-head glass-rail stacked" },
      h("h1", { id: "limits-title" }, "Spending limits"),
      h("p", { class: "lead" }, "Each limit caps what the studio may spend on your own keys. Saving limits asks for your passkey."),
    ),
    h("div", { class: "ledger-pane glass-pane" }, table(view)),
    form(view, session, actions, notice),
  );
}

function table(view: StudioLimitsView): HTMLElement {
  return h(
    "table",
    { class: "ledger limits-table" },
    h("caption", { class: "sr-only" }, "Budgets, spent and reserved"),
    h("thead", null, h("tr", null, ["Budget", "Limit", "Spent", "Reserved"].map((column) => h("th", { scope: "col" }, column)))),
    h("tbody", null, view.rows.map((row) => h(
      "tr",
      { "data-kind": row.kind },
      h("th", { scope: "row" }, row.label),
      h("td", { "data-label": "Limit", class: "num" }, row.breached ? h("span", { class: "with-status" }, row.limit, h("span", { class: "stamp", "data-status": "failed" }, "Breached")) : row.limit),
      h("td", { "data-label": row.spent === "" ? undefined : "Spent", class: "num" }, row.spent),
      h("td", { "data-label": row.reserved === "" ? undefined : "Reserved", class: "num" }, row.reserved),
    ))),
  );
}

function form(view: StudioLimitsView, session: SessionView, actions: LimitsActions, notice: string): HTMLElement {
  const draft: Draft = { productionBudgetMicros: null, stageBudgets: {}, caps: {} };
  const fields: Field[] = [];
  const field = (id: string, label: string, current: string, currentMicros: number | null, cap: boolean, apply: (micros: number) => void, describedBy?: string): HTMLElement => {
    const input = h("input", { id, name: id, type: "text", inputmode: "decimal", autocomplete: "off", spellcheck: "false", value: current, "aria-describedby": describedBy });
    fields.push({ input, current, currentMicros, cap, apply });
    return h("div", { class: "limits-field" }, h("label", { for: id }, label), input);
  };
  const values = view.fields;
  const production = view.productionId;
  const select = production === null ? null : h(
    "select",
    { id: "limits-production", name: "productionId" },
    view.productions.map((item) => h("option", { value: item.id, selected: item.id === production }, item.title)),
  );
  if (select !== null) select.addEventListener("change", () => actions.choose(select.value));
  const status = h("p", { class: "status-line", role: "status", id: "limits-status" }, notice);
  const element = h(
    "form",
    { class: "limits-form glass-pane", novalidate: true, "data-action": "save-limits" },
    select === null
      ? h("p", { class: "limits-none" }, "Create a production to set its budgets.")
      : h("div", { class: "limits-field" }, h("label", { for: "limits-production" }, "Production"), select),
    production === null ? null : field("limits-production-budget", "Production budget (USD)", values.amounts.production, values.production, false, (micros) => { draft.productionBudgetMicros = micros; }, "limits-production-hint"),
    production === null ? null : h("p", { class: "hint limits-hint", id: "limits-production-hint" }, PRODUCTION_BUDGET_HINT),
    production === null || values.stages.length === 0 ? null : h(
      "fieldset",
      { class: "limits-group" },
      h("legend", null, "Stage budgets (USD), optional"),
      h("p", { class: "hint" }, "A stage with no budget of its own can spend up to the production budget and the cap per request. A stage budget only ever makes that limit tighter. To stop a stage spending, set its budget to 0."),
      values.stages.map((phase) => h(
        "details",
        { class: "limits-phase", open: phase.stages.some((stage) => stage.limitMicros !== null) },
        h("summary", null, chevron(), phase.phase),
        h("div", { class: "limits-fields" }, phase.stages.map((stage) => field(`limits-stage-${stage.id}`, stage.fieldLabel, stage.value, stage.limitMicros, false, (micros) => { draft.stageBudgets[stage.id] = micros; }))),
      )),
    ),
    values.caps.length === 0 ? null : h(
      "fieldset",
      { class: "limits-group" },
      h("legend", null, "Caps per request (USD)"),
      h("p", { class: "hint" }, "Each job needs a cap before the studio can run it."),
      h("div", { class: "limits-fields" }, values.caps.map((cap) => field(`limits-cap-${cap.operationClass}`, cap.fieldLabel, cap.value, cap.maxMicros, true, (micros) => { draft.caps[cap.operationClass] = micros; }))),
    ),
    h("div", { class: "actions" }, h("button", { type: "submit", class: "lit", "data-primary": true }, "Save limits"), h("span", { class: "meta" }, "Saving asks for your passkey.")),
    status,
  );
  element.addEventListener("submit", (event) => {
    event.preventDefault();
    void save(view, draft, fields, status, session, actions);
  });
  return element;
}

async function save(view: StudioLimitsView, draft: Draft, fields: readonly Field[], status: HTMLElement, session: SessionView, actions: LimitsActions): Promise<void> {
  draft.productionBudgetMicros = null;
  draft.stageBudgets = {};
  draft.caps = {};
  for (const field of fields) field.input.removeAttribute("aria-invalid");
  let changed = false;
  for (const field of fields) {
    const text = field.input.value.trim();
    // A blank field keeps its limit: nothing is sent for it. An unchanged amount is not sent either.
    if (text === "" || text === field.current) continue;
    const micros = microsOf(text);
    if (micros === null) return refuse(field, status, "Enter each budget in dollars, with up to six decimal places.");
    if (field.cap && micros < 1) return refuse(field, status, "Each cap must be more than $0.");
    if (micros === field.currentMicros) continue;
    field.apply(micros);
    changed = true;
  }
  if (!changed) {
    status.textContent = view.emptyFormLine;
    return;
  }
  const form: LimitsForm = { productionId: view.productionId, ...draft };
  status.textContent = "Waiting for your passkey.";
  try {
    const started = await providersApi.limitsOptions(session.csrfToken, form);
    const response = await signWithPasskey(started.webAuthnChallenge);
    await providersApi.limitsSave(session.csrfToken, started.challengeId, response);
    await actions.reload("Limits saved.");
  } catch (error) {
    status.textContent = limitsRefusal(error);
  }
}

/** Says what is wrong with a field, and shows the person which one: its phase opens and the field takes focus. */
function refuse(field: Field, status: HTMLElement, line: string): void {
  field.input.setAttribute("aria-invalid", "true");
  field.input.closest("details")?.setAttribute("open", "");
  field.input.focus();
  status.textContent = line;
}

function chevron(): SVGSVGElement {
  const icon = svg("chevron");
  icon.classList.add("chev");
  return icon;
}

/** Dollars typed by the owner as micro-USD. Null when the text is not a non-negative amount with up to six decimals. */
function microsOf(text: string): number | null {
  if (!/^\d+(\.\d{1,6})?$/.test(text)) return null;
  return Math.round(Number(text) * MICROS_PER_USD);
}
