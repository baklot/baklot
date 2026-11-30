import type {
  StudioCommissionCreateBody, StudioMedium, StudioNewProductionChoices, StudioPlacementChoice, StudioProductionForm,
  StudioProductionStory, StudioProjectKind,
} from "../api.ts";
import { h, renderedWith, replaceChildren, type Child } from "../dom.ts";
import { creationRefusal } from "../refusals.ts";

type Choices = StudioNewProductionChoices;
type Project = Choices["projects"][number];
type Placement = Omit<StudioCommissionCreateBody, "createToken">;

/** What a link may ask for before anything is chosen (`?client=&part=&form=&title=`). A value the choices lack is ignored. */
export interface NewProductionPreset {
  readonly client: string | null;
  readonly part: string | null;
  readonly form: string | null;
  readonly title: string | null;
}

/** The create act. It settles once the page has moved on (the new production, or sign-in) and rejects with a refusal. */
export type CreateProduction = (body: StudioCommissionCreateBody) => Promise<void>;

/** The root project of the person's own work, the contract's literal id. */
const OWN = "own";
/** Choice values carry a prefix a project id cannot, so a project is never read as one of the screen's own choices. */
const PROJECT = "p:";
const NEW_CLIENT = ":new-client";
const ON_ITS_OWN = ":on-its-own";
const NEW_PROJECT = ":new-project";
const CLIENT_PARENT = ":client";

const FORM_WORD: Readonly<Record<StudioProductionForm, string>> = { film: "Film", commercial: "Commercial", episodic: "Episode", podcast: "Podcast" };
/** The server's own sentences for a form the place does not take, said under Form before Create is pressed. */
const FORM_REFUSAL: Readonly<Record<StudioProductionForm, string>> = {
  episodic: "An episode belongs to a series. Choose one, or start a new series.",
  podcast: "A podcast episode belongs to a series. Choose one, or start a new series.",
  commercial: "A commercial sits on its own or in a campaign.",
  film: "A film sits on its own or in a series.",
};
const MEDIUM_WORD: Readonly<Record<StudioMedium, string>> = { picture: "Picture and sound", audio: "Sound only" };
const STORY_WORD: Readonly<Record<StudioProductionStory, string>> = { "scripted fiction": "Fiction", "factual essay": "Factual essay", "documentary/interview": "Documentary interview" };
const KIND_WORD: Readonly<Record<StudioProjectKind, string>> = { client: "Client", brand: "Brand", franchise: "Franchise", campaign: "Campaign", series: "Series", season: "Season", other: "Something else" };
/** What usually goes inside each kind, offered first when a new project goes there. */
const SUGGEST: Readonly<Partial<Record<StudioProjectKind, StudioProjectKind>>> = { brand: "campaign", franchise: "series", series: "season" };

/** Where a new project would go: a client (an existing one, or the new client being named) or one of its projects. */
interface Parent {
  readonly kind: StudioProjectKind;
  readonly title: string;
  readonly own: boolean;
  readonly childKinds: readonly StudioProjectKind[];
  readonly forms: readonly StudioProductionForm[];
  readonly childTitles: readonly string[];
}

/** The first thing that keeps the request from being sent, and the field to fix. */
interface Refusal {
  readonly refusal: string;
  readonly field: HTMLElement;
}

/**
 * New production (L-AUTH 5.1, the approved mock's dialog as a page). Title; For, the person's clients with their own work
 * first, or a new client; Part of, the client's projects as a tree with each one's kind, between On its own and A new
 * project, which opens a project's kind, where it goes and its name; then Form, Picture or sound, Story and what the
 * person is asking for. Every place, kind and form comes from the server's choices. Form follows the place until the
 * person picks one, and a form the place does not take is said under Form. Opened in a place, Picture or sound and Story
 * start as the server's sibling defaults for that place have them, once; otherwise nothing is filled in for the person.
 * The page ends on the spend line: a new production has no spending limit until one is set.
 *
 * A create carries one token per page. Sending the same request again keeps it, so the server places the production
 * once; once anything in the request changes after a send, the next send mints a new one.
 */
export function newProductionScreen(choices: Choices, preset: NewProductionPreset, create: CreateProduction): HTMLElement {
  const byId = new Map(choices.projects.map((project) => [project.projectId, project]));
  const fbc = choices.formsByContinuity;
  const allForms = [...new Set([...fbc.none, ...fbc.series, ...fbc.campaign])];
  const childrenOf = (clientId: string, parentId: string): Project[] =>
    choices.projects.filter((project) => project.clientId === clientId && project.parentId === parentId && project.kind !== "client");

  const title = h("input", { id: "new-title", name: "title", type: "text", maxlength: 200, autocomplete: "off" });
  if (preset.title !== null) renderedWith(title, preset.title);
  const forSelect = h(
    "select",
    { id: "new-for", name: "for" },
    choices.clients.map((client) => h("option", { value: client.projectId }, client.title)),
    h("option", { value: NEW_CLIENT }, "A new client"),
  );
  if (preset.client !== null && choices.clients.some((client) => client.projectId === preset.client)) renderedWith(forSelect, preset.client);
  const clientName = h("input", { id: "new-client-name", type: "text", maxlength: 120, autocomplete: "off" });
  const clientGroup = h("div", { class: "field", id: "new-client-group", hidden: true }, h("label", { for: "new-client-name" }, "Client's name"), clientName);

  const tree = h("ul", { class: "tree-choices", id: "new-part" });
  const kindSelect = h("select", { id: "new-part-kind" });
  const inside = h("select", { id: "new-part-inside" });
  const partName = h("input", { id: "new-part-name", type: "text", maxlength: 120, autocomplete: "off" });
  const word = h("input", { id: "new-part-word", type: "text", maxlength: 40, autocomplete: "off", "aria-describedby": "new-part-word-hint" });
  const planned = h("input", { id: "new-part-episodes", type: "text", inputmode: "numeric", autocomplete: "off", "aria-describedby": "new-part-episodes-hint" });
  const wordGroup = h(
    "div",
    { class: "field", hidden: true },
    h("label", { for: "new-part-word" }, "What kind of group is it?"),
    h("p", { class: "hint", id: "new-part-word-hint" }, "Your word for it, shown wherever a kind would be."),
    word,
  );
  const plannedGroup = h(
    "div",
    { class: "field", hidden: true },
    h("label", { for: "new-part-episodes" }, "Planned episodes"),
    h("p", { class: "hint", id: "new-part-episodes-hint" }, "Leave it empty if the number is not settled."),
    planned,
  );
  const groupTitle = h("p", { class: "group-title", id: "new-part-title" });
  const partGroup = h(
    "div",
    { class: "field-group", id: "new-part-group", role: "group", "aria-labelledby": "new-part-title", hidden: true },
    groupTitle,
    h("div", { class: "field" }, h("label", { for: "new-part-kind" }, "Kind"), kindSelect),
    h("div", { class: "field" }, h("label", { for: "new-part-inside" }, "Inside"), inside),
    h("div", { class: "field" }, h("label", { for: "new-part-name" }, "Name"), partName),
    wordGroup,
    plannedGroup,
  );

  const formSelect = h("select", { id: "new-form", "aria-describedby": "new-form-fit" }, allForms.map((form) => h("option", { value: form }, FORM_WORD[form])));
  let formTouched = false;
  if (preset.form !== null && allForms.some((form) => form === preset.form)) {
    renderedWith(formSelect, preset.form);
    formTouched = true;
  }
  const fit = h("p", { class: "fit", id: "new-form-fit", role: "status" });
  const medium = h("select", { id: "new-medium" }, entries(MEDIUM_WORD).map(([value, label]) => h("option", { value }, label)));
  const story = h("select", { id: "new-story" }, entries(STORY_WORD).map(([value, label]) => h("option", { value }, label)));
  const ask = h("textarea", { id: "new-ask", maxlength: 2000, rows: 4, "aria-describedby": "new-ask-hint" });
  const createButton = h("button", { type: "submit", class: "lit", "data-primary": true }, "Create production");
  const status = h("p", { class: "status-line", id: "new-status", role: "alert" });

  const form = h(
    "form",
    { class: "new-form glass-pane", "data-action": "create", novalidate: true },
    h("div", { class: "field" }, h("label", { for: "new-title" }, "Title"), title),
    h("div", { class: "field" }, h("label", { for: "new-for" }, "For"), forSelect),
    clientGroup,
    h("fieldset", { class: "tree-field", "aria-describedby": "new-part-hint" }, h("legend", null, "Part of"), tree),
    h("p", { class: "hint", id: "new-part-hint" }, "A production takes everything the projects above it share."),
    partGroup,
    h("div", { class: "field" }, h("label", { for: "new-form" }, "Form"), formSelect, fit),
    h("div", { class: "field" }, h("label", { for: "new-medium" }, "Picture or sound"), medium),
    h("div", { class: "field" }, h("label", { for: "new-story" }, "Story"), story),
    h(
      "div",
      { class: "field" },
      h("label", { for: "new-ask" }, "What are you asking for?"),
      h("p", { class: "hint", id: "new-ask-hint" }, "Say it in your own words. The producer agent writes the brief from it."),
      ask,
    ),
    h("div", { class: "actions" }, createButton),
    status,
  );

  // What follows a choice. Part of follows For, and each client keeps the choice it last had. A new project goes inside
  // the project last chosen until the person picks a place, its kind follows that place until the person picks one, and
  // its fields follow its kind. Form follows the place the same way, and Podcast is sound only.
  const chosenByClient = new Map<string, string>();
  let shownFor: string | null = null;
  let lastProject: string | null = null;
  let insideFor: string | null = null;
  let kindTouched = false;
  let ownMedium = medium.value;
  let forms: readonly StudioProductionForm[] = fbc.none;
  const firstPart = preset.part !== null && byId.has(preset.part) ? `${PROJECT}${preset.part}` : ON_ITS_OWN;

  const radios = (): HTMLInputElement[] => Array.from(tree.querySelectorAll<HTMLInputElement>('input[name="new-part"]'));
  const chosenPart = (): string => radios().find((radio) => radio.checked)?.value ?? ON_ITS_OWN;
  const clientTitle = (forValue: string): string =>
    forValue === NEW_CLIENT ? clientName.value.trim() || "the new client" : choices.clients.find((client) => client.projectId === forValue)?.title ?? "";
  // A kind as a choice: inside a franchise, a franchise is offered as Sub-franchise.
  const kindOption = (kind: StudioProjectKind, parent: Parent): string => (kind === "franchise" && parent.kind === "franchise" ? "Sub-franchise" : KIND_WORD[kind]);

  /** A project in a list of choices: its name and kind first, so a narrow select still shows them, then the path above it. */
  function pathLabel(project: Project): string {
    const path: string[] = [];
    for (let at = project.parentId === null ? undefined : byId.get(project.parentId); at !== undefined && at.kind !== "client" && path.length < byId.size; at = at.parentId === null ? undefined : byId.get(at.parentId)) {
      path.unshift(at.title);
    }
    return `${project.title} · ${project.kindWord}${path.length === 0 ? "" : ` · in ${path.join(" / ")}`}`;
  }

  function partTree(forValue: string, chosen: string): Child[] {
    let n = 0;
    const item = (value: string, name: string, kindWord: string | null, nested: Child, className: string | null): HTMLLIElement => h(
      "li",
      className === null ? null : { class: className },
      h(
        "label",
        { class: "tree-choice" },
        h("input", { type: "radio", name: "new-part", id: `new-part-${n++}`, value, checked: value === chosen }),
        h("span", { class: "tree-name" }, name),
        kindWord === null ? null : [" ", h("span", { class: "tree-kind" }, kindWord)],
      ),
      nested,
    );
    const branch = (clientId: string, parentId: string): HTMLLIElement[] =>
      childrenOf(clientId, parentId).map((project) => {
        const inner = branch(clientId, project.projectId);
        return item(`${PROJECT}${project.projectId}`, project.title, project.kindWord, inner.length === 0 ? null : h("ul", null, inner), null);
      });
    return [
      item(ON_ITS_OWN, "On its own", null, null, null),
      forValue === NEW_CLIENT ? [] : branch(forValue, forValue),
      item(NEW_PROJECT, "A new project", null, null, "tree-new"),
    ];
  }

  function parentOf(forValue: string, insideValue: string): Parent {
    const project = insideValue.startsWith(PROJECT) ? byId.get(insideValue.slice(PROJECT.length)) : undefined;
    if (project === undefined) {
      const existing = forValue === NEW_CLIENT ? [] : childrenOf(forValue, forValue);
      return { kind: "client", title: clientTitle(forValue), own: forValue === OWN, childKinds: choices.rootChildKinds, forms: fbc.none, childTitles: existing.map((child) => child.title) };
    }
    return { kind: project.kind, title: project.title, own: false, childKinds: project.childKinds, forms: project.forms, childTitles: childrenOf(project.clientId, project.projectId).map((child) => child.title) };
  }

  function suggested(parent: Parent): StudioProjectKind | undefined {
    const usual = parent.kind === "client" ? (parent.own ? "series" : "brand") : SUGGEST[parent.kind];
    return parent.childKinds.find((kind) => kind === usual) ?? parent.childKinds.find((kind) => kind === "series") ?? parent.childKinds[0];
  }

  function sync(): void {
    const forValue = forSelect.value;
    if (shownFor !== forValue) {
      if (shownFor !== null) chosenByClient.set(shownFor, chosenPart());
      shownFor = forValue;
      replaceChildren(tree, partTree(forValue, chosenByClient.get(forValue) ?? firstPart));
      const first = radios()[0];
      if (!radios().some((radio) => radio.checked) && first !== undefined) first.checked = true;
    }
    clientGroup.hidden = forValue !== NEW_CLIENT;
    const part = chosenPart();
    const making = part === NEW_PROJECT;
    if (part.startsWith(PROJECT)) lastProject = part;
    partGroup.hidden = !making;
    if (making) {
      const keep = insideFor === forValue ? inside.value : lastProject ?? CLIENT_PARENT;
      const places: [string, string][] = [
        // An unnamed new client is a place of its own, so its line starts with a capital: The new client.
        [CLIENT_PARENT, forValue === NEW_CLIENT && clientName.value.trim() === "" ? "The new client" : clientTitle(forValue)],
        ...choices.projects
          .filter((project) => forValue !== NEW_CLIENT && project.clientId === forValue && project.kind !== "client" && project.childKinds.length > 0)
          .map((project): [string, string] => [`${PROJECT}${project.projectId}`, pathLabel(project)]),
      ];
      replaceChildren(inside, places.map(([value, label]) => h("option", { value }, label)));
      inside.value = places.some(([value]) => value === keep) ? keep : CLIENT_PARENT;
      insideFor = forValue;
      const parent = parentOf(forValue, inside.value);
      const kind = (kindTouched ? parent.childKinds.find((option) => option === kindSelect.value) : undefined) ?? suggested(parent);
      replaceChildren(kindSelect, parent.childKinds.map((option) => h("option", { value: option }, kindOption(option, parent))));
      if (kind !== undefined) kindSelect.value = kind;
      wordGroup.hidden = kind !== "other";
      plannedGroup.hidden = kind !== "series";
      const what = kind === undefined ? "project" : kind === "other" ? word.value.trim() || "group" : kindOption(kind, parent).toLowerCase();
      groupTitle.textContent = `A new ${what} in ${parent.title}`;
      forms = kind === "series" ? fbc.series : kind === "campaign" ? fbc.campaign : parent.forms;
    } else {
      forms = part.startsWith(PROJECT) ? byId.get(part.slice(PROJECT.length))?.forms ?? fbc.none : fbc.none;
    }
    const natural = forms[0];
    if (!formTouched && natural !== undefined) formSelect.value = natural;
    if (formSelect.value === "podcast") {
      if (!medium.disabled) ownMedium = medium.value;
      medium.value = "audio";
      medium.disabled = true;
    } else if (medium.disabled) {
      medium.disabled = false;
      medium.value = ownMedium;
    }
    const chosen = allForms.find((option) => option === formSelect.value);
    fit.textContent = chosen === undefined || forms.includes(chosen) ? "" : FORM_REFUSAL[chosen];
  }

  form.addEventListener("change", (event) => {
    if (event.target === kindSelect) kindTouched = true;
    if (event.target === formSelect) formTouched = true;
    if (event.target === medium && !medium.disabled) ownMedium = medium.value;
    sync();
  });
  form.addEventListener("input", (event) => {
    if (event.target instanceof Element) event.target.removeAttribute("aria-invalid");
    if (event.target === clientName || event.target === word) sync();
  });

  /** The request as the fields stand, or the first thing that keeps it from being sent. */
  function read(): Placement | Refusal {
    const titleText = title.value.trim();
    if (titleText === "") return { refusal: "Give the production a title.", field: title };
    const forValue = forSelect.value;
    let client: StudioPlacementChoice["client"];
    if (forValue === NEW_CLIENT) {
      const name = clientName.value.trim();
      if (name === "") return { refusal: "Give it a name.", field: clientName };
      if (choices.clients.some((existing) => existing.title.toLowerCase() === name.toLowerCase())) return { refusal: "A client with this name already exists.", field: clientName };
      client = { newClient: { title: name } };
    } else {
      client = { projectId: forValue };
    }
    const partValue = chosenPart();
    let part: StudioPlacementChoice["part"] = null;
    if (partValue === NEW_PROJECT) {
      const parent = parentOf(forValue, inside.value);
      const kind = parent.childKinds.find((option) => option === kindSelect.value);
      const name = partName.value.trim();
      if (kind === undefined) return { refusal: "Projects go at most eight levels deep.", field: inside };
      if (name === "") return { refusal: "Give it a name.", field: partName };
      // The server's bound, counted in characters. Typing stops at the field's maxlength; a value set past it is refused here.
      if ([...name].length > 120) return { refusal: "A name is at most 120 characters.", field: partName };
      if (parent.childTitles.some((existing) => existing.toLowerCase() === name.toLowerCase())) return { refusal: `${parent.title} already holds something with this name.`, field: partName };
      const label = word.value.trim();
      if (kind === "other" && label === "") return { refusal: "Say what kind of group this is.", field: word };
      const count = planned.value.trim();
      if (kind === "series" && count !== "" && !(/^\d{1,3}$/.test(count) && Number(count) >= 1)) return { refusal: "Planned episodes is a whole number from 1 to 999.", field: planned };
      part = {
        newProject: {
          parent: inside.value.startsWith(PROJECT) ? { projectId: inside.value.slice(PROJECT.length) } : "client",
          kind,
          title: name,
          ...(kind === "other" ? { label } : {}),
          ...(kind === "series" && count !== "" ? { plannedEpisodes: Number(count) } : {}),
        },
      };
    } else if (partValue.startsWith(PROJECT)) {
      part = { projectId: partValue.slice(PROJECT.length) };
    }
    const chosenForm = allForms.find((option) => option === formSelect.value);
    // A form the place does not take is said once, under Form, and Create goes back to it.
    if (chosenForm === undefined || !forms.includes(chosenForm)) return { refusal: "", field: formSelect };
    const askText = ask.value.trim();
    if (askText === "") return { refusal: "Say what you are asking for.", field: ask };
    const chosenMedium = chosenForm === "podcast" ? "audio" : keys(MEDIUM_WORD).find((option) => option === medium.value) ?? "picture";
    const chosenStory = keys(STORY_WORD).find((option) => option === story.value) ?? "scripted fiction";
    return { from: "brief", title: titleText, form: chosenForm, medium: chosenMedium, story: chosenStory, ask: askText, choice: { client, part } };
  }

  let token = createToken();
  let sent: string | null = null;
  let inFlight = false;
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (inFlight) return;
    const request = read();
    if ("refusal" in request) {
      status.textContent = request.refusal;
      if (request.field !== formSelect) request.field.setAttribute("aria-invalid", "true");
      request.field.focus();
      return;
    }
    const key = JSON.stringify(request);
    if (sent !== null && sent !== key) token = createToken();
    sent = key;
    inFlight = true;
    createButton.disabled = true;
    status.textContent = "";
    // Success leaves the page, so the button stays disabled; a refusal says why and lets the person send again.
    create({ ...request, createToken: token }).catch((error: unknown) => {
      status.textContent = creationRefusal(error);
      inFlight = false;
      createButton.disabled = false;
    });
  });

  sync();
  // Opened in its place, Picture or sound and Story start as that place's sibling has them. Once, here: a later choice of
  // place leaves them as they are. Under Podcast the medium stays Sound only, and leaving Podcast gives the sibling's back.
  const sibling = choices.siblingDefaults;
  if (sibling !== null && firstPart !== ON_ITS_OWN && chosenPart() === firstPart) {
    story.value = sibling.story;
    if (medium.disabled) ownMedium = sibling.picture;
    else medium.value = sibling.picture;
  }
  return h(
    "div",
    { class: "new-production" },
    h(
      "header",
      { class: "screen-head glass-rail" },
      h("div", null, h("h1", { tabindex: "-1" }, "New production"), h("p", { class: "lead" }, "A new production starts at its brief.")),
    ),
    form,
    // Every new production starts with no spending limit, so the page always ends on the line that says so.
    h(
      "div",
      { class: "spend" },
      h("p", { class: "spend-line" }, "No spending limit set. Nothing can be spent until you set one. ", h("a", { href: "/account/limits" }, "Spending limits")),
    ),
  );
}

function entries<K extends string>(words: Readonly<Record<K, string>>): [K, string][] {
  return keys(words).map((key) => [key, words[key]]);
}

/** A word table's keys with their type: every table here is keyed by one of the contract's unions. */
function keys<K extends string>(words: Readonly<Record<K, string>>): K[] {
  return Object.keys(words) as K[];
}

/** A 16-byte random token, hex. */
function createToken(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
