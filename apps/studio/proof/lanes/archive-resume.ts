import type { Page, Request as BrowserRequest } from "playwright";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { isLoopbackHost } from "../../server/config.ts";
import { startStudioLocalStack, type StudioLocalStack } from "../../server/local-stack.ts";
import { studioRuntimeOf } from "../../server/app.ts";
import { studioWorkRuntime } from "../../server/runtime.ts";
import { runProductionWork } from "../../server/work-main.ts";
import { writeIdentity } from "../../server/identity.ts";
import { connectProofAgent, openProofMcp, PROOF_AGENT_REDIRECT_URI, type FetchLike } from "../agent.ts";
import { openBrowserSession, type BrowserSession } from "../browser.ts";
import { ArchiveResumeObserver } from "../archive-resume-observer.ts";
import { TEST_READINESS } from "../archive-readiness-fixture.ts";
import { installLegacyUnknownFixture } from "../archive-legacy-fixture.ts";
import { addVirtualPasskey, inviteAndSignIn, type InvitedReviewer } from "../review-helpers.ts";
import type { LaneStack } from "../lanes.ts";
import { seedF3, F3_ACCOUNT_ID, F3_PRODUCTION_ID } from "../../../../packages/pipeline/test/studio/fixtures/produce-production.ts";
import { claimAction, clock, lockIntent, runtimeOf } from "../../../../packages/pipeline/test/studio/fixtures/produce-flow.ts";
import { ensureStudioIndexEntry, ensureStudioTitle } from "../../../../packages/pipeline/src/hosted/studio/commission.ts";
import { studioChangeSendReadinessPath } from "../../../../packages/pipeline/src/hosted/studio/change-send-index.ts";
import { agentExecutorPath, agentWorkPath } from "../../../../packages/pipeline/src/hosted/studio/agent-records.ts";
import { requestAgentWorkDispatch } from "../../../../packages/pipeline/src/hosted/studio/agent-dispatch.ts";
import { claimAgentRunner } from "../../../../packages/pipeline/src/hosted/studio/agent-work.ts";
import { enqueueStudioGeneration, executeStudioGeneration, resumeStudioRendererWait } from "../../../../packages/pipeline/src/hosted/studio/generation.ts";
import { readStudioRendererWait } from "../../../../packages/pipeline/src/hosted/studio/renderer-wait.ts";
import { readStudioActJournal, studioActJournalPath } from "../../../../packages/pipeline/src/hosted/studio/act-journal.ts";
import { readStudioResumeHold, studioResumeHoldPath, type StudioResumeView } from "../../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import { studioMoney } from "../../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { hostedProductionPath } from "../../../../packages/pipeline/src/hosted/production-state.ts";
import { studioArchivedPath } from "../../../../packages/pipeline/src/hosted/studio/production-listing.ts";
import { nudgeStudioWork, sweepStudioWork } from "../../../../packages/pipeline/src/hosted/studio/work-index.ts";
import { syntheticPng } from "../../../../packages/providers/test/wire-fakes/png.ts";

export const name = "archive-resume";
const OWNER = "archive-owner@baklot.test";
const FOREIGN = "archive-foreign@baklot.test";
const TITLE = "F3 archive and resume";
const address = { accountId: F3_ACCOUNT_ID, productionId: F3_PRODUCTION_ID };

function requireThat(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

async function within<T>(work: Promise<T>, label: string): Promise<T> {
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(() => timeout.reject(new Error(`${label} did not reach its boundary`)), 20_000);
  try { return await Promise.race([work, timeout.promise]); }
  finally { clearTimeout(timer); }
}

async function signIn(session: BrowserSession, local: StudioLocalStack, email: string): Promise<string> {
  const page = session.page;
  const start = local.resend.messages().length;
  await page.goto(`${local.origin}/signin`, { waitUntil: "load" });
  await page.waitForSelector('main[data-screen="signin"][data-ready="true"]');
  await page.fill("#email", email);
  await page.click('form[data-action="send-code"] button[type="submit"]');
  await page.waitForSelector('form[data-action="sign-in"]:not([hidden])');
  const mail = local.resend.messages().slice(start).find((message) => message.to === email);
  const code = mail === undefined ? undefined : /\b(\d{8})\b/.exec(mail.text)?.[1];
  requireThat(code !== undefined, `no captured sign-in code for ${email}`);
  await page.fill("#code", code);
  await page.click('form[data-action="sign-in"] button[type="submit"]');
  await page.waitForURL(/\/account\/passkey(?:\?.*)?$/);
  const current = await browserRequest(page, "GET", "/auth/session");
  requireThat(current.status === 200 && typeof current.body.accountId === "string", "sign-in has no session account");
  return current.body.accountId;
}

type Answer = { readonly status: number; readonly body: Record<string, unknown>; readonly cache: string | null };
async function browserRequest(page: Page, method: "GET" | "POST", path: string, body?: unknown, csrf?: string): Promise<Answer> {
  return page.evaluate(async ({ method: verb, path: target, body: payload, csrf: token }) => {
    const session = verb === "POST" && token === undefined ? await (await fetch("/auth/session")).json() as { csrfToken: string } : null;
    const response = await fetch(target, {
      method: verb,
      headers: verb === "POST" ? { "content-type": "application/json", "x-csrf-token": token ?? session!.csrfToken } : { accept: "application/json" },
      ...(verb === "POST" ? { body: JSON.stringify(payload) } : {}),
      credentials: "same-origin",
    });
    return { status: response.status, body: await response.json() as Record<string, unknown>, cache: response.headers.get("cache-control") };
  }, { method, path, body, csrf });
}

async function preview(page: Page, root: string): Promise<StudioResumeView> {
  const reply = await browserRequest(page, "GET", `${root}/resume`);
  requireThat(reply.status === 200 && reply.cache?.includes("no-store"), `resume preview answered ${reply.status} without no-store`);
  const value = reply.body as unknown as StudioResumeView;
  requireThat(typeof value.holdId === "string" && typeof value.previewDigest === "string" && Array.isArray(value.items), "resume preview is incomplete");
  return value;
}

async function unchanged(db: ArchiveResumeObserver, action: () => Promise<void>, label: string): Promise<void> {
  const before = db.snapshot();
  const mark = db.mark();
  await action();
  requireThat(db.writesSince(mark).length === 0 && db.snapshot() === before, `${label} wrote or changed a document`);
}

function toolBody(result: unknown): Record<string, unknown> {
  const value: unknown = result !== null && typeof result === "object" ? Reflect.get(result, "content") : undefined;
  const content = Array.isArray(value) ? value : [];
  const first: unknown = content.find((item: unknown) => typeof item === "object" && item !== null && Reflect.get(item, "type") === "text");
  const text: unknown = first !== null && typeof first === "object" ? Reflect.get(first, "text") : undefined;
  requireThat(typeof text === "string", "MCP result has no JSON text");
  const body: unknown = JSON.parse(text);
  requireThat(body !== null && typeof body === "object" && !Array.isArray(body), "MCP result is not an object");
  return body as Record<string, unknown>;
}

async function archiveFromHome(page: Page, origin: string): Promise<Answer> {
  await page.goto(`${origin}/studio`, { waitUntil: "load" });
  await page.waitForSelector('main[data-screen="studio"][data-ready="true"]');
  await page.getByRole("button", { name: `Archive production ${TITLE}` }).click();
  const response = page.waitForResponse((item) => item.request().method() === "POST" && new URL(item.url()).pathname.endsWith(`/${F3_PRODUCTION_ID}/archive`));
  await page.click('dialog[open] button[data-action="archive-confirm"]');
  const reply = await response;
  return { status: reply.status(), body: await reply.json() as Record<string, unknown>, cache: reply.headers()["cache-control"] ?? null };
}

async function createControl(page: Page, origin: string, title: string, accept: boolean): Promise<string> {
  await page.goto(`${origin}/studio/new`, { waitUntil: "load" });
  await page.waitForSelector('main[data-screen="new"][data-ready="true"]');
  await page.fill("#new-title", title);
  await page.selectOption("#new-form", "film");
  await page.fill("#new-ask", "A short film about the harbor waking up.");
  await page.click('form[data-action="create"] button[type="submit"]');
  await page.waitForURL(/\/studio\/[^/]+\/brief$/);
  const productionId = decodeURIComponent(new URL(page.url()).pathname.split("/")[2] ?? "");
  requireThat(productionId !== "" && productionId !== F3_PRODUCTION_ID, "control did not create a separate production");
  await page.waitForSelector('main[data-screen="brief"][data-ready="true"]');
  if (accept) {
    await page.click('button[data-action="accept"]');
    await page.waitForFunction(() => document.querySelector(".stage-call")?.textContent?.includes("You accepted this on") === true);
  }
  return productionId;
}

async function setBudget(page: Page, origin: string, dollars: string): Promise<void> {
  await page.goto(`${origin}/account/limits?${new URLSearchParams({ productionId: F3_PRODUCTION_ID })}`, { waitUntil: "load" });
  await page.waitForSelector('main[data-screen="limits"][data-ready="true"]');
  await page.fill("#limits-production-budget", dollars);
  await page.fill("#limits-cap-agent-authoring", "1");
  const saved = page.waitForResponse((response) => new URL(response.url()).pathname === "/account/limits" && response.request().method() === "POST");
  await page.click('form[data-action="save-limits"] button[type="submit"]');
  requireThat((await saved).status() === 200, "the limits correction was refused");
  await page.waitForFunction(() => document.querySelector("#limits-status")?.textContent === "Limits saved.");
}

async function setExecutor(page: Page, origin: string, choice: "assistant" | "studio"): Promise<void> {
  await page.goto(`${origin}/account/agents`, { waitUntil: "load" });
  await page.waitForSelector('main[data-screen="agents"][data-ready="true"]');
  await page.check(`#executor-${choice}`);
  await page.click('[data-action="save-executor"]');
  await page.waitForFunction(() => document.querySelector("#executor-status")?.textContent === "Choice saved.");
}

/** Every network request made by the Node MCP client must target the local stack. */
function loopbackFetch(refused: string[]): FetchLike {
  return (input, init) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || !isLoopbackHost(url.hostname)) {
      refused.push(url.origin);
      throw new Error(`non-loopback proof request: ${url.origin}`);
    }
    return fetch(input, init);
  };
}

export async function run(stack: LaneStack): Promise<readonly string[]> {
  const db = new ArchiveResumeObserver();
  const nodeExternal: string[] = [];
  const localFetch = loopbackFetch(nodeExternal);
  let local: StudioLocalStack | undefined;
  let owner: BrowserSession | undefined;
  let foreign: BrowserSession | undefined;
  let member: InvitedReviewer | undefined;
  let client: Client | undefined;
  let jobs = 0;
  let renders = 0;
  let hostedExecutions = 0;
  try {
    // The existing F3 test fixture uses this account id. The real email-code sign-in opens its browser session.
    await db.transaction(async (tx) => { writeIdentity(tx, OWNER, F3_ACCOUNT_ID, Date.now()); });
    const seeded = await seedF3(db, { clock, generatedTakeFrames: 120, ownerAccountId: F3_ACCOUNT_ID });
    await ensureStudioTitle(db, address, TITLE);
    await ensureStudioIndexEntry(db, F3_ACCOUNT_ID, F3_PRODUCTION_ID, new Date(clock()).toISOString());
    await lockIntent(db, seeded.release, { kind: "person", accountId: F3_ACCOUNT_ID });
    const generated = await enqueueStudioGeneration(db, address, { shotId: "SH01", artifact: "shot-still" }, { release: seeded.release, clock });
    const claim = await claimAction(db, generated.actionId, generated.production.revision);
    const generation = runtimeOf(seeded.release, async <T>(fn: () => Promise<T>) => fn());
    const held = await executeStudioGeneration(db, address, { lease: claim, expectedRevision: generated.production.revision }, { ...generation, renderer: undefined });
    requireThat(held.outcome.outcome === "held" && held.outcome.reason === "renderer_unavailable", "the real transform did not create a renderer wait");
    const waits = await readStudioRendererWait(db, address);
    requireThat(waits.length === 1, "the local production has no single backed renderer wait");

    local = await startStudioLocalStack({ db, accounts: [OWNER, FOREIGN], wireFakes: stack.providers.wireFakes, providerIo: stack.providers.io, pricing: stack.providers.pricing, providerAffiliates: stack.providers.affiliates });
    stack.providers.setAddress(address);
    owner = await openBrowserSession();
    requireThat(await signIn(owner, local, OWNER) === F3_ACCOUNT_ID, "the captured-mail session did not name the F3 account");
    await addVirtualPasskey(owner.page);
    await setBudget(owner.page, local.origin, "20");
    foreign = await openBrowserSession();
    await signIn(foreign, local, FOREIGN);

    const page = owner.page;
    const root = `/api/studio/productions/${encodeURIComponent(F3_PRODUCTION_ID)}`;
    await unchanged(db, async () => {
      const result = await archiveFromHome(page, local!.origin);
      requireThat(result.status === 409 && result.body.error === "not_ready", `unready archive answered ${result.status} ${String(result.body.error)}`);
    }, "unready archive");
    await db.transaction(async (tx) => { tx.set(studioChangeSendReadinessPath(address), TEST_READINESS); });

    // Accepting Brief through the browser creates real connected work to race and later claim.
    await page.goto(`${local.origin}/studio/${F3_PRODUCTION_ID}/brief`, { waitUntil: "load" });
    await page.waitForSelector('main[data-screen="brief"][data-ready="true"]');
    await page.click('button[data-action="accept"]');
    await page.waitForFunction(() => document.querySelector(".stage-call")?.textContent?.includes("You accepted this on") === true);
    member = await inviteAndSignIn({ local, session: owner, accountId: F3_ACCOUNT_ID, productionId: F3_PRODUCTION_ID, providers: stack.providers }, "approver");
    const controlProductionId = await createControl(page, local.origin, "Active control", true);
    const legacyProductionId = await createControl(page, local.origin, "Legacy liability control", false);
    const legacyAddress = { accountId: F3_ACCOUNT_ID, productionId: legacyProductionId };
    const legacyRoot = `/api/studio/productions/${encodeURIComponent(legacyProductionId)}`;
    await db.transaction(async (tx) => { tx.set(studioChangeSendReadinessPath(legacyAddress), TEST_READINESS); });
    const legacyArchive = await browserRequest(page, "POST", `${legacyRoot}/archive`, {});
    requireThat(legacyArchive.status === 200, "the legacy control could not be archived");
    await installLegacyUnknownFixture(db, legacyAddress);
    const legacyRestore = await browserRequest(page, "POST", `${legacyRoot}/restore`, {});
    requireThat(legacyRestore.status === 200, "the legacy control could not be restored");
    const legacyHold = await readStudioResumeHold(db, legacyAddress);
    requireThat(legacyHold?.state === "held" && legacyHold.source.kind === "legacy_archive_entry", "legacy Restore did not install its compatibility hold");
    await unchanged(db, async () => {
      const legacy = await preview(page, legacyRoot);
      requireThat(legacy.refusal?.code === "unresolved_work", "the outstanding legacy provider liability was not disclosed");
      const denied = await browserRequest(page, "POST", `${legacyRoot}/resume`, { holdId: legacy.holdId, previewDigest: legacy.previewDigest });
      requireThat(denied.status === 409 && denied.body.error === "unresolved_work", "the legacy liability did not refuse Resume");
    }, "unresolved legacy work");
    await page.goto(`${local.origin}/studio/${legacyProductionId}/resume`, { waitUntil: "load" });
    await page.waitForSelector('main[data-screen="resume"][data-ready="true"]');
    requireThat((await page.locator("main").innerText()).includes("Some earlier work could not be verified"), "the browser did not show the legacy-work refusal");

    const connected = await connectProofAgent({ origin: local.origin, fetch: localFetch, consent: async (authorizeUrl) => {
      await page.route((url) => url.href.startsWith(PROOF_AGENT_REDIRECT_URI), (route) => route.fulfill({ status: 200, contentType: "text/plain", body: "callback received" }));
      await page.goto(authorizeUrl, { waitUntil: "load" });
      await page.waitForSelector('main[data-screen="consent"][data-ready="true"]');
      const callback = page.waitForRequest((request) => request.url().startsWith(PROOF_AGENT_REDIRECT_URI));
      await page.click('[data-consent] button[data-action="allow"]');
      return (await callback).url();
    } });
    client = await openProofMcp(connected);
    const initialList = toolBody(await client.callTool({ name: "studio_work_list", arguments: { productionId: F3_PRODUCTION_ID } }));
    const items = initialList.items;
    requireThat(Array.isArray(items) && items.length > 0, "Brief did not make connected work visible");
    const workId: unknown = Reflect.get(items[0] as object, "workId");
    requireThat(typeof workId === "string", "connected work has no identity");
    const controlList = toolBody(await client.callTool({ name: "studio_work_list", arguments: { productionId: controlProductionId } }));
    requireThat(Array.isArray(controlList.items) && controlList.items.length > 0, "the active control has no connected work");
    const controlWorkId: unknown = Reflect.get(controlList.items[0] as object, "workId");
    requireThat(typeof controlWorkId === "string" && controlWorkId !== workId, "the active control has no distinct work identity");

    // Keep a second accepted act in the journal while an earlier queued claim races the archive.
    await page.goto(`${local.origin}/studio/${F3_PRODUCTION_ID}/constraints`, { waitUntil: "load" });
    await page.waitForSelector('main[data-screen="constraints"][data-ready="true"]');
    await page.fill("[data-note-field]", "Clarify this constraint.");
    await page.click('button[data-action="note-pin"]');
    await page.waitForSelector('[data-note-state="open"]');
    const journalPath = studioActJournalPath(address);
    const accepted = db.pauseAfterCommit((writes) => writes.some((write) => write.path === journalPath && write.kind !== "delete"));
    const callResponse = page.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname.endsWith("/constraints/calls"));
    await page.click('button[data-action="send-back"]');
    await within(accepted.reached, "the stage-call commit");
    const journal = await readStudioActJournal(db, address);
    const backed = Object.values(journal?.entries ?? {}).find((entry) => entry.act.kind === "stage_call" && entry.act.stageId === "constraints");
    requireThat(backed !== undefined, "the accepted stage call has no durable journal identity");
    let reads = 0;
    const race = db.pauseAfterRead((path) => path === agentWorkPath(address, workId) && ++reads === 2);
    const racingRead = client.callTool({ name: "studio_work_read", arguments: { workId } });
    await within(race.reached, "the connected claim preflight");
    const archivePage = await owner.context.newPage();
    const markArchive = db.mark();
    const archived = await archiveFromHome(archivePage, local.origin);
    requireThat(archived.status === 200 && archived.body.archived === true, `archive answered ${archived.status}`);
    const archiveWrites = db.writesSince(markArchive);
    requireThat(archiveWrites.length === 3 && archiveWrites.some((write) => write.path === studioArchivedPath(F3_ACCOUNT_ID)) && archiveWrites.some((write) => write.path === studioResumeHoldPath(address)) && archiveWrites.some((write) => write.path.includes("/archiveActs/")), "archive did not commit exactly the archive membership, hold and act");
    const stoppedSnapshot = db.snapshot();
    race.release();
    accepted.release();
    const raced = await within(racingRead, "the raced connected claim");
    requireThat(raced.isError === true && toolBody(raced).error === "not_found", "the connected claim crossed the archive fence");
    requireThat((await within(callResponse, "the stopped continuation response")).status() === 200, "the committed stage call did not finish its response");
    requireThat(db.snapshot() === stoppedSnapshot, "the raced claim or accepted continuation changed the archived production");
    requireThat((await readStudioActJournal(db, address))?.entries[backed.key]?.tokenId === backed.tokenId, "archive lost or replaced the accepted continuation");

    await archivePage.goto(`${local.origin}/studio/${F3_PRODUCTION_ID}/brief`, { waitUntil: "load" });
    await archivePage.waitForSelector('main[data-screen="archived-production"][data-ready="true"]');
    await archivePage.goto(`${local.origin}/studio/archived`, { waitUntil: "load" });
    await archivePage.waitForSelector('main[data-screen="archived"][data-ready="true"]');
    const restoreMark = db.mark();
    const restoredResponse = archivePage.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname.endsWith("/restore"));
    await archivePage.getByRole("button", { name: `Restore ${TITLE}` }).click();
    requireThat((await restoredResponse).status() === 200, "Restore was refused");
    const restoreWrites = db.writesSince(restoreMark);
    requireThat(restoreWrites.length === 2 && restoreWrites.some((write) => write.path === studioArchivedPath(F3_ACCOUNT_ID)) && restoreWrites.some((write) => write.path.includes("/archiveActs/")), "Restore changed more than membership and its act");
    await archivePage.getByRole("link", { name: "Open it" }).click();
    await archivePage.waitForSelector('main[data-screen="brief"][data-ready="true"]');
    await unchanged(db, async () => {
      const replay = await browserRequest(archivePage, "POST", `${root}/restore`, {});
      requireThat(replay.status === 200, "Restore replay was refused");
    }, "Restore replay");
    requireThat((await archivePage.locator("main").innerText()).includes("Production paused"), "the reopened production has no paused status");
    await archivePage.getByRole("link", { name: "Review waiting work" }).click();
    await archivePage.waitForSelector('main[data-screen="resume"][data-ready="true"]');
    const firstPreview = await preview(archivePage, root);
    const pausedText = await archivePage.locator("main").innerText();
    requireThat(firstPreview.items.some((item) => item.kind === "renderer") && firstPreview.items.some((item) => item.kind === "agent") && pausedText.includes("Spent") && pausedText.includes("Reserved for work in progress") && pausedText.includes("Left to reserve at your limits"), "the preview did not name waiting work and the spending boundary");
    const displayed = await archivePage.locator(".held-table tbody tr").evaluateAll((rows) => rows.map((row) => ({
      id: row.getAttribute("data-item"),
      label: row.querySelector("th")?.textContent?.trim(),
      availability: row.querySelector('td[data-label="When you resume"] .stamp')?.textContent?.trim(),
      cost: row.querySelector('td[data-label="Cost"]')?.textContent?.trim(),
    })));
    const costs = { no_studio_charge: "No Studio spend ($0.00)", external: "Outside Studio: your connected agent's own costs", priced_at_start: "Priced when work starts" } as const;
    const status = { ready: "Ready", waiting: "Waiting", blocked: "Blocked" } as const;
    const expectedRows = firstPreview.items.map((item) => ({ id: item.id, label: item.label, availability: status[item.availability], cost: costs[item.cost] }));
    requireThat(JSON.stringify(displayed) === JSON.stringify(expectedRows), "the waiting rows do not match their server identities and costs");
    const amounts = await archivePage.locator(".rules > .rule .num").allTextContents();
    const expectedAmounts = [firstPreview.budget.spentMicros, firstPreview.budget.reservedMicros, firstPreview.budget.remainingMicros].map(studioMoney);
    requireThat(JSON.stringify(amounts.map((item) => item.trim())) === JSON.stringify(expectedAmounts), "the displayed spent, reserved or remaining amount differs from the server preview");

    const vaultMaster = local.deps.vaultMaster;
    const port = local.port;
    await client.close(); client = undefined;
    const firstVendorRefused = local.vendor.refused();
    await local.close();
    local = await startStudioLocalStack({ port, db, vaultMaster, accounts: [OWNER, FOREIGN], wireFakes: stack.providers.wireFakes, providerIo: stack.providers.io, pricing: stack.providers.pricing, providerAffiliates: stack.providers.affiliates });
    client = await openProofMcp(connected);
    const studio = { ...studioRuntimeOf(local.deps), release: seeded.release, workDispatcher: { async dispatch() { jobs++; } } };
    const jobRuntime = { ...studio, agentExecutor: { async run() { hostedExecutions++; } } };
    const jobOptions = { taskFor: () => null, complete: async () => { throw new Error("a stopped worker attempted completion"); }, budgetMs: 1_000 };
    const renderer = { maxOutputBytes: 1_000_000, async render(input: { readonly width: number; readonly height: number }) { renders++; return { bytes: syntheticPng(input.width, input.height), mediaType: "image/png" }; } };
    const worker = studioWorkRuntime(local.deps, studio, { renderer, log: () => undefined });
    const vendorStart = local.vendor.served();
    await unchanged(db, async () => {
      const retried = await resumeStudioRendererWait(db, address, waits[0]!, { release: seeded.release, clock });
      requireThat(retried === "stopped", `paused renderer retry answered ${retried}`);
      await nudgeStudioWork(worker, address, { budgetMs: 10_000 });
      await runProductionWork(jobRuntime, address, jobOptions);
      const dispatch = await requestAgentWorkDispatch(studio, address);
      requireThat(!dispatch.ok, "the paused work dispatcher was admitted");
      const listed = toolBody(await client!.callTool({ name: "studio_work_list", arguments: { productionId: F3_PRODUCTION_ID } }));
      requireThat(Array.isArray(listed.items) && listed.items.length === 0, "MCP listed paused work");
      const calls = [
        { name: "studio_work_read", arguments: { workId } },
        { name: "studio_work_submit", arguments: { workId, challengeId: "stale", documents: [], expectedEffects: [], answers: [] } },
        { name: "studio_read_submit", arguments: { workId, challengeId: "stale", outcome: "no_concerns", text: "No concerns.", evidence: [] } },
      ];
      for (const call of calls) {
        const response = await client!.callTool(call);
        requireThat(response.isError === true && toolBody(response).error === "not_found", `${call.name} exposed paused work`);
      }
      requireThat(jobs === 0 && hostedExecutions === 0 && renders === 0 && local!.vendor.served() === vendorStart, "paused work reached a job, executor, renderer or vendor");
    }, "paused worker and connected tools");

    const controlMark = db.mark();
    const controlClaim = await client.callTool({ name: "studio_work_read", arguments: { workId: controlWorkId } });
    requireThat(controlClaim.isError !== true && toolBody(controlClaim).workId === controlWorkId, "the active production could not claim its connected work");
    const controlWrites = db.writesSince(controlMark);
    requireThat(controlWrites.some((write) => write.path.startsWith(hostedProductionPath(F3_ACCOUNT_ID, controlProductionId)))
      && controlWrites.every((write) => !write.path.startsWith(hostedProductionPath(F3_ACCOUNT_ID, F3_PRODUCTION_ID))),
    "the active control did not advance independently of the paused production");

    await member.session.page.goto(`${local.origin}/studio/${F3_PRODUCTION_ID}/brief`, { waitUntil: "load" });
    await member.session.page.waitForSelector('main[data-screen="brief"][data-ready="true"]');
    requireThat((await member.session.page.locator("main").innerText()).includes("Production paused")
      && await member.session.page.getByRole("link", { name: "Review waiting work" }).count() === 0,
    "the member did not get status-only paused framing");

    const first = await preview(archivePage, root);
    await unchanged(db, async () => {
      const ownerRead = await preview(archivePage, root);
      requireThat(ownerRead.holdId === first.holdId && ownerRead.previewDigest === first.previewDigest, "owner GET changed the preview");
      const wrong = await browserRequest(foreign!.page, "GET", `${root}/resume`);
      const invited = await browserRequest(member!.session.page, "GET", `${root}/resume`);
      requireThat(wrong.status === 404 && invited.status === 404, "foreign owner or member read the preview");
      const payload = { holdId: first.holdId, previewDigest: first.previewDigest };
      const wrongPost = await browserRequest(foreign!.page, "POST", `${root}/resume`, payload);
      const memberPost = await browserRequest(member!.session.page, "POST", `${root}/resume`, payload);
      requireThat(wrongPost.status === 404 && memberPost.status === 404, "foreign owner or member could release the hold");
      const badCsrf = await browserRequest(archivePage, "POST", `${root}/resume`, { holdId: first.holdId, previewDigest: first.previewDigest }, "bad");
      requireThat(badCsrf.status === 403 && badCsrf.body.error === "csrf_refused", "bad CSRF was not refused");
      const cookie = (await owner!.context.cookies(local!.origin)).map((entry) => `${entry.name}=${entry.value}`).join("; ");
      const badOrigin = await localFetch(`${local!.origin}${root}/resume`, { method: "POST", headers: { cookie, origin: "https://foreign.invalid", "content-type": "application/json", "x-csrf-token": "bad" }, body: JSON.stringify({ holdId: first.holdId, previewDigest: first.previewDigest }) });
      requireThat(badOrigin.status === 403 && (await badOrigin.json() as { error?: string }).error === "origin_refused", "bad Origin was not refused");
      const bearer = await localFetch(`${local!.origin}${root}/resume`, { headers: { authorization: `Bearer ${connected.accessToken}` } });
      requireThat(bearer.status === 401, "the bearer could read the owner preview");
      const bearerPost = await localFetch(`${local!.origin}${root}/resume`, { method: "POST", headers: { authorization: `Bearer ${connected.accessToken}`, origin: local!.origin, "content-type": "application/json" }, body: JSON.stringify(payload) });
      requireThat(bearerPost.status === 401, "the bearer could release the hold");
    }, "owner, member, bearer, CSRF and Origin refusals");

    const stalePage = await owner.context.newPage();
    await stalePage.goto(`${local.origin}/studio/${F3_PRODUCTION_ID}/resume`, { waitUntil: "load" });
    await stalePage.waitForSelector('main[data-screen="resume"][data-ready="true"]');
    requireThat(await stalePage.locator('button[data-action="resume"]').count() === 1, "the initial preview has no Resume control");

    const settingMark = db.mark();
    await setExecutor(archivePage, local.origin, "studio");
    const settingsWrites = db.writesSince(settingMark);
    requireThat(settingsWrites.length === 1 && settingsWrites[0]?.path === agentExecutorPath(F3_ACCOUNT_ID) && jobs === 0, "the executor choice did more than its one account settings write");
    await unchanged(db, async () => {
      let posts = 0;
      const observe = (request: BrowserRequest): void => {
        if (request.method() === "POST" && new URL(request.url()).pathname === `${root}/resume`) posts++;
      };
      stalePage.on("request", observe);
      const denied = stalePage.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname === `${root}/resume`);
      await stalePage.click('button[data-action="resume"]');
      const response = await denied;
      const body = await response.json() as { readonly error?: unknown };
      requireThat(response.status() === 409 && body.error === "preview_changed", `changed preview answered ${response.status()} ${String(body.error)}`);
      await stalePage.waitForSelector('p.call-alert[role="alert"]');
      requireThat((await stalePage.locator('p.call-alert[role="alert"]').innerText()).includes("changed after this page was read"), "the browser hid the changed-preview refusal");
      const refreshed = stalePage.waitForResponse((item) => item.request().method() === "GET" && new URL(item.url()).pathname === `${root}/resume`);
      await stalePage.click('button[data-action="resume-refresh"]');
      requireThat((await refreshed).status() === 200, "the explicit preview refresh failed");
      requireThat(posts === 1, "refresh automatically sent another Resume request");
      stalePage.off("request", observe);
    }, "changed-preview refusal and refresh");
    await setBudget(archivePage, local.origin, "0");
    const noRoom = await preview(archivePage, root);
    requireThat(noRoom.refusal?.code === "budget_unavailable", "the paid preview did not refuse the exhausted budget");
    await unchanged(db, async () => {
      await stalePage.goto(`${local!.origin}/studio/${F3_PRODUCTION_ID}/resume`, { waitUntil: "load" });
      await stalePage.waitForSelector('main[data-screen="resume"][data-ready="true"]');
      requireThat((await stalePage.locator('p.call-alert[role="alert"]').innerText()).includes(noRoom.refusal!.message)
        && await stalePage.getByRole("link", { name: "Spending limits" }).count() === 1
        && await stalePage.locator('button[data-action="resume"]').count() === 0, "the browser did not show the budget refusal and correction path");
      const denied = await browserRequest(archivePage, "POST", `${root}/resume`, { holdId: noRoom.holdId, previewDigest: noRoom.previewDigest });
      requireThat(denied.status === 409 && denied.body.error === "budget_unavailable", "Resume did not refuse the exhausted budget");
    }, "budget refusal");
    await setBudget(archivePage, local.origin, "20");
    const priced = await preview(archivePage, root);
    requireThat(priced.items.some((item) => item.kind === "agent" && item.cost === "priced_at_start"), "hosted agent work was not priced at start");
    await archivePage.goto(`${local.origin}/studio/${F3_PRODUCTION_ID}/resume`, { waitUntil: "load" });
    await archivePage.waitForSelector('main[data-screen="resume"][data-ready="true"]');
    requireThat((await archivePage.locator("main").innerText()).includes("Priced when work starts"), "the browser did not show the unquoted cost boundary");
    await setExecutor(archivePage, local.origin, "assistant");
    const old = await preview(archivePage, root);
    requireThat(old.refusal === null, "the corrected connected preview is still refused");
    const archivedAgain = await archiveFromHome(archivePage, local.origin);
    requireThat(archivedAgain.status === 200, "re-archiving the paused production was refused");
    await archivePage.goto(`${local.origin}/studio/${F3_PRODUCTION_ID}/brief`, { waitUntil: "load" });
    await archivePage.waitForSelector('main[data-screen="archived-production"][data-ready="true"]');
    const restoredAgain = archivePage.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname.endsWith("/restore"));
    await archivePage.click('button[data-action="restore"]');
    requireThat((await restoredAgain).status() === 200, "Restore after rearchive was refused");
    await archivePage.waitForSelector('main[data-screen="brief"][data-ready="true"]');
    const current = await preview(archivePage, root);
    requireThat(current.holdId !== old.holdId && current.refusal === null, "rearchive did not create a fresh resumable hold");
    await unchanged(db, async () => {
      const stale = await browserRequest(archivePage, "POST", `${root}/resume`, { holdId: old.holdId, previewDigest: old.previewDigest });
      requireThat(stale.status === 409 && stale.body.error === "hold_changed", "the prior hold token could release the new hold");
    }, "old-hold refusal");
    await archivePage.goto(`${local.origin}/studio/${F3_PRODUCTION_ID}/resume`, { waitUntil: "load" });
    await archivePage.waitForSelector('main[data-screen="resume"][data-ready="true"]');
    let resumePosts = 0;
    const observeResume = (request: BrowserRequest): void => {
      if (request.method() === "POST" && new URL(request.url()).pathname === `${root}/resume`) resumePosts++;
    };
    archivePage.on("request", observeResume);
    const interrupted = archivePage.waitForEvent("requestfailed", {
      predicate: (request) => request.method() === "POST" && new URL(request.url()).pathname === `${root}/resume`,
      timeout: 20_000,
    });
    const releaseBarrier = db.pauseAfterCommit((writes) => writes.some((write) => write.path === studioResumeHoldPath(address) && typeof write.value === "object" && write.value !== null && Reflect.get(write.value, "state") === "released"));
    await archivePage.getByRole("button", { name: "Resume production", exact: true }).dblclick();
    await within(releaseBarrier.reached, "the owner Resume commit");
    const released = await readStudioResumeHold(db, address);
    requireThat(released?.state === "released" && released.wake === "pending", "Resume did not leave a durable pending wake");
    await archivePage.goto(`${local.origin}/studio/${F3_PRODUCTION_ID}/brief`, { waitUntil: "load" });
    await within(interrupted, "the interrupted Resume request");
    await archivePage.waitForSelector('main[data-screen="brief"][data-ready="true"]');
    requireThat(await archivePage.locator("[data-paused]").count() === 0, "the released production still shows a paused frame");
    requireThat(resumePosts === 1, `double-click sent ${resumePosts} Resume requests`);
    archivePage.off("request", observeResume);
    releaseBarrier.release();
    await unchanged(db, async () => {
      const replay = await browserRequest(archivePage, "POST", `${root}/resume`, { holdId: current.holdId, previewDigest: current.previewDigest });
      requireThat(replay.status === 200 && replay.body.changed === false, "the exact Resume replay did not return changed:false");
    }, "Resume replay");
    await unchanged(db, async () => {
      requireThat(await claimAgentRunner(studio, address) === null, "a legacy job without an epoch claimed the resumed production");
      await runProductionWork(jobRuntime, address, jobOptions);
      requireThat(hostedExecutions === 0 && jobs === 0, "the old identity-less job reached its executor or successor launch");
    }, "old identity-less runner");
    const noRendererWorker = studioWorkRuntime(local.deps, studio, { log: () => undefined });
    await sweepStudioWork(noRendererWorker, { budgetMs: 10_000 });
    requireThat((await readStudioActJournal(db, address))?.entries[backed.key] === undefined, "the durable wake did not deliver the original continuation");
    const handedOff = await readStudioResumeHold(db, address);
    requireThat(handedOff?.state === "released" && handedOff.wake === "done", "the sweep did not durably hand off the wake");
    const releaseActs = db.snapshot().match(new RegExp(`resume-${current.holdId}`, "g")) ?? [];
    requireThat(releaseActs.length === 1, "Resume wrote duplicate release acts");
    const available = toolBody(await client.callTool({ name: "studio_work_list", arguments: { productionId: F3_PRODUCTION_ID } }));
    requireThat(Array.isArray(available.items) && available.items.some((item: unknown) => typeof item === "object" && item !== null && Reflect.get(item, "workId") === workId), "the connected work did not return after Resume");
    const claimed = await client.callTool({ name: "studio_work_read", arguments: { workId } });
    requireThat(claimed.isError !== true && toolBody(claimed).workId === workId, "the connected work could not be claimed after Resume");
    const afterClaim = await readStudioActJournal(db, address);
    const repeatMark = db.mark();
    await sweepStudioWork(noRendererWorker, { budgetMs: 10_000 });
    requireThat((await readStudioActJournal(db, address))?.entries[backed.key] === undefined && afterClaim?.entries[backed.key] === undefined
      && db.writesSince(repeatMark).every((write) => write.path !== journalPath), "a repeated sweep replayed the accepted act");
    requireThat(jobs === 0 && renders === 0 && local.vendor.served() === vendorStart, "the connected release made a provider, renderer or job call");
    const browserExternal = [...owner.nonLoopbackRequests(), ...foreign.nonLoopbackRequests(), ...member.session.nonLoopbackRequests()];
    requireThat(browserExternal.length === 0 && nodeExternal.length === 0 && firstVendorRefused === 0 && local.vendor.refused() === 0, "a proof request reached outside loopback or was refused by the vendor guard");
    return [
      "archive: unready refused; browser archive wrote membership, hold and act; Restore wrote membership and act, replay wrote nothing",
      "pause: restarted server, renderer retry, work nudge, job dispatch and connected MCP left all documents and port counts unchanged",
      "active control: a different production's connected work was claimable without a paused-production write",
      "race: the accepted stage call kept its journal token; an MCP claim paused after preflight could not commit across Archive",
      "refusals: foreign owner, member, bearer, CSRF, Origin, changed preview, insufficient budget, unresolved legacy work and an old hold token left snapshots unchanged",
      "resume: browser showed waiting work and limits; a double-click sent one request, interrupted owner commit left a pending wake, and replay was write-free",
      "connected: the original continuation was delivered once and the same work became claimable; repeated sweep did not redeliver it",
      "network: 0 non-loopback requests, 0 refused vendor requests",
    ];
  } finally {
    await client?.close().catch(() => undefined);
    await member?.session.close().catch(() => undefined);
    await foreign?.close().catch(() => undefined);
    await owner?.close().catch(() => undefined);
    await local?.close().catch(() => undefined);
    stack.providers.setAddress({ accountId: stack.accountId, productionId: stack.productionId });
  }
}
