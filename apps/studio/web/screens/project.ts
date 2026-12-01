/**
 * A project's home (L-ASSETS section 5.3, the mock's project page), one page for every kind of project: where it sits, as
 * the path of projects above it; what it is and what has been spent below it, a rollup with no budget of its own; what
 * waits for the owner; the projects inside it; a series' episodes or a campaign's pieces; the productions placed in it;
 * and what it shares. New production and Start episode open New production with the place, the form and the title
 * preselected. A project made here goes inside this one.
 */

import { ApiError, type StageStamp, type StudioProjectKind } from "../api.ts";
import {
  OWN_PROJECT_ID, assetPath, countOf, newProductionPath, projectPath, sharedLibraryPath, sharedRowWords, sharedStamp,
  sharedStatusLine, sharedVersionWords, usedByWords,
  type NewProjectRequest, type ProjectScreenView, type SharedAsset, type SharedNotice, type SharedProductionRow, type SharedProject,
} from "../api-shared.ts";
import type { StudioProjectRefusalCode } from "../commission-contract.ts";
import { h, renderedWith, replaceChildren, type Child } from "../dom.ts";
import { linkedLine, stagePath } from "../stage/head.ts";
import { spendBlock } from "./studio.ts";

export interface ProjectScreenActions {
  /** Go to a client path: the new project's home once it is made. */
  readonly go: (path: string) => void;
  /** Make a project inside this one. Resolves with its id once it is made; rejects with the server's refusal. */
  readonly createProject: (request: NewProjectRequest) => Promise<{ readonly projectId: string }>;
}

/** A kind as a choice. Inside a franchise a franchise is offered as Sub-franchise. */
const KIND_WORD: Readonly<Record<StudioProjectKind, string>> = {
  client: "Client", brand: "Brand", franchise: "Franchise", campaign: "Campaign", series: "Series", season: "Season", other: "Something else",
};
/** What usually goes inside each kind, offered first. */
const SUGGEST: Readonly<Partial<Record<StudioProjectKind, StudioProjectKind>>> = { brand: "campaign", franchise: "series", series: "season" };

/** The project engine's closed refusal codes and the words shown to the person making the project. */
const PROJECT_REFUSALS: Readonly<Record<StudioProjectRefusalCode, string>> = {
  invalid_choice: "Choose a valid project and planned episode count.",
  name_empty: "Give it a name.",
  name_too_long: "A name is at most 120 characters.",
  title_taken: "This project already holds something with this name.",
  unknown_project: "Choose a project for this client.",
  kind_not_allowed: "Choose a kind that belongs in this project.",
  too_deep: "Projects go at most eight levels deep.",
  too_many: "This studio holds as many projects and productions as it can.",
  form_not_allowed: "This kind of production cannot be placed here.",
  already_placed: "This production already belongs to a project and cannot be moved.",
  conflict: "This project request conflicts with an existing project.",
};

function stampOf(status: StageStamp, word: string): HTMLElement {
  return h("span", { class: "stamp", "data-status": status }, word);
}

function kindOption(kind: StudioProjectKind, parent: StudioProjectKind): string {
  return kind === "franchise" && parent === "franchise" ? "Sub-franchise" : KIND_WORD[kind];
}

/** A link to a shared asset's page, its name the link's words. */
function assetLink(asset: SharedAsset): HTMLElement {
  return h("a", { href: assetPath(asset.asset) }, asset.name);
}

/** One section of the home: its heading, a link beside it when it has one, then its rows. */
function homePart(title: string, body: Child, extra: Child = null): HTMLElement {
  const id = `part-${title.toLowerCase().replace(/[^a-z]+/g, "-")}`;
  return h("section", { class: "glass-pane home-part", "aria-labelledby": id }, h("div", { class: "part-head" }, h("h2", { id }, title), extra), body);
}

/** Productions as W1's rows: each one link to the stage that waits, with its spend; Spending limits under a row with no limit. */
function productionRows(rows: readonly SharedProductionRow[]): HTMLElement {
  return h(
    "div",
    { class: "project-list" },
    rows.map((row) => {
      const link = h(
        "a",
        { class: "project-row", href: stagePath(row.productionId, row.waiting.id) },
        h("div", { class: "project-thumb viewer form-tile" }, h("span", null, row.formWord)),
        h("div", null, h("h3", null, row.title), h("p", { class: "project-form" }, row.scope), spendBlock(row.spend)),
        h("p", { class: "project-stage" }, h("span", null, row.waiting.label), stampOf(row.waiting.stamp, row.waiting.word)),
      );
      // A row is one link, so the way to set a limit sits just under it.
      return row.spend.budgetMicros === null || row.spend.budgetMicros === 0
        ? [link, h("p", { class: "row-limits" }, h("a", { href: "/account/limits" }, "Spending limits"))]
        : link;
    }),
  );
}

/** A series' episodes by number. On the series itself the numbers its plan holds open say Not started. */
function episodeList(episodes: NonNullable<ProjectScreenView["episodes"]>): HTMLElement {
  const byNumber = new Map(episodes.numbered.map((entry) => [entry.number, entry.production]));
  const numbers = episodes.planned === null
    ? [...byNumber.keys()].sort((a, b) => a - b)
    : Array.from({ length: Math.max(episodes.planned, ...byNumber.keys()) }, (_, index) => index + 1);
  if (numbers.length === 0) return h("p", null, "Nothing yet.");
  return h(
    "ol",
    { class: "episode-list" },
    numbers.map((episode) => {
      const row = byNumber.get(episode);
      return h(
        "li",
        null,
        h("span", { class: "line-no" }, episode),
        row === undefined
          ? h("div", { class: "episode-row" }, h("span", null, `Episode ${episode}`), stampOf("pending", "Not started"))
          : h(
            "div",
            { class: "episode-row" },
            h("a", { href: stagePath(row.productionId, row.waiting.id) }, row.title),
            h("p", { class: "project-stage" }, h("span", null, row.waiting.label), stampOf(row.waiting.stamp, row.waiting.word)),
          ),
      );
    }),
  );
}

/** A client's shared library in brief: what the client shares, then how much each project below it shares. */
function clientShared(view: ProjectScreenView): Child {
  const lines = view.below.filter((entry) => entry.count > 0).map((entry) => h("p", null, `${entry.place.placeName} shares ${countOf(entry.count, "thing")}.`));
  if (view.shared.length === 0 && lines.length === 0) return h("p", null, "Nothing is shared yet.");
  return [
    view.shared.length === 0 ? null : h("ul", { class: "ruled shared-rows" }, view.shared.map((asset) => h("li", null, assetLink(asset), stampOf(sharedStamp(asset.state), sharedRowWords(asset.state))))),
    lines,
  ];
}

/** What a project shares with everything inside it: what comes from above, then its own, each with its version and use. */
function projectShared(view: ProjectScreenView): Child {
  const project = view.project;
  const fromAbove = view.above.flatMap((group) => group.assets.map((asset) => h("li", null, assetLink(asset), ` · from ${group.from.title} · ${sharedRowWords(asset.state)}`)));
  const own = view.shared.map((asset) =>
    h("li", null, assetLink(asset), ` · ${[asset.kindLabel, sharedVersionWords(asset.state), usedByWords(asset.usedBy, project.kind)].filter((words) => words !== null).join(" · ")}`));
  // Under what comes from above, the empty line says the project itself shares nothing, as a campaign's always has.
  const itself = `the ${project.kindWord.toLowerCase()} itself`;
  const none = project.kind === "series"
    ? `Nothing is shared${fromAbove.length > 0 ? ` by ${itself}` : ""} yet. When you accept an episode's rules, look or voices, the studio offers to share them with every episode.`
    : project.kind === "campaign" ? "Nothing is shared by the campaign itself yet."
      : fromAbove.length > 0 ? `Nothing is shared by ${itself} yet.` : "Nothing is shared here yet.";
  return [
    fromAbove.length === 0 ? null : h("ul", { class: "ruled text-rows" }, fromAbove),
    own.length === 0 ? h("p", null, none) : h("ul", { class: "ruled text-rows" }, own),
  ];
}

export function projectScreen(view: ProjectScreenView, actions: ProjectScreenActions, notice: SharedNotice | null = null): HTMLElement {
  const project = view.project;
  const isClient = project.kind === "client";
  const clientId = view.ancestors[0]?.projectId ?? project.projectId;
  const continuity = view.continuity;

  const crumbs = [h("a", { href: "/studio" }, "Productions"), ...view.ancestors.map((above) => h("a", { href: projectPath(above.projectId) }, above.title))];
  // The next number in the nearest series, placed in the project whose home this is; anything else opens New production here.
  const act = continuity?.kind === "series"
    ? h("a", {
      class: "button lit",
      "data-primary": true,
      href: newProductionPath({ client: clientId, part: project.projectId, form: continuity.podcast ? "podcast" : "episodic", title: `${continuity.title}, Episode ${continuity.nextEpisode}` }),
    }, `Start episode ${continuity.nextEpisode}`)
    : h("a", {
      class: "button lit",
      "data-primary": true,
      href: newProductionPath({ client: clientId, part: isClient ? null : project.projectId, form: null, title: null }),
    }, continuity?.kind === "campaign" ? "New piece" : "New production");
  const head = h(
    "header",
    { class: "studio-head glass-pane" },
    h(
      "div",
      null,
      h("nav", { class: "crumbs", "aria-label": "Where it sits" }, crumbs.map((link, index) => (index === 0 ? link : [h("span", { class: "sep", "aria-hidden": "true" }, "/"), link]))),
      project.projectId === OWN_PROJECT_ID ? null : h("p", { class: "stage-phase" }, project.kindWord),
      h("h1", { tabindex: "-1" }, project.title),
      view.lead === null ? null : h("p", { class: "lead" }, view.lead),
      h("div", { class: "spend" }, h("p", { class: "spend-line" }, view.spend.line)),
    ),
    h("div", { class: "toolbar" }, view.newProject === null ? null : newProjectButton(view, actions, view.newProject.kinds), act),
  );

  // A client's own assets are its library's, so they wait there rather than here.
  const waiting = isClient ? [] : view.shared.filter((asset) => asset.state.kind === "waiting");
  const library = h("a", { class: "button quiet", href: sharedLibraryPath(clientId) }, "Open the shared library");
  const sharedHeading = project.kind === "series" ? "Shared by every episode" : project.kind === "campaign" ? "Shared with every piece" : "Shared with everything inside";

  return h(
    "div",
    { class: "studio assets-page", "data-project": project.projectId },
    head,
    notice === null ? null : h("p", { class: "glass-pane frame-notice", role: "status" }, linkedLine(notice.line, notice.links)),
    waiting.length === 0
      ? null
      : homePart("Waiting for you", h("ul", { class: "ruled shared-rows" }, waiting.map((asset) => h("li", null, assetLink(asset), stampOf("waiting_human", "Waiting for you"), h("span", null, sharedStatusLine(asset.state)))))),
    view.inside.length === 0
      ? null
      : homePart("Inside", h("ul", { class: "ruled place-rows" }, view.inside.map((entry) => h("li", null, h("a", { href: projectPath(entry.project.projectId) }, entry.project.title), h("p", { class: "meta" }, entry.meta))))),
    continuity?.kind === "series" && view.episodes !== null ? homePart("Episodes", episodeList(view.episodes)) : null,
    continuity?.kind === "campaign" && view.pieces !== null ? homePart("Pieces", view.pieces.length === 0 ? h("p", null, "Nothing yet.") : productionRows(view.pieces)) : null,
    view.productions.length === 0 && !isClient
      ? null
      : homePart(isClient ? "On its own" : "Productions", view.productions.length === 0 ? h("p", null, "Nothing on its own yet.") : productionRows(view.productions)),
    isClient ? homePart("Shared library", clientShared(view), library) : homePart(sharedHeading, projectShared(view), library),
  );
}

/** New <kind>: what usually goes inside this project, or New project when nothing usually does. */
function newProjectButton(view: ProjectScreenView, actions: ProjectScreenActions, kinds: readonly StudioProjectKind[]): HTMLButtonElement | null {
  const [first] = kinds;
  if (first === undefined) return null;
  const project = view.project;
  const usual = project.kind === "client" ? (project.projectId === OWN_PROJECT_ID ? "series" : "brand") : SUGGEST[project.kind];
  const suggested = usual !== undefined && kinds.includes(usual) ? usual : null;
  const button = h("button", { type: "button", class: "quiet" }, suggested === null ? "New project" : `New ${kindOption(suggested, project.kind).toLowerCase()}`);
  button.addEventListener("click", () => openNewProject(project, view.inside.map((entry) => entry.project.title), actions, kinds, suggested ?? (kinds.includes("series") ? "series" : first)));
  return button;
}

export function openNewClient(titles: readonly string[], actions: ProjectScreenActions): void {
  openNewProject(null, titles, actions, ["client"], "client");
}

/**
 * New project, in the shell's dialog: its kind, starting at what usually goes inside this project, its name, the person's
 * word for a group of their own kind and a series' planned episodes. The title says what is being made and where. A
 * request carries one token per dialog, kept when the same request is sent again, so the project is made once.
 */
function openNewProject(parent: SharedProject | null, siblingTitles: readonly string[], actions: ProjectScreenActions, kinds: readonly StudioProjectKind[], start: StudioProjectKind): void {
  const dialog = document.getElementById("dialog");
  if (!(dialog instanceof HTMLDialogElement)) throw new Error("the page has no dialog#dialog");
  const siblings = siblingTitles.map((title) => title.toLowerCase());

  const kind = h("select", { id: "project-kind", name: "kind" }, kinds.map((option) => h("option", { value: option }, kindOption(option, parent?.kind ?? "client"))));
  renderedWith(kind, start);
  const name = h("input", { id: "project-name", name: "title", type: "text", autocomplete: "off", maxlength: 120 });
  const word = h("input", { id: "project-word", name: "label", type: "text", autocomplete: "off", maxlength: 40, "aria-describedby": "project-word-hint" });
  const planned = h("input", { id: "project-episodes", name: "plannedEpisodes", type: "text", inputmode: "numeric", autocomplete: "off", "aria-describedby": "project-episodes-hint" });
  const wordFields = [h("label", { for: "project-word" }, "What kind of group is it?"), h("p", { class: "hint", id: "project-word-hint" }, "Your word for it, shown wherever a kind would be."), word];
  const plannedFields = [h("label", { for: "project-episodes" }, "Planned episodes"), h("p", { class: "hint", id: "project-episodes-hint" }, "Leave it empty if the number is not settled."), planned];
  const alert = h("p", { class: "call-alert", role: "alert", hidden: true });
  const create = h("button", { type: "submit", class: "lit" }, parent === null ? "Create client" : "Create project");
  const cancel = h("button", { type: "button", class: "quiet" }, "Cancel");
  const form = h(
    "form",
    { class: "new-project-form", novalidate: true },
    parent === null ? null : [h("label", { for: "project-kind" }, "Kind"), kind],
    h("label", { for: "project-name" }, "Name"),
    name,
    wordFields,
    plannedFields,
    h("div", { class: "toolbar" }, create, cancel),
    alert,
  );
  const title = h("h2", { id: "dialog-title" });
  const close = h("button", { type: "button", class: "quiet", "aria-label": "Close dialog" }, "Close");

  const chosen = (): StudioProjectKind => kinds.find((option) => option === kind.value) ?? start;
  const sync = (): void => {
    const current = chosen();
    for (const field of wordFields) field.hidden = current !== "other";
    for (const field of plannedFields) field.hidden = current !== "series";
    title.textContent = parent === null ? "New client" : `A new ${current === "other" ? word.value.trim() || "group" : kindOption(current, parent.kind).toLowerCase()} in ${parent.title}`;
  };
  const refuse = (words: string, field: HTMLElement | null): void => {
    alert.textContent = words;
    alert.hidden = false;
    field?.focus();
  };
  /** The request, or the first thing that keeps it from being sent and the field to fix: the studio's own sentences. */
  const read = (): Omit<NewProjectRequest, "createToken"> | { readonly refusal: string; readonly field: HTMLElement } => {
    const current = chosen();
    const text = name.value.trim();
    if (text === "") return { refusal: "Give it a name.", field: name };
    if ([...text].length > 120) return { refusal: "A name is at most 120 characters.", field: name };
    if (siblings.includes(text.toLowerCase())) return { refusal: parent === null ? "A client with this name already exists." : `${parent.title} already holds something with this name.`, field: name };
    const label = word.value.trim();
    if (current === "other" && label === "") return { refusal: "Say what kind of group this is.", field: word };
    const count = planned.value.trim();
    if (current === "series" && count !== "" && !(/^\d{1,3}$/.test(count) && Number(count) >= 1)) return { refusal: "Planned episodes is a whole number from 1 to 999.", field: planned };
    return {
      parent: parent?.projectId ?? null,
      kind: current,
      title: text,
      ...(current === "other" ? { label } : {}),
      ...(current === "series" && count !== "" ? { plannedEpisodes: Number(count) } : {}),
    };
  };

  let token = createToken();
  let sent: string | null = null;
  let sending = false;
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (sending) return;
    const request = read();
    if ("refusal" in request) return refuse(request.refusal, request.field);
    const key = JSON.stringify(request);
    if (sent !== null && sent !== key) token = createToken();
    sent = key;
    sending = true;
    create.disabled = true;
    alert.hidden = true;
    actions.createProject({ ...request, createToken: token }).then(
      ({ projectId }) => {
        dialog.close();
        actions.go(projectPath(projectId));
      },
      (error: unknown) => {
        sending = false;
        create.disabled = false;
        refuse(projectRefusal(error, parent === null), null);
      },
    );
  });
  kind.addEventListener("change", sync);
  word.addEventListener("input", sync);
  close.addEventListener("click", () => dialog.close());
  cancel.addEventListener("click", () => dialog.close());

  if (dialog.open) dialog.close();
  dialog.className = "";
  dialog.onclick = null;
  dialog.onkeydown = null;
  replaceChildren(dialog, h("div", { class: "dialog-head" }, title, close), h("div", { class: "dialog-body" }, form));
  sync();
  dialog.showModal();
  name.focus();
}

/** What a refused new project says: known engine codes use studio words, not raw server messages. */
function projectRefusal(error: unknown, client: boolean): string {
  if (error instanceof ApiError) {
    if (client && error.code === "title_taken") return "A client with this name already exists.";
    if (Object.hasOwn(PROJECT_REFUSALS, error.code)) return PROJECT_REFUSALS[error.code as StudioProjectRefusalCode];
    if (error.code === "csrf_refused" || error.code === "origin_refused") return "The studio refused this request. Reload the page and try again.";
  }
  return "The project could not be made. Try again.";
}

/** A 16-byte random token, hex. */
function createToken(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
