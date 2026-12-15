import { api, type SessionView, type StudioMadeBy, type StudioStageView } from "../api.ts";
import { type Child, h } from "../dom.ts";
import { providerPath } from "../paths.ts";
import { stagePlayerOf } from "../player/mount.ts";
import { attachRegionPickers, takeComposerDraft, type ComposerDraft, type PendingRegion } from "../review/anchors.ts";
import { candidateOf, candidateSection } from "../stage/candidate.ts";
import { changeWork } from "../stage/change.ts";
import { genericBlock } from "../stage/blocks.ts";
import { detailsPanel } from "../stage/details.ts";
import { cutRecheck, stageEvidence } from "../stage/evidence.ts";
import { linkedLine, stageHead } from "../stage/head.ts";
import { guestConsent } from "../stage/guest-consent.ts";
import { type ComposerState, stageNotes } from "../stage/notes.ts";
import { shareOffer } from "../stage/share.ts";
import { STUDIO_CLIENT_STAGE_MODULES } from "../stages/index.ts";
import { genericStage } from "../stages/generic.ts";

export interface StageScreenActions {
  /** Fetch the stage again and draw it, with an optional notice line at the top of the stage. */
  reload(notice?: string): Promise<void>;
  /** Go to a client path from `paths.ts`. */
  go(path: string): void;
}

/**
 * The Made by words. A generation names its model on its provider (L-PROV 8.8); the provider's name opens the provider's
 * page only when the server says the viewer may follow it (the owner), and is plain text for anyone else.
 */
function madeByLine(madeBy: StudioMadeBy): Child[] {
  const maker = madeBy.maker;
  switch (maker.kind) {
    case "unknown":
      return [maker.label];
    case "person":
      return [`Made by ${maker.name}`];
    case "generation":
      return [`Made by ${maker.modelName} on `, maker.link ? h("a", { href: providerPath(maker.provider) }, maker.providerName) : maker.providerName];
    case "agent":
    case "tool":
    case "system":
      return [`Made by ${maker.label}`];
  }
}

/**
 * Where what was made comes from: one line for each client, series or campaign the stage takes content from, printed as
 * the server sent it with its links, its note after it as a sentence of its own. Nothing at all when it takes none.
 */
function inheritedLines(view: StudioStageView): HTMLElement | null {
  if (view.inherited.length === 0) return null;
  return h(
    "div",
    { class: "stage-inherited glass-pane" },
    view.inherited.map((from) => h("p", { class: "inherited", "data-scope": from.scope }, linkedLine(from.line, from.links), from.note === null ? null : ` ${from.note}`)),
  );
}

/**
 * What was made: its head with the Made by line, then the stage module's content. While a proposal waits on the stage
 * (`proposed`), the head also says which version is the one in use, so the proposal above is never read as it.
 */
function madeSection(view: StudioStageView, session: SessionView, actions: StageScreenActions, proposed: boolean): HTMLElement {
  const made = view.made;
  const by: Child[] | null = made.kind === "not_applicable" || made.kind === "nothing" ? [made.text] : made.madeBy === null ? null : madeByLine(made.madeBy);
  const inUse = proposed && view.version !== null && made.kind !== "not_applicable" && made.kind !== "nothing";
  const head = h(
    "div",
    { class: "made-head glass-pane" },
    h("h2", { id: "made-h" }, "What was made"),
    by === null ? null : h("p", { class: "made-by" }, view.madeWhen === null || made.kind === "not_applicable" || made.kind === "nothing" || made.madeBy === null || made.madeBy.at === null ? by : [...by, `, ${view.madeWhen}`]),
    inUse ? h("p", { class: "made-in-use" }, `Version ${view.version} is in use.`) : null,
    made.kind === "not_applicable" || made.kind === "nothing" || made.madeBy === null || made.madeBy.maker.kind !== "generation" || made.madeBy.maker.technique === null ? null
      : h("p", { class: "made-with" }, "Made with ", h("a", { href: `/techniques/${encodeURIComponent(made.madeBy.maker.technique.id)}` }, made.madeBy.maker.technique.name)),
  );
  // An imported production has no stage module: every stage of it is drawn with the generic blocks and its records.
  const content = changeWork(view, session, actions, head, ("imported" in view && view.imported === true ? genericStage : STUDIO_CLIENT_STAGE_MODULES[view.stage.id]).made({ view, session, actions }));
  return h("section", { class: "stage-made", "aria-labelledby": "made-h" }, content, made.kind === "player" ? made.blocks.map(genericBlock) : null);
}

/** What the head says is out of date while the owner has Check the cut again. The block under How it was checked says the rest. */
const CHECK_OUT_OF_DATE = "The check on this cut is out of date.";
/** The head's next step in place of a call that only repeated that it is out of date and pointed on to another stage. */
const CHECK_THE_CUT_NEXT = "Choose Check the cut again under How it was checked.";
const CHECK_THE_CUT_BUSY = "Wait for the current work to finish.";

/**
 * The head while the owner has Check the cut again (stage/evidence.ts `cutRecheck`), offered or waiting on other work. The
 * engine's line for a check whose binding moved says the call is made again, and nothing makes it again for a production the
 * owner resumed; the status says what is out of date instead. A call that only repeated that line, with no control of its
 * own beyond a link on to another stage, names Check the cut again as the next step and drops the link. A call with its own
 * words, such as the stage it starts after, keeps them and its link. Every other view reaches the head as the server sent it.
 */
function recheckHead(view: StudioStageView): StudioStageView {
  if (view.viewer.kind !== "owner" || !("recheck" in view) || view.recheck === undefined) return view;
  const { status, call } = view;
  if (status.stamp !== "stale" || status.engine?.reason !== "binding_moved") return view;
  const onward = call.kind === "waiting" && call.line === status.line && call.invite === null
    && call.retry !== true && call.confirmMake !== true && call.renderRetry !== true;
  return {
    ...view,
    status: { ...status, line: CHECK_OUT_OF_DATE, links: [] },
    call: onward ? { ...call, line: view.recheck.state === "busy" ? CHECK_THE_CUT_BUSY : CHECK_THE_CUT_NEXT, links: [], target: null } : call,
  };
}

/**
 * The stage page: the head with the call, where inherited content comes from, an agent's proposal when one waits on the
 * owner's page, What was made with the share offer under it, Notes, How it was checked, and Details beside them (closed by
 * default), with the Stage and Details tabs on a small window. Every call goes to the server and then `actions.reload`; a
 * share opens the shared asset's page.
 */
export function stageScreen(view: StudioStageView, session: SessionView, actions: StageScreenActions): HTMLElement {
  const candidate = candidateOf(view);
  const proposal = candidate === null ? null : candidateSection(view, candidate, actions);
  const kept = takeComposerDraft(view);
  let composer: ComposerState = { open: kept !== null, why: null, pending: null, draft: kept };
  let detailsOpen = false;

  const toggle = h("button", { type: "button", class: "quiet details-toggle", "data-action": "details", "aria-expanded": "false", "aria-controls": "details-panel" }, "Details");
  const stageTab = h("button", { type: "button", "data-action": "panel:stage", "aria-pressed": "true" }, "Stage");
  const detailsTab = h("button", { type: "button", "data-action": "panel:details", "aria-pressed": "false" }, "Details");
  const aside = h("aside", { id: "details-panel", class: "context-panel glass-pane", "aria-label": "Details" });
  const workgrid = h("div", { class: "workgrid" });

  const setDetails = (open: boolean): void => {
    detailsOpen = open;
    workgrid.classList.toggle("context-open", open);
    aside.classList.toggle("is-open", open);
    toggle.setAttribute("aria-expanded", String(open));
    stageTab.setAttribute("aria-pressed", String(!open));
    detailsTab.setAttribute("aria-pressed", String(open));
  };
  aside.append(...detailsPanel(view, () => {
    setDetails(false);
    toggle.focus();
  }));
  toggle.addEventListener("click", () => setDetails(!detailsOpen));
  stageTab.addEventListener("click", () => setDetails(false));
  detailsTab.addEventListener("click", () => setDetails(true));

  let notesNode: Node = document.createComment("notes");
  const drawNotes = (): void => {
    const next = stageNotes(view, actions, composer, () => {
      composer = { open: false, why: null, pending: null, draft: null };
      drawNotes();
    }) ?? document.createComment("notes");
    notesNode.parentNode?.replaceChild(next, notesNode);
    notesNode = next;
  };
  /** What the open composer holds now, so a redraw keeps it: the typed words and the `Pin it to` choice. */
  const typed = (): ComposerDraft | null => {
    const form = notesNode instanceof HTMLElement ? notesNode.querySelector("[data-composer]") : null;
    const field = form?.querySelector("textarea") ?? null;
    return field === null || field.value === "" ? null : { body: field.value, chosen: form?.querySelector("select")?.value ?? "none" };
  };
  const showComposer = (why: string | null, pending: PendingRegion | null): void => {
    composer = { open: true, why, pending, draft: typed() };
    drawNotes();
    if (notesNode instanceof HTMLElement) {
      notesNode.scrollIntoView({ block: "nearest" });
      notesNode.querySelector("textarea")?.focus();
    }
  };
  // A stage with a player pins its notes from the player's own form; the composer is for every other stage. While a
  // proposal waits, the call is on it, so the note the call asks for is the proposal's own.
  const openComposer = (why: string): void => {
    if (proposal !== null) return proposal.openComposer(why);
    const player = stagePlayerOf(view);
    if (player === null) return showComposer(why, null);
    void player.openNote().then((opened) => {
      if (!opened) showComposer(why, null);
    });
  };

  // Sharing posts the state the page shows, so a stage that changed since it was read is refused, not shared.
  const share = shareOffer(view, () => api.shareStage(session.csrfToken, view.productionId, { stageId: view.stage.id, viewDigest: view.viewDigest }), (path) => actions.go(path));
  const consent = view.stage.id === "people" && view.viewer.kind === "owner" ? guestConsent(view.productionId, session.csrfToken) : null;
  const canvas = h("div", { class: view.made.kind === "player" ? "canvas has-player" : "canvas" }, inheritedLines(view), proposal?.element ?? null, madeSection(view, session, actions, proposal !== null), consent, share, notesNode, stageEvidence(view, null, null, cutRecheck(view, actions)));
  drawNotes();
  attachRegionPickers(canvas, (pending) => showComposer(null, pending), () => {
    if (composer.pending === null) return;
    composer = { ...composer, pending: null, draft: typed() };
    drawNotes();
  });
  // A composer kept across a fresh read of the stage takes focus once the page is shown.
  if (kept !== null) queueMicrotask(() => (notesNode instanceof HTMLElement ? notesNode.querySelector("textarea")?.focus() : undefined));
  workgrid.append(canvas, aside);

  return h(
    "div",
    { class: "stage-page", "data-screen": "stage", "data-stage": view.stage.id },
    stageHead(recheckHead(view), actions, { openComposer }, toggle),
    workgrid,
    h("div", { class: "mobile-tabs glass-rail is-bar", role: "group", "aria-label": "Show" }, stageTab, detailsTab),
  );
}
