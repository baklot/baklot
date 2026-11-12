import { api, ApiError, type SessionView } from "./api.ts";
import { h, replaceChildren } from "./dom.ts";
import { Router, type RouteContext } from "./router.ts";
import { renderChrome } from "./screens/chrome.ts";
import { keysScreen } from "./screens/keys.ts";
import { limitsScreen } from "./screens/limits.ts";
import { newProductionScreen } from "./screens/new-production.ts";
import { pagesScreen } from "./screens/pages.ts";
import { passkeyScreen } from "./screens/passkey.ts";
import { proposalScreen } from "./screens/proposal.ts";
import { signInScreen } from "./screens/sign-in.ts";
import { studioScreen } from "./screens/studio.ts";

const topbar = requireElement("topbar");
const main = requireElement("main");

type Check = SessionView | null | "unreachable";

/** The session as the server last reported it. Null means signed out. */
let session: SessionView | null = null;
/** False until a session check has been made, or after a change that makes the last check stale. */
let checked = false;

const router: Router = new Router(
  [
    { pattern: "/", handle: () => router.navigate("/studio", { replace: true }) },
    { pattern: "/signin", handle: renderSignIn },
    { pattern: "/account/passkey", handle: (context) => guarded(context, renderPasskey) },
    { pattern: "/account/keys", handle: (context) => guarded(context, (_context, signedIn) => renderKeys(signedIn)) },
    { pattern: "/account/limits", handle: (context) => guarded(context, (_context, signedIn) => renderLimits(signedIn)) },
    { pattern: "/studio", handle: (context) => guarded(context, renderStudio) },
    { pattern: "/studio/new", handle: (context) => guarded(context, renderNew) },
    { pattern: "/studio/:productionId/pages", handle: (context) => guarded(context, (_context, signedIn) => renderPages(context, signedIn)) },
    { pattern: "/studio/:productionId/pages/proposals/:proposalId", handle: (context) => guarded(context, (_context, signedIn) => renderProposal(context, signedIn)) },
  ],
  renderNotFound,
);

router.start();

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
  return session;
}

/** Runs a screen for a signed-in person only. A signed-out visit goes to sign-in and comes back to the page it asked for. */
async function guarded(context: RouteContext, render: (context: RouteContext, signedIn: SessionView) => Promise<void>): Promise<void> {
  const current = await currentSession();
  if (current === "unreachable") return showMessage("The studio could not be reached. Reload to try again.");
  if (current === null) return router.navigate(`/signin?next=${encodeURIComponent(context.path)}`, { replace: true });
  try {
    await render(context, current);
  } catch (error) {
    await failed(error);
  }
}

async function failed(error: unknown): Promise<void> {
  console.error("studio screen failed:", error);
  if (error instanceof ApiError && error.status === 401) {
    session = null;
    checked = true;
    router.navigate("/signin", { replace: true });
    return;
  }
  if (error instanceof ApiError && error.status === 404) return showMessage("This production is not in your studio.");
  showMessage("The studio could not be reached. Reload to try again.");
}

function show(name: string, title: string, nodes: Node[]): void {
  replaceChildren(main, ...nodes);
  main.dataset.screen = name;
  main.dataset.ready = "true";
  document.title = `${title} · Baklot`;
  window.scrollTo(0, 0);
}

function showMessage(text: string): void {
  drawChrome({ section: null });
  show("message", "Baklot", [h("p", { class: "empty", role: "alert" }, text)]);
}

function drawChrome(options: { section: "studio" | "account" | null; production?: { id: string; title: string; tab: "pages" } }): void {
  renderChrome(topbar, {
    signedIn: session !== null,
    section: options.section,
    ...(options.production === undefined ? {} : { production: options.production }),
    onSignOut: () => void signOut(),
  });
}

async function signOut(): Promise<void> {
  if (session !== null) {
    await api.signOut(session.csrfToken).catch(() => undefined);
  }
  session = null;
  checked = true;
  router.navigate("/signin", { replace: true });
}

/** Where a sign-in continues: the path the page asked for when it is local, otherwise the studio. */
function nextPath(context: RouteContext): string {
  const next = context.query.get("next");
  return next !== null && next.startsWith("/") && !next.startsWith("//") ? next : "/studio";
}

function pagesPath(productionId: string): string {
  return `/studio/${encodeURIComponent(productionId)}/pages`;
}

async function renderSignIn(context: RouteContext): Promise<void> {
  const current = await currentSession();
  if (current !== null && current !== "unreachable") return router.navigate(nextPath(context), { replace: true });
  drawChrome({ section: null });
  show("signin", "Sign in", [
    signInScreen(async () => {
      checked = false;
      await currentSession();
      // A new sign-in offers the passkey step first, then the page it was for.
      router.navigate("/account/passkey", { replace: true });
    }),
  ]);
}

async function renderPasskey(_context: RouteContext, signedIn: SessionView): Promise<void> {
  drawChrome({ section: "account" });
  show("passkey", "Passkey", [passkeyScreen(signedIn)]);
}

async function renderKeys(signedIn: SessionView, notice = ""): Promise<void> {
  const view = await api.keys();
  drawChrome({ section: "account" });
  show("keys", "Keys", [keysScreen(view, signedIn, (message) => void renderKeys(signedIn, message).catch(failed), notice)]);
}

async function renderLimits(signedIn: SessionView, notice = ""): Promise<void> {
  const view = await api.limits();
  drawChrome({ section: "account" });
  show("limits", "Spending limits", [limitsScreen(view, signedIn, (message) => void renderLimits(signedIn, message).catch(failed), notice)]);
}

async function renderStudio(): Promise<void> {
  const list = await api.home();
  drawChrome({ section: "studio" });
  show("studio", "Studio", [studioScreen(list)]);
}

async function renderNew(): Promise<void> {
  const view = await api.newView();
  drawChrome({ section: "studio" });
  show("new", "New production", [newProductionScreen(view, createProduction)]);
}

async function createProduction(title: string, createToken: string): Promise<void> {
  const current = await currentSession();
  if (current === null || current === "unreachable") throw new ApiError(401, "unauthenticated", {});
  const created = await api.createProduction(current.csrfToken, title, createToken);
  router.navigate(pagesPath(created.productionId));
}

async function renderPages(context: RouteContext, signedIn: SessionView): Promise<void> {
  const productionId = context.params.productionId ?? "";
  const view = await api.pages(productionId);
  drawChrome({ section: "studio", production: { id: productionId, title: view.title, tab: "pages" } });
  show("pages", `Pages · ${view.title}`, [pagesScreen(view, signedIn, (proposalId) => router.navigate(`${pagesPath(productionId)}/proposals/${encodeURIComponent(proposalId)}`))]);
}

async function renderProposal(context: RouteContext, signedIn: SessionView): Promise<void> {
  const productionId = context.params.productionId ?? "";
  const proposalId = context.params.proposalId ?? "";
  const [pages, view] = await Promise.all([api.pages(productionId), api.proposal(productionId, proposalId)]);
  drawChrome({ section: "studio", production: { id: productionId, title: pages.title, tab: "pages" } });
  show("proposal", `Proposal · ${pages.title}`, [
    proposalScreen(view, productionId, signedIn, (outcome) => {
      if (outcome === "accepted") router.navigate(pagesPath(productionId));
      else void renderProposal(context, signedIn).catch(failed);
    }),
  ]);
}

function renderNotFound(): void {
  drawChrome({ section: null });
  show("not-found", "Not found", [
    h("section", { class: "panel", "aria-labelledby": "not-found-title" }, h("h1", { id: "not-found-title" }, "Not found"), h("p", null, h("a", { class: "button", href: "/studio" }, "Back to the studio"))),
  ]);
}
