import type { StudioProductionFrameView } from "../api.ts";
import { h, replaceChildren, type Child } from "../dom.ts";
import { rememberOpener, returnToOpener } from "../focus-carry.ts";

/**
 * The one shared dialog of the shell (`dialog#dialog`): a head with its title and Close, then its body. Escape closes it
 * (the dialog's own cancel), and a link chosen inside it closes it before the page moves.
 */
export function showDialog(title: string, wide: boolean, ...body: Child[]): HTMLDialogElement {
  const dialog = document.getElementById("dialog");
  if (!(dialog instanceof HTMLDialogElement)) throw new Error("the page has no dialog#dialog");
  if (dialog.open) dialog.close();
  const close = h("button", { type: "button", class: "quiet", "aria-label": "Close dialog" }, "Close");
  close.addEventListener("click", () => dialog.close());
  dialog.className = wide ? "wide" : "";
  replaceChildren(dialog, h("div", { class: "dialog-head" }, h("h2", { id: "dialog-title" }, title), close), h("div", { class: "dialog-body" }, ...body));
  dialog.onclick = (event) => {
    if (event.target instanceof Element && event.target.closest("a[href]") !== null) dialog.close();
  };
  // Escape closes the dialog even from the search field, where the browser would first only clear the text.
  dialog.onkeydown = (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    dialog.close();
  };
  // A page drawn while the dialog is open replaces the control it was opened from, which the browser cannot then return focus to.
  const opener = rememberOpener();
  dialog.onclose = () => {
    if (!dialog.open) returnToOpener(opener);
  };
  dialog.showModal();
  return dialog;
}

/** About: the fonts and their licences. */
export function openAbout(): void {
  const licence = (name: string, file: string) => h("li", null, h("a", { href: `/assets/fonts/${file}` }, `${name} licence`));
  showDialog(
    "About",
    false,
    h("p", null, "Fonts: Atkinson Hyperlegible Next, Atkinson Hyperlegible Mono and Source Serif 4, under the SIL Open Font License 1.1."),
    h(
      "ul",
      { class: "licences" },
      licence("Atkinson Hyperlegible Next", "OFL-atkinson-hyperlegible-next.txt"),
      licence("Atkinson Hyperlegible Mono", "OFL-atkinson-hyperlegible-mono.txt"),
      licence("Source Serif 4", "OFL-source-serif-4.txt"),
    ),
  );
}

/** All stages: the ten phases, each stage with its status and what it is for, and a search over label and purpose. */
export function openAllStages(frame: StudioProductionFrameView): void {
  const rows: { readonly row: HTMLElement; readonly section: HTMLElement; readonly text: string }[] = [];
  const phases = frame.phases.map((phase) => {
    const section = h("section", { class: "map-phase", "aria-label": phase.name }, h("h3", null, `${phase.number} · ${phase.name}`));
    for (const stage of phase.stages) {
      const row = h(
        "a",
        { class: "map-row", href: `/studio/${encodeURIComponent(frame.productionId)}/${encodeURIComponent(stage.id)}` },
        h("span", { class: "map-label" }, stage.label),
        h("span", { class: "stamp", "data-status": stage.stamp }, stage.word),
        h("span", { class: "map-purpose" }, stage.purpose),
      );
      section.append(row);
      rows.push({ row, section, text: `${stage.label} ${stage.purpose}`.toLowerCase() });
    }
    return section;
  });
  const total = frame.phases.reduce((count, phase) => count + phase.stages.length, 0);
  const search = h("input", { id: "stage-search", type: "search", autocomplete: "off" });
  const empty = h("p", { class: "map-empty", hidden: true }, "No stage matches.");
  search.addEventListener("input", () => {
    const query = search.value.trim().toLowerCase();
    for (const { row, text } of rows) row.hidden = query !== "" && !text.includes(query);
    for (const section of phases) section.hidden = rows.every((entry) => entry.section !== section || entry.row.hidden);
    empty.hidden = rows.some(({ row }) => !row.hidden);
  });
  showDialog(`All ${total} stages`, true, h("label", { for: "stage-search" }, "Find a stage"), search, h("div", { class: "stage-map" }, phases), empty);
}
