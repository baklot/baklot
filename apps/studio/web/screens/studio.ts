import { api, ApiError, type SessionView, type StudioHomeView, type StudioSpendView } from "../api.ts";
import { h } from "../dom.ts";
import { showDialog } from "../frame/dialogs.ts";
import { followOnSteps } from "../frame/pause.ts";
import { archiveRefusal, archiveRefusalLinks } from "../refusals.ts";
import { linkedLine } from "../stage/head.ts";

const SVG_NS = "http://www.w3.org/2000/svg";

/** What an archive or a restore just did, said under the page's head with the way to where the production is now. */
export type StudioNotice =
  | { readonly kind: "archived"; readonly title: string }
  | { readonly kind: "restored"; readonly title: string; readonly productionId: string };

/** What a page that archives or restores hands back to the shell. */
export interface StudioArchiveHooks {
  /** Draws the page again from the server's answer, with the notice under its head. */
  readonly refresh: (notice: StudioNotice) => void;
  /** A refusal that leaves the page: a session that has ended goes to sign-in. */
  readonly leave: (error: unknown) => void;
}

/**
 * Productions: each production as one row to the stage that waits, with its form, its scope words and, on the person's
 * own productions, its spend and Archive production. A production shared with the person carries neither, and a person
 * who may not create productions (an invited member, `canCreate` false) has no New production. The owner's archived
 * productions are counted in the head, as the way to them; an invited member's home carries no count.
 */
export function studioScreen(view: StudioHomeView, session: SessionView, hooks: StudioArchiveHooks, notice: StudioNotice | null = null): HTMLElement {
  const archived = view.archived ?? 0;
  const archivedLink = archived > 0 ? h("a", { class: "button quiet", href: "/studio/archived" }, `Archived productions (${archived})`) : null;
  const create = view.canCreate ? h("a", { class: "button lit", href: "/studio/new", "data-primary": true }, "New production") : null;
  const head = h(
    "header",
    { class: "studio-head glass-pane" },
    h(
      "div",
      null,
      h("h1", { tabindex: "-1" }, "Productions"),
      h("p", { class: "lead" }, "Films, episodes, commercials and podcasts, each through the same 44 stages."),
    ),
    archivedLink === null && create === null ? null : h("div", { class: "toolbar" }, archivedLink, create),
  );
  const said = notice === null ? null : pageNotice(notice);
  if (view.items.length === 0) {
    const empty = !view.canCreate ? "No productions have been shared with you yet." : archived > 0 ? "Every production is archived." : "No studio productions yet.";
    return h("div", { class: "studio" }, head, said, h("section", { class: "board glass-pane is-empty", "aria-label": "Productions" }, h("p", { class: "empty" }, empty)));
  }
  return h(
    "div",
    { class: "studio" },
    head,
    said,
    h(
      "section",
      { class: "project-list glass-pane", "aria-label": "Productions" },
      view.items.map((item, index) => {
        const spend = "spend" in item ? item.spend : null;
        const titleId = `production-${index}`;
        // The owner's own row says when approved work set more going, and how many steps wait for their approval.
        const followOn = spend !== null && item.followOn > 0
          ? h("p", { class: "row-follow-on" }, h("span", { class: "stamp", "data-status": "waiting_human" }, "Needs approval"), h("span", null, followOnSteps(item.followOn)))
          : null;
        const row = h(
          "a",
          { class: "project-row", href: `/studio/${encodeURIComponent(item.productionId)}/${encodeURIComponent(item.waiting.id)}` },
          h("div", { class: "project-thumb viewer form-tile" }, h("span", null, item.formWord)),
          h("div", null, h("h2", { id: titleId }, item.title), h("p", { class: "project-form" }, item.scope), spend === null ? null : spendBlock(spend), followOn),
          h("p", { class: "project-stage" }, h("span", null, item.waiting.label), h("span", { class: "stamp", "data-status": item.waiting.stamp }, item.waiting.word)),
        );
        // A row is one link, so the way to set a limit and, on the person's own production, Archive production sit just under it.
        const limits = spend !== null && (spend.budgetMicros === null || spend.budgetMicros === 0) ? h("a", { href: "/account/limits" }, "Spending limits") : null;
        const archive = spend !== null && view.canCreate ? archiveButton(item.productionId, item.title, titleId, session, hooks) : null;
        return limits === null && archive === null ? row : [row, h("div", { class: "row-limits" }, limits, archive)];
      }),
    ),
  );
}

/** What an archive or a restore just did, in a line under the page's head, with the link to where the production is now. */
export function pageNotice(notice: StudioNotice): HTMLElement {
  return h(
    "p",
    { class: "glass-pane page-notice", role: "status" },
    notice.kind === "archived"
      ? [`${notice.title} is archived. `, h("a", { href: "/studio/archived" }, "Archived productions")]
      : [`${notice.title} is back in your productions. Nothing on it starts until you resume it. `, h("a", { href: `/studio/${encodeURIComponent(notice.productionId)}` }, "Open it")],
  );
}

/**
 * Archive production, named in full on the row of one of the person's own productions. Its accessible name carries the
 * production's title, so each row's button says which production it archives. It asks first.
 */
function archiveButton(productionId: string, title: string, titleId: string, session: SessionView, hooks: StudioArchiveHooks): HTMLButtonElement {
  const id = `${titleId}-archive`;
  const button = h("button", { type: "button", class: "quiet", id, "data-action": "archive", "aria-labelledby": `${id} ${titleId}` }, "Archive production");
  button.addEventListener("click", () => confirmArchive(productionId, title, button, session, hooks));
  return button;
}

/**
 * The confirmation, in the shell's dialog. Keep it, Close and Escape leave the production as it is and put the keyboard
 * back on the row's button. Archive production sends the archive once, and the dialog holds until the server answers:
 * archived, the home is drawn again from the server's answer; refused, the refusal is said under the buttons and nothing
 * on the page changes; a session that has ended goes to sign-in.
 */
function confirmArchive(productionId: string, title: string, invoker: HTMLButtonElement, session: SessionView, hooks: StudioArchiveHooks): void {
  const confirm = h("button", { type: "button", class: "lit", "data-action": "archive-confirm" }, "Archive production");
  const keep = h("button", { type: "button", class: "quiet", "data-action": "keep" }, "Keep it");
  const actions = h("div", { class: "toolbar dialog-actions" }, confirm, keep);
  const dialog = showDialog(
    "Archive this production?",
    false,
    h("p", null, `${title} leaves your productions. Its files, versions and spending are kept, and you can restore it from Archived productions.`),
    actions,
  );
  const close = dialog.querySelector<HTMLButtonElement>(".dialog-head button");
  let sending = false;
  let archived = false;
  // While the archive is sent, no way out of the dialog: its answer is said here, or the home is drawn with it.
  const escape = dialog.onkeydown;
  dialog.onkeydown = (event) => {
    if (sending && event.key === "Escape") event.preventDefault();
    else escape?.call(dialog, event);
  };
  dialog.oncancel = (event) => {
    if (sending) event.preventDefault();
  };
  dialog.addEventListener("close", () => {
    dialog.oncancel = null;
    if (!archived && invoker.isConnected) invoker.focus();
  }, { once: true });
  keep.addEventListener("click", () => {
    if (!sending) dialog.close();
  });
  // The confirm keeps the keyboard while it is sent: it is held with aria-disabled, which leaves focus where it is.
  const hold = (held: boolean): void => {
    sending = held;
    if (held) confirm.setAttribute("aria-disabled", "true");
    else confirm.removeAttribute("aria-disabled");
    keep.disabled = held;
    if (close !== null) close.disabled = held;
  };
  // A refusal that names where to resolve it links those words; choosing the link closes the dialog and opens the page.
  const refuse = (error: unknown): void => {
    hold(false);
    actions.after(h("p", { class: "call-alert", role: "alert" }, linkedLine(archiveRefusal(error), archiveRefusalLinks(error))));
  };
  confirm.addEventListener("click", () => {
    if (sending) return;
    hold(true);
    dialog.querySelector(".call-alert")?.remove();
    api.archiveProduction(session.csrfToken, productionId).then(
      (reply) => {
        if (!reply.archived || reply.productionId !== productionId) return refuse(null);
        hold(false);
        archived = true;
        dialog.close();
        hooks.refresh({ kind: "archived", title });
      },
      (error: unknown) => {
        if (error instanceof ApiError && error.status === 401) {
          hold(false);
          dialog.close();
          return hooks.leave(error);
        }
        refuse(error);
      },
    );
  });
}

/**
 * What a production has spent against its limit: the server's line as it is, and under it, when a limit is set, a thin
 * meter of spent (solid) then reserved (outline) against the limit. The words say both; the meter is not read aloud.
 */
export function spendBlock(spend: StudioSpendView): HTMLElement {
  const limit = spend.budgetMicros;
  return h("div", { class: "spend" }, h("p", { class: "spend-line" }, spend.line), limit === null || limit === 0 ? null : meter(spend.spentMicros, spend.reservedMicros, limit));
}

function meter(spentMicros: number, reservedMicros: number, limit: number): SVGSVGElement {
  const spent = Math.min(100, (100 * spentMicros) / limit);
  const reserved = Math.min(100 - spent, (100 * reservedMicros) / limit);
  const root = document.createElementNS(SVG_NS, "svg");
  for (const [name, value] of Object.entries({ class: "spend-meter", viewBox: "0 0 100 4", preserveAspectRatio: "none", "aria-hidden": "true", focusable: "false" })) root.setAttribute(name, value);
  const bar = (cls: string, x: number, width: number) => {
    const rect = document.createElementNS(SVG_NS, "rect");
    for (const [name, value] of Object.entries({ class: cls, x: x.toFixed(2), width: width.toFixed(2), height: "4" })) rect.setAttribute(name, value);
    root.appendChild(rect);
  };
  bar("spend-track", 0, 100);
  if (spent > 0) bar("spend-spent", 0, spent);
  if (reserved > 0) bar("spend-reserved", spent, reserved);
  return root;
}
