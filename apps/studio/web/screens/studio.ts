import type { StudioCoverage } from "../../../../packages/pipeline/src/hosted/studio/provider-coverage.ts";
import { api, ApiError, type SessionView, type StudioHomeView, type StudioSpendView } from "../api.ts";
import { h, type Child } from "../dom.ts";
import { showDialog } from "../frame/dialogs.ts";
import { followOnSteps } from "../frame/pause.ts";
import { archiveRefusal, archiveRefusalLinks } from "../refusals.ts";
import { linkedLine } from "../stage/head.ts";

const SVG_NS = "http://www.w3.org/2000/svg";

type HomeItem = StudioHomeView["items"][number];
type HomeGrouping = NonNullable<StudioHomeView["grouping"]>;
type HomeClient = HomeGrouping["clients"][number];
type DrawRow = (item: HomeItem, heading: "h2" | "h3" | "h4") => Child;

/** What an archive or restore just did, said under the page's head. */
export type StudioNotice =
  | { readonly kind: "archived"; readonly title: string }
  | { readonly kind: "restored"; readonly title: string; readonly productionId: string };

export interface StudioArchiveHooks {
  readonly refresh: (notice: StudioNotice) => void;
  readonly leave: (error: unknown) => void;
}

/**
 * Productions: each production as one row to the stage that waits, with its form, its scope words and, on the person's
 * own productions, its spend. A production shared with the person carries no spend, and a person who may not create
 * productions (an invited member, `canCreate` false) has no New production. The owner's home is grouped as the server
 * groups it (L-ASSETS 5.2, the mock's productions home): each client's projects as a tree with the productions placed in
 * them, then the productions still being moved into their series and the ones shared with the person. With one client
 * there is no client heading, and its spend and Shared library sit in the head. What setup can add joins the owner's home
 * afterward, through attachSetupNotice.
 */
export function studioScreen(view: StudioHomeView, session: SessionView, hooks: StudioArchiveHooks, notice: StudioNotice | null = null, openClient: (() => void) | null = null): HTMLElement {
  const grouping = view.grouping;
  const single = grouping !== undefined && !grouping.showClients ? grouping.clients[0] ?? null : null;
  const archived = view.archived ?? 0;
  const archivedLink = archived > 0 ? h("a", { class: "button quiet", href: "/studio/archived" }, `Archived productions (${archived})`) : null;
  const libraryLink = single === null ? null : h("a", { class: "button quiet", href: single.sharedHref }, "Shared library");
  const clientButton = openClient === null ? null : h("button", { type: "button", class: "quiet" }, "New client");
  if (openClient !== null) clientButton?.addEventListener("click", openClient);
  const create = view.canCreate ? h("a", { class: "button lit", href: "/studio/new", "data-primary": true }, "New production") : null;
  const head = h(
    "header",
    { class: "studio-head glass-pane" },
    h(
      "div",
      null,
      h("h1", { tabindex: "-1" }, "Productions"),
      h("p", { class: "lead" }, "Films, episodes, commercials and podcasts, each through the same 44 stages."),
      single === null ? null : h("div", { class: "spend" }, h("p", { class: "spend-line" }, single.spend.line)),
    ),
    archivedLink === null && libraryLink === null && create === null ? null : h("div", { class: "toolbar" }, archivedLink, libraryLink, clientButton, create),
  );
  const said = notice === null ? null : pageNotice(notice);
  let rowIndex = 0;
  const drawRow: DrawRow = (item, heading) => {
    const titleId = `production-${rowIndex++}`;
    const archive = "spend" in item && view.canCreate ? archiveButton(item.productionId, item.title, titleId, session, hooks) : null;
    return productionRow(item, heading, titleId, archive);
  };
  // Show projects before any productions have been placed in them.
  if (grouping !== undefined && (grouping.showClients || view.items.length > 0 || grouping.clients.some((client) => client.groups.length > 0))) {
    return groupedHome(view, grouping, head, said, drawRow);
  }
  if (view.items.length === 0) {
    const empty = !view.canCreate ? "No productions have been shared with you yet." : archived > 0 ? "Every production is archived." : "No studio productions yet.";
    return h("div", { class: "studio" }, head, said, h("section", { class: "board glass-pane is-empty", "aria-label": "Productions" }, h("p", { class: "empty" }, empty)));
  }
  return h("div", { class: "studio" }, head, said, h("section", { class: "project-list glass-pane", "aria-label": "Productions" }, view.items.map((item) => drawRow(item, "h2"))));
}

/**
 * The owner's home grouped: a pane for each client with its projects as a tree, then the productions being moved into
 * their series and those shared with the person, each under its own heading. Every row the home lists is drawn once: a
 * row the grouping does not place stays listed with the person's own productions being moved, or with those shared.
 */
function groupedHome(view: StudioHomeView, grouping: HomeGrouping, head: HTMLElement, notice: Child, drawRow: DrawRow): HTMLElement {
  const rows = new Map(view.items.map((item) => [item.productionId, item]));
  const drawn = new Set<string>();
  const take = (ids: readonly string[]): HomeItem[] => ids.flatMap((id) => {
    const item = rows.get(id);
    if (item === undefined || drawn.has(id)) return [];
    drawn.add(id);
    return [item];
  });
  const clients = grouping.clients.map((client, index) => clientPart(client, index, grouping.showClients, take, drawRow));
  const moving = take(grouping.unplaced);
  const shared = take(grouping.sharedWithYou);
  for (const item of view.items) {
    if (drawn.has(item.productionId)) continue;
    if ("spend" in item) moving.push(item);
    else shared.push(item);
  }
  return h(
    "div",
    { class: "studio" },
    head,
    notice,
    clients,
    moving.length === 0 ? null : rowsPart("moving", "Being moved into its series", moving, drawRow),
    shared.length === 0 ? null : rowsPart("shared", "Shared with you", shared, drawRow),
  );
}

/** What an archive or a restore just did, in a line under the page's head, with the link to where the production is now. */
export function pageNotice(notice: StudioNotice): HTMLElement {
  return h(
    "p",
    { class: "glass-pane page-notice", role: "status" },
    notice.kind === "archived"
      ? [`${notice.title} is archived. `, h("a", { href: "/studio/archived" }, "Archived productions")]
      : [`${notice.title} is back in your productions. Anything that was waiting on it stays on hold until you resume it. `, h("a", { href: `/studio/${encodeURIComponent(notice.productionId)}` }, "Open it")],
  );
}

/**
 * When setup can add kinds of work, the owner's home says so under its head and any notice of an archive or restore, in the
 * server's words, with the way to setup. The home draws first; this joins it once the server has said what it can make.
 */
export function attachSetupNotice(home: HTMLElement, coverage: StudioCoverage): void {
  if (coverage.setupLine === null) return;
  const above = home.querySelector(":scope > .page-notice") ?? home.querySelector(":scope > .studio-head");
  above?.after(setupNotice(coverage.headline, coverage.setupLine));
}

/** The owner's notice when setup can add kinds of work: what the studio can make and what setup adds, as the server says them, and the way to setup. */
function setupNotice(headline: string, setupLine: string): HTMLElement {
  return h(
    "div",
    { class: "glass-pane page-notice setup-notice", role: "status" },
    h("p", null, `${headline} ${setupLine}`),
    h("p", null, h("a", { class: "button lit", href: "/account/setup" }, "Set up your studio")),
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
 * A client's pane. With one client the pane has no heading of its own, and with nothing in its tree it is not drawn; with
 * more, its name links to its home, with what has been spent under it, archived productions included, and its Shared
 * library, over whatever its tree holds.
 */
function clientPart(client: HomeClient, index: number, named: boolean, take: (ids: readonly string[]) => HomeItem[], drawRow: DrawRow): HTMLElement | null {
  const tree = projectTree(client, client.project.projectId, 1, take, drawRow);
  if (!named) return tree === null ? null : h("section", { class: "glass-pane client-part", "aria-label": client.project.title }, tree);
  const id = `client-${index}`;
  return h(
    "section",
    { class: "glass-pane client-part", "aria-labelledby": id },
    h(
      "div",
      { class: "part-head" },
      h("div", null, h("h2", { id }, h("a", { href: client.project.href }, client.project.title)), h("div", { class: "spend" }, h("p", { class: "spend-line" }, client.spend.line))),
      h("a", { class: "button quiet", href: client.sharedHref }, "Shared library"),
    ),
    tree,
  );
}

/**
 * A client's projects as an indented tree, in the order the server sends them: each project with what it holds and the
 * productions placed in it, the projects inside it hanging below. The productions placed in the client itself close the
 * tree, on their own. Headings stop at h4; the nesting says how deep a project sits.
 */
function projectTree(client: HomeClient, parentId: string, depth: number, take: (ids: readonly string[]) => HomeItem[], drawRow: DrawRow): HTMLElement | null {
  const groups = client.groups.filter((group) => group.project.parentId === parentId).map((group) => {
    const placed = take(group.productionIds);
    return h(
      "li",
      { class: "project-group" },
      h("div", { class: "group-head" }, h(depth === 1 ? "h3" : "h4", null, h("a", { href: group.project.href }, group.project.title)), h("p", { class: "meta" }, group.project.meta)),
      placed.length === 0 ? null : h("div", { class: "project-list" }, placed.map((item) => drawRow(item, "h4"))),
      projectTree(client, group.project.projectId, depth + 1, take, drawRow),
    );
  });
  const alone = depth === 1 ? take(client.standalone) : [];
  if (alone.length > 0) groups.push(h("li", { class: "project-group" }, h("div", { class: "group-head" }, h("h3", null, "On its own")), h("div", { class: "project-list" }, alone.map((item) => drawRow(item, "h4")))));
  return groups.length === 0 ? null : h("ul", { class: "project-tree" }, groups);
}

/** Rows under a heading of their own, outside any client's tree. */
function rowsPart(name: string, title: string, items: readonly HomeItem[], drawRow: DrawRow): HTMLElement {
  const id = `home-${name}`;
  return h("section", { class: "glass-pane client-part", "aria-labelledby": id }, h("div", { class: "part-head" }, h("h2", { id }, title)), h("div", { class: "project-list" }, items.map((item) => drawRow(item, "h3"))));
}

/** A production's row: one link to the stage that waits. A production shared with the person carries no spend. */
function productionRow(item: HomeItem, heading: "h2" | "h3" | "h4", titleId: string, archive: HTMLElement | null): Child {
  const spend = "spend" in item ? item.spend : null;
  const followOn = spend !== null && item.followOn > 0
    ? h("p", { class: "row-follow-on" }, h("span", { class: "stamp", "data-status": "waiting_human" }, "Needs approval"), h("span", null, followOnSteps(item.followOn)))
    : null;
  const row = h(
    "a",
    { class: "project-row", href: `/studio/${encodeURIComponent(item.productionId)}/${encodeURIComponent(item.waiting.id)}` },
    h("div", { class: "project-thumb viewer form-tile" }, h("span", null, item.formWord)),
    h("div", null, h(heading, { id: titleId }, item.title), h("p", { class: "project-form" }, item.scope), spend === null ? null : spendBlock(spend), followOn),
    h("p", { class: "project-stage" }, h("span", null, item.waiting.label), h("span", { class: "stamp", "data-status": item.waiting.stamp }, item.waiting.word)),
  );
  const limits = spend !== null && (spend.budgetMicros === null || spend.budgetMicros === 0) ? h("a", { href: `/account/limits?productionId=${encodeURIComponent(item.productionId)}` }, "Spending limits") : null;
  return limits === null && archive === null ? row : [row, h("div", { class: "row-limits" }, limits, archive)];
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
