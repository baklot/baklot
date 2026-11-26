/**
 * Checks (L-G 11.2), for a confirmer only: every check the studio runs, in its four groups, each row with its stamp, word
 * and line; the one action of the page, Add example files; and the Checks budget judge reads are spent from, with the form
 * that sets it. Every sentence the page prints is the server's (checks-view.ts); the page's own words are its labels, the
 * progress of a send and what it says of an amount it cannot read.
 *
 * Adding files: the person picks the folder of example files. Each picked file is read and hashed on its own, one at a
 * time, and only a file whose SHA-256 the view names and the studio does not hold yet is sent, under the media type the
 * view names for it, at most three at a time. A refused file is named with its refusal and the rest go on; the page is
 * read again once every send has answered.
 */

import type { StudioChecksBudget, StudioChecksFileRef, StudioChecksRow, StudioChecksView } from "../api.ts";
import { h } from "../dom.ts";
import { CHECKS_BUDGET_AMOUNT, CHECKS_BUDGET_SET, checkFileRefusal, checksRefusal } from "../refusals.ts";

/** At most this many files are on their way at once. */
export const CHECK_UPLOADS_AT_ONCE = 3;

/** What a send or a budget save leaves on the page after it is read again: its line, where it goes, and each refused file. */
export interface ChecksNotice {
  readonly line: string;
  readonly refused: readonly string[];
  /** The budget's form, when the notice is a budget save's; else Add example files. Focus returns to the same place. */
  readonly place?: "budget";
}

export interface ChecksActions {
  /** Sends one file's bytes under its digest. Rejects with the server's refusal. */
  putFile(sha256: string, mediaType: string, bytes: ArrayBuffer): Promise<unknown>;
  /** Sets the Checks budget to an amount in micro-USD: prepared, signed with the passkey, recorded. Rejects with the refusal. */
  setBudget(checksBudgetMicros: number): Promise<unknown>;
  /** Reads the page again and draws it with the notice. */
  reload(notice: ChecksNotice): Promise<void>;
}

/** A picked file with its digest. */
export interface HashedFile {
  readonly file: File;
  readonly sha256: string;
}

/** What a folder's files come to against the view: what is sent, and how many are left out and why. */
export interface UploadPlan {
  readonly send: readonly { readonly file: File; readonly ref: StudioChecksFileRef }[];
  /** Named files the studio holds already. */
  readonly stored: number;
  /** Files no check names. */
  readonly unnamed: number;
}

/** A digest as the file route addresses it: lowercase hex, without the `sha256:` the records write before it. */
export function digestHex(sha256: string): string {
  return sha256.replace(/^sha256:/, "").toLowerCase();
}

/**
 * The files to send: each whose digest the view names and the studio does not hold, once per digest. A file the view names
 * as stored is left out, and so is a file it does not name at all. `picked` digests are hex; the view's may carry `sha256:`.
 */
export function planExampleUploads(picked: readonly HashedFile[], files: readonly StudioChecksFileRef[]): UploadPlan {
  const named = new Map(files.map((ref) => [digestHex(ref.sha256), ref]));
  const send: { readonly file: File; readonly ref: StudioChecksFileRef }[] = [];
  const taken = new Set<string>();
  let stored = 0;
  let unnamed = 0;
  for (const { file, sha256 } of picked) {
    const ref = named.get(sha256);
    if (ref === undefined) unnamed += 1;
    else if (ref.present) stored += 1;
    else if (!taken.has(sha256)) {
      taken.add(sha256);
      send.push({ file, ref });
    }
  }
  return { send, stored, unnamed };
}

/** The lowercase hex SHA-256 of a file, read on its own. */
export async function sha256Of(file: File): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Dollars typed by the confirmer, with up to six decimals, as integer micro-USD; null when the text is not such an amount. */
export function budgetMicrosOf(text: string): number | null {
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(text.trim());
  if (match === null) return null;
  const micros = Number(match[1]) * 1_000_000 + Number((match[2] ?? "").padEnd(6, "0"));
  return Number.isSafeInteger(micros) ? micros : null;
}

/** An amount in micro-USD as dollars, with at least two decimals and at most six: `10.00`, `0.0105`. */
export function budgetDollars(micros: number): string {
  const fraction = String(micros % 1_000_000).padStart(6, "0").replace(/0+$/, "").padEnd(2, "0");
  return `${Math.floor(micros / 1_000_000)}.${fraction}`;
}

const files = (n: number): string => (n === 1 ? "file" : "files");
const was = (n: number): string => (n === 1 ? "was" : "were");

/** The summary of a send: `Sent 3 of 5 named files. 12 other files were not named and were not sent.` */
export function sentLine(sent: number, plan: UploadPlan): string {
  const named = plan.send.length;
  const parts = [named === 0 ? "No named file was missing, so nothing was sent." : `Sent ${sent} of ${named} named ${files(named)}.`];
  if (plan.stored > 0) parts.push(`${plan.stored} named ${files(plan.stored)} ${was(plan.stored)} stored already.`);
  if (plan.unnamed > 0) parts.push(`${plan.unnamed} other ${files(plan.unnamed)} ${was(plan.unnamed)} not named and ${was(plan.unnamed)} not sent.`);
  return parts.join(" ");
}

export function checksScreen(view: StudioChecksView, actions: ChecksActions, notice: ChecksNotice | null = null): HTMLElement {
  const sent = notice?.place === "budget" ? null : notice;
  const status = h("p", { class: "status-line checks-status", id: "checks-status", role: "status", "aria-live": "polite" }, sent?.line ?? "");
  const refused = h("ul", { class: "checks-refused", "aria-label": "Files not sent" });
  const showRefused = (lines: readonly string[]): void => {
    refused.replaceChildren(...lines.map((line) => h("li", { class: "call-alert" }, line)));
    refused.hidden = lines.length === 0;
  };
  showRefused(sent?.refused ?? []);
  const picker = h("input", { type: "file", id: "checks-files", hidden: true, multiple: true, webkitdirectory: true });
  const add = h("button", { type: "button", class: "lit", "data-primary": true, "data-action": "add-example-files", "aria-describedby": "checks-add-hint checks-files-line" }, view.add.label);
  add.addEventListener("click", () => picker.click());
  picker.addEventListener("change", () => {
    const picked = Array.from(picker.files ?? []);
    picker.value = "";
    if (picked.length === 0) return;
    add.disabled = true;
    showRefused([]);
    void sendPicked(picked, view.files, actions, status).then((result) => actions.reload(result), () => {
      status.textContent = "A picked file could not be read. Pick the folder again.";
      add.disabled = false;
      add.focus();
    });
  });
  const head = h(
    "header",
    { class: "studio-head glass-pane checks-head" },
    h("div", null, h("h1", { id: "checks-title", tabindex: "-1" }, view.title), h("p", { class: "lead" }, view.lead)),
    h("div", { class: "toolbar" }, add, picker),
    h(
      "div",
      { class: "checks-add-words" },
      h("p", { class: "meta", id: "checks-add-hint" }, view.add.hint),
      h("p", { class: "meta", id: "checks-files-line" }, view.filesLine),
      status,
      refused,
    ),
  );
  const groups = view.groups.filter((group) => group.rows.length > 0).map((group) => {
    const id = `checks-${group.name.toLowerCase()}`;
    return h(
      "section",
      { class: "glass-pane page-list checks-group", "aria-labelledby": id },
      h("h2", { id }, group.name),
      h("ul", { class: "item-list" }, group.rows.map(row)),
    );
  });
  return h("div", { class: "studio checks-page", "data-view": view.viewDigest }, head, budgetPane(view.budget, actions, notice?.place === "budget" ? notice.line : ""), groups);
}

/**
 * The Checks budget: the server's ceiling and spent lines, then the form that sets it. The amount is typed in dollars and
 * sent as micro-USD; saving asks for the passkey, and the page is read again with the new budget.
 */
function budgetPane(budget: StudioChecksBudget, actions: ChecksActions, notice: string): HTMLElement {
  const input = h("input", {
    id: "checks-budget-amount", name: "checksBudget", type: "text", inputmode: "decimal", autocomplete: "off", spellcheck: "false",
    value: budget.limitMicros === null ? "" : budgetDollars(budget.limitMicros),
    "aria-describedby": budget.spentLine === null ? "checks-budget-line" : "checks-budget-line checks-budget-spent",
  });
  const save = h("button", { type: "submit", "data-action": "set-checks-budget" }, "Set the budget");
  const status = h("p", { class: "status-line", id: "checks-budget-status", role: "status" }, notice);
  const form = h(
    "form",
    { novalidate: true, "data-action": "checks-budget" },
    h("div", null, h("label", { for: "checks-budget-amount" }, "Checks budget (USD)"), input),
    save,
  );
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    input.removeAttribute("aria-invalid");
    const micros = budgetMicrosOf(input.value);
    if (micros === null) {
      // An amount the page cannot read is refused here, and nothing is sent.
      input.setAttribute("aria-invalid", "true");
      status.textContent = CHECKS_BUDGET_AMOUNT;
      input.focus();
      return;
    }
    save.disabled = true;
    status.textContent = "Waiting for your passkey.";
    actions.setBudget(micros).then(
      () => actions.reload({ line: CHECKS_BUDGET_SET, refused: [], place: "budget" }),
      (error: unknown) => {
        status.textContent = checksRefusal(error);
        save.disabled = false;
        save.focus();
      },
    );
  });
  return h(
    "section",
    { class: "glass-pane page-list checks-budget", "aria-labelledby": "checks-budget-line" },
    h("p", { class: "checks-budget-line", id: "checks-budget-line" }, budget.ceilingLine),
    budget.spentLine === null ? null : h("p", { class: "meta", id: "checks-budget-spent" }, budget.spentLine),
    form,
    status,
  );
}

function row(item: StudioChecksRow): HTMLElement {
  return h(
    "li",
    { class: "checks-row", "data-instrument": item.instrument, "data-medium": item.medium },
    h("p", { class: "checks-name" }, item.href === null ? h("span", null, item.name) : h("a", { href: item.href }, item.name)),
    h("p", { class: "meta checks-sentence" }, item.sentence),
    h("p", { class: "stage-status" }, h("span", { class: "stamp", "data-status": item.status }, item.word), h("span", { class: "stage-line" }, item.line)),
  );
}

/** Hashes the picked files one at a time, then sends the named and missing ones, three at a time. */
async function sendPicked(picked: readonly File[], named: readonly StudioChecksFileRef[], actions: ChecksActions, status: HTMLElement): Promise<ChecksNotice> {
  const hashed: HashedFile[] = [];
  for (const [index, file] of picked.entries()) {
    status.textContent = `Reading ${index + 1} of ${picked.length} picked ${files(picked.length)}.`;
    hashed.push({ file, sha256: await sha256Of(file) });
  }
  const plan = planExampleUploads(hashed, named);
  let sent = 0;
  const refused: string[] = [];
  status.textContent = sentLine(sent, plan);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < plan.send.length) {
      const item = plan.send[next];
      next += 1;
      if (item === undefined) return;
      try {
        await actions.putFile(digestHex(item.ref.sha256), item.ref.mediaType, await item.file.arrayBuffer());
        sent += 1;
      } catch (error) {
        refused.push(`${item.file.webkitRelativePath || item.file.name}: ${checkFileRefusal(error)}`);
      }
      status.textContent = sentLine(sent, plan);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CHECK_UPLOADS_AT_ONCE, plan.send.length) }, worker));
  return { line: sentLine(sent, plan), refused };
}
