import type { StudioBlock } from "../api.ts";
import { h } from "../dom.ts";
import { showDialog } from "../frame/dialogs.ts";

type RecordsBlock = Extract<StudioBlock, { readonly type: "records" }>;
type RecordItem = RecordsBlock["records"][number];

/** A day and month, with the year only when it is not this year. */
export function dayWords(iso: string): string {
  const at = new Date(iso);
  const sameYear = at.getUTCFullYear() === new Date().getUTCFullYear();
  return at.toLocaleDateString("en-GB", { day: "numeric", month: "long", ...(sameYear ? {} : { year: "numeric" }), timeZone: "UTC" });
}

/** A held document's text, read from the server and shown in a dialog. The text is the record's own and is never run. */
async function readTheRecord(record: RecordItem, textUrl: string): Promise<void> {
  try {
    const response = await fetch(textUrl, { credentials: "same-origin", headers: { accept: "application/json" } });
    if (!response.ok) throw new Error(`the studio answered ${response.status}`);
    const read = (await response.json()) as { readonly name: string; readonly text: string };
    showDialog(read.name, true, h("pre", { class: "record-text" }, read.text));
  } catch {
    showDialog(record.name, true, h("p", null, "This record could not be read."));
  }
}

/** A kept image, video or sound in the browser's own element: ranges and controls come from the media route, and a note on it pins to the stage. */
function mediaOf(record: RecordItem): HTMLElement | null {
  const { media } = record;
  if (record.playbackHold !== null) return h("p", { class: "record-hold", role: "status" }, record.playbackHold);
  if (media === null) return null;
  if (media.kind === "image") return h("img", { src: media.url, alt: record.name, loading: "lazy", class: "record-media" });
  if (media.kind === "video") return h("video", { src: media.url, controls: "", preload: "metadata", class: "record-media", "aria-label": record.name });
  if (media.kind === "audio") return h("audio", { src: media.url, controls: "", preload: "metadata", class: "record-media", "aria-label": record.name });
  return null;
}

function recordBody(record: RecordItem): HTMLElement | null {
  if (!record.held) return h("p", null, "Named in the record, but the file is not in it.");
  if (record.textUrl === null) return null;
  const textUrl = record.textUrl;
  const button = h("button", { type: "button", class: "quiet", "aria-label": `Read the record: ${record.name}` }, "Read the record");
  button.addEventListener("click", () => void readTheRecord(record, textUrl));
  return h("div", { class: "toolbar" }, button);
}

/** What an imported production holds for a stage: each record by name, what it says, when it was recorded, and its text when it was kept. */
export function recordsBlock(block: RecordsBlock): HTMLElement {
  return h(
    "div",
    { class: "imported-records" },
    h("h3", { class: "made-heading" }, "Imported records"),
    h(
      "ul",
      { class: "item-list records" },
      block.records.map((record) =>
        h(
          "li",
          { class: "record" },
          h("h4", null, record.name),
          h("p", null, record.summary),
          h("p", { class: "meta" }, record.recordedAt === null ? "Recorded on an unknown date" : `Recorded ${dayWords(record.recordedAt)}`),
          mediaOf(record),
          recordBody(record),
        ),
      ),
    ),
  );
}
