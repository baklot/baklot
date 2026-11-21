import { api, ApiError, type SessionView, type StudioArchivedFrame, type StudioArchivedItem, type StudioArchivedView } from "../api.ts";
import { h, timeElement } from "../dom.ts";
import { archiveRefusal } from "../refusals.ts";
import { pageNotice, spendBlock, type StudioArchiveHooks, type StudioNotice } from "./studio.ts";

/**
 * Archived productions, the owner's page: each production they archived, newest first as the server sends them, with its
 * form, when it was archived and what it spent, and Restore. Nothing here is deleted. Restore brings one back where it
 * was, and the page is drawn again from the server's answer with the way to open it.
 */
export function archivedScreen(view: StudioArchivedView, session: SessionView, hooks: StudioArchiveHooks, notice: StudioNotice | null = null): HTMLElement {
  return h(
    "div",
    { class: "studio" },
    h(
      "header",
      { class: "studio-head glass-pane" },
      h(
        "div",
        null,
        crumbs([["/studio", "Productions"]]),
        h("h1", { tabindex: "-1" }, "Archived productions"),
        h("p", { class: "lead" }, "Their files, versions and spending are kept. Restore brings one back exactly where it was."),
      ),
    ),
    notice === null ? null : pageNotice(notice),
    h(
      "section",
      { class: "glass-pane page-list", "aria-label": "Archived productions" },
      view.items.length === 0
        ? h("p", { class: "empty" }, "Nothing is archived.")
        : h("ul", { class: "ruled archived-rows" }, view.items.map((item, index) => archivedRow(item, index, session, hooks))),
    ),
  );
}

/** One archived production, with Restore beside it. Restore's accessible name carries the title, as each row has one. */
function archivedRow(item: StudioArchivedItem, index: number, session: SessionView, hooks: StudioArchiveHooks): HTMLElement {
  const titleId = `archived-${index}`;
  const id = `${titleId}-restore`;
  const restore = h("button", { type: "button", id, "data-action": "restore", "aria-labelledby": `${id} ${titleId}` }, "Restore");
  const row = h(
    "li",
    null,
    h(
      "div",
      null,
      h("h2", { id: titleId }, item.title),
      item.formWord === "" ? null : h("p", { class: "project-form" }, item.formWord),
      h("p", { class: "meta" }, "Archived by you, ", timeElement(item.archivedAt)),
      spendBlock(item.spend),
    ),
    restore,
  );
  // A refused restore is said across the row, under the production it names.
  const say = (refusal: string | null): void => {
    row.querySelector(":scope > .call-alert")?.remove();
    if (refusal !== null) row.append(h("p", { class: "call-alert", role: "alert" }, refusal));
  };
  restore.addEventListener("click", () => sendRestore(item.productionId, restore, session, say, () => hooks.refresh({ kind: "restored", title: item.title, productionId: item.productionId }), hooks.leave));
  return row;
}

/**
 * An archived production at its own address, for its owner (the frame route's 409 `archived`): what it is, when it was
 * archived and what it spent, and Restore. Its stages open once it is back: `restored` opens the address again.
 */
export function archivedProductionScreen(frame: StudioArchivedFrame, session: SessionView, hooks: { readonly restored: () => void; readonly leave: (error: unknown) => void }): HTMLElement {
  const restore = h("button", { type: "button", class: "lit", "data-primary": true, "data-action": "restore" }, "Restore");
  const head = h(
    "header",
    { class: "studio-head glass-pane" },
    h(
      "div",
      null,
      crumbs([["/studio", "Productions"], ["/studio/archived", "Archived productions"]]),
      h("h1", { tabindex: "-1" }, frame.title),
      h("p", { class: "lead" }, "Archived by you, ", timeElement(frame.archivedAt), ". Its files, versions and spending are kept."),
      spendBlock(frame.spend),
    ),
    restore,
  );
  // A refused restore is said in a line under the head, where a done one would be.
  const say = (refusal: string | null): void => {
    head.parentElement?.querySelector(":scope > .page-notice")?.remove();
    if (refusal !== null) head.after(h("p", { class: "glass-pane page-notice", role: "alert" }, refusal));
  };
  restore.addEventListener("click", () => sendRestore(frame.productionId, restore, session, say, hooks.restored, hooks.leave));
  return h("div", { class: "studio" }, head);
}

/**
 * Sends Restore once. The button holds while it is sent, with aria-disabled, so it keeps the keyboard. A refusal is said
 * where the page puts it and nothing moves; a session that has ended leaves for sign-in.
 */
function sendRestore(productionId: string, button: HTMLButtonElement, session: SessionView, say: (refusal: string | null) => void, restored: () => void, leave: (error: unknown) => void): void {
  if (button.getAttribute("aria-disabled") === "true") return;
  button.setAttribute("aria-disabled", "true");
  say(null);
  api.restoreProduction(session.csrfToken, productionId).then(
    (reply) => {
      if (!reply.archived && reply.productionId === productionId) return restored();
      button.removeAttribute("aria-disabled");
      say(archiveRefusal(null));
    },
    (error: unknown) => {
      button.removeAttribute("aria-disabled");
      if (error instanceof ApiError && error.status === 401) return leave(error);
      say(archiveRefusal(error));
    },
  );
}

/** Where an archived page sits, as links back up: Productions, then Archived productions. */
function crumbs(links: readonly (readonly [href: string, text: string])[]): HTMLElement {
  return h(
    "nav",
    { class: "crumbs", "aria-label": "Where it sits" },
    links.map(([href, text], index) => [index === 0 ? null : h("span", { class: "sep", "aria-hidden": "true" }, "/"), h("a", { href }, text)]),
  );
}
