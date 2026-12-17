import { api, ApiError, archivedFrameOf, checksApi, useSession, type SessionView, type StudioArchivedFrame, type StudioCommissionCreateBody, type StudioProductionFrameView, type StudioResumePage } from "./api.ts";
import { h, replaceChildren } from "./dom.ts";
import { openAbout } from "./frame/dialogs.ts";
import { bindPhasesToggle, frameShell as frameWithPause, railPlace } from "./frame/rail.ts";
import type { StudioPauseHooks } from "./frame/pause.ts";
import { proposalPath, requestPath, STUDIO_CLIENT_PATHS } from "./paths.ts";
import { providersApi } from "./providers-api.ts";
import { NOT_AN_OWNER, SIGN_OUT_UNCONFIRMED } from "./refusals.ts";
import { historyScreen } from "./review/history.ts";
import { inviteScreen } from "./review/invite.ts";
import { notesCallsScreen, workspaceHead } from "./review/notes-calls.ts";
import { MAKING_POLL, pollProgress, pollUntilChanged, type PollProgress } from "./poll.ts";
import { keepPlace } from "./focus-carry.ts";
import { replaceMain } from "./main-region.ts";
import { holdLive, liveRedraw, terminalAnswer, type ReplaceGuard } from "./live-page.ts";
import { RenderOrder } from "./render-order.ts";
import { browserLiveEnv, readLiveBaseline } from "./live.ts";
import { Router, type RouteContext, type RouteHandler } from "./router.ts";
import { renderChrome, type ChromePlace } from "./screens/chrome.ts";
import { activityScreen } from "./screens/activity.ts";
/** The archived screens are the owner's and rarely opened, so they load on demand from their own file, not with every page. */
const archivedScreens = () => import("./screens/archived.ts");
/** Checks are one confirmer's pages (L-G 11.2), so they load on demand from their own files too. */
const checksScreens = () => import("./screens/checks.ts");
const checkSetScreens = () => import("./screens/check-set.ts");
/** What each provider can make, Prices and Set up are the owner's capability pages: they load on demand with their own sheet. */
const capabilitiesScreens = () => import("./screens/capabilities.ts");
const pricesScreens = () => import("./screens/prices.ts");
const setupScreens = () => import("./screens/setup.ts");
import type { ChecksNotice } from "./screens/checks.ts";
import type { CheckSetFocus } from "./screens/check-set.ts";
import { agentsScreen } from "./screens/agents.ts";
import { consentScreen, consentUnavailable } from "./screens/consent.ts";
import { limitsScreen } from "./screens/limits.ts";
import { modelScreen } from "./screens/model.ts";
import { newProductionScreen } from "./screens/new-production.ts";
import { passkeyScreen } from "./screens/passkey.ts";
import type { AssetScreenActions } from "./screens/asset.ts";
import type { ProjectScreenActions } from "./screens/project.ts";
import { providerScreen, type KeyNotice } from "./screens/provider.ts";
import { providersScreen } from "./screens/providers.ts";
import { proposalScreen } from "./screens/proposal.ts";
import { quoteScreen } from "./screens/quote.ts";
import { signInScreen } from "./screens/sign-in.ts";
import { resumeDoneScreen, resumeNotPausedScreen, resumeScreen } from "./screens/resume.ts";
import { spendScreen } from "./screens/spend.ts";
import { stageScreen } from "./screens/stage.ts";
import { STUDIO_CLIENT_STAGE_MODULES } from "./stages/index.ts";
import { attachSetupNotice, studioScreen, type StudioNotice } from "./screens/studio.ts";
import { toolsScreen } from "./screens/tools.ts";
import { toolScreen } from "./screens/tool.ts";
import { techniqueScreen } from "./screens/technique.ts";
import { sharedRefusal } from "./shared-refusals.ts";
import { loadChecksStyles } from "./checks-styles.ts";
import { LazySheetTimeout, loadCapabilitiesStyles } from "./lazy-sheet.ts";
import { loadWorkspaceStyles } from "./workspace-styles.ts";
import { loadSharedStyles } from "./shared-styles.ts";
import { loadBoardStyles } from "./board-styles.ts";
import { loadShotsStyles } from "./shots-styles.ts";
// Opened-shot and filmstrip rendering stay out of the initial screen's JS, just as their stylesheet does.
const shotsScreen = () => import("./screens/shots.ts");
const shotScreen = () => import("./screens/shot.ts");
import { stagePath } from "./stage/head.ts";
import { STUDIO_BOOTED, STUDIO_UPDATED } from "./update-notice.ts";
import type { StudioCoverage } from "../../../packages/pipeline/src/hosted/studio/provider-coverage.ts";
import type { StudioUse } from "../../../packages/pipeline/src/hosted/studio/provider-use.ts";
import { signWithPasskey } from "./webauthn.ts";
import { workspaceApi, type StudioCheckpointId } from "./api-workspace.ts";
import { checkpointScreen } from "./screens/checkpoint.ts";
import { settingsScreen } from "./screens/settings.ts";
import { teamScreen } from "./screens/team.ts";
import { holdWorkspaceLive } from "./workspace-live.ts";

const topbar = requireElement("topbar");
const main = requireElement("main");

type Check = SessionView | null | "unreachable";

/** The session as the server last reported it. Null means signed out. */
let session: SessionView | null = null;
/** False until a session check has been made, or after a change that makes the last check stale. */
let checked = false;

/**
 * A Pause the server answered, for the Review waiting work it opens: an unchanged pause is said there once, and only if
 * that page's read finds the production paused (it may have been archived instead).
 */
let pauseAnswered: { readonly productionId: string; readonly changed: boolean } | null = null;

/** What Pause and review does on every page of a production: send with this session's token, then open Review waiting work. */
const PAUSE: StudioPauseHooks = {
  csrfToken: () => session?.csrfToken ?? "",
  paused: (productionId, changed) => {
    pauseAnswered = { productionId, changed };
    router.navigate(`${productionPath(productionId)}/resume`);
  },
  leave: (error) => void failed(error),
};

/** A production's page in its frame, with Pause and review wired to this session. */
function frameShell(frame: StudioProductionFrameView, stageId: string | null, content: HTMLElement, showPaused = true): HTMLElement {
  return frameWithPause(frame, stageId, content, showPaused, PAUSE);
}

/** One handler for each client path of `paths.ts`, so a path the server serves the shell for always has a screen. */
const HANDLERS: Readonly<Record<(typeof STUDIO_CLIENT_PATHS)[number], RouteHandler>> = {
  "/": () => router.navigate("/studio", { replace: true }),
  "/signin": renderSignIn,
  "/account/passkey": (context) => guarded(context, renderPasskey),
  // The keys screen became the providers' pages: an old address opens Providers in its place.
  "/account/keys": () => router.navigate("/account/providers", { replace: true }),
  "/account/providers": (context) => guarded(context, (_context, signedIn) => renderProviders(context, signedIn)),
  "/account/providers/:provider": (context) => guarded(context, (_context, signedIn) => renderProvider(context, signedIn)),
  "/account/providers/:provider/models/:model": (context) => guarded(context, renderModel),
  "/account/prices": (context) => guarded(context, (_context, signedIn) => renderPrices(context, signedIn)),
  "/account/setup": (context) => guarded(context, (_context, signedIn) => renderSetup(context, signedIn)),
  "/account/limits": (context) => guarded(context, (_context, signedIn) => renderLimits(context, signedIn)),
  "/account/agents": (context) => guarded(context, (_context, signedIn) => renderAgents(signedIn)),
  "/account/checks": (context) => guarded(context, (_context, signedIn) => renderChecks(context, signedIn)),
  "/account/checks/:instrument/:medium": (context) => guarded(context, (_context, signedIn) => renderCheckSet(context, signedIn)),
  "/connect-agent": (context) => guarded(context, renderConsent),
  "/tools": (context) => guarded(context, renderTools),
  "/tools/:tool": (context) => guarded(context, renderTool),
  "/techniques/:technique": (context) => guarded(context, renderTechnique),
  "/projects/:projectId": (context) => guarded(context, renderProject),
  "/projects/:projectId/shared": (context) => guarded(context, renderSharedLibrary),
  "/projects/:projectId/shared/:type/:key": (context) => guarded(context, (_context, signedIn) => renderAsset(context, signedIn)),
  "/studio": (context) => guarded(context, renderStudio),
  "/studio/new": (context) => guarded(context, renderNew),
  "/studio/archived": (context) => guarded(context, renderArchived),
  "/studio/:productionId": (context) => guarded(context, openProduction),
  "/studio/:productionId/notes": (context) => guarded(context, renderNotesCalls),
  "/studio/:productionId/history": (context) => guarded(context, renderHistory),
  "/studio/:productionId/invite": (context) => guarded(context, renderInvite),
  "/studio/:productionId/resume": (context) => guarded(context, (_context, signedIn) => renderResume(context, signedIn)),
  "/studio/:productionId/models-spend": (context) => guarded(context, (_context, signedIn) => renderSpend(context, signedIn)),
  "/studio/:productionId/operations": (context) => guarded(context, renderActivity),
  "/studio/:productionId/shared": (context) => guarded(context, renderProductionShared),
  "/studio/:productionId/library": (context) => guarded(context, renderProductionLibrary),
  "/studio/:productionId/team": (context) => guarded(context, (_context, signedIn) => renderTeam(context, signedIn)),
  "/studio/:productionId/settings": (context) => guarded(context, (_context, signedIn) => renderSettings(context, signedIn)),
  "/studio/:productionId/checkpoints/:checkpoint": (context) => guarded(context, (_context, signedIn) => renderCheckpoint(context, signedIn)),
  "/studio/:productionId/shots": (context) => guarded(context, renderShots),
  "/studio/:productionId/shots/:shotId": (context) => guarded(context, renderShots),
  "/studio/:productionId/:stageId": (context) => guarded(context, (_context, signedIn) => renderStage(context, signedIn)),
  "/studio/:productionId/:stageId/requests/:requestId": (context) => guarded(context, renderQuote),
  "/studio/:productionId/:stageId/proposals/:proposalId": (context) => guarded(context, renderProposal),
};

// In the order of `paths.ts`: `/studio/new` and `/studio/archived` come before `/studio/:productionId`, and the workspace
// pages before a stage.
const router: Router = new Router(STUDIO_CLIENT_PATHS.map((pattern) => ({ pattern, handle: HANDLERS[pattern] })), renderNotFound);

router.start();
document.documentElement.dataset[STUDIO_BOOTED] = "true";

function requireElement(id: string): HTMLElement {
  const element = document.getElementById(id);
  if (element === null) throw new Error(`the page has no #${id}`);
  return element;
}

/** The session, checked with the server when the last check is stale. A failed check is not a sign-out. */
async function currentSession(): Promise<Check> {
  if (checked) return session;
  try {
    session = await api.session();
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) session = null;
    else return "unreachable";
  }
  checked = true;
  useSession(session);
  return session;
}

/**
 * Runs a screen for a signed-in person only. A signed-out visit goes to sign-in and comes back to the page it asked for,
 * query included: a connection request is named by its query.
 */
async function guarded(context: RouteContext, render: (context: RouteContext, signedIn: SessionView) => Promise<void>): Promise<void> {
  const current = await currentSession();
  if (context.signal.aborted) return;
  if (current === "unreachable") return showMessage("The studio could not be reached. Reload to try again.");
  if (current === null) return router.navigate(`/signin?next=${encodeURIComponent(pathWithQuery(context))}`, { replace: true });
  try {
    await render(context, current);
  } catch (error) {
    if (!context.signal.aborted) await failed(error, context.signal);
  }
}

function pathWithQuery(context: RouteContext): string {
  const query = context.query.toString();
  return query === "" ? context.path : `${context.path}?${query}`;
}

async function failed(error: unknown, signal?: AbortSignal, guard?: ReplaceGuard): Promise<void> {
  if (signal?.aborted) return;
  // An owner who opens a production they archived reads its archived page, with Restore: that answer is not a failure.
  const archived = archivedFrameOf(error);
  if (archived !== null && session !== null) {
    const shown = await showArchivedProduction(archived, session, signal, guard).then(() => true, () => false);
    if (signal?.aborted || shown) return;
  }
  console.error("studio screen failed:", error);
  if (error instanceof ApiError && error.status === 401) {
    session = null;
    checked = true;
    useSession(null);
    router.navigate("/signin", { replace: true });
    return;
  }
  const words = refusedWords(error);
  if (words !== null) return showMessage(words);
  showMessage("The studio could not be reached. Reload to try again.");
}

/** What a signed-out page says on its status line when it cannot be replaced over what a person has written. */
const SIGNED_OUT = "You were signed out.";

/**
 * What the studio's own refusal says, or null when the answer is not one (a 401 is the sign-in page's, and a network error or a 5xx is not a
 * refusal). An invited member who opens an owner's page (an agent connection, a proposal) is told it is the owner's. The account's provider and
 * limits pages answer a member 404 instead, and accountView says the same words for them.
 */
function refusedWords(error: unknown): string | null {
  if (!(error instanceof ApiError)) return null;
  if (error.status === 403 && error.code === "not_an_owner") return NOT_AN_OWNER;
  if (error.status === 403) return "You do not have access to this production.";
  if (error.status === 404) return "This production is not in your studio.";
  if (error.status >= 400 && error.status < 500 && error.status !== 401 && error.status !== 408 && error.status !== 429) return "The studio refused this request.";
  return null;
}

/**
 * A write a page sends. A lapsed session goes to sign-in and an invited member is told the page is the owner's: both leave
 * the page, so the page hears nothing back and its write never settles. Any other refusal is the page's to say.
 */
async function sent<T>(write: Promise<T>): Promise<T> {
  try {
    return await write;
  } catch (error) {
    if (!(error instanceof ApiError && (error.status === 401 || (error.status === 403 && error.code === "not_an_owner")))) throw error;
    await failed(error);
    return new Promise<T>(() => undefined);
  }
}

/**
 * Draws a screen into the page. `main`'s `data-draws` counts the draws (main-region.ts), so a reader of the page (the proof's
 * measurement) can tell that a read was taken across two screens. A draw that keeps the scroll is a redraw in place: focus inside
 * `main` returns to the same control, or to the region or heading when that control is gone, and the Phases drawer stays open if it
 * was (focus-carry.ts).
 */
function show(name: string, title: string, nodes: Node[], options: { keepScroll?: boolean } = {}): void {
  const draw = (): void => {
    replaceMain(main, ...nodes);
    main.dataset.screen = name;
    main.dataset.ready = "true";
  };
  if (options.keepScroll === true) keepPlace(main, draw, railPlace());
  else draw();
  document.title = `${title} · Baklot`;
  if (options.keepScroll !== true) window.scrollTo(0, 0);
}

function showMessage(text: string): void {
  drawChrome({ place: null });
  show("message", "Baklot", [h("section", { class: "glass-pane note-pane" }, h("p", { class: "empty", role: "alert" }, text))]);
}

/**
 * The top bar for the session the page holds. A member's frame carries no spend, so inside it the bar shows none. A bar drawn again
 * beside a page drawn again in place (`inPlace`) keeps focus where it was, so a live refresh does not take it from a person on the bar.
 */
function drawChrome(options: { place: ChromePlace; frame?: StudioProductionFrameView; about?: boolean; inPlace?: boolean }): void {
  const frame = options.frame;
  const draw = (): void => renderChrome(topbar, {
    email: session?.email ?? null,
    canCheck: session?.canCheck === true,
    standing: session?.standing ?? null,
    place: options.place,
    ...(frame === undefined ? {} : { production: { title: frame.title, scope: frame.scope, spend: "spend" in frame ? frame.spend : null } }),
    about: options.about ?? true,
    onSignOut: () => void signOut(),
    onAbout: openAbout,
    onPhases: bindPhasesToggle,
  });
  if (options.inPlace === true) keepPlace(topbar, draw);
  else draw();
}

async function signOut(): Promise<void> {
  if (session !== null) {
    try {
      await api.signOut(session.csrfToken);
    } catch (error) {
      // The studio did not confirm: the session may still be valid and this browser still holds its cookie, so it is not shown as
      // signed out. A 401 means the studio holds no live session for it, so there is nothing left to sign out of.
      if (!(error instanceof ApiError) || error.status !== 401) return showMessage(SIGN_OUT_UNCONFIRMED);
    }
  }
  session = null;
  checked = true;
  useSession(null);
  router.navigate("/signin", { replace: true });
}

/**
 * Where a sign-in continues: a local path of this origin the page asked for, as the browser itself reads it. A value with a control
 * character (a browser drops tabs and line breaks before it parses, so `/\t/host` becomes `//host`) or a backslash is refused; the rest
 * is parsed against this origin, must stay on it, and only the normalized path, query and fragment are used, in every anchor, router
 * transition and OAuth hand-off. Anything else shows the studio instead.
 */
function nextPath(context: RouteContext): string {
  const next = context.query.get("next");
  if (next === null || !next.startsWith("/") || /[\u0000-\u001f\u007f\\]/.test(next)) return "/studio";
  let parsed: URL;
  try {
    parsed = new URL(next, window.location.origin);
  } catch {
    return "/studio";
  }
  if (parsed.origin !== window.location.origin) return "/studio";
  const local = `${parsed.pathname}${parsed.search}${parsed.hash}`;
  // Dot segments can leave a leading `//` in the normalized path (`/.//host`), which an anchor would read as another site.
  return local.startsWith("//") ? "/studio" : local;
}

/** Passes a sign-in on to the page it was for. A server path (an OAuth request) is loaded whole: the server answers it. */
function continueTo(path: string): void {
  if (path.startsWith("/oauth/")) window.location.assign(path);
  else router.navigate(path, { replace: true });
}

function productionPath(productionId: string): string {
  return `/studio/${encodeURIComponent(productionId)}`;
}

async function renderSignIn(context: RouteContext): Promise<void> {
  const current = await currentSession();
  const next = nextPath(context);
  // A signed-in person goes on, unless they came here to sign in again for a fresh sign-in (`fresh=1`, from a page that needs one) and theirs is not fresh.
  const fresh = context.query.get("fresh") === "1";
  const needsFresh = fresh && current !== null && current !== "unreachable" && !current.fresh;
  if (current !== null && current !== "unreachable" && !needsFresh) return continueTo(next);
  // The door carries About on its corner, so the bar carries none here.
  drawChrome({ place: null, about: false });
  const signedInNow = async (): Promise<void> => {
    checked = false;
    await currentSession();
  };
  show("signin", "Sign in", [
    signInScreen(async () => {
      await signedInNow();
      // An agent's connection request resumes at the server, with no passkey step. A sign-in asked for by a page that needs a fresh one
      // goes straight back to it. Other sign-ins offer the passkey step first.
      if (next.startsWith("/oauth/")) window.location.assign(next);
      else if (fresh) continueTo(next);
      else router.navigate(`/account/passkey?next=${encodeURIComponent(next)}`, { replace: true });
    }, openAbout, async () => {
      // A passkey is the sign-in and the passkey step both: it goes where the person was going.
      await signedInNow();
      continueTo(next);
    }),
  ]);
}

async function renderPasskey(context: RouteContext, signedIn: SessionView): Promise<void> {
  drawChrome({ place: "passkey" });
  show("passkey", "Passkey", [passkeyScreen(signedIn, nextPath(context))]);
}

/**
 * An account page's view. The server answers an invited member's read with 404, as for a page that does not exist: the
 * member reads that the page is the owner's, and the owner reads that it is not found. Null when the page said so. A read
 * the render's signal has ended says nothing, whatever it ended in: a newer render owns the screen, and an older refusal or
 * an aborted fetch must not replace it, including after the not-found page's own session check.
 */
async function accountView<T>(signedIn: SessionView, signal: AbortSignal, read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    if (signal.aborted) return null;
    if (!(error instanceof ApiError) || error.status !== 404) throw error;
    if (signedIn.standing === "member") showMessage(NOT_AN_OWNER);
    else await renderNotFound({ signal });
    return null;
  }
}

/**
 * The capability pages' sheet, started before the page's data is read so the two run together, and settled when it has
 * loaded or failed (it has its own deadline): a sheet that does not arrive leaves the page plain, not absent.
 */
function capabilitiesSheet(): Promise<unknown> {
  return loadCapabilitiesStyles().catch(() => undefined);
}

/** The use a capability page is read for: the one its `use` query names, and commercial work unless it names the other. */
function useOf(query: URLSearchParams): StudioUse {
  return query.get("use") === "non_commercial" ? "non_commercial" : "commercial";
}

/**
 * Reads a capability page again in place for a new query: the address changes without a new entry in the history, the
 * page keeps where it was scrolled, and the keyboard goes back to the control that asked. The new query starts from the
 * address as it stands, so a choice still being read is the next one's base, and the read supersedes the route's
 * earlier renders: of two quick choices the newest is drawn, whichever answer arrives last.
 */
function rereadWith(context: RouteContext, path: string, next: (base: URLSearchParams) => URLSearchParams, render: (context: RouteContext, focus: string) => Promise<void>, focus: string): void {
  const query = next(new URLSearchParams(location.search));
  const search = query.toString();
  history.replaceState(null, "", search === "" ? path : `${path}?${search}`);
  const signal = router.supersede();
  void render({ ...context, query, signal }, focus).catch((error: unknown) => failed(error, signal));
}

/**
 * Providers, opened on the category its `category` query names, or on the server's first category, with what each provider
 * can make for the use its `use` query names. The use switch reads the page again in place.
 */
async function renderProviders(context: RouteContext, signedIn: SessionView, focus: string | null = null): Promise<void> {
  const styled = capabilitiesSheet();
  const use = useOf(context.query);
  const view = await accountView(signedIn, context.signal, () => providersApi.providers(context.query.get("category"), use, context.signal));
  if (view === null || context.signal.aborted) return;
  const [{ capabilitiesSection }] = await Promise.all([capabilitiesScreens(), styled]);
  if (context.signal.aborted) return;
  drawChrome({ place: "providers", inPlace: focus !== null });
  const capabilities = capabilitiesSection(view.matrix, view.coverage, view.categories, (next) => {
    rereadWith(context, "/account/providers", (query) => {
      if (next === "commercial") query.delete("use");
      else query.set("use", next);
      return query;
    }, (again, nextFocus) => renderProviders(again, signedIn, nextFocus), `#matrix-use-${next}`);
  });
  const firstKind = view.matrix.columns.find((column) => column.category === view.category.id)?.id ?? FIRST_PRICED_KIND;
  const prices = `/account/prices?${new URLSearchParams({ kind: firstKind, ...(use === "commercial" ? {} : { use }) })}`;
  show("providers", "Providers", [providersScreen(view, capabilities, use, prices)], { keepScroll: focus !== null });
  if (focus !== null) document.querySelector<HTMLElement>(focus)?.focus();
}

/** The kind of work Prices opens on when its address names none: the first kind. The server lists every kind it knows. */
const FIRST_PRICED_KIND = "shots";

/** Prices for the kind of work its `kind` query names and the use its `use` query names. Choosing either reads it again in place. */
async function renderPrices(context: RouteContext, signedIn: SessionView, focus: string | null = null): Promise<void> {
  const styled = capabilitiesSheet();
  const view = await accountView(signedIn, context.signal, () => providersApi.prices(context.query.get("kind") ?? FIRST_PRICED_KIND, useOf(context.query), context.signal));
  if (view === null || context.signal.aborted) return;
  const [{ pricesScreen }] = await Promise.all([pricesScreens(), styled]);
  if (context.signal.aborted) return;
  drawChrome({ place: "prices", inPlace: focus !== null });
  show("prices", "Prices", [pricesScreen(view, {
    choose: (change, nextFocus) => {
      rereadWith(context, "/account/prices", (base) => {
        const kind = "kind" in change ? change.kind : base.get("kind") ?? FIRST_PRICED_KIND;
        const use = "use" in change ? change.use : useOf(base);
        return new URLSearchParams({ kind, ...(use === "commercial" ? {} : { use }) });
      }, (again, againFocus) => renderPrices(again, signedIn, againFocus), nextFocus);
    },
  })], { keepScroll: focus !== null });
  if (focus !== null) document.querySelector<HTMLElement>(focus)?.focus();
}

/**
 * Set up your studio, for the use its `use` query names, as Providers links to it. The page reads setup again in place
 * after each act made on it, for the same use; its use switch reads it again for the other.
 */
async function renderSetup(context: RouteContext, signedIn: SessionView, focus: string | null = null): Promise<void> {
  const styled = capabilitiesSheet();
  const use = useOf(context.query);
  const view = await accountView(signedIn, context.signal, () => providersApi.setup(use, context.signal));
  if (view === null || context.signal.aborted) return;
  const [{ setupScreen }] = await Promise.all([setupScreens(), styled]);
  if (context.signal.aborted) return;
  drawChrome({ place: "setup", inPlace: focus !== null });
  show("setup", "Set up your studio", [setupScreen(view, signedIn, use, (next) => {
    rereadWith(context, "/account/setup", () => new URLSearchParams(next === "commercial" ? {} : { use: next }), (again, nextFocus) => renderSetup(again, signedIn, nextFocus), `#setup-use-${next}`);
  })], { keepScroll: focus !== null });
  if (focus !== null) document.querySelector<HTMLElement>(focus)?.focus();
}

/**
 * A provider's page. After a key is saved, tested or removed the page is read again where it was scrolled, with the
 * server's notice. A `category` query scrolls to that category's models, as a category link from another page asks.
 */
async function renderProvider(context: RouteContext, signedIn: SessionView, notice: KeyNotice = null, reloaded = false): Promise<void> {
  const view = await accountView(signedIn, context.signal, () => providersApi.provider(context.params.provider ?? ""));
  if (view === null || context.signal.aborted) return;
  drawChrome({ place: "providers", inPlace: reloaded });
  const reload = (next: KeyNotice) => renderProvider(context, signedIn, next, true).catch((error: unknown) => failed(error, context.signal));
  const category = context.query.get("category");
  show("provider", view.name, [providerScreen(view, signedIn, reload, notice, category)], { keepScroll: reloaded });
  if (!reloaded && category !== null) requestAnimationFrame(() => document.getElementById(`models-${category}-title`)?.scrollIntoView());
}

async function renderModel(context: RouteContext, signedIn: SessionView): Promise<void> {
  const view = await accountView(signedIn, context.signal, () => providersApi.model(context.params.provider ?? "", context.params.model ?? ""));
  if (view === null || context.signal.aborted) return;
  drawChrome({ place: "providers" });
  show("model", view.name, [modelScreen(view)]);
}

/** Spending limits for the production its `productionId` query names, or the newest one. Saving reads it again in place. */
async function renderLimits(context: RouteContext, signedIn: SessionView, notice = "", reloaded = false): Promise<void> {
  const view = await accountView(signedIn, context.signal, () => providersApi.limits(context.query.get("productionId")));
  if (view === null || context.signal.aborted) return;
  drawChrome({ place: "limits", inPlace: reloaded });
  show("limits", "Spending limits", [limitsScreen(view, signedIn, {
    reload: (next) => renderLimits(context, signedIn, next, true).catch((error: unknown) => failed(error, context.signal)),
    choose: (productionId) => router.navigate(`/account/limits?${new URLSearchParams({ productionId })}`),
  }, notice)], { keepScroll: reloaded });
}

async function renderAgents(signedIn: SessionView, notice = ""): Promise<void> {
  const view = await api.agents();
  drawChrome({ place: "agents" });
  show("agents", "Connected agents", [agentsScreen(view, signedIn, (message) => void renderAgents(signedIn, message).catch(failed), notice)]);
}

/**
 * The Checks pages' two sheets, started before the page's data is read so the two run together, and settled when both have loaded or
 * failed (each has its own deadline): a sheet that does not arrive leaves the page plain, not absent.
 */
function checksSheets(): Promise<unknown> {
  return Promise.all([loadSharedStyles(), loadChecksStyles()].map((sheet) => sheet.catch(() => undefined)));
}

/**
 * Checks, for a confirmer only. Anyone else is answered 404, and reads the not-found page as for a page that does not exist.
 * After a send the page is read again with what was sent, and focus goes back to Add example files; after the budget is set
 * it goes back to the budget's button.
 */
async function renderChecks(context: RouteContext, signedIn: SessionView, notice: ChecksNotice | null = null): Promise<void> {
  const styled = checksSheets();
  const view = await accountView(signedIn, context.signal, () => checksApi.list(context.signal));
  if (view === null || context.signal.aborted) return;
  const [{ checksScreen }] = await Promise.all([checksScreens(), styled]);
  if (context.signal.aborted) return;
  drawChrome({ place: "checks", inPlace: notice !== null });
  show("checks", "Checks", [checksScreen(view, {
    putFile: (sha256, mediaType, bytes) => checksApi.putFile(signedIn.csrfToken, sha256, mediaType, bytes),
    setBudget: async (checksBudgetMicros) => {
      const started = await checksApi.budgetOptions(signedIn.csrfToken, { checksBudgetMicros });
      const response = await signWithPasskey(started.webAuthnChallenge);
      return checksApi.budgetRecord(signedIn.csrfToken, started.challengeId, response);
    },
    reload: (next) => renderChecks(context, signedIn, next).catch((error: unknown) => failed(error, context.signal)),
  }, notice)], { keepScroll: notice !== null });
  if (notice !== null) document.querySelector<HTMLElement>(notice.place === "budget" ? 'main [data-action="set-checks-budget"]' : 'main [data-action="add-example-files"]')?.focus();
}

/** The poll of the check set the page shows while its run is in progress. A new draw of the set ends the one before. */
let checkSetPoll: AbortController | null = null;

/**
 * One check's examples. A run, a call or a changed view reads it again in place, with the sentence the call left and focus
 * on the call. While a run is in progress the page asks again until the set changes.
 */
async function renderCheckSet(context: RouteContext, signedIn: SessionView, notice: string | null = null, focus: CheckSetFocus = null, carried: PollProgress | null = null): Promise<void> {
  checkSetPoll?.abort();
  const instrument = context.params.instrument ?? "";
  const medium = context.params.medium ?? "";
  const styled = checksSheets();
  const view = await accountView(signedIn, context.signal, () => checksApi.set(instrument, medium, context.signal));
  if (view === null || context.signal.aborted) return;
  const [{ checkSetScreen }] = await Promise.all([checkSetScreens(), styled]);
  if (context.signal.aborted) return;
  drawChrome({ place: "checks", inPlace: notice !== null || focus !== null || carried !== null });
  const again = (next: string | null, nextFocus: CheckSetFocus, progress: PollProgress | null = null): Promise<void> =>
    renderCheckSet(context, signedIn, next, nextFocus, progress).catch((error: unknown) => failed(error, context.signal));
  show("check-set", `${view.name} · Checks`, [checkSetScreen(view, signedIn, { reload: (next, nextFocus) => again(next, nextFocus) }, notice, focus)], {
    keepScroll: notice !== null || focus !== null || carried !== null,
  });
  if (view.word !== "In progress") return;
  const poll = new AbortController();
  checkSetPoll = poll;
  context.signal.addEventListener("abort", () => poll.abort(), { once: true });
  const progress = pollProgress(MAKING_POLL, `checks/${instrument}/${medium}`, carried);
  pollUntilChanged(MAKING_POLL, poll.signal, progress, (signal) => checksApi.set(instrument, medium, signal).then((next) => next.viewDigest === view.viewDigest), {
    changed: (next) => void again(null, null, next),
    timedOut: () => undefined,
  });
}

async function renderTools(): Promise<void> {
  const view = await api.tools();
  drawChrome({ place: "tools" });
  show("tools", "Tools", [toolsScreen(view)]);
}

async function renderTool(context: RouteContext): Promise<void> {
  const view = await api.tool(context.params.tool ?? "");
  drawChrome({ place: "tools" });
  show("tool", view.title, [toolScreen(view)]);
}

async function renderTechnique(context: RouteContext): Promise<void> {
  const view = await api.technique(context.params.technique ?? "");
  drawChrome({ place: "tools" });
  show("technique", view.title, [techniqueScreen(view)]);
}

/** The consent screen of a connection request, named by its `request` query. A missing or unknown request says so. */
async function renderConsent(context: RouteContext, signedIn: SessionView): Promise<void> {
  const requestId = context.query.get("request") ?? "";
  drawChrome({ place: null });
  if (requestId === "") {
    show("consent", "Connect an agent", [consentUnavailable(null)]);
    return;
  }
  try {
    const view = await api.consent(requestId);
    show("consent", "Connect an agent", [consentScreen(requestId, view, signedIn)]);
  } catch (error) {
    show("consent", "Connect an agent", [consentUnavailable(error)]);
  }
}

/**
 * Productions. After an archive the home is read again from the server, so the row leaves and the count is the server's;
 * the notice says what was done, under the head, and the keyboard starts on the heading. The owner's home also reads what
 * the studio can make, beside its own read and off its way: the productions draw when their read answers, and when setup
 * can add kinds of work the notice joins them afterward with the capability pages' sheet. A read of it that fails leaves
 * the home without the notice, and one that answers after the home was drawn again or left adds nothing.
 */
async function renderStudio(context: RouteContext, signedIn: SessionView, notice: StudioNotice | null = null): Promise<void> {
  // The owner's grouped home draws with the shared sheet, which starts with the read; one that is late or fails leaves it plain.
  const sheet = signedIn.standing === "owner" ? loadSharedStyles().then(() => true, (error: unknown) => error instanceof LazySheetTimeout) : undefined;
  const coverage = signedIn.standing === "owner" ? setupCoverage(context.signal) : null;
  const view = await api.studioHome();
  if (context.signal.aborted) return;
  if (view.grouping !== undefined) {
    const styled = await (sheet ?? loadSharedStyles().then(() => true, (error: unknown) => error instanceof LazySheetTimeout));
    if (context.signal.aborted) return;
    if (!styled) return showMessage(STUDIO_UPDATED);
  }
  const clients = view.grouping?.showClients === true ? view.grouping.clients : null;
  const openClient = clients === null || !view.canCreate ? null : () => {
    void sharedScreens(context).then((screens) => {
      screens?.openNewClient(clients.map((client) => client.project.title), projectActions(context, signedIn));
    }).catch((error: unknown) => failed(error, context.signal));
  };
  drawChrome({ place: "studio" });
  const home = studioScreen(view, signedIn, {
    refresh: (next) => void renderStudio(context, signedIn, next).catch((error: unknown) => failed(error, context.signal)),
    leave: (error) => void failed(error, context.signal),
  }, notice, openClient);
  show("studio", "Productions", [home]);
  if (notice !== null) main.querySelector<HTMLElement>("h1")?.focus({ preventScroll: true });
  void coverage?.then((read) => {
    if (read !== null && !context.signal.aborted && home.isConnected) attachSetupNotice(home, read);
  });
}

/**
 * What the studio can make, for the owner's home: the server's coverage when setup can add kinds of work, read with the
 * capability pages' sheet the notice draws with; null when it cannot, and when the read fails in any way. The home's signal
 * ends the read when the owner leaves the home.
 */
function setupCoverage(signal: AbortSignal): Promise<StudioCoverage | null> {
  return providersApi.coverage(signal).then(async (read) => {
    if (read.setupLine === null) return null;
    await capabilitiesSheet();
    return read;
  }).catch(() => null);
}

/**
 * Archived productions: the owner's page. An invited member has none, so the address is not found for them and nothing is
 * read; so it is for anyone the server answers 404. After a restore the page is read again from the server.
 */
async function renderArchived(context: RouteContext, signedIn: SessionView, notice: StudioNotice | null = null): Promise<void> {
  if (signedIn.standing === "member") return renderNotFound();
  const view = await api.archived().catch(unlessNotFound);
  if (context.signal.aborted) return;
  if (view === null) return renderNotFound();
  const screens = await archivedScreens().catch(() => null);
  if (context.signal.aborted) return;
  if (screens === null) return showMessage(STUDIO_UPDATED);
  drawChrome({ place: null });
  show("archived", "Archived productions", [screens.archivedScreen(view, signedIn, {
    refresh: (next) => void renderArchived(context, signedIn, next).catch((error: unknown) => failed(error, context.signal)),
    leave: (error) => void failed(error, context.signal),
  }, notice)]);
  if (notice !== null) main.querySelector<HTMLElement>("h1")?.focus({ preventScroll: true });
}

/**
 * A production its owner archived, at any of its addresses (the frame route's 409 `archived`): its archived page, with
 * Restore. Restored, the same address opens again, so the page that was asked for opens on the production as it was.
 */
async function showArchivedProduction(frame: StudioArchivedFrame, signedIn: SessionView, signal?: AbortSignal, guard?: ReplaceGuard): Promise<void> {
  const here = `${location.pathname}${location.search}`;
  const screens = await archivedScreens().catch(() => null);
  if (signal?.aborted) return;
  // The module took time to arrive, and a person may have begun typing since: this is the last moment before the page is replaced.
  if (guard !== undefined && !guard.may()) return guard.held();
  if (screens === null) return showMessage(STUDIO_UPDATED);
  drawChrome({ place: null });
  show("archived-production", `${frame.title} · Archived productions`, [screens.archivedProductionScreen(frame, signedIn, {
    restored: () => {
      if (!signal?.aborted && `${location.pathname}${location.search}` === here) router.navigate(here, { replace: true });
    },
    leave: (error) => void failed(error, signal),
  })]);
}

/**
 * New production is the owner's: an invited member is told so without the choices being read. A link may preselect the
 * client, the place, the form and the title (`?client=&part=&form=&title=`); the screen ignores what the choices lack.
 */
async function renderNew(context: RouteContext, signedIn: SessionView): Promise<void> {
  drawChrome({ place: null });
  if (signedIn.standing === "member") return showMessage(NOT_AN_OWNER);
  const preset = { client: context.query.get("client"), part: context.query.get("part"), form: context.query.get("form"), title: context.query.get("title") };
  const choices = await api.newProductionChoices(preset.part);
  show("new", "New production", [newProductionScreen(choices, preset, createProduction)]);
}

/**
 * Sends a create and opens the new production on its brief. A lapsed session or an invited member leaves the page (`sent`).
 * Any other failure is the screen's to say, and its next send of the same request carries the same token.
 */
async function createProduction(body: StudioCommissionCreateBody): Promise<void> {
  const current = await currentSession();
  if (current === "unreachable") throw new ApiError(0, "unreachable", {});
  if (current === null) return router.navigate(`/signin?next=${encodeURIComponent("/studio/new")}`, { replace: true });
  const created = await sent(api.createProduction(current.csrfToken, body));
  router.navigate(productionPath(created.productionId));
}

/** The shared screens' chunk and sheet, started together. A page starts them with its own reads and hands them to `sharedScreens`. A chunk or sheet that is gone is null (the update notice); a sheet that is only late is not. */
function startSharedScreens() {
  // A chunk or a sheet that is gone means the studio was updated under this tab. A sheet that is only late (its deadline) leaves the
  // page plain: it never discards a read that succeeded, and it never shows the update notice.
  const styled = loadSharedStyles().then(() => true, (error: unknown) => error instanceof LazySheetTimeout);
  return import("./screens/shared.ts").then(async (module) => ((await styled) ? module : null), () => null);
}

/** A deploy can remove either asset while this tab still runs the old entry, and the sheet has a deadline. Wait for both before drawing. */
async function sharedScreens(context: RouteContext, started = startSharedScreens()) {
  if (context.signal.aborted) return null;
  const screens = await started;
  if (context.signal.aborted) return null;
  if (screens === null) showMessage(STUDIO_UPDATED);
  return screens;
}

function projectActions(context: RouteContext, signedIn: SessionView): ProjectScreenActions {
  return {
    go: (path) => { if (!context.signal.aborted) router.navigate(path); },
    createProject: (request) => sent(api.createProject(signedIn.csrfToken, request)),
  };
}

/**
 * A project's home, one page for every kind of project, from a client to a season. New project makes one inside it and
 * opens its home. Projects are the owner's: an invited member reads so, and an address the studio does not have is not found.
 */
async function renderProject(context: RouteContext, signedIn: SessionView): Promise<void> {
  if (signedIn.standing === "member") return showMessage(NOT_AN_OWNER);
  const view = await api.project(context.params.projectId ?? "").catch(unlessNotFound);
  if (context.signal.aborted) return;
  if (view === null) return renderNotFound();
  const screens = await sharedScreens(context);
  if (screens === null) return;
  drawChrome({ place: null });
  show("project", view.project.title, [screens.projectScreen(view, projectActions(context, signedIn))]);
}

/**
 * A client's shared library, filtered by the address's `kind` and `where`. Choosing a filter moves to the library's
 * address with it, so back and forward step through the filters.
 */
async function renderSharedLibrary(context: RouteContext, signedIn: SessionView): Promise<void> {
  if (signedIn.standing === "member") return showMessage(NOT_AN_OWNER);
  const started = startSharedScreens();
  const projectId = context.params.projectId ?? "";
  const view = await api.sharedLibrary(projectId, { kind: context.query.get("kind"), where: context.query.get("where") }).catch(unlessNotFound);
  if (context.signal.aborted) return;
  if (view === null) return renderNotFound();
  const screens = await sharedScreens(context, started);
  if (screens === null) return;
  drawChrome({ place: null });
  show("shared-library", `Shared library · ${view.client.title}`, [screens.sharedLibraryScreen(view, {
    filter: (kind, where) => router.navigate(screens.sharedLibraryPath(projectId, { kind, where })),
    newAsset: {
      upload: (file, rights) => sent(api.uploadLibraryFile(signedIn.csrfToken, file, rights)),
      make: (body) => sent(api.makeSharedAsset(signedIn.csrfToken, body)),
      go: (path) => router.navigate(path),
    },
  })]);
}

/**
 * A shared asset's page: its one address, whichever production refers to it, so every inherited line opens it. Each call
 * and note is posted on the state the page shows, and the page is then read again where it was; withdrawing a rights
 * grant is confirmed with the passkey. `carried` is the poll of the make the page showed before this draw, when the poll
 * itself caused the draw: a draw a person asked for, and a page just opened, carry none.
 */
async function renderAsset(context: RouteContext, signedIn: SessionView, reloaded = false, kept = "", mayRefresh = true, carried: PollProgress | null = null): Promise<void> {
  if (context.signal.aborted || session !== signedIn) return;
  if (signedIn.standing === "member") return showMessage(NOT_AN_OWNER);
  const started = startSharedScreens();
  const address = { projectId: context.params.projectId ?? "", type: context.params.type ?? "", key: context.params.key ?? "" };
  const read = await api.asset(address, signedIn.csrfToken, context.signal).then((view) => ({ view }), (error: unknown) => {
    if (error instanceof ApiError) {
      if (error.status === 404) return { missing: sharedRefusal(error) };
      if (error.status === 401 || (error.status === 403 && error.code === "csrf_refused")) return { sessionChanged: true };
    }
    throw error;
  });
  if (context.signal.aborted || session !== signedIn) return;
  if ("missing" in read) return showMessage(read.missing);
  if ("sessionChanged" in read || read.view.accountId !== signedIn.accountId) {
    // Retire the old controls and their draft before refreshing credentials.
    delete main.dataset.ready;
    replaceMain(main);
    if (!mayRefresh) throw new ApiError(401, "unauthenticated", {});
    checked = false;
    return guarded(context, (route, current) => renderAsset(route, current, reloaded, "", false, carried));
  }
  const view = read.view;
  const screens = await sharedScreens(context, started);
  if (screens === null || session !== signedIn) return;
  const asset = view.asset;
  drawChrome({ place: null, inPlace: reloaded });
  const actions: AssetScreenActions = {
    call: async (viewDigest, call) => {
      const shown = view.call;
      await sent(api.callAsset(signedIn.csrfToken, asset, call === "accept" && shown.kind === "decide"
        ? { call, viewDigest, proposalId: shown.proposalId, acceptDigest: shown.acceptDigest } : { call: "send_back", viewDigest }));
    },
    pinNote: async (viewDigest, body) => {
      await sent(api.pinAssetNote(signedIn.csrfToken, asset, viewDigest, body));
    },
    withdrawNote: async (noteId) => {
      await sent(api.withdrawAssetNote(signedIn.csrfToken, asset, noteId));
    },
    withdrawGrant: async () => {
      const step = await sent(api.grantWithdrawalOptions(signedIn.csrfToken, asset));
      const response = await signWithPasskey(step.webAuthnChallenge);
      await sent(api.withdrawGrant(signedIn.csrfToken, asset, step.challengeId, response));
    },
    decideFee: async (making, decision) => {
      if (making.quote === null) throw new ApiError(409, "moved", {});
      const step = await sent(api.prepareFeeDecision(signedIn.csrfToken, making.actionId, { decision, revision: making.quote.revision, maximumMicros: making.quote.maximumMicros }));
      const response = await signWithPasskey(step.webAuthnChallenge);
      await sent(api.recordFeeDecision(signedIn.csrfToken, making.actionId, { challengeId: step.challengeId, response }));
    },
    makeAgain: async (again) => (await sent(api.makeSharedAsset(signedIn.csrfToken, { token: crypto.randomUUID(), ...again }))).asset,
    go: (path) => router.navigate(path, { replace: path === location.pathname }),
    reload: (typed) => renderAsset(context, signedIn, true, typed).catch((error: unknown) => failed(error, context.signal)),
  };
  const draw = (stalled: boolean): void => show("asset", `${view.name} · ${view.holder.placeName}`, [screens.assetScreen(view, actions, null, stalled ? "" : kept, stalled)], { keepScroll: reloaded || stalled });
  draw(false);
  // A make in progress moves on without a reload: the page reads the asset again, after a wait that grows, and draws it again
  // once what it says has changed, which is the quote arriving or the version being made. It stops with the page or the
  // session, and cancels the read it has in flight when it does. A make that is still going at the deadline is not read
  // again on the page's own: the page says it is still working and offers Refresh. The deadline and the waits belong to the
  // make, not to a draw: a read that fails draws the page again, and that draw carries them on, so failures cannot keep an
  // unchanged make polling for good. A reload a person asks for, or another make, starts them over.
  const making = view.making;
  if (making !== null && (making.status === "pricing" || making.status === "approved" || making.status === "queued")) {
    pollUntilChanged(MAKING_POLL, context.signal, pollProgress(MAKING_POLL, making.actionId, carried), async (signal) => {
      const next = await api.asset(address, signedIn.csrfToken, signal);
      if (session !== signedIn) throw new ApiError(401, "unauthenticated", {});
      return next.viewDigest === view.viewDigest;
    }, {
      // A changed page, or a read that failed, is drawn by the page's own read, which words every refusal.
      changed: (progress) => void renderAsset(context, signedIn, true, "", true, progress).catch((error: unknown) => failed(error, context.signal)),
      timedOut: () => { if (session === signedIn) draw(true); },
    });
  }
}

/** A production's own address opens it on the stage that waits. */
async function openProduction(context: RouteContext): Promise<void> {
  const productionId = context.params.productionId ?? "";
  const frame = await api.productionFrame(productionId);
  router.navigate(`${productionPath(productionId)}/${encodeURIComponent(frame.waiting)}`, { replace: true });
}

/** Which stage render of the route may draw: the one that began last, and none once the route is left. */
const stageRenders = new RenderOrder();

/**
 * A stage inside its production's frame: the top bar with the production, the rail, and the stage page in the work column.
 * A stage id the production does not have is the frame's not-found page, which lists every stage.
 */
async function renderStage(context: RouteContext, signedIn: SessionView, notice = "", keepScroll = false, mayDraw: () => boolean = () => true): Promise<void> {
  // A reload or a redraw that was waiting on a request when the person left the page arrives with the signal of a route that is gone: it does nothing,
  // and takes no turn from the route they are on.
  const turn = stageRenders.begin(context.signal);
  if (turn === null) return;
  const productionId = context.params.productionId ?? "";
  const stageId = context.params.stageId ?? "";
  // The storyboard viewer's sheet is lazy and starts with the reads; the page draws when both are in or the sheet's deadline passes.
  const boardSheet = stageId === "storyboard" ? loadBoardStyles().catch(() => undefined) : undefined;
  // Where the page stands in the production's log, read before the frame and the stage: the connection opens after it, so a change
  // made between those reads and the stream opening reaches the page instead of being absorbed into the stream's first position.
  const baseline = await readLiveBaseline(productionId, browserLiveEnv(signedIn.csrfToken));
  const frame = await api.productionFrame(productionId, context.signal);
  const known = frame.phases.some((phase) => phase.stages.some((stage) => stage.id === stageId));
  if (!known) return turn.current() && mayDraw() ? showStageNotFound(frame) : undefined;
  const view = await api.stage(productionId, stageId, context.signal);
  // A stage with its own lazy sheet has it in before it is drawn, so it never shows unstyled; a sheet that failed draws plain.
  await STUDIO_CLIENT_STAGE_MODULES[view.stage.id].styles?.().catch(() => undefined);
  if (view.stage.id === "storyboard") await (boardSheet ?? loadBoardStyles().catch(() => undefined));
  // A page drawn again from a live change, and one drawn again for a refused pin, can both be reading at once. The one that began last is the one
  // the person is waiting on and the one the kept words are put back into: drawing the other over it, after it, would take them out again.
  if (!turn.current()) return;
  // The reads above took time, and a person may have begun something since the live refresh decided to draw: this is the last moment before the page is replaced.
  if (!mayDraw()) return;
  const stage = stageScreen(view, signedIn, {
    reload: (message) => renderStage(context, signedIn, message ?? "", true).catch((error: unknown) => failed(error, context.signal)),
    go: (path) => router.navigate(path),
  });
  const content = notice === "" ? stage : h("div", { class: "frame-content" }, h("p", { class: "frame-notice glass-pane", role: "status" }, notice), stage);
  drawChrome({ place: null, frame, inPlace: keepScroll });
  show(stageId, `${view.stage.label} · ${frame.title}`, [frameShell(frame, stageId, content)], { keepScroll });
  holdLive({
    signal: context.signal, csrfToken: signedIn.csrfToken, productionId, stageId, view, frame, baseline,
    readFrame: () => api.productionFrame(productionId, context.signal), readView: () => api.stage(productionId, stageId, context.signal),
    // A read that fails for a reason to wait out replaces nothing (the refresh reads again at the poll cadence); the studio's own refusal may
    // replace the screen, and never over what the person has not sent: then the page says what happened on its status line. An answer for a route
    // the person has left does nothing at all (`liveRedraw` and `terminalAnswer` check the route's signal before they read the page's holds).
    redraw: () => liveRedraw(
      (mayDraw) => renderStage(context, signedIn, "", true, mayDraw),
      terminalAnswer(
        context.signal,
        (error) => (archivedFrameOf(error) !== null ? "This production was archived." : (refusedWords(error) ?? SIGNED_OUT)),
        (error, guard) => failed(error, context.signal, guard),
      ),
      context.signal,
    ),
  });
}

/** Decisions stay on the stage pages. The filmstrip and opened shot follow the production while they are open. */
async function renderShots(context: RouteContext, signedIn: SessionView, keepScroll = false, mayDraw: () => boolean = () => true): Promise<void> {
  const productionId = context.params.productionId ?? "";
  const shotId = context.params.shotId;
  const filter = context.query.get("filter") === "waiting" ? "waiting" : "all";
  const read = async (signal: AbortSignal) => {
    const frame = await api.productionFrame(productionId, signal);
    if (frame.viewer.kind !== "owner" || !("shots" in frame) || frame.shots === undefined) throw new ApiError(404, "not_found", {});
    const view = shotId === undefined
      ? await api.productionShots(productionId, filter, signal)
      : await api.productionShot(productionId, shotId, signal);
    return { frame, view };
  };
  // Replay the work that lands between the page's reads and the opening of its event stream.
  const baseline = await readLiveBaseline(productionId, browserLiveEnv(signedIn.csrfToken));
  if (context.signal.aborted) return;
  const shown = await read(context.signal).catch(keepScroll ? rethrown : unlessNotFound);
  if (context.signal.aborted) return;
  if (shown === null) return renderNotFound(context);
  const { frame, view } = shown;
  const [content] = await Promise.all([
    "shot" in view ? shotScreen().then((screen) => screen.shotScreen(view, signedIn.csrfToken, (path) => router.navigate(path)))
      : shotsScreen().then((screen) => screen.shotsScreen(view)),
    loadShotsStyles().catch(() => undefined),
  ]);
  if (context.signal.aborted || !mayDraw()) return;
  drawChrome({ place: null, frame, inPlace: keepScroll });
  show(shotId === undefined ? "shots" : "shot", `${shotId ?? "Shots"} · ${frame.title}`, [frameShell(frame, null, content)], { keepScroll });
  const fragment = /^#(phase-[a-z-]+)$/.exec(location.hash)?.[1];
  if (!keepScroll && fragment !== undefined) {
    const phase = document.getElementById(fragment);
    phase?.scrollIntoView();
    phase?.focus({ preventScroll: true });
  }
  holdWorkspaceLive({
    signal: context.signal, csrfToken: signedIn.csrfToken, productionId, kinds: "all", baseline, read, shown, keepEdits: true,
    refused: (error) => void failed(error, context.signal),
    redraw: () => liveRedraw(
      (mayDraw) => renderShots(context, signedIn, true, mayDraw),
      terminalAnswer(context.signal, (error) => refusedWords(error) ?? SIGNED_OUT, (error, guard) => failed(error, context.signal, guard)),
      context.signal,
    ),
  });
}

function showStageNotFound(frame: StudioProductionFrameView): void {
  const page = h(
    "div",
    { class: "frame-content" },
    h(
      "header",
      { class: "page-head glass-pane" },
      h("h1", { tabindex: "-1" }, "This page does not exist"),
      h("p", { class: "stage-purpose" }, "There is no stage at this address. Every stage is listed here."),
    ),
    h(
      "div",
      { class: "glass-pane page-list" },
      h(
        "ul",
        { class: "route-index" },
        frame.phases.flatMap((phase) => phase.stages).map((stage) => h("li", null, h("a", { href: `${productionPath(frame.productionId)}/${encodeURIComponent(stage.id)}` }, stage.label))),
      ),
    ),
  );
  drawChrome({ place: null, frame });
  show("not-found", "This page does not exist", [frameShell(frame, null, page)]);
}

/**
 * A production's frame read together with one of its pages. When both fail, the frame's answer is the one reported: for a
 * production its owner archived the frame answers 409 with it, where the page's own read answers only 404.
 */
async function withFrame<T>(productionId: string, read: Promise<T>): Promise<readonly [StudioProductionFrameView, T]> {
  const [frame, page] = await Promise.allSettled([api.productionFrame(productionId), read]);
  if (frame.status === "rejected") throw frame.reason;
  if (page.status === "rejected") throw page.reason;
  return [frame.value, page.value];
}

/**
 * A change request's quote, inside the production's frame. A request already sent goes on to what Send answered: its
 * proposal, or the quote that replaced it. A request path under any stage but the one the change was asked on (a stage with
 * no change scope among them) is not found, as is a request this production does not have.
 */
async function renderQuote(context: RouteContext, signedIn: SessionView): Promise<void> {
  const productionId = context.params.productionId ?? "";
  const stageId = context.params.stageId ?? "";
  const requestId = context.params.requestId ?? "";
  const [frame, view] = await withFrame(productionId, api.changeRequest(productionId, requestId).catch((error: unknown) => {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }));
  if (context.signal.aborted) return;
  if (view === null || view.stageId !== stageId) return renderNotFound();
  if (view.sent !== null) {
    const next = view.sent.kind === "proposal" ? proposalPath(productionId, stageId, view.sent.proposalId) : requestPath(productionId, stageId, view.sent.requestId);
    return router.navigate(next, { replace: true });
  }
  drawChrome({ place: null, frame });
  show("quote", `Proposal · ${frame.title}`, [frameShell(frame, null, quoteScreen(view, signedIn, (path) => router.navigate(path), context.signal, (error) => void failed(error, context.signal)))]);
}

/** A proposal, inside the production's frame, under the stage the change was asked on. Accepting it goes back to that stage. */
async function renderProposal(context: RouteContext, signedIn: SessionView): Promise<void> {
  const productionId = context.params.productionId ?? "";
  const stageId = context.params.stageId ?? "";
  const proposalId = context.params.proposalId ?? "";
  const [frame, view] = await withFrame(productionId, api.proposal(productionId, proposalId));
  if (view.stageId !== stageId) return renderNotFound();
  const stage = frame.phases.flatMap((phase) => phase.stages).find((candidate) => candidate.id === stageId);
  if (stage === undefined) return showStageNotFound(frame);
  drawChrome({ place: null, frame });
  show("proposal", `Proposal · ${frame.title}`, [
    frameShell(
      frame,
      null,
      proposalScreen(view, productionId, stage, signedIn, (outcome) => {
        if (outcome === "accepted") router.navigate(stagePath(productionId, stageId));
        else void renderProposal(context, signedIn).catch((error: unknown) => failed(error, context.signal));
      }),
    ),
  ]);
}

/** Notes & calls: every note and every call on the stages the person may see, newest first, in the production's frame. */
async function renderNotesCalls(context: RouteContext): Promise<void> {
  const productionId = context.params.productionId ?? "";
  const [frame, view] = await withFrame(productionId, api.notesCalls(productionId));
  drawChrome({ place: null, frame });
  show("notes-calls", `Notes & calls · ${frame.title}`, [frameShell(frame, null, notesCallsScreen(frame, view))]);
}

/**
 * Review waiting work: the owner's page for a paused production, in its frame. An invited member, and anyone the server
 * answers 404, gets the frame's not-found page and nothing of what waits. Refresh reads the page again; Resume answered,
 * the frame is read again and the page says the production is resumed. A Pause that changed nothing is said here once,
 * and only when this read finds the production paused: archived, its frame answers with the archived page instead.
 */
async function renderResume(context: RouteContext, signedIn: SessionView, resumed = false, deferred = false): Promise<void> {
  const productionId = context.params.productionId ?? "";
  const answered = pauseAnswered?.productionId === productionId ? pauseAnswered : null;
  pauseAnswered = null;
  if (signedIn.standing === "member" || resumed) {
    const frame = await api.productionFrame(productionId);
    if (context.signal.aborted) return;
    if (signedIn.standing === "member") return showStageNotFound(frame);
    drawChrome({ place: null, frame });
    show("resume", `Review waiting work · ${frame.title}`, [frameShell(frame, null, resumeDoneScreen(frame, deferred))]);
    main.querySelector<HTMLElement>("h1")?.focus({ preventScroll: true });
    return;
  }
  const read: Promise<StudioResumePage | "not_paused" | null> = api.resumeView(productionId).catch((error: unknown) => {
    if (error instanceof ApiError && error.status === 404) return null;
    if (error instanceof ApiError && error.status === 409 && error.code === "not_paused") return "not_paused";
    throw error;
  });
  const [frame, view] = await withFrame(productionId, read);
  if (context.signal.aborted) return;
  if (view === null) return showStageNotFound(frame);
  const again = (next: boolean, wasDeferred = false) => void renderResume(context, signedIn, next, wasDeferred).catch((error: unknown) => failed(error, context.signal));
  const page = view === "not_paused" ? resumeNotPausedScreen(frame) : resumeScreen(frame, view, signedIn, {
    refresh: () => again(false),
    resumed: (wasDeferred) => again(true, wasDeferred),
    leave: (error) => void failed(error, context.signal),
  }, answered !== null && !answered.changed);
  drawChrome({ place: null, frame });
  show("resume", `Review waiting work · ${frame.title}`, [frameShell(frame, null, page, false)]);
  main.querySelector<HTMLElement>("h1")?.focus({ preventScroll: true });
}

/**
 * History: each stage's versions, for the owner and a delegate. The server answers 404 to anyone else, as for a page
 * that does not exist, so the frame shows its not-found page.
 */
async function renderHistory(context: RouteContext): Promise<void> {
  const productionId = context.params.productionId ?? "";
  const frame = await api.productionFrame(productionId);
  const view = await api.history(productionId).catch(unlessNotFound);
  if (view === null) return showStageNotFound(frame);
  drawChrome({ place: null, frame });
  show("history", `History · ${frame.title}`, [frameShell(frame, null, historyScreen(frame, view))]);
}

/**
 * Bumped when a workspace page handles a confirmed refusal. A redraw that began before it (its reads, its retries) carries the
 * earlier number and is dropped where it would draw, so it cannot put the roster back or start a subscription after the refusal.
 */
let workspaceEpoch = 0;

/** A workspace page's confirmed refusal: later arrivals of earlier redraws are invalidated, then the refusal is shown as any other. */
function refuseWorkspace(context: RouteContext, error: unknown): void {
  workspaceEpoch += 1;
  void failed(error, context.signal);
}

/** Draws a workspace page again, as of `epoch`: a refusal handled meanwhile drops it, and its failure is not shown over the refusal. */
function redrawWorkspace(context: RouteContext, epoch: number, render: () => Promise<void>): void {
  void renderStable(context, epoch, render).catch((error: unknown) => {
    if (epoch === workspaceEpoch) return failed(error, context.signal);
  });
}

/** A read that is refused stays an error: a redraw asks again before it believes the refusal. */
function rethrown(error: unknown): never {
  throw error;
}

/**
 * Draws a workspace page again. A membership change elsewhere moves the policy under a valid person's read and refuses it once, so
 * a refused redraw (403 or 404) is asked again twice, a moment apart, before the refusal is the page's to show.
 */
async function renderStable(context: RouteContext, epoch: number, render: () => Promise<void>): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await render();
    } catch (error) {
      if (attempt >= 2 || context.signal.aborted || epoch !== workspaceEpoch || !(error instanceof ApiError && (error.status === 403 || error.status === 404))) throw error;
      const { promise, resolve } = Promise.withResolvers<void>();
      window.setTimeout(resolve, 300);
      await promise;
      if (context.signal.aborted || epoch !== workspaceEpoch) return;
    }
  }
}

/** A production page's view, or null when the server answers 404: the owner's pages are not found for anyone else. */
function unlessNotFound(error: unknown): null {
  if (error instanceof ApiError && error.status === 404) return null;
  throw error;
}

/**
 * Keys & spend: the owner's page. Anyone else gets the frame's not-found page, as for History. After a settle the page is
 * read again where it was, with the settle answer's line.
 */
async function renderSpend(context: RouteContext, signedIn: SessionView, notice = "", reloaded = false): Promise<void> {
  const productionId = context.params.productionId ?? "";
  const frame = await api.productionFrame(productionId);
  const view = await providersApi.spend(productionId).catch(unlessNotFound);
  if (context.signal.aborted) return;
  if (view === null) return showStageNotFound(frame);
  const reload = (next: string) => renderSpend(context, signedIn, next, true).catch((error: unknown) => failed(error, context.signal));
  drawChrome({ place: null, frame, inPlace: reloaded });
  show("models-spend", `Keys & spend · ${frame.title}`, [frameShell(frame, null, spendScreen(frame, view, signedIn, reload, notice))], { keepScroll: reloaded });
}

/** Activity: the owner's page, each recorded run newest first. Anyone else gets the frame's not-found page. */
async function renderActivity(context: RouteContext): Promise<void> {
  const productionId = context.params.productionId ?? "";
  const frame = await api.productionFrame(productionId);
  const view = await providersApi.activity(productionId).catch(unlessNotFound);
  if (context.signal.aborted) return;
  if (view === null) return showStageNotFound(frame);
  drawChrome({ place: null, frame });
  show("operations", `Activity · ${frame.title}`, [frameShell(frame, null, activityScreen(frame, view))]);
}

/** Invite someone: the owner's page, `?role=` preselecting what they do. A member reads that it is the owner's. */
async function renderInvite(context: RouteContext): Promise<void> {
  const productionId = context.params.productionId ?? "";
  const frame = await api.productionFrame(productionId);
  drawChrome({ place: null, frame });
  show("invite", `Invite someone · ${frame.title}`, [frameShell(frame, null, inviteScreen(frame, context.query.get("role")))]);
}

/**
 * Shared: what the production takes from each project above it and what it adds, the owner's page in its frame. While the
 * production is being moved into its project, the page says so in its place.
 */
async function renderProductionShared(context: RouteContext): Promise<void> {
  const productionId = context.params.productionId ?? "";
  // The frame's archived answer takes precedence over a workspace read, and members do not request owner-only data.
  const frame = await api.productionFrame(productionId);
  if (context.signal.aborted) return;
  if (frame.viewer.kind === "member") return showStageNotFound(frame);
  const started = startSharedScreens();
  const read = await api.productionShared(productionId).then((view) => ({ view }), (error: unknown) => {
    if (error instanceof ApiError && error.code === "unplaced") return { moving: sharedRefusal(error) };
    throw error;
  });
  if (context.signal.aborted) return;
  const screens = await sharedScreens(context, started);
  if (screens === null) return;
  const page = "view" in read ? screens.productionSharedScreen(frame, read.view) : h("div", { class: "frame-content assets-page" }, workspaceHead(frame, "Shared", read.moving));
  drawChrome({ place: null, frame });
  show("shared", `Shared · ${frame.title}`, [frameShell(frame, null, page)]);
}

/**
 * Library: everything the production has made, by kind, for the owner and a delegate. Anyone else gets the frame's
 * not-found page, as for History. Choosing a kind moves to the Library's address with it.
 */
async function renderProductionLibrary(context: RouteContext): Promise<void> {
  const productionId = context.params.productionId ?? "";
  const started = startSharedScreens();
  const frame = await api.productionFrame(productionId);
  if (context.signal.aborted) return;
  const view = await api.productionLibrary(productionId, context.query.get("kind")).catch(unlessNotFound);
  if (context.signal.aborted) return;
  if (view === null) return showStageNotFound(frame);
  const screens = await sharedScreens(context, started);
  if (screens === null) return;
  drawChrome({ place: null, frame });
  show("library", `Library · ${frame.title}`, [frameShell(frame, null, screens.productionLibraryScreen(frame, view, {
    chooseKind: (kind) => router.navigate(screens.productionLibraryPath(productionId, kind)),
  }))]);
}

/**
 * Team: the owner and a delegate read it, the owner alone removes someone. Anyone else gets the frame's not-found page. The page
 * is read again when the studio says the team changed, and after a removal it says who was removed.
 */
async function renderTeam(context: RouteContext, signedIn: SessionView, notice = "", keepScroll = false, epoch = workspaceEpoch): Promise<void> {
  const productionId = context.params.productionId ?? "";
  // The pages' own stylesheet starts with their reads and is awaited just before they are drawn (a sheet that fails or is late leaves the
  // page plain, not absent, and never holds the reads).
  const styled = loadWorkspaceStyles().catch(() => undefined);
  const baseline = await readLiveBaseline(productionId, browserLiveEnv(signedIn.csrfToken));
  const frame = await api.productionFrame(productionId);
  // A redraw lets a refused read throw, so it is asked again (renderStable) before the person is told the page is not theirs.
  const view = await workspaceApi.team(productionId).catch(keepScroll ? rethrown : unlessNotFound);
  await styled;
  if (context.signal.aborted || epoch !== workspaceEpoch) return;
  if (view === null) return showStageNotFound(frame);
  const again = (said: string): void => redrawWorkspace(context, epoch, () => renderTeam(context, signedIn, said, true, epoch));
  drawChrome({ place: null, frame, inPlace: keepScroll });
  show("team", `Team · ${frame.title}`, [frameShell(frame, null, teamScreen(frame, view, notice, {
    remove: async (invitationId) => { await sent(workspaceApi.removePerson(signedIn.csrfToken, productionId, invitationId)); },
    reload: again,
  }))], { keepScroll });
  holdWorkspaceLive({
    refused: (error) => refuseWorkspace(context, error),
    signal: context.signal, csrfToken: signedIn.csrfToken, productionId, kinds: "all", baseline,
    read: async (signal) => ({ view: await workspaceApi.team(productionId, signal), frame: await api.productionFrame(productionId, signal) }), shown: { view, frame }, redraw: () => again(notice),
  });
}

/** Production settings: the owner and a delegate read it; a delegate sees no spend. Anyone else gets the frame's not-found page. */
async function renderSettings(context: RouteContext, signedIn: SessionView, keepScroll = false, epoch = workspaceEpoch): Promise<void> {
  const productionId = context.params.productionId ?? "";
  // The pages' own stylesheet starts with their reads and is awaited just before they are drawn (a sheet that fails or is late leaves the
  // page plain, not absent, and never holds the reads).
  const styled = loadWorkspaceStyles().catch(() => undefined);
  const baseline = await readLiveBaseline(productionId, browserLiveEnv(signedIn.csrfToken));
  const frame = await api.productionFrame(productionId);
  const view = await workspaceApi.settings(productionId).catch(keepScroll ? rethrown : unlessNotFound);
  await styled;
  if (context.signal.aborted || epoch !== workspaceEpoch) return;
  if (view === null) return showStageNotFound(frame);
  drawChrome({ place: null, frame, inPlace: keepScroll });
  show("settings", `Production settings · ${frame.title}`, [frameShell(frame, null, settingsScreen(frame, view))], { keepScroll });
  holdWorkspaceLive({
    refused: (error) => refuseWorkspace(context, error),
    signal: context.signal, csrfToken: signedIn.csrfToken, productionId, kinds: "all", baseline,
    read: async (signal) => ({ view: await workspaceApi.settings(productionId, signal), frame: await api.productionFrame(productionId, signal) }), shown: { view, frame },
    redraw: () => redrawWorkspace(context, epoch, () => renderSettings(context, signedIn, true, epoch)),
  });
}

/** A checkpoint: intent, produce or deliver, for the owner and a delegate. An unknown checkpoint, and anyone else, get the frame's not-found page. */
async function renderCheckpoint(context: RouteContext, signedIn: SessionView, keepScroll = false, epoch = workspaceEpoch): Promise<void> {
  const productionId = context.params.productionId ?? "";
  // The pages' own stylesheet starts with their reads and is awaited just before they are drawn (a sheet that fails or is late leaves the
  // page plain, not absent, and never holds the reads).
  const styled = loadWorkspaceStyles().catch(() => undefined);
  const checkpoint = context.params.checkpoint ?? "";
  const baseline = await readLiveBaseline(productionId, browserLiveEnv(signedIn.csrfToken));
  const frame = await api.productionFrame(productionId);
  const view = await workspaceApi.checkpoint(productionId, checkpoint as StudioCheckpointId).catch(keepScroll ? rethrown : unlessNotFound);
  await styled;
  if (context.signal.aborted || epoch !== workspaceEpoch) return;
  if (view === null) return showStageNotFound(frame);
  drawChrome({ place: null, frame, inPlace: keepScroll });
  show("checkpoint", `${view.heading} · ${frame.title}`, [frameShell(frame, null, checkpointScreen(frame, view))], { keepScroll });
  holdWorkspaceLive({
    refused: (error) => refuseWorkspace(context, error),
    signal: context.signal, csrfToken: signedIn.csrfToken, productionId, kinds: "all", baseline,
    read: async (signal) => ({ view: await workspaceApi.checkpoint(productionId, checkpoint as StudioCheckpointId, signal), frame: await api.productionFrame(productionId, signal) }), shown: { view, frame },
    redraw: () => redrawWorkspace(context, epoch, () => renderCheckpoint(context, signedIn, true, epoch)),
  });
}

/**
 * An address the studio has no page for. The bar is drawn for the session the person has, signed in or not. A render the
 * signal has ended while the session was checked draws nothing: a newer page owns the screen.
 */
async function renderNotFound(context?: { readonly signal: AbortSignal }): Promise<void> {
  await currentSession();
  if (context?.signal.aborted === true) return;
  drawChrome({ place: null });
  show("not-found", "Not found", [
    h(
      "section",
      { class: "panel glass-page", "aria-labelledby": "not-found-title" },
      h("h1", { id: "not-found-title" }, "Not found"),
      h("p", null, h("a", { class: "button", href: "/studio" }, "Back to the studio")),
    ),
  ]);
}
