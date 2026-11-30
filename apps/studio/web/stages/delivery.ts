import type { StudioDeliveryFile, StudioDeliveryView } from "../../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { api, ApiError, type StudioStageView } from "../api.ts";
import { h } from "../dom.ts";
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

/** One released file: its label, format, size and digest. No link control: signed links are not offered here. */
function releasedFile(file: StudioDeliveryFile): HTMLElement {
  return h("li", { "data-file": file.key }, h("p", null, h("strong", null, file.label)), h("p", null, file.format), h("p", null, file.size), h("p", null, h("code", null, shortDigest(file.digest))));
}

/** The delivery area of Destinations: the release line, then the released files. */
export function deliveryArea(delivery: StudioDeliveryView): HTMLElement {
  return h(
    "section",
    { class: "delivery-area", "aria-label": "Released files" },
    h("p", { class: "delivery-release" }, delivery.release.line),
    delivery.files.length === 0 ? null : h("ul", { class: "delivery-files" }, delivery.files.map(releasedFile)),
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
