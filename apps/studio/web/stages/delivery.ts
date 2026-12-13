import type { StudioDeliveryExport, StudioDeliveryFile, StudioDeliveryLinkItem, StudioDeliveryView } from "../../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { api, ApiError, type StudioStageView } from "../api.ts";
import { type Child, h } from "../dom.ts";
import { showDialog } from "../frame/dialogs.ts";
import { stageRefusal } from "../refusals.ts";
import type { StageScreenActions } from "../screens/stage.ts";
import { genericBlock } from "../stage/blocks.ts";
import { stagePath } from "../stage/head.ts";

/** A number as the studio prints it: en-US grouping (`39,447,085`). */
export const grouped = (value: number): string => value.toLocaleString("en-US");

/** A digest on the page: its first 12 hex characters, without the algorithm. */
export const shortDigest = (digest: string): string => digest.replace(/^sha256:/, "").slice(0, 12);

/** The view's delivery area and files; a member's view carries neither. */
export function deliveryOf(view: StudioStageView): StudioDeliveryView | null {
  return "delivery" in view ? view.delivery : null;
}

/** The owner retries only the failed or stale work named by the stage view. */
export function deliveryAgain(view: StudioStageView, actions: StageScreenActions, showLine: boolean): HTMLElement | null {
  const delivery = deliveryOf(view);
  if (view.viewer.kind !== "owner" || !delivery?.owner || delivery.again === null) return null;
  const again = delivery.again;
  const button = h("button", { type: "button", class: "lit", "data-action": "delivery-again" }, "Make again");
  const alert = h("p", { class: "call-alert", role: "alert", hidden: true });
  button.addEventListener("click", () => {
    button.disabled = true;
    alert.hidden = true;
    void api.deliveryAgain(view.productionId, view.stage.id, view.viewDigest, again.workId).then(() => actions.reload()).catch((error: unknown) => {
      if (error instanceof ApiError && error.code === "view_changed") return actions.reload(stageRefusal(error));
      alert.textContent = stageRefusal(error);
      alert.hidden = false;
      button.disabled = false;
    });
  });
  return h("div", { class: "delivery-again" }, showLine ? h("p", null, again.line) : null, h("div", { class: "toolbar" }, button), alert);
}
function filesOf(view: StudioStageView) {
  return "files" in view ? view.files : [];
}

/** The document blocks the server sent, drawn by the generic blocks. */
export function documentBlocks(view: StudioStageView): HTMLElement[] {
  const made = view.made;
  if (made.kind !== "document") return [];
  return made.blocks.map(genericBlock).filter((block): block is HTMLElement => block !== null);
}

/** The files made or read at the stage: name, size and digest. */
export function fileList(view: StudioStageView): HTMLElement[] {
  const files = filesOf(view);
  if (files.length === 0) return [];
  return [
    h("h3", { class: "made-heading" }, "Files"),
    h("ul", { class: "file-list delivery-file-list" }, files.map((file) => h("li", null, h("p", null, h("strong", null, file.name)), h("p", null, `${grouped(file.bytes)} bytes`), h("p", null, h("code", null, shortDigest(file.sha256)))))),
  ];
}

/** The four stages Release depends on, each with its stamp and word, each opening its stage. */
export function gateList(view: StudioStageView): HTMLElement | null {
  const made = view.made;
  if (made.kind !== "document") return null;
  const block = made.blocks.find((item) => item.type === "release");
  if (block === undefined || block.type !== "release") return null;
  return h("ul", { class: "gate-list release-gates" }, block.gates.map((gate) => h("li", null, h("a", { href: stagePath(view.productionId, gate.id) }, gate.label), h("span", { class: "stamp", "data-status": gate.stamp }, gate.word))));
}

/** What a Copy the link that did not reach the clipboard says. The copy is the page's own: the server has no part in it. */
const NOT_COPIED = "The link could not be copied.";
const LINK_ID = /^link_[0-9a-f]{24}$/;

/**
 * A link the owner has just made (3.7), drawn in place of its file's Get a link. A reload or a live redraw of the page draws it again; it
 * is let go when the person leaves the page, when it is stopped, and when the server lists it as stopped or expired. One at a time: the
 * production page that made it holds it.
 */
interface MadeLink {
  readonly productionId: string;
  readonly stageId: "destinations" | "archive";
  /** The page the link was made on. */
  readonly page: string;
  readonly fileKey: string;
  readonly linkId: string;
  readonly path: string | null;
  readonly line: string;
  /** The block as last drawn, or null before the first draw after the answer. A block that a later draw finds off the page left with its route. */
  drawn: HTMLElement | null;
}

let made: MadeLink | null = null;
/** The control the next draw of this page puts focus on: the new Download after a link is made, its file's Get a link after one is stopped. */
let focusNext: { readonly page: string; readonly selector: string } | null = null;

/** What the owner's controls in a delivery area act on: the view they were drawn from, its delivery area, and the stage's reload. */
interface DeliveryContext {
  readonly view: StudioStageView;
  readonly delivery: StudioDeliveryView;
  readonly actions: StageScreenActions;
  readonly stageId: "destinations" | "archive";
}

function contextOf(view: StudioStageView, actions: StageScreenActions): DeliveryContext | null {
  const delivery = deliveryOf(view);
  const stageId = view.stage.id;
  return delivery === null || (stageId !== "destinations" && stageId !== "archive") ? null : { view, delivery, actions, stageId };
}

/** The studio's own download path of a link, or null for anything else: only this app's route is ever an href or a copied address. */
function studioLinkPath(productionId: string, linkId: string, path: string | null): string | null {
  return path !== null && LINK_ID.test(linkId) && path === `/api/studio/productions/${encodeURIComponent(productionId)}/delivery/links/${linkId}` ? path : null;
}

/** The made link this draw shows, or null, letting go of one that is for another page, left the page, stopped or expired, or lost its file. */
function madeFor(ctx: DeliveryContext): MadeLink | null {
  const kept = made;
  if (kept === null) return null;
  const listed = ctx.delivery.links.find((link) => link.linkId === kept.linkId);
  const file = ctx.delivery.files.find((item) => item.key === kept.fileKey);
  // A view read before the link was made does not list it yet: that is not a sign it is gone. A listed link that is not live is.
  if (kept.productionId === ctx.view.productionId && kept.stageId === ctx.stageId && kept.page === location.pathname
    && (kept.drawn === null || kept.drawn.isConnected) && (listed === undefined || listed.state === "live") && file?.linkable === true) return kept;
  made = null;
  return null;
}

/**
 * Puts focus where the last answer sends it once this draw is on the page. The page draws in the same task that builds it, so a microtask
 * runs after the draw. A person who moved to another control while waiting keeps it: the draw carried it there (`same`).
 */
function focusWhenDrawn(): void {
  const wanted = focusNext;
  focusNext = null;
  if (wanted === null || wanted.page !== location.pathname) return;
  queueMicrotask(() => {
    if (document.getElementById("main")?.getAttribute("data-focus-carry") === "same") return;
    document.querySelector<HTMLElement>(wanted.selector)?.focus();
  });
}

/** Takes away the refusal printed under a control's row (its toolbar), before the control asks again. */
function clearRefusal(control: HTMLElement): void {
  const next = (control.closest(".toolbar") ?? control).nextElementSibling;
  if (next !== null && next.matches("p.call-alert[role=alert]")) next.remove();
}

/** Prints a refusal under the control's row, gives the control back and puts focus on it. */
function showRefusal(control: HTMLElement, words: string): void {
  clearRefusal(control);
  (control.closest(".toolbar") ?? control).after(h("p", { class: "call-alert", role: "alert" }, words));
  if (control instanceof HTMLButtonElement) control.disabled = false;
  control.focus();
}

/** The control on the page that stands for `pressed`: itself while it is drawn, else the one control a later draw gave its key. */
function onPage(pressed: HTMLElement): HTMLElement | null {
  if (pressed.isConnected) return pressed;
  const key = pressed.getAttribute("data-focus-key");
  const found = key === null ? [] : Array.from(document.querySelectorAll<HTMLElement>(`[data-focus-key="${CSS.escape(key)}"]`));
  return found.length === 1 ? found[0]! : null;
}

/** A refused request: a changed view reads the stage again with the sentence on top, as does a refusal whose control a redraw took away. */
function refuse(actions: StageScreenActions, pressed: HTMLElement, error: unknown): void {
  const words = stageRefusal(error);
  const control = error instanceof ApiError && error.code === "view_changed" ? null : onPage(pressed);
  if (control === null) void actions.reload(words);
  else showRefusal(control, words);
}

/** Get a link to one file: it asks for the view's own key, with the view it was read from, and draws the answer in its place. */
function getLink(ctx: DeliveryContext, file: StudioDeliveryFile): HTMLElement {
  const button = h("button", { type: "button", "data-action": "get-link", "aria-label": `Get a link to ${file.label}`, "data-focus-key": `get-link:${file.key}:${ctx.view.viewDigest}` }, "Get a link");
  button.addEventListener("click", () => {
    const page = location.pathname;
    button.disabled = true;
    clearRefusal(button);
    void api.deliveryLink(ctx.view.productionId, { stageId: ctx.stageId, viewDigest: ctx.view.viewDigest, file: file.key }).then(async (answer) => {
      // A person who left the page before the answer finds the link under Links you made when they come back.
      if (location.pathname !== page) return;
      made = { productionId: ctx.view.productionId, stageId: ctx.stageId, page, fileKey: file.key, linkId: answer.linkId, path: studioLinkPath(ctx.view.productionId, answer.linkId, answer.path), line: answer.line, drawn: null };
      focusNext = { page, selector: `.delivery-link[data-link="${CSS.escape(answer.linkId)}"] a[data-action="download"]` };
      await ctx.actions.reload();
    }, (error: unknown) => refuse(ctx.actions, button, error));
  });
  return h("div", { class: "toolbar" }, button);
}

/** How a link's controls are named: by its file's label, or by the link's own line when the file is no longer listed (after a void). */
type Naming = { readonly label: string } | { readonly describedBy: string };

/**
 * Download, Copy the link and Stop this link for one live link, then the line Copied. is printed on. Download is a plain anchor to the
 * studio path, which the browser follows; Copy the link writes this page's origin and that path, and only when pressed.
 */
function linkControls(ctx: DeliveryContext, link: { readonly linkId: string; readonly fileKey: string; readonly path: string | null }, naming: Naming): HTMLElement[] {
  const named = (words: string): string | null => ("label" in naming ? `${words} ${naming.label}` : null);
  const describedBy = "describedBy" in naming ? naming.describedBy : null;
  const path = link.path;
  // The page's router takes same-origin anchors in the page (router.ts); `_self` leaves this one to the browser, which follows the studio's
  // redirect to the file, or shows the studio's page for a link that stopped.
  const download = path === null ? null : h("a", { class: "button", href: path, target: "_self", rel: "noreferrer", "data-action": "download", "aria-label": named("Download"), "aria-describedby": describedBy }, "Download");
  const copy = path === null ? null : h("button", { type: "button", "data-action": "copy-link", "aria-label": named("Copy the link to"), "aria-describedby": describedBy, "data-focus-key": `copy-link:${link.linkId}` }, "Copy the link");
  const stop = h("button", { type: "button", "data-action": "stop-link", "aria-label": named("Stop this link to"), "aria-describedby": describedBy, "data-focus-key": `stop-link:${link.linkId}` }, "Stop this link");
  const status = h("p", { class: "status-line", role: "status" });
  if (copy !== null && path !== null) {
    copy.addEventListener("click", () => {
      clearRefusal(copy);
      status.textContent = "";
      const written = "clipboard" in navigator ? navigator.clipboard.writeText(`${location.origin}${path}`) : Promise.reject(new Error("no clipboard"));
      void written.then(() => {
        const shown = onPage(copy)?.closest(".toolbar")?.parentElement?.querySelector(":scope > .status-line");
        if (shown !== null && shown !== undefined) shown.textContent = "Copied.";
      }, () => {
        const shown = onPage(copy);
        if (shown !== null) showRefusal(shown, NOT_COPIED);
      });
    });
  }
  stop.addEventListener("click", () => {
    const page = location.pathname;
    stop.disabled = true;
    clearRefusal(stop);
    void api.deliveryStopLink(ctx.view.productionId, link.linkId).then(async () => {
      if (made?.linkId === link.linkId) made = null;
      if (location.pathname !== page) return;
      focusNext = { page, selector: `[data-file="${CSS.escape(link.fileKey)}"] button[data-action="get-link"]` };
      await ctx.actions.reload();
    }, (error: unknown) => refuse(ctx.actions, stop, error));
  });
  return [h("div", { class: "toolbar" }, download, copy, stop), status];
}

/** Where a file is linked from: the link just made for it, else its Get a link. Nothing for a file that cannot be linked. */
function linkArea(ctx: DeliveryContext, file: StudioDeliveryFile, kept: MadeLink | null): HTMLElement | null {
  if (!file.linkable) return null;
  if (kept === null || kept.fileKey !== file.key) return getLink(ctx, file);
  const block = h("div", { class: "delivery-link", "data-link": kept.linkId }, h("p", { class: "delivery-made" }, kept.line), linkControls(ctx, kept, { label: file.label }));
  kept.drawn = block;
  return block;
}

/** One of Links you made: its line, and its controls while it is live, except for the link drawn above, so no address is on the page twice. */
function linkItem(ctx: DeliveryContext, link: StudioDeliveryLinkItem, shown: string | null): HTMLElement {
  const lineId = `link-line-${link.linkId}`;
  const path = studioLinkPath(ctx.view.productionId, link.linkId, link.path);
  const file = ctx.delivery.files.find((item) => item.key === link.fileKey);
  return h(
    "li",
    { "data-link": link.linkId, "data-link-state": link.state },
    h("p", { id: lineId }, link.line),
    link.state === "live" && path !== null && link.linkId !== shown
      ? linkControls(ctx, { linkId: link.linkId, fileKey: link.fileKey, path }, file === undefined ? { describedBy: lineId } : { label: file.label })
      : null,
  );
}

/** Why no file can be linked, in the server's one sentence: a member, a studio with no signer, nothing released. */
const whyLine = (why: string | null): HTMLElement | null => (why === null ? null : h("p", { class: "delivery-why" }, why));

/**
 * The owner's part of a delivery area: what the stage lists, given the made link this draw shows, then Links you made, newest first as the
 * server lists them. Focus goes where the last answer sent it once the draw is on the page.
 */
function ownerArea(ctx: DeliveryContext, listed: (kept: MadeLink | null) => Child[]): Child[] {
  const kept = madeFor(ctx);
  const before = kept?.drawn ?? null;
  const items = listed(kept);
  // The made link's controls stay in its block only when this draw drew the block (`linkArea` sets `drawn`); otherwise the list has them.
  const shown = kept !== null && kept.drawn !== before ? kept.linkId : null;
  const links = ctx.delivery.links;
  focusWhenDrawn();
  return [items, links.length === 0 ? null : [h("h3", { class: "made-heading" }, "Links you made"), h("ul", { class: "delivery-links" }, links.map((link) => linkItem(ctx, link, shown)))]];
}

/**
 * The delivery area of Destinations (3.7): the release line; why no file can be linked, when that is not the release line itself; each
 * released file with its format, size and digest and its Get a link; then Links you made. A member reads only why.
 */
export function destinationsArea(view: StudioStageView, actions: StageScreenActions): HTMLElement | null {
  const ctx = contextOf(view, actions);
  if (ctx === null) return null;
  const delivery = ctx.delivery;
  return h(
    "section",
    { class: "delivery-area", "aria-label": "Released files" },
    view.viewer.kind !== "owner" || !delivery.owner ? whyLine(delivery.why) : ownerArea(ctx, (kept) => [
      delivery.release.line === "" ? null : h("p", { class: "delivery-release" }, delivery.release.line),
      delivery.why === delivery.release.line ? null : whyLine(delivery.why),
      delivery.files.length === 0 ? null : h("ul", { class: "delivery-files" }, delivery.files.map((file) => h(
        "li",
        { "data-file": file.key },
        h("p", null, h("strong", null, file.label)),
        h("p", { class: "meta" }, `${file.format} · ${file.size} · `, h("code", null, shortDigest(file.digest))),
        linkArea(ctx, file, kept),
      ))),
    ]),
  );
}

/**
 * One audit export (7.5): its name bold and the rest of its line, its file's format, size and digest, its Digest check (the line that names
 * the failing files when it failed), As asked, and its Get a link.
 */
function exportItem(ctx: DeliveryContext, item: StudioDeliveryExport, kept: MadeLink | null): HTMLElement {
  const file = ctx.delivery.files.find((candidate) => candidate.key === item.fileKey);
  const label = file?.label;
  return h(
    "li",
    { "data-export": item.number, "data-file": item.fileKey },
    h("p", null, label !== undefined && item.line.startsWith(label) ? [h("strong", null, label), item.line.slice(label.length)] : item.line),
    file === undefined ? null : h("p", { class: "meta" }, `${file.format} · ${file.size} · `, h("code", null, shortDigest(file.digest))),
    item.checkLine === undefined ? h("p", null, item.digestLine) : h("p", { class: "delivery-check" }, item.checkLine),
    h("p", null, item.askedLine),
    file === undefined ? null : linkArea(ctx, file, kept),
  );
}

/** Make an audit export now: it asks with the view it was read from, and the stage is read again for what it started. */
function makeExport(ctx: DeliveryContext): HTMLElement {
  const button = h("button", { type: "button", "data-action": "make-export", "data-focus-key": `make-export:${ctx.view.viewDigest}` }, "Make an audit export now");
  button.addEventListener("click", () => {
    button.disabled = true;
    clearRefusal(button);
    void api.deliveryExport(ctx.view.productionId, ctx.view.viewDigest).then(() => ctx.actions.reload(), (error: unknown) => refuse(ctx.actions, button, error));
  });
  return h("div", { class: "toolbar" }, button);
}

/**
 * The export area of Archive (7.5): Audit exports and what is kept; Make an audit export now when one can be made; the export's state, said
 * once, with Make again under it; why no export can be linked, when that says something more; each export, newest first; then the export
 * links, listed once. A member reads only why.
 */
export function archiveArea(view: StudioStageView, actions: StageScreenActions): HTMLElement | null {
  const ctx = contextOf(view, actions);
  if (ctx === null) return null;
  const delivery = ctx.delivery;
  const line = delivery.archive?.line ?? null;
  const again = delivery.again;
  const exports = delivery.archive?.exports ?? [];
  return h(
    "section",
    { class: "delivery-area", "aria-labelledby": "audit-exports-h" },
    h("h3", { class: "made-heading", id: "audit-exports-h" }, "Audit exports"),
    view.viewer.kind !== "owner" || !delivery.owner ? whyLine(delivery.why) : ownerArea(ctx, (kept) => [
      delivery.note === null ? null : h("p", { class: "delivery-kept" }, delivery.note),
      delivery.exportable ? makeExport(ctx) : null,
      line === null ? null : h("p", { class: "delivery-line" }, line),
      deliveryAgain(view, actions, again !== null && again.line !== line),
      delivery.why === line || delivery.why === again?.line ? null : whyLine(delivery.why),
      exports.length === 0 ? null : h("ul", { class: "delivery-exports" }, exports.map((item) => exportItem(ctx, item, kept))),
    ]),
  );
}

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? "" : "s"}`;

interface OtioLike {
  readonly name?: unknown;
  readonly tracks?: { readonly children?: readonly { readonly OTIO_SCHEMA?: unknown; readonly children?: readonly { readonly OTIO_SCHEMA?: unknown; readonly source_range?: { readonly duration?: { readonly value?: unknown; readonly rate?: unknown } } }[] }[] };
}

/** `<name>: <frames> frames at <rate> a second, <n> track(s), <m> clip(s).`, read from the timeline itself. */
export function timelineSummary(fallbackName: string, value: unknown): string {
  const otio = (typeof value === "object" && value !== null ? value : {}) as OtioLike;
  const tracks = (otio.tracks?.children ?? []).filter((track) => typeof track.OTIO_SCHEMA === "string" && track.OTIO_SCHEMA.startsWith("Track."));
  const clips = tracks.flatMap((track) => (track.children ?? []).filter((item) => typeof item.OTIO_SCHEMA === "string" && item.OTIO_SCHEMA.startsWith("Clip.")));
  const frames = Math.max(0, ...tracks.map((track) => (track.children ?? []).reduce((sum, item) => sum + (typeof item.source_range?.duration?.value === "number" ? item.source_range.duration.value : 0), 0)));
  const rate = clips.map((clip) => clip.source_range?.duration?.rate).find((item): item is number => typeof item === "number") ?? 0;
  const name = typeof otio.name === "string" && otio.name !== "" ? otio.name : fallbackName;
  return `${name}: ${grouped(Math.round(frames))} frames at ${grouped(rate)} a second, ${plural(tracks.length, "track")}, ${plural(clips.length, "clip")}.`;
}

/**
 * Saves the timeline file. The file and its address are made only now, when asked, from the text already shown, and the
 * address is let go at once: no link to it ever sits in the page.
 */
function download(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const anchor = document.createElement("a");
  anchor.download = name;
  anchor.href = url;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/** The timeline file's dialog: what it is, its summary, Download the timeline file, and its text indented by two spaces. */
export async function openTimelineFile(view: StudioStageView, name: string, revision: number): Promise<void> {
  let value: unknown;
  try {
    value = await api.deliveryTimeline(view.productionId, revision);
  } catch {
    showDialog(name, true, h("p", { role: "alert" }, "The timeline file did not load."));
    return;
  }
  const text = JSON.stringify(value, null, 2);
  const save = h("button", { type: "button", class: "lit", "data-action": "download-timeline" }, "Download the timeline file");
  save.addEventListener("click", () => download(name, text));
  showDialog(
    name,
    true,
    h("p", null, "The timeline as editing software opens it: OpenTimelineIO."),
    view.viewer.kind === "member" ? h("p", null, "Notes are left out of this copy.") : null,
    h("p", null, timelineSummary(name, value)),
    h("p", null, save),
    h("pre", { class: "otio-file" }, text),
  );
}

/** The handoff's timeline file: the delivery area's name, else the handoff file's name with `.otio`. */
export function timelineName(view: StudioStageView): string | null {
  const named = deliveryOf(view)?.timeline?.name;
  if (named !== undefined) return named;
  const handoff = filesOf(view).find((file) => file.name.endsWith(".otioz"));
  return handoff === undefined ? null : handoff.name.replace(/\.otioz$/, ".otio");
}
