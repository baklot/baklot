import type { Page, Request as BrowserRequest } from "playwright";
import type { BrowserSession } from "./browser.ts";
import type { MeasureOptions } from "./measure.ts";
import type { StudioChangeRequestView } from "../../../packages/pipeline/src/hosted/studio/change-quote.ts";
import type { StudioProposalView } from "../../../packages/pipeline/src/hosted/studio/views.ts";
import type { StudioLocalStack } from "../server/local-stack.ts";
import type { StudioStageView } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import type { ProofStage } from "./stages.ts";
import type { FieldAlignmentScreen } from "./field-alignment.ts";
import { installFixturePack } from "./fixture-pack/index.ts";
import starterBrief from "../../../packs/starter/content/starter/brief.json";

const cleanupFixture = installFixturePack();
const modules = await Promise.all([
  import("./browser.ts"), import("./measure.ts"),
  import("../../../packages/providers/test/wire-fakes/openai.ts"), import("../../../packages/providers/test/wire-fakes/gemini.ts"),
  import("../../../packages/pipeline/src/hosted/budget-state.ts"), import("../server/local-stack.ts"),
  import("./local-starter.ts"),
  import("./stages.ts"), import("../../../packages/pipeline/src/hosted/studio/starter.ts"), import("./field-alignment.ts"),
  import("./lanes/l-prov.ts"), import("./fixtures/shot-path.ts"),
]).catch((error: unknown) => { cleanupFixture(); throw error; });
const [{ openBrowserSession }, { measureStudioPage, STUDIO_VIEWPORTS }, { OPENAI_FAKE_API_KEY }, { GEMINI_FAKE_API_KEY },
  { legacyAccountBudgetPath }, { startStudioLocalStack }, { seedLocalStarterProduction },
  { acceptedRevision, readPlanProof, stageJson }, { STUDIO_STARTER }, { assertFieldAlignment }, { createProviderLaneFakes }, { positiveAtlasFakes, runShotPath }] = modules;

/**
 * `bun run studio:path` (PATH.md, "The studio path"). It builds the client bundle (studio:path runs build.ts first), starts
 * the local stack with that bundle, and drives a headless browser through acceptance and the starter's plan checks.
 * `--miss=enrollment` gives the enrollment no user verification; the studio refuses it and the path exits 1.
 */

/** The one person the path signs in as. The stack lists the address and captures the code mailed to it. */
const PERSON = "reader@example.com";
/** The starter (B1): the shot and the line that its pages and storyboard show, and the title it is seeded with. */
const STARTER_SHOT = STUDIO_STARTER.shotId;
const STARTER_LINE = STUDIO_STARTER.beatId;
const STARTER_TITLE = starterBrief.title;
/** What the person asks for in New production: an ordinary film on its own. */
const FORM_TITLE = "Harbor at dawn";
const FORM_ASK = "A short film about the harbor waking up.";
const ENROLLMENT_MISS = "enrollment";
/** The desktop viewport where the artifact starts on screen and the whole Change control fits. */
const DESKTOP = { width: 1440, height: 900 };

const SCREEN: MeasureOptions = { primary: true, keyboard: true };
const PAGES: MeasureOptions = { primary: true, artifact: true, keyboard: true };

/** The Change text the path asks for: one figure in the starter's line (M2). */
const CHANGE_TEXT = 'Replace "Morning reaches the harbor." with "Daylight reaches the harbor."';

type MissMode = typeof ENROLLMENT_MISS | null;

interface PathOptions {
  readonly miss: MissMode;
  readonly onlyShot: boolean;
}







function parseOptions(argv: readonly string[]): PathOptions {
  let miss: MissMode = null;
  let onlyShot = false;
  for (const arg of argv) {
    if (arg === `--miss=${ENROLLMENT_MISS}`) miss = ENROLLMENT_MISS;
    else if (arg === "--only-shot") onlyShot = true;
    else throw new Error(`unsupported option ${arg}`);
  }
  if (onlyShot && miss !== null) throw new Error("--only-shot cannot be combined with --miss");
  return { miss, onlyShot };
}

/** Every visited screen, measured at each of the five viewports (13 section 7). A miss fails the path. */
class ScreenMeasures {
  private readonly screens = new Set<string>();
  private readonly misses: string[] = [];

  async measure(page: Page, url: string, screen: string, options: MeasureOptions): Promise<void> {
    for (const viewport of STUDIO_VIEWPORTS) {
      // At desktop width the artifact starts on screen and the whole Change control fits. Narrower viewports reflow.
      const atDesktop = viewport.width === DESKTOP.width && viewport.height === DESKTOP.height;
      const viewportOptions: MeasureOptions = atDesktop ? options : { ...options, artifact: false };
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.goto(url, { waitUntil: "load" });
      await page.waitForSelector(`main[data-screen="${screen}"][data-ready="true"]`, { timeout: 15_000 });
      const result = await measureStudioPage(page, viewportOptions);
      for (const failure of result.failures) this.misses.push(`${screen} at ${viewport.width}x${viewport.height}: ${failure}`);
    }
    this.screens.add(screen);
  }

  report(): void {
    if (this.misses.length > 0) {
      for (const miss of this.misses) console.error(`STUDIO PATH screens: ${miss}`);
      throw new Error(`${this.misses.length} screen measure(s) missed section 7`);
    }
    console.log(`STUDIO PATH screens: 13 section 7 passed on ${this.screens.size} screens at ${STUDIO_VIEWPORTS.length} viewports`);
  }
}

/** A GET the page itself makes, so the answer is the one the screen was rendered from. */
async function screenJson<T>(page: Page, path: string): Promise<T> {
  const body = await page.evaluate(async (target: string) => {
    const response = await fetch(target, { headers: { accept: "application/json" }, credentials: "same-origin" });
    return (await response.json()) as unknown;
  }, path);
  return body as T;
}


/** The code the stack captured for the person: the only place a sign-in code appears (L72). */
function latestCode(stack: StudioLocalStack): string {
  const message = stack.resend.messages().filter((sent) => sent.to === PERSON).at(-1);
  const code = message === undefined ? undefined : /\b(\d{8})\b/.exec(message.text)?.[1];
  if (code === undefined) throw new Error(`no sign-in code was captured for ${PERSON}`);
  return code;
}

/** Signs the person in with the emailed code (SV1). Returns the account the session names. */
async function signIn(page: Page, stack: StudioLocalStack): Promise<string> {
  await page.goto(`${stack.origin}/signin`, { waitUntil: "load" });
  await page.waitForSelector('main[data-screen="signin"][data-ready="true"]');
  await page.fill("#email", PERSON);
  await page.click('form[data-action="send-code"] button[type="submit"]');
  await page.waitForSelector('form[data-action="sign-in"]:not([hidden])');
  await page.fill("#code", latestCode(stack));
  await page.click('form[data-action="sign-in"] button[type="submit"]');
  await page.waitForURL(/\/account\/passkey(\?next=[^#]*)?$/, { timeout: 20_000 });
  const session = await screenJson<{ accountId?: unknown }>(page, "/auth/session");
  if (typeof session.accountId !== "string") throw new Error("the session names no account");
  return session.accountId;
}

/** Adds a passkey through the virtual authenticator. The studio's answer decides the step (SV2). */
async function enrollPasskey(page: Page): Promise<string> {
  await page.waitForSelector('main[data-screen="passkey"][data-ready="true"]');
  const answered = page
    .waitForResponse((response) => new URL(response.url()).pathname === "/account/passkeys/verify", { timeout: 20_000 })
    .catch(() => undefined);
  await page.getByRole("button", { name: "Add a passkey" }).click();
  const response = await answered;
  if (response === undefined) {
    const status = (await page.textContent("#passkey-status")) ?? "";
    console.log(`STUDIO PATH passkey: refused by the browser before the studio received a registration: ${status}`);
    throw new Error("the browser ceremony did not reach the studio");
  }
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (response.status() !== 200) {
    const code = typeof body.error === "string" ? body.error : `http ${response.status()}`;
    console.log(`STUDIO PATH passkey: refused ${code}`);
    throw new Error(`the studio refused the passkey enrollment: ${code}`);
  }
  await page.waitForSelector('#passkey-status:has-text("Passkey added.")');
  if (typeof body.credentialId !== "string") throw new Error("the studio returned no credential id");
  return body.credentialId;
}

/**
 * The label gap and top alignment on New production and Spending limits, at 1440x900 and 390x844 (W1-FRONT). Each screen is
 * reloaded at each width, every check prints as its own line, and a miss throws. The viewport before is restored afterwards.
 */
async function measureFieldAlignment(page: Page, url: string, screen: FieldAlignmentScreen): Promise<void> {
  const previous = page.viewportSize();
  for (const viewport of [DESKTOP, { width: 390, height: 844 }]) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.goto(url, { waitUntil: "load" });
    await page.waitForSelector(`main[data-screen="${screen}"][data-ready="true"]`, { timeout: 15_000 });
    for (const line of await assertFieldAlignment(page, screen, viewport.width)) console.log(`STUDIO PATH fields: ${line}`);
  }
  if (previous !== null) await page.setViewportSize(previous);
}

/**
 * Ordinary creation through New production, as a person makes it: the empty form, a title, a film on its own and what is
 * asked for. Create opens the new production on its brief, which shows the title and the ask.
 */
async function createThroughForm(page: Page, stack: StudioLocalStack): Promise<string> {
  await page.goto(`${stack.origin}/studio/new`, { waitUntil: "load" });
  await page.waitForSelector('main[data-screen="new"][data-ready="true"]');
  if ((await page.inputValue("#new-title")) !== "") throw new Error("the new production screen fills in a title");
  await page.fill("#new-title", FORM_TITLE);
  await page.selectOption("#new-form", "film");
  await page.fill("#new-ask", FORM_ASK);
  await page.click('form[data-action="create"] button[type="submit"]');
  await page.waitForURL(/\/studio\/[^/]+\/brief$/, { timeout: 20_000 });
  await page.waitForSelector('main[data-screen="brief"][data-ready="true"]');
  const productionId = decodeURIComponent(new URL(page.url()).pathname.split("/")[2] ?? "");
  const brief = await page.locator("main").innerText();
  if (!brief.includes(FORM_TITLE) || !brief.includes(FORM_ASK)) throw new Error("the brief does not show the title and the ask New production sent");
  console.log(`STUDIO PATH create: ${productionId} through New production, a film on its own, opens on its brief`);
  return productionId;
}

/** The starter production the rest of the path reads, seeded into this stack's store for the account, opened on its brief. */
async function openStarter(page: Page, stack: StudioLocalStack, accountId: string): Promise<string> {
  const productionId = await seedLocalStarterProduction(stack, accountId, STARTER_TITLE);
  await page.goto(`${stack.origin}/studio/${encodeURIComponent(productionId)}/brief`, { waitUntil: "load" });
  await page.waitForSelector('main[data-screen="brief"][data-ready="true"]');
  const script = await stageJson<ProofStage>(page, `/api/studio/productions/${encodeURIComponent(productionId)}/stages/pages`);
  if (script.version === null) throw new Error("the starter did not create the script");
  const plan = await readPlanProof(page, productionId);
  console.log(`STUDIO PATH starter: ${productionId} seeded with ${STARTER_SHOT}, script revision ${script.version}, plan revision ${plan.revision}`);
  console.log(`STUDIO PATH frame: production ${productionId} opens on brief`);
  return productionId;
}

/** Reads the pages screen as the person sees it: the artifact's revision, and the starter line in it. */
async function pagesShown(page: Page): Promise<string> {
  await page.waitForSelector('main[data-screen="pages"][data-ready="true"]');
  const artifact = (await page.locator("article[data-artifact]").textContent()) ?? "";
  const revision = await page.locator(".stage-head").getAttribute("data-version");
  if (revision === null || revision === "" || !artifact.includes(STARTER_LINE)) {
    throw new Error(`the Script stage does not show a script revision and line ${STARTER_LINE}`);
  }
  return revision;
}

/**
 * One provider key saved through the form on the provider's page. The passkey step is the page's own ceremony; the
 * studio's 200 decides it. The save checks the key with the provider's wire fake, and the key must pass that check: its
 * stamp reads Working.
 */
async function saveKey(page: Page, origin: string, provider: "openai" | "gemini", key: string): Promise<void> {
  await page.goto(`${origin}/account/providers/${provider}`, { waitUntil: "load" });
  await page.waitForSelector('main[data-screen="provider"][data-ready="true"]', { timeout: 15_000 });
  const form = `form[data-action="save-key"][data-provider="${provider}"]`;
  const answered = page.waitForResponse((response) => new URL(response.url()).pathname === "/account/keys/save", { timeout: 20_000 });
  await page.fill(`${form} input[name="key"]`, key);
  await page.click(`${form} button[type="submit"]`);
  const response = await answered;
  if (response.status() !== 200) throw new Error(`the studio refused the ${provider} key: http ${response.status()}`);
  await page.waitForSelector(`[data-provider="${provider}"] .stamp[data-status="passed"]`, { timeout: 20_000 });
}

/**
 * The limits as one passkey-confirmed save: the production's budget, the pages stage's budget and the change cap per
 * request, in USD. Budgets belong to productions, so there is no account budget to set. The pages stage's budget sits in
 * its phase's fold, opened as a person opens it.
 */
async function setLimits(page: Page, origin: string, productionId: string): Promise<void> {
  await page.goto(`${origin}/account/limits?${new URLSearchParams({ productionId })}`, { waitUntil: "load" });
  await page.waitForSelector('main[data-screen="limits"][data-ready="true"]');
  await page.fill("#limits-production-budget", "2");
  if (!(await page.isVisible("#limits-stage-pages"))) await page.click("details.limits-phase:has(#limits-stage-pages) > summary");
  await page.fill("#limits-stage-pages", "1");
  await page.fill("#limits-cap-change-interpretation", "0.5");
  const answered = page.waitForResponse((response) => new URL(response.url()).pathname === "/account/limits" && response.request().method() === "POST", { timeout: 20_000 });
  await page.click('form[data-action="save-limits"] button[type="submit"]');
  const response = await answered;
  if (response.status() !== 200) throw new Error(`the studio refused the limits: http ${response.status()}`);
  await page.waitForFunction(() => document.querySelector("#limits-status")?.textContent === "Limits saved.", undefined, { timeout: 20_000 });
}

/** Reads both production spend surfaces before and after a limit is set. */
async function checkSpend(page: Page, origin: string, productionId: string, expected: string): Promise<void> {
  const pid = encodeURIComponent(productionId);
  await page.goto(`${origin}/studio`, { waitUntil: "load" });
  await page.waitForSelector('main[data-screen="studio"][data-ready="true"]');
  const home = await page.locator(`.project-row[href="/studio/${pid}/brief"] .spend-line`).textContent();
  await page.goto(`${origin}/studio/${pid}/brief`, { waitUntil: "load" });
  await page.waitForSelector('main[data-screen="brief"][data-ready="true"]');
  const header = await page.locator(".facts .spend-line").textContent();
  if (home !== expected || header !== expected) throw new Error(`spend differs: home=${home}, header=${header}, expected=${expected}`);
  console.log(`STUDIO PATH spend: ${expected} on home and production`);
}


/** Exercise a change through acceptance and the starter's plan checks. */
async function runChangeSteps(session: BrowserSession, stack: StudioLocalStack, productionId: string, account: string, measures: ScreenMeasures): Promise<string> {
  const { page } = session;
  // Providers has no primary control (its rows are links); a provider's page lights Save key until a key works.
  await measures.measure(page, `${stack.origin}/account/providers`, "providers", { primary: false, keyboard: true });
  await measures.measure(page, `${stack.origin}/account/providers/openai`, "provider", SCREEN);
  await measures.measure(page, `${stack.origin}/account/limits`, "limits", SCREEN);
  await saveKey(page, stack.origin, "openai", OPENAI_FAKE_API_KEY);
  await saveKey(page, stack.origin, "gemini", GEMINI_FAKE_API_KEY);
  console.log("STUDIO PATH keys: openai and gemini saved, each by a passkey step");

  await setLimits(page, stack.origin, productionId);
  console.log("STUDIO PATH limits: one passkey-confirmed act set the production, pages and change caps");
  await checkSpend(page, stack.origin, productionId, "$0.00 spent of $2.00");

  const pid = encodeURIComponent(productionId);
  await page.goto(`${stack.origin}/studio/${pid}/pages`, { waitUntil: "load" });
  await page.waitForSelector('main[data-screen="pages"][data-ready="true"]');
  const stagePath = `/api/studio/productions/${pid}/stages/pages`;
  const before = await stageJson<StudioStageView>(page, stagePath);
  if (before.version === null) throw new Error("the Script stage has no revision");
  if (before.spend.spentMicros !== 0 || before.spend.reservedMicros !== 0 || before.cost.length !== 0) throw new Error("the new Script stage has prior spending or reservations");
  let sendsBeforeSend = 0;
  const observeSend = (request: BrowserRequest): void => {
    if (request.method() === "POST" && /\/requests\/[^/]+\/send$/.test(new URL(request.url()).pathname)) sendsBeforeSend += 1;
  };
  page.on("request", observeSend);
  const asked = page.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname.endsWith("/changes"), { timeout: 30_000 });
  await page.fill("#change-text", CHANGE_TEXT);
  await page.click('[data-change-control] button[type="submit"]');
  const reply = await asked;
  const requested = (await reply.json()) as { readonly kind?: unknown; readonly requestId?: unknown };
  if (requested.kind !== "quoted" || typeof requested.requestId !== "string") throw new Error(`the change was not quoted: http ${reply.status()}`);
  const requestId = requested.requestId;
  console.log(`STUDIO PATH ask: ${CHANGE_TEXT} on script revision ${before.version}`);

  await page.waitForURL(/\/pages\/requests\//, { timeout: 20_000 });
  await page.waitForSelector('main[data-screen="quote"][data-ready="true"]', { timeout: 20_000 });
  await measures.measure(page, page.url(), "quote", SCREEN);
  const quote = await stageJson<StudioChangeRequestView>(page, `/api/studio/productions/${pid}/requests/${encodeURIComponent(requestId)}`);
  const reader = await page.locator(".memo .interp").textContent();
  const maximum = await page.locator(".price .most").textContent();
  const verdict = await page.locator(".memo-head .verdict").textContent();
  const terms = await page.locator(".price .terms li").allTextContents();
  if (quote.requestId !== requestId || quote.text !== CHANGE_TEXT || quote.target.baseRevision !== before.version || quote.expired
    || verdict !== "Not sent" || reader !== quote.interpreterLine || !reader.startsWith("Hosted · ") || !reader.includes(quote.quote.model)
    || maximum !== quote.maximumLine || !maximum.startsWith("At most $") || quote.quote.maximumMicros <= 0
    || (await page.locator(".memo .interp + .meta").textContent()) !== quote.selectionLine
    || JSON.stringify(terms) !== JSON.stringify([quote.providerLine, quote.capLine])) {
    throw new Error("the quote page does not show the request, reader and maximum returned by the studio");
  }
  const quotedStage = await stageJson<StudioStageView>(page, stagePath);
  if (quote.sent !== null || sendsBeforeSend !== 0 || quotedStage.spend.spentMicros !== before.spend.spentMicros
    || quotedStage.spend.reservedMicros !== before.spend.reservedMicros || quotedStage.cost.length !== before.cost.length) {
    throw new Error("the quote sent or reserved work before Send");
  }
  console.log(`STUDIO PATH quote: ${reader}; ${maximum}; ${verdict}`);
  console.log("STUDIO PATH quote: nothing spent, reserved or sent before Send");
  page.off("request", observeSend);

  const sent = page.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname.endsWith(`/requests/${encodeURIComponent(requestId)}/send`), { timeout: 30_000 });
  await page.click('form[data-action="send"] button[type="submit"]');
  const sentReply = await sent;
  const sentBody = (await sentReply.json()) as { readonly kind?: unknown; readonly proposalId?: unknown };
  if (sentBody.kind !== "proposal" || typeof sentBody.proposalId !== "string") throw new Error(`Send did not open a proposal: http ${sentReply.status()}`);
  const proposalId = sentBody.proposalId;
  await page.waitForURL(/\/pages\/proposals\//, { timeout: 20_000 });
  await page.waitForSelector('main[data-screen="proposal"][data-ready="true"]', { timeout: 20_000 });
  await page.waitForSelector("[data-proposal]");
  await measures.measure(page, page.url(), "proposal", SCREEN);
  const stale = (await page.locator(".stale-list li").allTextContents())[0] ?? null;
  if (stale !== "plan gate evidence on plan revision 1") throw new Error(`proposal's first out-of-date item is ${stale ?? "missing"}, not plan gate evidence on plan revision 1`);
  const preview = await stageJson<StudioProposalView>(page, `/api/studio/productions/${pid}/proposals/${encodeURIComponent(proposalId)}`);
  const interpretation = preview.interpreter;
  if (preview.status !== "proposed" || preview.refusal !== null) throw new Error(`the proposal is not ready to accept: ${preview.status}`);
  if (interpretation === null || interpretation === undefined || interpretation.operationId === null || interpretation.settledMicros === null
    || interpretation.provider === null || interpretation.model === null || interpretation.operationCount < 1
    || interpretation.reservedMaximumMicros > quote.quote.maximumMicros || interpretation.settledMicros > quote.quote.maximumMicros) {
    throw new Error("the proposal does not report a settled interpretation within the quote");
  }
  if (preview.interpreterLine === null || (await page.locator(".memo .interp").textContent()) !== preview.interpreterLine) {
    throw new Error("the proposal page does not show the interpreter line returned by the studio");
  }
  const operationsShown = preview.diff.map((change) => `${change.op} ${change.path}`).join(", ");
  console.log(`STUDIO PATH proposal: ${proposalId} with ${operationsShown} on script revision ${before.version}, hosted ${interpretation.provider} ${interpretation.model}`);
  console.log(`STUDIO PATH preview: status ${preview.status}, ${preview.diff.length} operation, no refusal, decision open`);
  // Spending is held in the production's budgets alone: after the change settles, no account budget record exists.
  if ((await stack.deps.db.get(legacyAccountBudgetPath(account))) !== null) throw new Error("an account budget record exists after the change settled; spending must be held in the production's budgets alone");
  console.log(`STUDIO PATH settle: ${interpretation.operationId}, ${interpretation.settledMicros} micro-USD ${interpretation.provisional ? "provisional, from the wire fake's usage" : "final, from the wire fake's billing data"}, no money moved`);

  const accepted = page.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname.endsWith("/accept"), { timeout: 30_000 });
  await page.click('form[data-action="accept"] button[type="submit"]');
  const acceptance = await accepted;
  const decided = (await acceptance.json()) as { readonly revision?: unknown };
  if (acceptance.status() !== 200 || decided.revision !== before.version + 1) throw new Error(`the accept did not write revision ${before.version + 1}`);
  await page.waitForURL(new RegExp(`/studio/${pid}/pages$`), { timeout: 20_000 });
  await page.waitForSelector('main[data-screen="pages"][data-ready="true"]');
  const after = acceptedRevision(await stageJson<ProofStage>(page, `/api/studio/productions/${pid}/stages/pages`), proposalId);
  if (after.revision !== decided.revision) throw new Error("the current Script revision differs from the accepted proposal");
  console.log(`STUDIO PATH accept: script revision ${after.revision}, origin ${after.origin}, proposal ${proposalId}, author account ${account}`);

  const plan = await readPlanProof(page, productionId);
  console.log(`STUDIO PATH plan instruments: plan revision ${plan.revision}: ${plan.instruments}`);

  if (stack.vendor.refused() !== 0) throw new Error(`${stack.vendor.refused()} vendor request(s) left the local stack`);
  console.log(`STUDIO PATH network: ${stack.vendor.text()} vendor request(s) served by the wire fakes, ${stack.vendor.refused()} refused`);
  return String(after.revision);
}

async function main(): Promise<void> {
  const options = parseOptions(process.argv.slice(2));
  const measures = new ScreenMeasures();
  const external: string[] = [];
  const baseProviders = await createProviderLaneFakes();
  const providers = options.onlyShot ? positiveAtlasFakes(baseProviders) : baseProviders;
  const first = await startStudioLocalStack({
    accounts: [PERSON], ...(options.onlyShot ? { testOnlyAtlasProof: true as const } : {}),
    wireFakes: providers.wireFakes.filter((mount) => mount.host !== "generativelanguage.googleapis.com"),
    providerIo: providers.io, pricing: providers.pricing, providerAffiliates: providers.affiliates,
  });
  let restarted: StudioLocalStack | undefined;
  let session: BrowserSession | undefined;
  let fresh: BrowserSession | undefined;
  let positive: StudioLocalStack | undefined;
  let positiveSession: BrowserSession | undefined;
  try {
    const enrollmentMiss = options.miss === ENROLLMENT_MISS;
    // The enrollment miss (L74): the authenticator reports no user verification, and the page asks for "discouraged" so the
    // browser completes the ceremony anyway. The studio's rule (SV2: user verification required) must refuse the registration.
    const opened = await openBrowserSession({ userVerification: !enrollmentMiss, userVerified: !enrollmentMiss });
    session = opened;
    if (enrollmentMiss) {
      await opened.context.addInitScript(() => {
        const credentials = navigator.credentials;
        const create = credentials.create.bind(credentials);
        credentials.create = (creation?: CredentialCreationOptions) => {
          const selection = creation?.publicKey?.authenticatorSelection;
          if (selection !== undefined) selection.userVerification = "discouraged";
          return create(creation);
        };
      });
    }
    const page = opened.page;
    if (options.onlyShot) {
      const account = await signIn(page, first);
      await enrollPasskey(page);
      const productionId = await openStarter(page, first, account);
      await runShotPath(opened, first, providers, account, productionId, true);
      if (opened.nonLoopbackRequests().length !== 0 || first.vendor.refused() !== 0) throw new Error("the shot proof attempted an unmounted network request");
      console.log("STUDIO SHOT PATH OK");
      return;
    }

    await measures.measure(page, `${first.origin}/signin`, "signin", SCREEN);
    const account = await signIn(page, first);
    console.log(`STUDIO PATH sign-in: ${PERSON} signed in with an emailed code as ${account}`);
    const message = first.resend.messages().filter((sent) => sent.to === PERSON).at(-1);
    const code = message === undefined ? undefined : /\b(\d{8})\b/.exec(message.text)?.[1];
    if (message === undefined || code === undefined || message.inline.length !== 2 || !message.html.includes(code) || !message.text.includes(code) || message.inline.some((image) => !message.html.includes(`cid:${image.contentId}`))) throw new Error("the sign-in mail is missing its code or inline images");
    console.log("STUDIO PATH mail: html with 2 inline images, code in text and html");

    await measures.measure(page, `${first.origin}/account/passkey`, "passkey", SCREEN);
    const credentialId = await enrollPasskey(page);
    console.log(`STUDIO PATH passkey: enrolled ${credentialId}`);

    await measures.measure(page, `${first.origin}/studio`, "studio", SCREEN);
    await measures.measure(page, `${first.origin}/studio/new`, "new", SCREEN);
    await measureFieldAlignment(page, `${first.origin}/studio/new`, "new");
    await measures.measure(page, `${first.origin}/account/limits`, "limits", { primary: false, keyboard: true });
    await createThroughForm(page, first);
    const productionId = await openStarter(page, first, account);
    await measureFieldAlignment(page, `${first.origin}/account/limits?${new URLSearchParams({ productionId })}`, "limits");
    await measures.measure(page, `${first.origin}/studio/${encodeURIComponent(productionId)}/brief`, "brief", SCREEN);
    await checkSpend(page, first.origin, productionId, "No spending limit set. Nothing can be spent until you set one.");

    const pagesUrl = `${first.origin}/studio/${encodeURIComponent(productionId)}/pages`;
    await measures.measure(page, pagesUrl, "pages", PAGES);
    await page.goto(pagesUrl, { waitUntil: "load" });
    console.log(`STUDIO PATH pages: script revision ${await pagesShown(page)}, line ${STARTER_LINE}`);

    const completed = await runChangeSteps(opened, first, productionId, account, measures);
    await runShotPath(opened, first, providers, account, productionId);
    const positiveProviders = positiveAtlasFakes(providers);
    positive = await startStudioLocalStack({
      accounts: [PERSON], testOnlyAtlasProof: true,
      wireFakes: positiveProviders.wireFakes.filter((mount) => mount.host !== "generativelanguage.googleapis.com"),
      providerIo: positiveProviders.io, pricing: positiveProviders.pricing, providerAffiliates: positiveProviders.affiliates,
    });
    positiveSession = await openBrowserSession();
    const positiveAccount = await signIn(positiveSession.page, positive);
    await enrollPasskey(positiveSession.page);
    const positiveProduction = await openStarter(positiveSession.page, positive, positiveAccount);
    await runShotPath(positiveSession, positive, positiveProviders, positiveAccount, positiveProduction, true);
    external.push(...positiveSession.nonLoopbackRequests());
    await positiveSession.close();
    positiveSession = undefined;
    await positive.close();
    positive = undefined;
    measures.report();

    // A restart: the first instance stops, and a second one serves the same store to a new browser context.
    external.push(...opened.nonLoopbackRequests());
    await opened.close();
    session = undefined;
    await first.close();

    restarted = await startStudioLocalStack({ db: first.deps.db, vaultMaster: first.deps.vaultMaster, accounts: [PERSON] });
    fresh = await openBrowserSession();
    const again = await signIn(fresh.page, restarted);
    if (again !== account) throw new Error(`the second instance signed in as ${again}, not ${account}`);
    const pid = encodeURIComponent(productionId);
    await fresh.page.goto(`${restarted.origin}/studio/${pid}/pages`, { waitUntil: "load" });
    if ((await pagesShown(fresh.page)) !== completed) throw new Error("the script revision changed across the restart");
    console.log("STUDIO PATH reload: durable after a new browser context and a second server instance");

    external.push(...fresh.nonLoopbackRequests());
    if (external.length !== 0) throw new Error(`${external.length} non-loopback request(s) left the local stack: ${external.join(", ")}`);
    console.log("STUDIO PATH network: 0 non-loopback requests");
    console.log("STUDIO PATH OK (fake Atlas shot path; screening prerequisite supplied by fixture)");
  } finally {
    await positiveSession?.close().catch(() => undefined);
    await positive?.close().catch(() => undefined);
    await fresh?.close().catch(() => undefined);
    await restarted?.close().catch(() => undefined);
    await session?.close().catch(() => undefined);
    await first.close().catch(() => undefined);
  }
}

try {
  await main();
} catch (error: unknown) {
  console.error(`STUDIO PATH FAILED: ${error instanceof Error ? error.message : "unknown error"}`);
  process.exitCode = 1;
} finally {
  cleanupFixture();
}
