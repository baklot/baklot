import { randomBytes } from "node:crypto";
import type { Page, Request as BrowserRequest, Response as BrowserResponse } from "playwright";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { StudioPolicySnapshot } from "../../../../packages/core/src/studio/policy.ts";
import { isLoopbackHost, LOCAL_SOURCE_REVISION } from "../../server/config.ts";
import { startStudioLocalStack, STUDIO_LOCAL_DATABASE_IDENTITY, type StudioLocalStack } from "../../server/local-stack.ts";
import { studioRuntimeOf } from "../../server/app.ts";
import { studioWorkRuntime } from "../../server/runtime.ts";
import { runProductionWork } from "../../server/work-main.ts";
import { writeIdentity } from "../../server/identity.ts";
import { providerCredentialPath, studioVault } from "../../server/vault.ts";
import { connectProofAgent, openProofMcp, PROOF_AGENT_REDIRECT_URI, type FetchLike } from "../agent.ts";
import { openBrowserSession, type BrowserSession } from "../browser.ts";
import { ArchiveResumeObserver, type Barrier } from "../archive-resume-observer.ts";
import { PROOF_ATTESTATION_PUBLIC_KEY, PROOF_IMAGE_DIGEST, PROOF_OTHER_IMAGE_DIGEST, PROOF_ROLLOUT_ID, simulatedWriterAttestation, TEST_READINESS } from "../archive-readiness-fixture.ts";
import { installLegacyUnknownFixture } from "../archive-legacy-fixture.ts";
import { installSettledMeteredFixture } from "../archive-settled-fixture.ts";
import { seedLocalStarterProduction } from "../local-starter.ts";
import { addVirtualPasskey, inviteAndSignIn, type InvitedReviewer } from "../review-helpers.ts";
import type { LaneStack } from "../lanes.ts";
import type { StudioResumePage } from "../../web/api.ts";
import { seedF3, F3_ACCOUNT_ID, F3_PRODUCTION_ID, F3_SEED_CONSTANTS } from "../../../../packages/pipeline/test/studio/fixtures/produce-production.ts";
import { hostedCredentialDocumentId } from "../../../../packages/pipeline/src/hosted/credential-identity.ts";
import { claimAction, clock, lockIntent, runtimeOf } from "../../../../packages/pipeline/test/studio/fixtures/produce-flow.ts";
import { ensureStudioIndexEntry, ensureStudioTitle } from "../../../../packages/pipeline/src/hosted/studio/commission.ts";
import { studioChangeSendReadinessPath } from "../../../../packages/pipeline/src/hosted/studio/change-send-index.ts";
import { STUDIO_WRITER_ATTESTATION_PATH } from "../../../../packages/pipeline/src/hosted/studio/hold-writer-cutover.ts";
import { agentExecutorPath, agentWorkPath, readAgentWork, readAgentWorkIndex } from "../../../../packages/pipeline/src/hosted/studio/agent-records.ts";
import { capIn } from "../../../../packages/pipeline/src/hosted/studio/admission.ts";
import { requestAgentWorkDispatch } from "../../../../packages/pipeline/src/hosted/studio/agent-dispatch.ts";
import { advanceAgentGateWork, claimAgentRunner, claimAgentWork, holdAgentWork, prepareStudioAgentContinuation } from "../../../../packages/pipeline/src/hosted/studio/agent-work.ts";
import { STUDIO_AGENT_REVIEW_NOT_READY } from "../../../../packages/pipeline/src/hosted/studio/agent-context.ts";
import { loadStudioAgentTasks } from "../../../../packages/pipeline/src/hosted/studio/agent-instructions.ts";
import { loadStudioStageRegistry } from "../../../../packages/pipeline/src/hosted/studio/stage-registry.ts";
import { noteStates, readStageBinding, readStageCalls, readStageCallsHead, readStageNoteSends, readStageNotes, readStageNotesHead, recordStageCall, stageCallFence, stageCallState, stageViewDigest } from "../../../../packages/pipeline/src/hosted/studio/stage-calls.ts";
import type { StudioAgentLaunchPermit, StudioHostedExecutor } from "../../../../packages/pipeline/src/hosted/studio/agent-ports.ts";
import { INTENT_UNIT, studioPolicyPath } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import { enqueueStudioGateAction, recompileStudioPlan, startStudioIntent } from "../../../../packages/pipeline/src/hosted/studio/controller.ts";
import { readStudioHead } from "../../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { STUDIO_GATE_RELEASE } from "../../../../packages/pipeline/src/hosted/studio/release-data.ts";
import { seedStudioStarter } from "../../../../packages/pipeline/src/hosted/studio/starter.ts";
import { enqueueStudioGeneration, executeStudioGeneration, resumeStudioRendererWait } from "../../../../packages/pipeline/src/hosted/studio/generation.ts";
import { readStudioRendererWait } from "../../../../packages/pipeline/src/hosted/studio/renderer-wait.ts";
import { readStudioActJournal, studioActJournalPath } from "../../../../packages/pipeline/src/hosted/studio/act-journal-store.ts";
import { readStudioResumeAct, readStudioResumeHold, studioResumeHoldPath, type StudioResumeView } from "../../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import { studioMoney } from "../../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { hostedAccountKey, hostedActionPath, hostedProductionPath, type Action, type Json } from "../../../../packages/pipeline/src/hosted/production-state.ts";
import { studioArchivedPath } from "../../../../packages/pipeline/src/hosted/studio/production-listing.ts";
import { nudgeStudioWork, sweepStudioWork } from "../../../../packages/pipeline/src/hosted/studio/work-index.ts";
import { syntheticPng } from "../../../../packages/providers/test/wire-fakes/png.ts";

export const name = "archive-resume";
const OWNER = "archive-owner@baklot.test";
const FOREIGN = "archive-foreign@baklot.test";
const ACTIVE_OWNER = "archive-active@baklot.test";
const SETTLED_OWNER = "archive-settled@baklot.test";
const GATE_OWNER = "archive-gate@baklot.test";
const JOURNAL_OWNER = "archive-journal-gate@baklot.test";
const PROOF_ACCOUNTS = [OWNER, FOREIGN, ACTIVE_OWNER, SETTLED_OWNER, GATE_OWNER, JOURNAL_OWNER] as const;
const GATE_PRODUCTION_ID = "studio-resume-gate-proof";
const TITLE = "F3 archive and resume";
const address = { accountId: F3_ACCOUNT_ID, productionId: F3_PRODUCTION_ID };

function requireThat(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

/** The ready stage is already rendered. Capture its actual state if its decision is missing or disabled. */
async function clickAccept(page: Page, label: string): Promise<void> {
  try {
    const button = page.locator('main[data-ready="true"] button[data-action="accept"]');
    const count = await button.count();
    if (count !== 1) throw new Error(`expected one Accept control, found ${count}`);
    if (!await button.isVisible() || await button.isDisabled()) throw new Error("the Accept control is hidden or disabled");
    await button.click({ timeout: 10_000 });
  } catch (error) {
    const screen = await page.evaluate(() => {
      const main = document.querySelector("main");
      const call = main?.querySelector(".stage-call");
      return {
        url: location.href,
        screen: main?.getAttribute("data-screen") ?? null,
        ready: main?.getAttribute("data-ready") ?? null,
        text: main?.innerText.slice(0, 6_000) ?? null,
        call: call instanceof HTMLElement ? call.innerText : call?.textContent ?? null,
        controls: Array.from(main?.querySelectorAll("button") ?? []).map((button) => ({
          text: button.textContent?.trim() ?? "",
          action: button.getAttribute("data-action"),
          disabled: button.disabled,
        })),
      };
    }).catch(() => ({ url: page.url(), screen: null, ready: null, text: null, call: null, controls: [] }));
    throw new Error(`${label}: could not click Accept; ${JSON.stringify(screen)}`, { cause: error });
  }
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

async function createControl(page: Page, origin: string, title: string): Promise<string> {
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
  return productionId;
}

/** Each account gets its own existing in-memory starter, with its real Brief and ordinary browser routes. */
async function starterControl(page: Page, local: StudioLocalStack, accountId: string, title: string, accept: boolean): Promise<string> {
  const productionId = await seedLocalStarterProduction(local, accountId, title);
  requireThat(productionId !== F3_PRODUCTION_ID, `${title} did not create a separate production`);
  await page.goto(`${local.origin}/studio/${encodeURIComponent(productionId)}/brief`, { waitUntil: "load" });
  await page.waitForSelector('main[data-screen="brief"][data-ready="true"]');
  if (accept) {
    await clickAccept(page, `${title} starter Brief`);
    await page.waitForFunction(() => document.querySelector(".stage-call")?.textContent?.includes("You accepted this on") === true);
  }
  return productionId;
}

async function proveConnectedSettled(db: ArchiveResumeObserver, local: StudioLocalStack, page: Page, accountId: string): Promise<string> {
  const productionId = await starterControl(page, local, accountId, "Connected settled control", false);
  const target = { accountId, productionId };
  const root = `/api/studio/productions/${encodeURIComponent(productionId)}`;
  await installSettledMeteredFixture(db, target, local.deps.clock.now());
  await db.transaction(async (tx) => { tx.set(studioChangeSendReadinessPath(target), TEST_READINESS); });
  await page.goto(`${local.origin}/studio/${productionId}/brief`, { waitUntil: "load" });
  await page.waitForSelector('main[data-screen="brief"][data-ready="true"]');
  const second = await page.context().newPage();
  let barrier: Barrier | undefined;
  try {
    await second.goto(`${local.origin}/studio`, { waitUntil: "load" });
    const journalPath = studioActJournalPath(target);
    barrier = db.pauseAfterCommit((writes) => writes.some((write) => write.path === journalPath && write.kind !== "delete"));
    const response = page.waitForResponse((item) => item.request().method() === "POST" && new URL(item.url()).pathname === `${root}/stages/brief/calls`);
    void response.catch(() => undefined);
    await clickAccept(page, `Connected settled control ${productionId} Brief`);
    await within(barrier.reached, "connected Brief acceptance");
    const journal = await readStudioActJournal(db, target);
    const accepted = Object.values(journal?.entries ?? {}).find((entry) => entry.act.kind === "stage_call" && entry.act.stageId === "brief");
    requireThat(accepted !== undefined, "connected Brief acceptance has no committed continuation");
    const archived = await browserRequest(second, "POST", `${root}/archive`, {});
    requireThat(archived.status === 200, "the connected settled control could not be archived");
    barrier.release();
    barrier = undefined;
    requireThat((await within(response, "connected Brief response")).status() === 200, "the accepted Brief response failed");
    const restored = await browserRequest(second, "POST", `${root}/restore`, {});
    requireThat(restored.status === 200, "the connected settled control could not be restored");
    const vendorBefore = local.vendor.served();
    const view = await preview(second, root);
    requireThat(view.budget.spentMicros === 45_000 && view.budget.reservedMicros === 0 && view.budget.remainingMicros === 0
      && view.refusal === null && view.items.some((item) => item.id === `continuation:${accepted.key}` && item.cost === "external")
      && view.items.every((item) => item.cost !== "priced_at_start"), "the connected-only continuation or settled debit was misclassified");
    const released = await browserRequest(second, "POST", `${root}/resume`, { holdId: view.holdId, previewDigest: view.previewDigest });
    requireThat(released.status === 200 && released.body.changed === true && local.vendor.served() === vendorBefore,
      "the connected-only settled case did not release without a vendor quote");
    return productionId;
  } finally {
    barrier?.release();
    await second.close();
  }
}
/** The retained call is committed by the real stage-call transaction before Archive. */
async function proveReviewedJournalGate(db: ArchiveResumeObserver, local: StudioLocalStack, page: Page, accountId: string): Promise<void> {
  const target = { accountId, productionId: `${GATE_PRODUCTION_ID}-journal` };
  const person = { kind: "person" as const, accountId }, now = () => local.deps.clock.now();
  await seedStudioStarter(db, target, person, { clock: now });
  await ensureStudioTitle(db, target, "Retained continuation gate control");
  await ensureStudioIndexEntry(db, accountId, target.productionId, new Date(now()).toISOString());
  // This local fixture has one eligible intent gate, so its entire effect is reviewed.
  await db.transaction(async (tx) => {
    const path = studioPolicyPath(accountId, target.productionId, 1);
    const policy = await tx.get<StudioPolicySnapshot>(path);
    if (policy === null) throw new Error("journal gate policy missing");
    tx.set(path, { ...policy, gates: policy.gates.filter((gate) => gate.gate === "plan").map((gate) => ({ ...gate, authorities: ["instrument"] })) });
  });
  await recompileStudioPlan(db, target, { clock: now });
  await startStudioIntent(db, target, { clock: now });
  const gate = await enqueueStudioGateAction(db, target, { unit: INTENT_UNIT, gate: "plan", authority: "instrument", cost: "free" }, { clock: now, maxClockSkewMs: 1_000, release: STUDIO_GATE_RELEASE });
  const runtime = { ...studioRuntimeOf(local.deps), release: STUDIO_GATE_RELEASE };
  const stage = loadStudioStageRegistry().byId.brief;
  const { binding, source } = await readStageBinding(db, target, stage);
  const callsHead = await readStageCallsHead(db, target, stage.id), notesHead = await readStageNotesHead(db, target, stage.id);
  const calls = await readStageCalls(db, target, stage.id, callsHead);
  const notes = noteStates(await readStageNotes(db, target, stage.id, notesHead), await readStageNoteSends(db, target, stage.id, calls));
  const current = stageCallState(calls, binding.digest);
  const status = { stamp: "waiting_human" as const, word: "Waiting for you" };
  const callView = {
    stageId: stage.id, decisionStage: false, waiting: current === null, version: binding.artifacts.find((item) => item.artifactId === "brief")?.revision ?? null,
    binding, viewDigest: stageViewDigest({ binding, status, notes, current, decisionViewDigest: null }), fence: stageCallFence(binding, callsHead, notesHead, source)
  };
  const { continuation } = await recordStageCall(runtime, target, { person, call: "accept", clientViewDigest: callView.viewDigest, view: callView });
  await db.transaction(async (tx) => tx.set(studioChangeSendReadinessPath(target), TEST_READINESS));
  const root = `/api/studio/productions/${encodeURIComponent(target.productionId)}`;
  requireThat((await browserRequest(page, "POST", `${root}/archive`, {})).status === 200, "the journal gate control could not be archived");
  requireThat((await browserRequest(page, "POST", `${root}/restore`, {})).status === 200, "the journal gate control could not be restored");
  const view = await preview(page, root);
  requireThat(view.refusal === null && view.items.some((item) => item.id === `continuation:${continuation.key}`)
    && view.items.some((item) => item.id === `gate:${gate.action.id}`), "the owner preview did not bind the retained call and free gate");
  requireThat((await browserRequest(page, "POST", `${root}/resume`, { holdId: view.holdId, previewDigest: view.previewDigest })).status === 200, "the journal gate control did not Resume");
  const manifest = await readStudioResumeAct(db, target, view.holdId);
  requireThat(manifest?.format === "studio-resume-act-v2" && manifest.journal.some((item) => item.key === continuation.key && item.tokenId === continuation.tokenId)
    && manifest.instrumentGates.some((item) => item.actionId === gate.action.id && item.fingerprint === gate.action.fingerprint), "the release did not preserve the exact journal and gate identities");
  const otherId = `${gate.action.id}-unreviewed`;
  const other: Action = {
    ...gate.action, id: otherId, fingerprint: "unreviewed-judged-fingerprint",
    payload: { ...(gate.action.payload as Record<string, Json>), cost: "judged" }
  };
  await db.transaction(async (tx) => tx.create(hostedActionPath(accountId, otherId), other));
  const vendorBefore = local.vendor.served();
  await nudgeStudioWork(studioWorkRuntime(local.deps, runtime, { log: () => undefined }), target, { budgetMs: 10_000 });
  const completed = await db.get<Action>(hostedActionPath(accountId, gate.action.id));
  requireThat(completed?.status === "succeeded", "the reviewed free gate did not finish through the real sweep");
  await nudgeStudioWork(studioWorkRuntime(local.deps, runtime, { log: () => undefined }), target, { budgetMs: 10_000 });
  requireThat(JSON.stringify(await db.get<Action>(hostedActionPath(accountId, gate.action.id))) === JSON.stringify(completed)
    && JSON.stringify(await db.get<Action>(hostedActionPath(accountId, otherId))) === JSON.stringify(other)
    && local.vendor.served() === vendorBefore, "journal replay ran an unreviewed gate or repeated the reviewed effect");
}


async function proveReviewedGate(db: ArchiveResumeObserver, local: StudioLocalStack, page: Page, accountId: string): Promise<void> {
  const target = { accountId, productionId: GATE_PRODUCTION_ID };
  const person = { kind: "person" as const, accountId: target.accountId };
  const now = () => local.deps.clock.now();
  const options = { clock: now, maxClockSkewMs: 1_000 };
  await seedStudioStarter(db, target, person, { clock: now });
  await ensureStudioTitle(db, target, "Reviewed gate control");
  await ensureStudioIndexEntry(db, target.accountId, target.productionId, new Date(now()).toISOString());
  const compiled = await recompileStudioPlan(db, target, { clock: now });
  requireThat(compiled.failures.length === 0, "the gate control starter did not compile");
  await startStudioIntent(db, target, { clock: now });
  const gate = await enqueueStudioGateAction(db, target, { unit: INTENT_UNIT, gate: "plan", authority: "instrument" }, { ...options, release: STUDIO_GATE_RELEASE });
  await db.transaction(async (tx) => { tx.set(studioChangeSendReadinessPath(target), TEST_READINESS); });
  const root = `/api/studio/productions/${encodeURIComponent(target.productionId)}`;
  requireThat((await browserRequest(page, "POST", `${root}/archive`, {})).status === 200, "the reviewed gate control could not be archived");
  requireThat((await browserRequest(page, "POST", `${root}/restore`, {})).status === 200, "the reviewed gate control could not be restored");
  const vendorBefore = local.vendor.served();
  const view = await preview(page, root);
  requireThat(view.refusal === null && view.items.some((item) => item.id === `gate:${gate.action.id}` && item.cost === "no_studio_charge"),
    "the actual pending instrument was not offered in the reviewed preview");
  const response = await browserRequest(page, "POST", `${root}/resume`, { holdId: view.holdId, previewDigest: view.previewDigest });
  requireThat(response.status === 200 && response.body.changed === true, "the reviewed gate control did not Resume");
  const manifest = await readStudioResumeAct(db, target, view.holdId);
  requireThat(manifest?.format === "studio-resume-act-v2" && manifest.instrumentGates.length === 1 && manifest.instrumentGates[0]?.actionId === gate.action.id
    && manifest.instrumentGates[0]?.fingerprint === gate.action.fingerprint, "Resume did not persist the exact reviewed gate");
  // Reuse loop.test.ts's additional judged-action input after the owner's preview.
  const otherId = `${gate.action.id}-unreviewed`;
  const other: Action = {
    ...gate.action, id: otherId, fingerprint: "unreviewed-judged-fingerprint",
    payload: { ...(gate.action.payload as Record<string, Json>), cost: "judged" },
  };
  await db.transaction(async (tx) => { tx.create(hostedActionPath(target.accountId, otherId), other); });
  const headBefore = await readStudioHead(db, target);
  const runtime = { ...studioRuntimeOf(local.deps), release: STUDIO_GATE_RELEASE };
  const worker = studioWorkRuntime(local.deps, runtime, { log: () => undefined });
  await nudgeStudioWork(worker, target, { budgetMs: 10_000 });
  const completed = await db.get<Action>(hostedActionPath(target.accountId, gate.action.id));
  const result = completed?.result as { readonly evidenceId?: unknown; readonly result?: unknown } | null | undefined;
  requireThat(completed?.status === "succeeded" && result?.result === "pass" && typeof result.evidenceId === "string",
    "the real runtime did not execute and record the reviewed instrument");
  const repeatedMark = db.mark();
  await nudgeStudioWork(worker, target, { budgetMs: 10_000 });
  requireThat(db.writesSince(repeatedMark).every((write) => write.path !== hostedActionPath(target.accountId, gate.action.id)),
    "a second wake executed the reviewed gate again");
  const remaining = await db.listActions(hostedAccountKey(target.accountId), target.productionId);
  const headAfter = await readStudioHead(db, target);
  requireThat(remaining.length === 1 && remaining[0]?.id === otherId
    && JSON.stringify(await db.get<Action>(hostedActionPath(target.accountId, otherId))) === JSON.stringify(other)
    && headBefore?.planRevision === headAfter?.planRevision && headBefore?.planDigest === headAfter?.planDigest
    && local.vendor.served() === vendorBefore, "wake executed an unreviewed gate, changed the plan, or reached a vendor");

  // Remove only the proof's unreviewed input before exercising a real agent gate.
  await db.transaction(async (tx) => { tx.delete(hostedActionPath(target.accountId, otherId)); });
  await setExecutor(page, local.origin, "assistant");
  const agentGate = await enqueueStudioGateAction(db, target, { unit: INTENT_UNIT, gate: "plan", authority: "agent" }, { ...options, release: STUDIO_GATE_RELEASE });
  await page.goto(`${local.origin}/studio/${target.productionId}/brief`, { waitUntil: "load" });
  await page.waitForSelector('main[data-screen="brief"][data-ready="true"]');
  await clickAccept(page, `Reviewed gate control ${target.productionId} Brief`);
  await page.waitForFunction(() => document.querySelector(".stage-call")?.textContent?.includes("You accepted this on") === true);
  const index = await readAgentWorkIndex(db, target);
  const works = await Promise.all(index.open.map((entry) => readAgentWork(db, target, entry.workId)));
  const linked = works.find((work) => work?.subject?.kind === "gate" && work.subject.actionId === agentGate.action.id);
  requireThat(linked !== undefined && linked !== null && linked.stageId === "script-review", "the actual agent gate did not produce its enabled Script review");
  const tasks = loadStudioAgentTasks();
  const taskFor = (stage: keyof typeof tasks) => tasks[stage];
  const beforeApproval = await claimAgentWork(runtime, target, { workId: linked.workId, owner: "assistant:hold-proof", taskFor });
  requireThat(linked.startedBy.kind === "stage_call" && linked.authorizedEpoch === view.holdId && linked.releaseHoldId === view.holdId
    && !manifest.agentWork.some((item) => item.workId === linked.workId) && beforeApproval === null && linked.operationIds.length === 0,
    `the post-Resume gate read was not held as an unreviewed follow-on: ${JSON.stringify({ linked, beforeApproval, release: view.holdId })}`);
  await page.goto(`${local.origin}/studio/${target.productionId}/brief`, { waitUntil: "load" });
  await page.waitForSelector('main[data-screen="brief"][data-ready="true"] [data-follow-on]');
  const followOn = page.locator('[data-follow-on]');
  requireThat((await followOn.innerText()).includes("Needs your approval"), "the owner was not shown the held follow-on");
  await followOn.locator('button[data-action="pause"]').click();
  const displayedRead = page.waitForResponse((item) => item.request().method() === "GET" && new URL(item.url()).pathname === `${root}/resume`);
  const paused = page.waitForResponse((item) => item.request().method() === "POST" && new URL(item.url()).pathname === `${root}/pause`);
  await page.locator('dialog button[data-action="pause-confirm"]').click();
  requireThat((await paused).status() === 200, "the owner could not Pause the follow-on");
  const displayedResponse = await displayedRead;
  requireThat(displayedResponse.status() === 200 && displayedResponse.headers()["cache-control"]?.includes("no-store"),
    "the displayed Resume preview was not a private, successful read");
  const reviewed = await displayedResponse.json() as StudioResumePage;
  await page.waitForSelector('main[data-screen="resume"][data-ready="true"]');
  requireThat((await page.locator(".held-count").innerText()).includes("follow-on"), "Review waiting work omitted the held follow-on count");
  const reviewedItem = reviewed.items.find((item) => item.id === `agent:${linked.workId}`);
  requireThat(reviewed.refusal === null && reviewedItem?.availability === "ready" && reviewedItem.cost === "external",
    `the displayed Resume preview did not name the connected gate read: ${JSON.stringify(reviewed.refusal)}`);
  const row = page.locator(`tr[data-item=${JSON.stringify(reviewedItem.id)}]`);
  requireThat(await row.count() === 1 && await row.locator("th").innerText() === reviewedItem.label
    && await row.locator(".held-when .stamp").innerText() === "Ready"
    && await row.locator('td[data-label="Cost"]').innerText() === "Outside Studio: your connected agent's own costs",
    "the connected gate read and its cost were not shown on the Resume page");
  const displayedAmounts = await page.locator('section[aria-labelledby="resume-spend-title"] .num').allInnerTexts();
  requireThat(JSON.stringify(displayedAmounts) === JSON.stringify([reviewed.amounts.spent, reviewed.amounts.reserved, reviewed.amounts.remaining]),
    "the Resume page did not show the amounts in the displayed preview");
  const resume = page.waitForResponse((item) => item.request().method() === "POST" && new URL(item.url()).pathname === `${root}/resume`);
  await page.locator('button[data-action="resume"]').click();
  const resumeResponse = await resume;
  const submitted = resumeResponse.request().postDataJSON() as { readonly holdId?: unknown; readonly previewDigest?: unknown };
  requireThat(resumeResponse.status() === 200 && submitted.holdId === reviewed.holdId && submitted.previewDigest === reviewed.previewDigest,
    "Resume did not submit the hold and digest shown in the owner's preview");
  const approved = await readStudioResumeAct(db, target, reviewed.holdId);
  requireThat(approved?.format === "studio-resume-act-v2" && approved.previewDigest === reviewed.previewDigest && approved.agentWork.some((item) =>
    item.workId === linked.workId && item.inputBindingDigest === linked.inputBindingDigest && item.executor === "assistant"),
    "Resume did not bind the displayed preview and exact connected gate read");
  const claim = await claimAgentWork(runtime, target, { workId: linked.workId, owner: "assistant:hold-proof", taskFor });
  requireThat(claim?.lease !== null && claim?.lease !== undefined, "the reviewed gate read was not claimable");
  const duplicate = await claimAgentWork(runtime, target, { workId: linked.workId, owner: "assistant:duplicate", taskFor });
  requireThat(duplicate === null, "a second assistant claimed the same reviewed gate read");
  await holdAgentWork(runtime, target, { workId: linked.workId, lease: claim.lease, reason: "binding_unavailable", detail: STUDIO_AGENT_REVIEW_NOT_READY });
  const heldBefore = await readAgentWork(db, target, linked.workId);
  const plain = await prepareStudioAgentContinuation(runtime, target, null, taskFor);
  requireThat(plain.effects.some((effect) => effect.actionId === agentGate.action.id && effect.workId === linked.workId && effect.state === "blocked"),
    "the held gate read was projected as releasable without its media event");
  await unchanged(db, async () => {
    for (const event of [{ kind: "media_ready", stageId: "storyboard", version: 1 }, { kind: "media_ready", stageId: "script-review", version: 1 }] as const) {
      const projected = await prepareStudioAgentContinuation(runtime, target, event, taskFor);
      requireThat(projected.effects.some((effect) => effect.actionId === agentGate.action.id && effect.workId === linked.workId && effect.state === "blocked"),
        "a mismatched or non-media event made the held gate eligible");
      const advanced = await advanceAgentGateWork(runtime, target, event, taskFor);
      requireThat(!advanced.workIds.includes(linked.workId), "a mismatched event requeued the held gate");
    }
    requireThat(JSON.stringify(await readAgentWork(db, target, linked.workId)) === JSON.stringify(heldBefore),
      "the mismatched media events changed the held gate");
  }, "held gate media-event negatives");
}

async function setBudget(page: Page, origin: string, dollars: string, agentCap?: string): Promise<void> {
  await page.goto(`${origin}/account/limits?${new URLSearchParams({ productionId: F3_PRODUCTION_ID })}`, { waitUntil: "load" });
  await page.waitForSelector('main[data-screen="limits"][data-ready="true"]');
  await page.fill("#limits-production-budget", dollars);
  await page.fill("#limits-cap-model-review", "1");
  if (agentCap !== undefined) await page.fill("#limits-cap-agent-authoring", agentCap);
  const answers: string[] = [];
  const observe = (response: BrowserResponse): void => {
    const path = new URL(response.url()).pathname;
    if (path.startsWith("/account/limits")) answers.push(`${response.request().method()} ${path} ${response.status()}`);
  };
  page.on("response", observe);
  try {
    const saved = page.waitForResponse((response) => new URL(response.url()).pathname === "/account/limits" && response.request().method() === "POST", { timeout: 10_000 });
    await page.click('form[data-action="save-limits"] button[type="submit"]');
    requireThat((await saved).status() === 200, "the limits correction was refused");
    await page.waitForFunction(() => document.querySelector("#limits-status")?.textContent === "Limits saved.");
  } catch (error) {
    throw new Error(`limits save unavailable: ${await page.locator("#limits-status").innerText().catch(() => "no status")}; responses ${answers.join(", ")}`, { cause: error });
  } finally {
    page.off("response", observe);
  }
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
  let clockOffsetMs = 0;
  const localClock = () => Date.now() + clockOffsetMs;
  let local: StudioLocalStack | undefined;
  let owner: BrowserSession | undefined;
  let foreign: BrowserSession | undefined;
  let activeOwner: BrowserSession | undefined;
  let settledOwner: BrowserSession | undefined;
  let gateOwner: BrowserSession | undefined;
  let journalOwner: BrowserSession | undefined;
  let member: InvitedReviewer | undefined;
  let client: Client | undefined;
  let activeClient: Client | undefined;
  let jobs = 0;
  let renders = 0;
  let hostedExecutions = 0;
  try {
    // The existing F3 test fixture uses this account id. The real email-code sign-in opens its browser session.
    await db.transaction(async (tx) => { writeIdentity(tx, OWNER, F3_ACCOUNT_ID, Date.now()); });
    const seeded = await seedF3(db, { clock, generatedTakeFrames: 120, ownerAccountId: F3_ACCOUNT_ID });
    // Replace F3's pipeline-only stubs with sealed records in this in-memory proof store.
    const fixtureMaster = randomBytes(32);
    await db.transaction(async (tx) => {
      for (const provider of F3_SEED_CONSTANTS.CREDENTIAL_PROVIDERS) tx.delete(providerCredentialPath(hostedCredentialDocumentId(F3_ACCOUNT_ID, provider)));
    });
    const fixtureVault = studioVault({ db, vaultMaster: fixtureMaster });
    for (const provider of F3_SEED_CONSTANTS.CREDENTIAL_PROVIDERS) {
      await fixtureVault.save({ accountId: F3_ACCOUNT_ID }, provider, `local-proof-${provider}`);
    }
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

    local = await startStudioLocalStack({ db, vaultMaster: fixtureMaster, accounts: PROOF_ACCOUNTS, wireFakes: stack.providers.wireFakes, providerIo: stack.providers.io, pricing: stack.providers.pricing, providerAffiliates: stack.providers.affiliates, holdAttestationPublicKey: PROOF_ATTESTATION_PUBLIC_KEY, imageDigest: PROOF_IMAGE_DIGEST, rolloutId: PROOF_ROLLOUT_ID });
    Object.assign(local.deps.clock, { now: localClock });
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
    // The production's own receipt is not the store's attestation. With none written, with one written for another store, and
    // with one another deployment drained, Archive and Pause are refused and write nothing; the attestation for this store and
    // this revision opens them.
    const refusedHold = (label: string) => unchanged(db, async () => {
      const archive = await archiveFromHome(page, local!.origin);
      requireThat(archive.status === 409 && archive.body.error === "not_ready", `${label}: archive answered ${archive.status} ${String(archive.body.error)}`);
      const pause = await browserRequest(page, "POST", `${root}/pause`, {});
      requireThat(pause.status === 409 && pause.body.error === "not_ready", `${label}: pause answered ${pause.status} ${String(pause.body.error)}`);
    }, label);
    await refusedHold("no writer attestation");
    await db.transaction(async (tx) => { tx.set(STUDIO_WRITER_ATTESTATION_PATH, simulatedWriterAttestation("projects/another-project/databases/another", LOCAL_SOURCE_REVISION)); });
    await refusedHold("an attestation for another store");
    await db.transaction(async (tx) => { tx.set(STUDIO_WRITER_ATTESTATION_PATH, simulatedWriterAttestation(STUDIO_LOCAL_DATABASE_IDENTITY, "a".repeat(40))); });
    await refusedHold("an attestation another deployment drained");
    await db.transaction(async (tx) => { tx.set(STUDIO_WRITER_ATTESTATION_PATH, simulatedWriterAttestation(STUDIO_LOCAL_DATABASE_IDENTITY, LOCAL_SOURCE_REVISION, "another key")); });
    await refusedHold("an attestation another key signed");
    await db.transaction(async (tx) => { tx.set(STUDIO_WRITER_ATTESTATION_PATH, simulatedWriterAttestation(STUDIO_LOCAL_DATABASE_IDENTITY, LOCAL_SOURCE_REVISION, "the proof's operator key", PROOF_OTHER_IMAGE_DIGEST)); });
    await refusedHold("an attestation another rollout of this commit drained");
    await db.transaction(async (tx) => { tx.set(STUDIO_WRITER_ATTESTATION_PATH, simulatedWriterAttestation(STUDIO_LOCAL_DATABASE_IDENTITY, LOCAL_SOURCE_REVISION, "the proof's operator key", PROOF_IMAGE_DIGEST, 2)); });
    await refusedHold("an attestation another build of this commit drained, running the same image");
    await db.transaction(async (tx) => { tx.set(STUDIO_WRITER_ATTESTATION_PATH, simulatedWriterAttestation(STUDIO_LOCAL_DATABASE_IDENTITY, LOCAL_SOURCE_REVISION)); });

    // Accepting Brief through the browser creates real connected work to race and later claim.
    await page.goto(`${local.origin}/studio/${F3_PRODUCTION_ID}/brief`, { waitUntil: "load" });
    await page.waitForSelector('main[data-screen="brief"][data-ready="true"]');
    await clickAccept(page, `F3 seeded production ${F3_PRODUCTION_ID} Brief`);
    await page.waitForFunction(() => document.querySelector(".stage-call")?.textContent?.includes("You accepted this on") === true);
    member = await inviteAndSignIn({ local, session: owner, accountId: F3_ACCOUNT_ID, productionId: F3_PRODUCTION_ID, providers: stack.providers }, "approver");
    activeOwner = await openBrowserSession();
    const activeAccountId = await signIn(activeOwner, local, ACTIVE_OWNER);
    requireThat(activeAccountId !== F3_ACCOUNT_ID, "the active control did not get its own account");
    const controlProductionId = await starterControl(activeOwner.page, local, activeAccountId, "Active control", true);
    const legacyProductionId = await createControl(page, local.origin, "Legacy liability control");
    const legacyAddress = { accountId: F3_ACCOUNT_ID, productionId: legacyProductionId };
    const legacyRoot = `/api/studio/productions/${encodeURIComponent(legacyProductionId)}`;
    // This production came from the browser form, so its readiness receipt is the one the create path wrote with it.
    const created = await db.get<{ readonly evidence?: { readonly kind?: string } }>(studioChangeSendReadinessPath(legacyAddress));
    requireThat(created?.evidence?.kind === "post_cutover_create", "the production the browser created has no creation receipt");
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
    settledOwner = await openBrowserSession();
    const settledAccountId = await signIn(settledOwner, local, SETTLED_OWNER);
    requireThat(settledAccountId !== F3_ACCOUNT_ID && settledAccountId !== activeAccountId, "the settled control did not get a separate account");
    const settledProductionId = await proveConnectedSettled(db, local, settledOwner.page, settledAccountId);
    requireThat(settledProductionId !== controlProductionId && settledProductionId !== legacyProductionId, "the settled control reused another production");

    const connected = await connectProofAgent({
      origin: local.origin, fetch: localFetch, consent: async (authorizeUrl) => {
        await page.route((url) => url.href.startsWith(PROOF_AGENT_REDIRECT_URI), (route) => route.fulfill({ status: 200, contentType: "text/plain", body: "callback received" }));
        await page.goto(authorizeUrl, { waitUntil: "load" });
        await page.waitForSelector('main[data-screen="consent"][data-ready="true"]');
        const callback = page.waitForRequest((request) => request.url().startsWith(PROOF_AGENT_REDIRECT_URI));
        await page.click('[data-consent] button[data-action="allow"]');
        return (await callback).url();
      }
    });
    client = await openProofMcp(connected);
    const activePage = activeOwner.page;
    const activeConnected = await connectProofAgent({
      origin: local.origin, fetch: localFetch, consent: async (authorizeUrl) => {
        await activePage.route((url) => url.href.startsWith(PROOF_AGENT_REDIRECT_URI), (route) => route.fulfill({ status: 200, contentType: "text/plain", body: "callback received" }));
        await activePage.goto(authorizeUrl, { waitUntil: "load" });
        await activePage.waitForSelector('main[data-screen="consent"][data-ready="true"]');
        const callback = activePage.waitForRequest((request) => request.url().startsWith(PROOF_AGENT_REDIRECT_URI));
        await activePage.click('[data-consent] button[data-action="allow"]');
        return (await callback).url();
      },
    });
    activeClient = await openProofMcp(activeConnected);
    const initialList = toolBody(await client.callTool({ name: "studio_work_list", arguments: { productionId: F3_PRODUCTION_ID } }));
    const items = initialList.items;
    requireThat(Array.isArray(items), "Brief did not make connected work visible");
    const made = items.find((item: unknown) => typeof item === "object" && item !== null
      && Reflect.get(item, "kind") === "make" && Reflect.get(item, "stageId") === "audience");
    requireThat(made !== undefined && made !== null && typeof made === "object", "Brief did not queue the Audience make");
    const workId: unknown = Reflect.get(made, "workId");
    requireThat(typeof workId === "string", "connected work has no identity");
    const assistantRead = await client.callTool({ name: "studio_work_read", arguments: { workId } });
    requireThat(assistantRead.isError !== true && toolBody(assistantRead).workId === workId, "the assistant did not actually claim the work");
    const claimedBeforePause = await readAgentWork(db, address, workId);
    requireThat(claimedBeforePause?.state === "running" && claimedBeforePause.executor === "assistant" && claimedBeforePause.lease !== null,
      "the connected claim was not recorded");
    clockOffsetMs = Math.max(0, claimedBeforePause.lease.expiresAtMs + 1_001 - Date.now());
    requireThat(local.deps.clock.now() >= claimedBeforePause.lease.expiresAtMs + 1_000, "the connected claim did not pass the skew boundary");
    const controlList = toolBody(await activeClient.callTool({ name: "studio_work_list", arguments: { productionId: controlProductionId } }));
    requireThat(Array.isArray(controlList.items), "the active control has no connected work list");
    const controlWork = controlList.items.find((item: unknown) => typeof item === "object" && item !== null
      && Reflect.get(item, "stageId") === "audience" && Reflect.get(item, "kind") === "make");
    requireThat(controlWork !== undefined && controlWork !== null && typeof controlWork === "object", "the active control has no Audience make");
    const controlWorkId: unknown = Reflect.get(controlWork, "workId");
    requireThat(typeof controlWorkId === "string" && controlWorkId !== workId, "the active control has no distinct work identity");

    // Keep a second accepted act in the journal while an earlier queued claim races the archive.
    await page.goto(`${local.origin}/studio/${F3_PRODUCTION_ID}/constraints`, { waitUntil: "load" });
    await page.waitForSelector('main[data-screen="constraints"][data-ready="true"]');
    await page.click('button[data-action="send-back"]');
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
    // Restore reads the attestation in its own committing transaction: with it removed Restore is refused and writes nothing.
    await db.transaction(async (tx) => { tx.delete(STUDIO_WRITER_ATTESTATION_PATH); });
    await unchanged(db, async () => {
      const refused = await browserRequest(archivePage, "POST", `${root}/restore`, {});
      requireThat(refused.status === 409 && refused.body.error === "not_ready", `restore without a writer attestation answered ${refused.status} ${String(refused.body.error)}`);
    }, "restore without a writer attestation");
    await db.transaction(async (tx) => { tx.set(STUDIO_WRITER_ATTESTATION_PATH, simulatedWriterAttestation(STUDIO_LOCAL_DATABASE_IDENTITY, LOCAL_SOURCE_REVISION)); });
    const restoreMark = db.mark();
    const restoredResponse = archivePage.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname.endsWith("/restore"));
    await archivePage.getByRole("button", { name: `Restore ${TITLE}` }).click();
    requireThat((await restoredResponse).status() === 200, "Restore was refused");
    const restoreWrites = db.writesSince(restoreMark);
    requireThat(restoreWrites.length === 2 && restoreWrites.some((write) => write.path === studioArchivedPath(F3_ACCOUNT_ID)) && restoreWrites.some((write) => write.path.includes("/archiveActs/")), "Restore changed more than membership and its act");
    await archivePage.getByRole("link", { name: "Open it" }).click();
    await archivePage.waitForURL(new RegExp(`/studio/${F3_PRODUCTION_ID}/[^/]+$`));
    await archivePage.waitForSelector('main[data-ready="true"] [data-paused]');
    await unchanged(db, async () => {
      const replay = await browserRequest(archivePage, "POST", `${root}/restore`, {});
      requireThat(replay.status === 200, "Restore replay was refused");
    }, "Restore replay");
    requireThat((await archivePage.locator("main").innerText()).includes("Production paused"), "the reopened production has no paused status");
    await archivePage.getByRole("link", { name: "Review waiting work" }).click();
    await archivePage.waitForSelector('main[data-screen="resume"][data-ready="true"]');
    const firstPreview = await preview(archivePage, root);
    const pausedText = await archivePage.locator("main").innerText();
    requireThat(firstPreview.items.some((item) => item.kind === "renderer") && firstPreview.items.some((item) => item.kind === "agent") && pausedText.includes("Spent") && pausedText.includes("Reserved for work in progress") && pausedText.includes("Production budget left to reserve"), "the preview did not name waiting work and the spending boundary");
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
    await activeClient.close(); activeClient = undefined;
    const firstVendorRefused = local.vendor.refused();
    await local.close();
    local = await startStudioLocalStack({ port, db, vaultMaster, accounts: PROOF_ACCOUNTS, wireFakes: stack.providers.wireFakes, providerIo: stack.providers.io, pricing: stack.providers.pricing, providerAffiliates: stack.providers.affiliates, holdAttestationPublicKey: PROOF_ATTESTATION_PUBLIC_KEY, imageDigest: PROOF_IMAGE_DIGEST, rolloutId: PROOF_ROLLOUT_ID });
    Object.assign(local.deps.clock, { now: localClock });
    client = await openProofMcp(connected);
    activeClient = await openProofMcp(activeConnected);
    const studio = { ...studioRuntimeOf(local.deps), release: seeded.release, workDispatcher: { async dispatch() { jobs++; } } };
    const jobRuntime = { ...studio, agentExecutor: { async run() { hostedExecutions++; } } };
    const jobOptions = { taskFor: () => null, complete: async () => { throw new Error("a stopped worker attempted completion"); }, budgetMs: 1_000 };
    const renderer = { maxOutputBytes: 1_000_000, async render(input: { readonly width: number; readonly height: number; readonly startFrame: { readonly artifactId: string; readonly revision: number; readonly digest: string } | null }) { renders++; return { bytes: syntheticPng(input.width, input.height), mediaType: "image/png", ...(input.startFrame === null ? {} : { usedStartFrame: input.startFrame }) }; } };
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
    const controlClaim = await activeClient.callTool({ name: "studio_work_read", arguments: { workId: controlWorkId } });
    requireThat(controlClaim.isError !== true && toolBody(controlClaim).workId === controlWorkId, "the active production could not claim its connected work");
    const controlWrites = db.writesSince(controlMark);
    requireThat(controlWrites.some((write) => write.path.startsWith(hostedProductionPath(activeAccountId, controlProductionId)))
      && controlWrites.every((write) => !write.path.startsWith(`hostedAccounts/${hostedAccountKey(F3_ACCOUNT_ID)}/`)),
      "the active control did not advance independently of the paused production");
    await activeClient.close(); activeClient = undefined;

    await member.session.page.goto(`${local.origin}/studio/${F3_PRODUCTION_ID}/storyboard`, { waitUntil: "load" });
    try {
      await member.session.page.waitForSelector('main[data-screen="storyboard"][data-ready="true"]', { timeout: 10_000 });
    } catch (error) {
      const main = member.session.page.locator("main");
      throw new Error(`member paused Storyboard unavailable at ${member.session.page.url()}: ${await main.innerText().catch(() => "no main")}`, { cause: error });
    }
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
    requireThat(await stalePage.locator('button[data-action="resume"]').count() === 1,
      `the initial preview has no Resume control: ${JSON.stringify({ holdId: first.holdId, refusal: first.refusal, items: first.items })}`);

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
    const [authoringCap, reviewCap] = await Promise.all([
      capIn(db, F3_ACCOUNT_ID, "agent-authoring"), capIn(db, F3_ACCOUNT_ID, "model-review"),
    ]);
    const needsAuthoring = await preview(archivePage, root);
    requireThat(authoringCap.kind !== "set" && reviewCap.kind === "set" && needsAuthoring.budget.remainingMicros > 0
      && needsAuthoring.items.some((item) => item.id === `agent:${workId}` && item.availability === "ready" && item.cost === "priced_at_start")
      && needsAuthoring.refusal?.code === "budget_unavailable", "expired assistant work did not use the Studio authoring cap");
    await unchanged(db, async () => {
      const denied = await browserRequest(archivePage, "POST", `${root}/resume`, { holdId: needsAuthoring.holdId, previewDigest: needsAuthoring.previewDigest });
      requireThat(denied.status === 409 && denied.body.error === "budget_unavailable", "the missing authoring cap did not refuse Resume");
    }, "missing authoring cap");
    await setBudget(page, local.origin, "20", "1");
    const hasAuthoring = await preview(archivePage, root);
    requireThat((await capIn(db, F3_ACCOUNT_ID, "agent-authoring")).kind === "set" && hasAuthoring.refusal === null,
      "adding the authoring cap did not make the expired work releasable");
    await setBudget(page, local.origin, "0");
    const noRoom = await preview(archivePage, root);
    requireThat(noRoom.refusal?.code === "budget_unavailable", "the paid preview did not refuse the exhausted budget");
    await unchanged(db, async () => {
      await stalePage.goto(`${local!.origin}/studio/${F3_PRODUCTION_ID}/resume`, { waitUntil: "load" });
      await stalePage.waitForSelector('main[data-screen="resume"][data-ready="true"]');
      const alert = stalePage.locator('p.call-alert[role="alert"]');
      const correction = alert.getByRole("link", { name: "Spending limits", exact: true });
      const resumeButtons = await stalePage.locator('button[data-action="resume"]').count();
      requireThat((await alert.innerText()).includes(noRoom.refusal!.message) && await correction.count() === 1
        && await correction.getAttribute("href") === `/account/limits?${new URLSearchParams({ productionId: F3_PRODUCTION_ID })}`
        && resumeButtons === 0, "the browser did not show the budget refusal and correction path");
      const denied = await browserRequest(archivePage, "POST", `${root}/resume`, { holdId: noRoom.holdId, previewDigest: noRoom.previewDigest });
      requireThat(denied.status === 409 && denied.body.error === "budget_unavailable", "Resume did not refuse the exhausted budget");
    }, "budget refusal");
    await setBudget(page, local.origin, "20");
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
    const resumeUrl = `${local.origin}${root}/resume`;
    await archivePage.route(resumeUrl, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      // Let the real server commit, then drop its reply before the browser can receive it.
      await route.fetch();
      await route.abort("failed");
    });
    const interrupted = archivePage.waitForEvent("requestfailed", {
      predicate: (request) => request.method() === "POST" && new URL(request.url()).pathname === `${root}/resume`,
      timeout: 20_000,
    });
    const releaseBarrier = db.pauseAfterCommit((writes) => writes.some((write) => write.path === studioResumeHoldPath(address) && typeof write.value === "object" && write.value !== null && Reflect.get(write.value, "state") === "released"));
    await archivePage.getByRole("button", { name: "Resume production", exact: true }).dblclick();
    await within(releaseBarrier.reached, "the owner Resume commit");
    const released = await readStudioResumeHold(db, address);
    requireThat(released?.state === "released" && released.wake === "pending", "Resume did not leave a durable pending wake");
    releaseBarrier.release();
    await within(interrupted, "the interrupted Resume request");
    await archivePage.unroute(resumeUrl);
    await archivePage.goto(`${local.origin}/studio/${F3_PRODUCTION_ID}/brief`, { waitUntil: "load" });
    await archivePage.waitForSelector('main[data-screen="brief"][data-ready="true"]');
    requireThat(await archivePage.locator("[data-paused]").count() === 0, "the released production still shows a paused frame");
    requireThat(resumePosts === 1, `double-click sent ${resumePosts} Resume requests`);
    archivePage.off("request", observeResume);
    await unchanged(db, async () => {
      const replay = await browserRequest(archivePage, "POST", `${root}/resume`, { holdId: current.holdId, previewDigest: current.previewDigest });
      requireThat(replay.status === 200 && replay.body.changed === false, "the exact Resume replay did not return changed:false");
    }, "Resume replay");
    await unchanged(db, async () => {
      requireThat(await claimAgentRunner(studio, address) === null, "a legacy job without an epoch claimed the resumed production");
      await runProductionWork(jobRuntime, address, jobOptions);
      requireThat(hostedExecutions === 0 && jobs === 0, "the old identity-less job reached its executor or successor launch");
    }, "old identity-less runner");
    const wakeLog: string[] = [];
    const noRendererWorker = studioWorkRuntime(local.deps, studio, { log: (line) => wakeLog.push(line) });
    const sweep = await sweepStudioWork(noRendererWorker, { budgetMs: 30_000 });
    requireThat(sweep.productions > 0, "the worker sweep did not inspect any indexed production");
    const pending = (await readStudioActJournal(db, address))?.entries[backed.key];
    requireThat(pending === undefined, `the durable wake did not deliver the original continuation: ${JSON.stringify({ pending, sweep, wakeLog })}`);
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
    await sweepStudioWork(noRendererWorker, { budgetMs: 30_000 });
    requireThat((await readStudioActJournal(db, address))?.entries[backed.key] === undefined && afterClaim?.entries[backed.key] === undefined
      && db.writesSince(repeatMark).every((write) => write.path !== journalPath), "a repeated sweep replayed the accepted act");
    requireThat(jobs === 0 && renders === 0 && local.vendor.served() === vendorStart, "the connected release made a provider, renderer or job call");

    // An already accepted send loses its response. A fresh server and worker recover the same ticket.
    const connectedClaim = await readAgentWork(db, address, workId);
    requireThat(connectedClaim?.state === "running" && connectedClaim.lease !== null, "the connected claim disappeared before launch recovery");
    await client.close(); client = undefined;
    clockOffsetMs = Math.max(clockOffsetMs, connectedClaim.lease.expiresAtMs + 1_001 - Date.now());
    await setExecutor(archivePage, local.origin, "studio");
    const permits: StudioAgentLaunchPermit[] = [];
    const fakeJob = {
      async dispatch(_target: typeof address, permit: StudioAgentLaunchPermit) {
        await permit.authorize();
        permits.push(permit);
        if (permits.length === 1) throw new Error("accepted job response lost");
      },
    };
    const beforeLost = { ...studioRuntimeOf(local.deps), release: seeded.release, workDispatcher: fakeJob };
    await unchanged(db, async () => {
      const denied = await requestAgentWorkDispatch(beforeLost, address, current.holdId);
      requireThat(!denied.ok && denied.deferred === true && permits.length === 0, "switching executors reused the earlier reviewed release");
    }, "executor switch refusal");
    const pausedForHosted = await browserRequest(archivePage, "POST", `${root}/pause`, {});
    requireThat(pausedForHosted.status === 200 && pausedForHosted.body.changed === true, "the owner could not pause for a new hosted review");
    const hostedPreview = await preview(archivePage, root);
    requireThat(hostedPreview.refusal === null && hostedPreview.items.some((item) => item.id === `agent:${workId}`
      && item.availability === "ready" && item.cost === "priced_at_start"), `the hosted review did not name the expired work: ${JSON.stringify(hostedPreview.refusal)}`);
    const hostedRelease = await browserRequest(archivePage, "POST", `${root}/resume`, { holdId: hostedPreview.holdId, previewDigest: hostedPreview.previewDigest });
    requireThat(hostedRelease.status === 200 && hostedRelease.body.changed === true, "the owner did not release the hosted review");
    const lost = await requestAgentWorkDispatch(beforeLost, address, hostedPreview.holdId);
    requireThat(!lost.ok && Number(permits.length) === 1, `the first accepted fake job did not lose its response: ${JSON.stringify({ lost, permits: permits.length })}`);
    const firstTicket = (await readAgentWorkIndex(db, address)).launch;
    requireThat(firstTicket?.state === "failed" && firstTicket.nextAttemptAtMs !== undefined && firstTicket.sendPermit !== undefined,
      "the lost launch left no retryable ticket");
    const secondVendorRefused = local.vendor.refused();
    const secondVendorServed = local.vendor.served();
    await local.close();
    local = await startStudioLocalStack({ port, db, vaultMaster, accounts: PROOF_ACCOUNTS, wireFakes: stack.providers.wireFakes, providerIo: stack.providers.io, pricing: stack.providers.pricing, providerAffiliates: stack.providers.affiliates, holdAttestationPublicKey: PROOF_ATTESTATION_PUBLIC_KEY, imageDigest: PROOF_IMAGE_DIGEST, rolloutId: PROOF_ROLLOUT_ID });
    Object.assign(local.deps.clock, { now: localClock });
    const restarted = { ...studioRuntimeOf(local.deps), release: seeded.release, workDispatcher: fakeJob };
    const retryWorker = studioWorkRuntime(local.deps, restarted, { log: () => undefined });
    await nudgeStudioWork(retryWorker, address, { budgetMs: 10_000 });
    requireThat(Number(permits.length) === 1, "a worker retried before the launch deadline");
    clockOffsetMs = Math.max(clockOffsetMs, firstTicket.nextAttemptAtMs + 1 - Date.now());
    await nudgeStudioWork(retryWorker, address, { budgetMs: 10_000 });
    const retryTicket = (await readAgentWorkIndex(db, address)).launch;
    requireThat(permits.length === 2 && retryTicket?.attemptId === firstTicket.attemptId
      && retryTicket.sendPermit?.nonce !== firstTicket.sendPermit.nonce, "restart did not resend the same logical ticket with a fresh send permit");
    const fakeProvider = {
      requests: [] as string[],
      async send(workId: string) { this.requests.push(workId); },
    };
    const executed: string[] = [];
    const fakeExecutor: StudioHostedExecutor = {
      async run(rt, target, work, context) {
        requireThat(work.workId === workId, "the recovered runner claimed different work");
        executed.push(work.workId);
        await fakeProvider.send(work.workId);
        await context.withWorkLease((lease) => holdAgentWork(rt, target, {
          workId: work.workId, lease, runner: context.runner, reason: "binding_unavailable", detail: "Fake provider held this proof work.",
        }));
      },
    };
    const tasks = loadStudioAgentTasks();
    const taskFor = (stage: keyof typeof tasks) => stage === "audience" ? tasks[stage] : null;
    const recoveredJob = { ...restarted, agentExecutor: fakeExecutor };
    const recoveredJobOptions = {
      taskFor, complete: async () => { throw new Error("fake provider produced no output"); },
      scheduleRenewal: () => () => undefined, budgetMs: 10_000,
    };
    await runProductionWork(recoveredJob, address, { ...recoveredJobOptions, launch: { attemptId: permits[0]!.attemptId, epoch: permits[0]!.epoch } });
    requireThat(fakeProvider.requests.length === 1 && fakeProvider.requests[0] === workId && executed.length === 1 && executed[0] === workId,
      "the delayed first execution did not claim the same work exactly once");
    await unchanged(db, async () => {
      await runProductionWork(recoveredJob, address, { ...recoveredJobOptions, launch: { attemptId: permits[1]!.attemptId, epoch: permits[1]!.epoch } });
      requireThat(fakeProvider.requests.length === 1 && executed.length === 1, "a duplicate job reached the fake provider");
    }, "duplicate delayed job");
    requireThat(secondVendorRefused === 0 && local.vendor.refused() === 0 && local.vendor.served() === 0 && secondVendorServed === vendorStart,
      "launch recovery reached or was refused by a vendor");
    gateOwner = await openBrowserSession();
    const gateAccountId = await signIn(gateOwner, local, GATE_OWNER);
    requireThat(gateAccountId !== F3_ACCOUNT_ID && gateAccountId !== settledAccountId && gateAccountId !== activeAccountId, "the gate control did not get a separate account");
    requireThat(![F3_PRODUCTION_ID, controlProductionId, legacyProductionId, settledProductionId].includes(GATE_PRODUCTION_ID),
      "the gate control reused another production");
    await proveReviewedGate(db, local, gateOwner.page, gateAccountId);
    // Each starter has one account-scoped series. A separate account avoids mixing the two control productions.
    journalOwner = await openBrowserSession();
    const journalAccountId = await signIn(journalOwner, local, JOURNAL_OWNER);
    requireThat(![F3_ACCOUNT_ID, settledAccountId, activeAccountId, gateAccountId].includes(journalAccountId), "the journal gate control did not get a separate account");
    await proveReviewedJournalGate(db, local, journalOwner.page, journalAccountId);
    const browserExternal = [...owner.nonLoopbackRequests(), ...foreign.nonLoopbackRequests(), ...member.session.nonLoopbackRequests(),
    ...activeOwner.nonLoopbackRequests(), ...settledOwner.nonLoopbackRequests(), ...gateOwner.nonLoopbackRequests(), ...journalOwner.nonLoopbackRequests()];
    requireThat(browserExternal.length === 0 && nodeExternal.length === 0 && firstVendorRefused === 0 && local.vendor.refused() === 0, "a proof request reached outside loopback or was refused by the vendor guard");
    return [
      "hold: Archive and Pause answered not_ready and wrote nothing with the production's own receipt and no writer attestation, and with one written for another store; Restore answered not_ready once the attestation was removed; with a simulated attestation for this store each was active",
      "archive: unready refused; browser archive wrote membership, hold and act; Restore wrote membership and act, replay wrote nothing",
      "pause: restarted server, renderer retry, work nudge, job dispatch and connected MCP left all documents and port counts unchanged",
      "active control: a different production's connected work was claimable without a paused-production write",
      "race: the accepted stage call kept its journal token; an MCP claim paused after preflight could not commit across Archive",
      "refusals: foreign owner, member, bearer, CSRF, Origin, changed preview, insufficient budget, unresolved legacy work and an old hold token left snapshots unchanged",
      "resume: browser showed waiting work and limits; a double-click sent one request, interrupted owner commit left a pending wake, and replay was write-free",
      "connected: the original continuation was delivered once and the same work became claimable; repeated sweep did not redeliver it",
      "cost: expired assistant work followed the Studio authoring cap; an unrelated review cap did not authorize it",
      "settled: connected-only continuation and a metered debit released at zero room without a vendor request",
      "gate: the real runtime ran the reviewed instrument once and left an unreviewed judged action pending",
      "gate follow-on: unreviewed read could not claim; the owner saw it, paused and resumed it, then exactly one assistant claimed it",
      "held gate: mismatched and non-media events left the real Script review blocked; no enabled timed-media gate is available for the matching-event control",
      "launch: a lost response retried the same ticket after restart; one delayed job reached the fake provider and its duplicate reached nothing",
      "network: 0 non-loopback requests, 0 refused vendor requests",
    ];
  } finally {
    await client?.close().catch(() => undefined);
    await activeClient?.close().catch(() => undefined);
    await member?.session.close().catch(() => undefined);
    await activeOwner?.close().catch(() => undefined);
    await settledOwner?.close().catch(() => undefined);
    await gateOwner?.close().catch(() => undefined);
    await journalOwner?.close().catch(() => undefined);
    await foreign?.close().catch(() => undefined);
    await owner?.close().catch(() => undefined);
    await local?.close().catch(() => undefined);
    stack.providers.setAddress({ accountId: stack.accountId, productionId: stack.productionId });
  }
}
