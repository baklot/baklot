/**
 * A client's shared library (L-ASSETS section 5.4, the mock's Shared library): what the client and each project under it
 * holds, as cards in tree order, filtered by Kind and Where. The client's own part leads when it holds something and closes
 * the library when it does not; Where shows one place, and a Kind leaves out the places that hold none of it. Each card
 * says what the asset is, where it stands and how many productions have verifiably used it. New shared asset opens its
 * dialog, starting on the place Where shows.
 */

import {
  OWN_PROJECT_ID, assetPath, projectPath, sharedCardWords, sharedStamp, usedByWords,
  type SharedAsset, type SharedLibraryView, type SharedPlace,
} from "../api-shared.ts";
import { h, renderedWith } from "../dom.ts";
import { openNewSharedAsset, type NewSharedAssetActions } from "./asset-new.ts";

export interface SharedLibraryActions {
  /** Show the library with these filters, null for All: the page moves to `sharedLibraryPath` and reads it again. */
  readonly filter: (kind: string | null, where: string | null) => void;
  /** What New shared asset sends and where it goes once the studio takes it. */
  readonly newAsset: NewSharedAssetActions;
}

/** A place in the Where list: its name and kind first, so a narrow list still shows them, then the path above it. */
function placeLabel(place: SharedPlace): string {
  if (place.kind === "client") return place.title;
  return `${place.title} · ${place.kindWord}${place.above.length === 0 ? "" : ` · in ${place.above.map((above) => above.title).join(" / ")}`}`;
}

/** One asset as a card: one link to its page, with its name, kind, one line, stamp and its verified use. */
function card(asset: SharedAsset, holder: SharedPlace): HTMLElement {
  const used = usedByWords(asset.usedBy, holder.kind);
  return h(
    "li",
    null,
    h(
      "a",
      { class: "asset-card", href: assetPath(asset.asset) },
      h("h3", null, asset.name),
      h("span", { class: "asset-kind" }, asset.kindLabel),
      asset.line === null ? null : h("span", { class: "asset-line" }, asset.line),
      h("span", { class: "asset-foot" }, h("span", { class: "stamp", "data-status": sharedStamp(asset.state) }, sharedCardWords(asset.state)), used === null ? null : h("span", null, used)),
    ),
  );
}

export function sharedLibraryScreen(view: SharedLibraryView, actions: SharedLibraryActions): HTMLElement {
  const client = view.client;
  const own = client.projectId === OWN_PROJECT_ID;
  const clientPlace = view.places.find((place) => place.projectId === client.projectId) ?? { ...client, above: [] };
  const held = new Map(view.parts.map((part) => [part.place.projectId, part]));
  const partOf = (place: SharedPlace) => held.get(place.projectId) ?? { place, assets: [] };
  const clientPart = partOf(clientPlace);
  const holders = view.parts.filter((part) => part.place.projectId !== client.projectId && part.assets.length > 0);
  const chosen = view.where === null ? null : view.places.find((place) => place.projectId === view.where) ?? null;
  const order = view.where !== null
    ? chosen === null ? [] : [partOf(chosen)]
    : clientPart.assets.length > 0 ? [clientPart, ...holders] : [...holders, clientPart];
  const shown = view.kind === null ? order : order.filter((part) => part.assets.length > 0);

  const parts = shown.map((part, index) => {
    const place = part.place;
    const id = `place-${index}`;
    const parent = place.above.at(-1);
    const meta = place.projectId === client.projectId ? null : parent === undefined ? place.kindWord : `${place.kindWord} · in ${parent.placeName}`;
    const none = own && place.projectId === client.projectId ? "Nothing is shared across all your work yet." : "Nothing is shared yet.";
    return h(
      "section",
      { class: "library-part glass-pane", "aria-labelledby": id },
      h("div", { class: "part-head" }, h("h2", { id }, h("a", { href: projectPath(place.projectId) }, place.title)), meta === null ? null : h("p", { class: "meta" }, meta)),
      part.assets.length === 0 ? h("p", null, none) : h("ul", { class: "asset-cards" }, part.assets.map((asset) => card(asset, place))),
    );
  });

  const kind = h("select", { id: "shared-kind", name: "kind" }, h("option", { value: "" }, "All"), view.kinds.map((entry) => h("option", { value: entry.id }, entry.label)));
  renderedWith(kind, view.kind !== null && view.kinds.some((entry) => entry.id === view.kind) ? view.kind : "");
  const where = h("select", { id: "shared-where", name: "where" }, h("option", { value: "" }, "All"), view.places.map((place) => h("option", { value: place.projectId }, placeLabel(place))));
  renderedWith(where, chosen === null ? "" : chosen.projectId);
  const change = (): void => actions.filter(kind.value === "" ? null : kind.value, where.value === "" ? null : where.value);
  kind.addEventListener("change", change);
  where.addEventListener("change", change);

  const lead = own
    ? "What your series and productions take and keep: characters and voices, intros, looks and rules, music, sources and rights."
    : `What every production for ${client.title} takes and keeps: its marks and colours, its products, its idents and its rules.`;
  const make = h("button", { type: "button", class: "lit", "data-primary": true, "data-action": "new-asset" }, "New shared asset");
  make.addEventListener("click", () => openNewSharedAsset(view, view.where, placeLabel, actions.newAsset));
  return h(
    "div",
    { class: "studio assets-page", "data-project": client.projectId },
    h("header", { class: "studio-head glass-pane" }, h("div", null, h("p", { class: "stage-phase" }, client.title), h("h1", { tabindex: "-1" }, "Shared library"), h("p", { class: "lead" }, lead)), make),
    h("div", { class: "library-filter glass-pane" }, h("label", { for: "shared-kind" }, "Kind"), kind, h("label", { for: "shared-where" }, "Where"), where),
    parts.length === 0 ? h("p", { class: "page-empty glass-pane" }, "Nothing of this kind is shared yet.") : parts,
  );
}
