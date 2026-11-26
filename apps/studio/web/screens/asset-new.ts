/**
 * New shared asset, in the shell's dialog (the approved mock's dialog): the kind, where it is shared, its name, the
 * person's own words, the client's files and, for a picture, what rights the person holds in it. The agents make it and bring it
 * back for a call; nothing here sets a value by hand. The studio quotes the make first, and the asset's page asks for the passkey
 * before anything is spent. The kind and the place each narrow the other to what the shared-assets contract lets a project hold.
 */

import { ApiError } from "../api.ts";
import { assetPath, type LibraryFileReply, type LibraryFileRights, type SharedAssetMakeBody, type SharedAssetMakeReply, type SharedLibraryView, type SharedPlace } from "../api-shared.ts";
import { h, replaceChildren } from "../dom.ts";
import { COMMERCIAL_FIRST, FILE_TOO_LARGE, FILES_FIRST, PICTURE_TYPES, RIGHTS_FIRST, assetMakeRefusal, libraryFileRefusal } from "../refusals.ts";

export interface NewSharedAssetActions {
  /** Add one client file to the library, with what its owner says about the rights to it. Rejects with the server's refusal. */
  readonly upload: (file: File, rights: LibraryFileRights) => Promise<LibraryFileReply>;
  /** Ask the studio to make it. Resolves with the asset it will be; rejects with the server's refusal. */
  readonly make: (body: SharedAssetMakeBody) => Promise<SharedAssetMakeReply>;
  /** Open a client path: the new asset's page. */
  readonly go: (path: string) => void;
}

/** The kind the studio makes itself, from a reference image. Every other kind is work for the person's connected assistant, which brings it back for a call. */
const MADE_KIND = "characters-voices";
/** The kinds that are the client's own: made from the client's files, never drawn from words. */
const NEEDS_FILES: readonly string[] = ["brand", "products"];
/** What a person may say about the rights to a picture. The studio records the answer as their source licence for the file. */
const RIGHTS_BASES: readonly { readonly id: string; readonly label: string }[] = [
  { id: "made", label: "I made it" },
  { id: "licensed", label: "It is licensed to me or my client for commercial editing and use" },
  { id: "stock", label: "It is stock I have a licence for that allows commercial editing" },
];
const PICTURES: readonly string[] = ["image/png", "image/jpeg", "image/webp"];
/** The largest client file the library takes (packages/pipeline STUDIO_LIBRARY_UPLOAD_MAX_BYTES). */
const MAX_FILE_BYTES = 20 * 1024 * 1024;

/** Opens the dialog. `where` is the place to start on, null for the client; `placeLabel` names a place in the list. */
export function openNewSharedAsset(view: SharedLibraryView, where: string | null, placeLabel: (place: SharedPlace) => string, actions: NewSharedAssetActions): void {
  const dialog = document.getElementById("dialog");
  if (!(dialog instanceof HTMLDialogElement)) throw new Error("the page has no dialog#dialog");
  const client = view.client;

  const kind = h("select", { id: "asset-kind", name: "kind" });
  const place = h("select", { id: "asset-where", name: "where" });
  const name = h("input", { id: "asset-name", name: "name", type: "text", autocomplete: "off" });
  const words = h("textarea", { id: "asset-words", name: "words", "aria-describedby": "asset-words-hint" });
  const files = h("input", { id: "asset-files", name: "file", type: "file", accept: PICTURES.join(","), "aria-describedby": "asset-files-hint" });
  const rights = h("select", { id: "asset-rights", name: "rights", "aria-describedby": "asset-rights-hint" }, [h("option", { value: "" }, "Choose"), ...RIGHTS_BASES.map((entry) => h("option", { value: entry.id }, entry.label))]);
  const licence = h("input", { id: "asset-licence", name: "licence", type: "text", autocomplete: "off" });
  const commercial = h("input", { id: "asset-commercial", name: "commercial", type: "checkbox" });
  const alert = h("p", { class: "call-alert", role: "alert", hidden: true });
  const make = h("button", { type: "submit", class: "lit", "data-action": "make-asset" }, "Make it");
  const cancel = h("button", { type: "button", class: "quiet" }, "Cancel");
  const form = h(
    "form",
    { class: "new-project-form new-asset-form", novalidate: true },
    h("label", { for: "asset-kind" }, "Kind"),
    kind,
    h("label", { for: "asset-where" }, "Shared with"),
    place,
    h("label", { for: "asset-name" }, "Name"),
    name,
    h("label", { for: "asset-words" }, "Describe it in your own words"),
    h("p", { class: "hint", id: "asset-words-hint" }, "The agents make it, check it and bring it back for your call."),
    words,
    h("label", { for: "asset-files" }, "The client's files"),
    h("p", { class: "hint", id: "asset-files-hint" }, "Marks, guides or photos, as PNG, JPEG or WebP. The studio never draws a client's mark or product from words."),
    files,
    h("label", { for: "asset-rights" }, "Rights for this picture"),
    h("p", { class: "hint", id: "asset-rights-hint" }, "The studio records this as your source licence for the picture, under Sources & rights, where you can withdraw it. It edits the picture for pay, so the rights must allow commercial editing and use."),
    rights,
    h("label", { for: "asset-licence" }, "Where the licence is (optional)"),
    licence,
    h("label", { for: "asset-commercial" }, "This licence allows commercial editing and use"),
    commercial,
    h("div", { class: "toolbar dialog-actions" }, make, cancel),
    alert,
  );
  const close = h("button", { type: "button", class: "quiet", "aria-label": "Close dialog" }, "Close");
  const clientWord = client.projectId === "own" ? "All your work" : `Everything for ${client.title}`;

  // The kind and the place narrow each other to what the shared-assets contract lets a project of that kind hold, so the form never offers a pair the studio would refuse.
  // The one chosen keeps its choice while the other can still hold it.
  const kindsAt = (placeId: string): SharedLibraryView["kinds"] => {
    const here = view.places.find((entry) => entry.projectId === placeId);
    return here === undefined ? view.kinds : view.kinds.filter((entry) => entry.holds.includes(here.kind));
  };
  const placesFor = (kindId: string): readonly SharedPlace[] => {
    const holder = view.kinds.find((entry) => entry.id === kindId);
    return holder === undefined ? view.places : view.places.filter((entry) => holder.holds.includes(entry.kind));
  };
  const showKinds = (preferred: string, placeId: string): void => {
    const kinds = kindsAt(placeId);
    replaceChildren(kind, kinds.map((entry) => h("option", { value: entry.id }, entry.label)));
    kind.value = kinds.some((entry) => entry.id === preferred) ? preferred : kinds.find((entry) => entry.id === MADE_KIND)?.id ?? kinds[0]?.id ?? "";
  };
  const showPlaces = (preferred: string): void => {
    const places = placesFor(kind.value);
    replaceChildren(place, places.map((entry) => h("option", { value: entry.projectId }, entry.projectId === client.projectId ? clientWord : placeLabel(entry))));
    place.value = places.some((entry) => entry.projectId === preferred) ? preferred : places.find((entry) => entry.projectId === client.projectId)?.projectId ?? places[0]?.projectId ?? "";
  };
  const refuse = (line: string, field: HTMLElement | null): void => {
    alert.textContent = line;
    alert.hidden = false;
    field?.focus();
  };

  // One token per request: the same request sent again is made once; a changed one is a new attempt.
  let token = createToken();
  let sentKey: string | null = null;
  let uploaded: { readonly file: File; readonly declared: string; readonly reply: LibraryFileReply } | null = null;
  let sending = false;
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (sending) return;
    const text = name.value.trim();
    const file = files.files?.[0] ?? null;
    if (text === "") return refuse("Give it a name.", name);
    if ((NEEDS_FILES.includes(kind.value) || kind.value === MADE_KIND) && file === null) return refuse(FILES_FIRST, files);
    if (file !== null && !PICTURES.includes(file.type)) return refuse(PICTURE_TYPES, files);
    if (file !== null && file.size > MAX_FILE_BYTES) return refuse(FILE_TOO_LARGE, files);
    if (file !== null && rights.value === "") return refuse(RIGHTS_FIRST, rights);
    if (file !== null && !commercial.checked) return refuse(COMMERCIAL_FIRST, commercial);
    sending = true;
    make.disabled = true;
    alert.hidden = true;
    void (async () => {
      let uploading = false;
      try {
        let reference: SharedAssetMakeBody["file"] = null;
        if (file !== null) {
          uploading = true;
          // The declaration is part of what was added: a changed place or a changed word on the rights adds the picture again, and the same one adds it once.
          const declaration: LibraryFileRights = { holderId: place.value, basis: rights.value, where: licence.value.trim(), commercialEditing: commercial.checked };
          const declared = JSON.stringify(declaration);
          if (uploaded?.file !== file || uploaded.declared !== declared) uploaded = { file, declared, reply: await actions.upload(file, declaration) };
          uploading = false;
          reference = { artifactId: uploaded.reply.file.artifactId, digest: uploaded.reply.file.digest };
        }
        const request = { holderId: place.value, kind: kind.value, name: text, words: words.value.trim(), file: reference };
        const key = JSON.stringify(request);
        if (sentKey !== null && sentKey !== key) token = createToken();
        sentKey = key;
        const made = await actions.make({ token, ...request });
        dialog.close();
        actions.go(assetPath(made.asset));
      } catch (error) {
        sending = false;
        make.disabled = false;
        if (uploading) return refuse(libraryFileRefusal(error), error instanceof ApiError && (error.code === "rights_required" || error.code === "invalid_body") ? rights : files);
        const code = error instanceof ApiError ? error.code : null;
        refuse(assetMakeRefusal(error), code === "name_taken" ? name : code === "file_required" ? files : null);
      }
    })();
  });
  kind.addEventListener("change", () => { showPlaces(place.value); showKinds(kind.value, place.value); });
  place.addEventListener("change", () => { showKinds(kind.value, place.value); showPlaces(place.value); });
  close.addEventListener("click", () => dialog.close());
  cancel.addEventListener("click", () => dialog.close());

  if (dialog.open) dialog.close();
  dialog.className = "";
  dialog.onclick = null;
  dialog.onkeydown = null;
  replaceChildren(dialog, h("div", { class: "dialog-head" }, h("h2", { id: "dialog-title" }, "New shared asset"), close), h("div", { class: "dialog-body" }, form));
  const start = where ?? client.projectId;
  showKinds(view.kind ?? MADE_KIND, start);
  showPlaces(start);
  dialog.showModal();
  name.focus();
}

/** A 16-byte random token, hex. */
function createToken(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
