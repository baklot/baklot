import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright";
import { withArtifactScope } from "../../../../packages/core/src/gcs-store.ts";
import type { SoundEdit } from "../../../../packages/core/src/studio/documents/sound-edit.ts";
import { validateScript } from "../../../../packages/core/src/studio/documents/script.ts";
import type { Timeline } from "../../../../packages/core/src/studio/documents/timeline.ts";
import { STUDIO_LOUDNESS_STANDARDS } from "../../../../packages/core/src/studio/loudness-standards.ts";
import { productionBudgetPath } from "../../../../packages/pipeline/src/hosted/budget-state.ts";
import { hostedCredentialDocumentId } from "../../../../packages/pipeline/src/hosted/credential-identity.ts";
import { operationClassSettingsPath } from "../../../../packages/pipeline/src/hosted/operation-class-settings.ts";
import { hostedActionPath, type Action } from "../../../../packages/pipeline/src/hosted/production-state.ts";
import { loadHistory } from "../../../../packages/pipeline/src/hosted/state-history.ts";
import { studioDigest, studioPolicyPath, studioProductionScope } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import { readStudioCallBudget, STUDIO_EDITORIAL_PRICE_LINE, studioCallBudgetId, studioEditorialMakeConfirmationPath, studioWorkBilledTo } from "../../../../packages/pipeline/src/hosted/studio/call-budget.ts";
import { readStudioPolicy } from "../../../../packages/pipeline/src/hosted/studio/production.ts";
import { validateCaptions } from "../../../../packages/core/src/studio/documents/captions.ts";
import { advanceEditorial } from "../../../../packages/pipeline/src/hosted/studio/editorial/advance.ts";
import { advanceFinalLock } from "../../../../packages/pipeline/src/hosted/studio/editorial/finishing-advance.ts";
import { canMakeFinal, finishingLock, finishingStatusPath } from "../../../../packages/pipeline/src/hosted/studio/editorial/finishing-candidates.ts";
import { studioReviewMediaFor, studioViewingDigests } from "../../../../packages/pipeline/src/hosted/studio/review-media.ts";
import { editorialReviewSource } from "../../../../packages/pipeline/src/hosted/studio/stages/cut.ts";
import { readStageBinding, readStageCalls, stageCallState } from "../../../../packages/pipeline/src/hosted/studio/stage-calls.ts";
import { loadStudioStageRegistry } from "../../../../packages/pipeline/src/hosted/studio/stage-registry.ts";
import { editorialRenderFor } from "../../../../packages/pipeline/src/hosted/studio/editorial/renders.ts";
import { readMediaFacts } from "../../../../packages/pipeline/src/hosted/studio/editorial/facts.ts";
import { readStudioActJournal } from "../../../../packages/pipeline/src/hosted/studio/act-journal-store.ts";
import { readAgentWork, readAgentWorkIndex, readAgentWorkOpen } from "../../../../packages/pipeline/src/hosted/studio/agent-records.ts";
import { listAgentWorkForExecutor, readAgentExecutor } from "../../../../packages/pipeline/src/hosted/studio/agent-executor.ts";
import { studioEditorialPriceAwaiting } from "../../../../packages/pipeline/src/hosted/studio/editorial/price.ts";
import { readStudioArtifact } from "../../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { readStudioProductionView } from "../../../../packages/pipeline/src/hosted/studio/controller.ts";
import { loadStudioRun, readStudioHead } from "../../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import type { StudioStageView } from "../../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { studioRuntimeOf } from "../../server/app.ts";
import { startStudioLocalStack, type StudioLocalStack } from "../../server/local-stack.ts";
import { fakeSpeech } from "../../test/fake-speech.ts";
import { loopbackFetch } from "../../test/agent-support.ts";
import { connectProofAgent, listProductionWork, openProofMcp, revokeProofAgent } from "../agent.ts";
import { openBrowserSession, type BrowserSession } from "../browser.ts";
import { consentInBrowser } from "../consent.ts";
import { EDITORIAL_TONE_HZ, makeEditorialFixture } from "../fixtures/editorial.ts";
import { seedEditorialProduction, type SeededEditorialProduction } from "../fixtures/editorial-seed.ts";
import type { LaneStack, StudioLaneResult } from "../lanes.ts";
import { seedLocalStarterProduction } from "../local-starter.ts";
import { addVirtualPasskey, compareReviewVersions, stepAndRead, waitForPlayer } from "../review-helpers.ts";
import { stageJson } from "../stages.ts";

export const name = "l-edit";
const WAIT_MS = 120_000;

// Keep frame 60 inside SH002, with enough narration for a caption on every shot.
const SHOT_FRAMES = { SH001: 29, SH002: 32, SH003: 29 } as const;
const CUT_FRAMES = SHOT_FRAMES.SH001 + SHOT_FRAMES.SH002 + SHOT_FRAMES.SH003;
type Work = { readonly workId: string; readonly stageId: string; readonly kind: string; readonly claimed: boolean };
type Bound = { readonly workId: string; readonly challengeId: string; readonly kind: string; readonly notes: readonly { readonly noteId: string; readonly body: string }[]; readonly material: { readonly items: readonly { readonly id: string; readonly digest: string; readonly kind: string; readonly value?: unknown }[] }; readonly media: readonly { readonly id: string; readonly digest: string }[] };
function timing(name: string, start: number): void {
  if (process.env["STUDIO_LANE_TIMINGS"] === "1") console.error(`L_EDIT_TIMING ${name} ${(Date.now() - start) / 1000}`);
}


function requireThat(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

async function tool(client: Client, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const answer = await client.callTool({ name, arguments: args });
  if (!Array.isArray(answer.content)) throw new Error(`${name} returned no content`);
  const text = answer.content.filter((item: unknown): item is { type: "text"; text: string } =>
    typeof item === "object" && item !== null && Reflect.get(item, "type") === "text" && typeof Reflect.get(item, "text") === "string")
    .map((item) => item.text).join("");
  const data = JSON.parse(text || "{}") as Record<string, unknown>;
  if (answer.isError) throw new Error(`${name} refused: ${JSON.stringify(data)}`);
  return data;
}

async function findWork(client: Client, productionId: string, stageId: string, kind: string): Promise<Work> {
  const end = Date.now() + WAIT_MS;
  let seen: unknown;
  while (Date.now() < end) {
    try { seen = await listProductionWork(client, productionId); }
    catch (error) {
      throw new Error(`listing ${stageId} ${kind} work failed after ${JSON.stringify(seen)}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const items = (seen as { items?: Work[] }).items ?? [];
    const work = items.find((item) => item.stageId === stageId && item.kind === kind && !item.claimed);
    if (work) return work;
    await Bun.sleep(100);
  }
  throw new Error(`no ${stageId} ${kind} work: ${JSON.stringify(seen)}`);
}

async function readWork(client: Client, productionId: string, stageId: string, kind: string): Promise<Bound> {
  const work = await findWork(client, productionId, stageId, kind);
  return await tool(client, "studio_work_read", { workId: work.workId }) as unknown as Bound;
}

async function submitDocuments(client: Client, bound: Bound, docs: readonly { artifactId: string; value: unknown }[], answers: readonly { noteId: string; body: string }[] = []): Promise<Record<string, unknown>> {
  return tool(client, "studio_work_submit", {
    workId: bound.workId, challengeId: bound.challengeId,
    documents: docs.map(({ artifactId, value }) => ({ artifactId, operations: [{ op: "set", path: "", from: null, before: null, value }] })),
    expectedEffects: ["The supplied fixture material is placed in the cut."], answers,
  });
}

async function completeRead(client: Client, productionId: string, stageId: string, pending?: Work): Promise<void> {
  const work = pending === undefined ? await readWork(client, productionId, stageId, "read")
    : await tool(client, "studio_work_read", { workId: pending.workId }) as unknown as Bound;
  const cited = work.media.length > 0 ? work.media : work.material.items.filter((item) => item.kind === "subject");
  requireThat(cited.length > 0, `${stageId} read had no subject`);
  const result = await tool(client, "studio_read_submit", {
    workId: work.workId, challengeId: work.challengeId, outcome: "no_concerns",
    text: "The fixture read found no concerns.", evidence: cited.slice(0, 50).map(({ id, digest }) => ({ id, digest })),
  });
  requireThat(result.result === "recorded" || result.result === "pass" || (stageId !== "sound-edit" && result.result === "held"), `${stageId} read was refused: ${JSON.stringify(result)}`);
}
/** Wait for the exact revision's review copy, not merely the presence of queued work. */
async function waitEditorialReadCopy(stack: LaneStack, address: { readonly accountId: string; readonly productionId: string }, stageId: "continuity" | "sound-edit", version: number): Promise<void> {
  const start = Date.now();
  const end = Date.now() + WAIT_MS;
  const runtime = studioRuntimeOf(stack.local.deps);
  while (Date.now() < end) {
    const [copy, source] = await Promise.all([
      studioReviewMediaFor(stack.local.deps.db, address, stageId, version),
      editorialReviewSource(runtime, address, version, stageId),
    ]);
    if (copy?.state.state === "failed") throw new Error(`${stageId} version ${version} review copy failed: ${JSON.stringify(copy.state.failure)}`);
    if (copy && source && studioViewingDigests(copy).length > 0 && copy.record.sourceDigest === studioDigest(source)) {
      timing(`review-copy:${stageId}:${version}`, start);
      return;
    }
    await Bun.sleep(100);
  }
  throw new Error(`${stageId} version ${version} review copy is not ready`);
}

/** Check the queued gate's actual call budget before the assistant claims and completes it. */
async function pricedContinuityRead(stack: LaneStack, client: Client, address: { readonly accountId: string; readonly productionId: string }, version: number): Promise<Work> {
  await waitEditorialReadCopy(stack, address, "continuity", version);
  const pending = await findWork(client, address.productionId, "continuity", "read");
  const work = await readAgentWork(stack.local.deps.db, address, pending.workId);
  requireThat(work?.subject?.kind === "gate" && work.startedBy.kind === "stage_call", "the continuity read is not bound to a stage call and gate");
  const budgetId = studioCallBudgetId("stage_call", work.startedBy.id);
  const budget = await readStudioCallBudget(stack.local.deps.db, address, budgetId);
  requireThat(budget?.ceilingMicros !== undefined && budget.ceilingMicros !== null && studioWorkBilledTo(work, budgetId),
    "the continuity gate read does not have the confirmed call budget");
  return pending;
}


async function callStage(page: Page, origin: string, productionId: string, root: string, stageId: string, call: "accept" | "send-back"): Promise<void> {
  const view = await waitStage(page, root, stageId, (value) =>
    value.call.kind === "decide" ? (call === "accept" ? value.call.accept.enabled : value.call.sendBack.enabled)
      : call === "send-back" && value.call.kind === "made" && value.call.sendBack?.enabled === true);
  const passkey = view.call.kind === "decide" ? (call === "accept" ? view.call.accept.passkey : view.call.sendBack.passkey)
    : view.call.kind === "made" && call === "send-back" ? view.call.sendBack?.passkey : undefined;
  if (passkey === undefined) throw new Error(`${stageId} has no call`);
  await visit(page, origin, productionId, stageId);
  const path = `${root}/stages/${stageId}/calls${passkey ? "/record" : ""}`;
  const response = page.waitForResponse((item) => new URL(item.url()).pathname === path && item.request().method() === "POST", { timeout: WAIT_MS });
  await page.locator(`[data-action="${call}"]`).click();
  const result = await response;
  requireThat(result.status() === 200, `${stageId} ${call} refused: ${result.status()} ${await result.text()}`);
}
async function chooseExecutor(page: Page, executor: "studio" | "assistant", expectedRevision: number): Promise<void> {
  const result = await page.evaluate(async ({ executor, expectedRevision }) => {
    const session = await (await fetch("/auth/session")).json() as { csrfToken: string };
    const response = await fetch("/account/agents/executor", {
      method: "POST", headers: { "content-type": "application/json", "x-csrf-token": session.csrfToken },
      body: JSON.stringify({ executor, expectedRevision }),
    });
    return { status: response.status, body: await response.text() };
  }, { executor, expectedRevision });
  requireThat(result.status === 200, `executor choice refused: ${result.status} ${result.body}`);
}


function firstCut(seed: SeededEditorialProduction): { timeline: Timeline; sound: SoundEdit } {
  const timeline: Timeline = {
    schemaVersion: 1, fps: 30,
    items: seed.shotIds.map((shotId) => ({ kind: "take" as const, shotId, take: seed.takes[shotId], inFrame: 0, outFrame: SHOT_FRAMES[shotId] })),
    transitions: [
      { from: "SH001", to: "SH002", method: "cut", frames: 0, audioRelation: "none" },
      { from: "SH002", to: "SH003", method: "cut", frames: 0, audioRelation: "none" },
    ],
  };
  const placements: SoundEdit["placements"] = {
    L1: { kind: "voice", artifact: seed.voices.L1, anchor: { shotId: "SH001", offsetFrames: 0 }, sourceInFrame: 0, durationInFrames: SHOT_FRAMES.SH001, volume: 1, duckTo: 0.3, fadeInFrames: 0, fadeOutFrames: 0 },
    L2: { kind: "voice", artifact: seed.voices.L2, anchor: { shotId: "SH002", offsetFrames: 0 }, sourceInFrame: 0, durationInFrames: SHOT_FRAMES.SH002, volume: 1, duckTo: 0.3, fadeInFrames: 0, fadeOutFrames: 0 },
    L3: { kind: "voice", artifact: seed.voices.L3, anchor: { shotId: "SH003", offsetFrames: 0 }, sourceInFrame: 0, durationInFrames: SHOT_FRAMES.SH003, volume: 1, duckTo: 0.3, fadeInFrames: 0, fadeOutFrames: 15 },
    MUSIC: { kind: "score", artifact: seed.score, anchor: { shotId: "SH001", offsetFrames: 0 }, sourceInFrame: 0, durationInFrames: CUT_FRAMES, volume: 0.4, fadeInFrames: 0, fadeOutFrames: 0 },
    BED: { kind: "bed", artifact: seed.bed, anchor: { shotId: "SH001", offsetFrames: 0 }, sourceInFrame: 0, durationInFrames: CUT_FRAMES, volume: 0.4, fadeInFrames: 0, fadeOutFrames: 0, loop: false },
  };
  return { timeline, sound: { schemaVersion: 2, placements, intentionalSilences: [], duckRampFrames: 10 } };
}

async function visit(page: Page, origin: string, productionId: string, stageId: string): Promise<void> {
  const startedAt = Date.now();
  const path = `/studio/${encodeURIComponent(productionId)}/${stageId}`;
  const link = page.locator(`nav#rail a[href="${path}"]`);
  if (await link.count() === 1) {
    const shell = await page.locator("main > .shell").elementHandle({ timeout: WAIT_MS });
    const group = link.locator("xpath=ancestor::details[1]");
    if (await group.getAttribute("open") === null) await group.locator("summary").click();
    await link.click();
    if (shell !== null) await page.waitForFunction((old) => !old.isConnected, shell, { timeout: WAIT_MS });
  } else {
    await page.goto(`${origin}${path}`, { waitUntil: "load", timeout: WAIT_MS });
  }
  const loadedAt = Date.now();
  try {
    await page.waitForSelector(`main[data-screen="${stageId}"][data-ready="true"]`, { timeout: WAIT_MS });
  } catch (error) {
    const surface = await page.evaluate(() => {
      const main = document.querySelector("main"), dialog = document.querySelector("dialog[open]");
      const describe = (element: Element | null) => element ? { tag: element.tagName, display: getComputedStyle(element).display,
        visibility: getComputedStyle(element).visibility, opacity: getComputedStyle(element).opacity, rect: element.getBoundingClientRect().toJSON() } : null;
      const resources = performance.getEntriesByType("resource").map((entry) => {
        const item = entry as PerformanceResourceTiming;
        return { path: new URL(item.name).pathname, initiator: item.initiatorType, startMs: Math.round(item.startTime), durationMs: Math.round(item.duration), responseEndMs: Math.round(item.responseEnd) };
      }).filter((item) => item.path.startsWith("/api/studio/productions/") || /\/l-(?:edit|board)-.*\.css$/.test(item.path));
      const sheets = Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'), (link) => ({ href: link.getAttribute("href"), loaded: link.sheet !== null }));
      return { url: location.href, elapsedMs: Math.round(performance.now()), main: main?.outerHTML.slice(0, 1000) ?? null, dialog: dialog?.outerHTML.slice(0, 1000) ?? null,
        mainStyle: describe(main), bodyStyle: describe(document.body), htmlStyle: describe(document.documentElement), resources, sheets };
    });
    throw new Error(`${stageId} did not render: ${JSON.stringify({ ...surface, navigationMs: loadedAt - startedAt, totalMs: Date.now() - startedAt })}; ${error instanceof Error ? error.message : String(error)}`);
  }
  timing(`page:${stageId}`, startedAt);
}

async function waitStage(page: Page, root: string, stageId: string, condition: (view: StudioStageView) => boolean): Promise<StudioStageView> {
  const start = Date.now();
  const end = Date.now() + WAIT_MS;
  let view: StudioStageView | undefined;
  while (Date.now() < end) {
    view = await stageJson<StudioStageView>(page, `${root}/stages/${stageId}`);
    if (condition(view)) {
      timing(`wait:${stageId}`, start);
      return view;
    }
    await Bun.sleep(300);
  }
  throw new Error(`${stageId} did not become ready: ${JSON.stringify({ status: view?.status, call: view?.call, candidate: view?.candidate })}`);
}


async function requireCutLockWaiting(page: Page, root: string, missing: string): Promise<void> {
  const view = await stageJson<StudioStageView>(page, `${root}/stages/cut-review`);
  requireThat(view.call.kind !== "decide" || !view.call.accept.enabled, `cut lock was offered before ${missing} accepted`);
}

async function produceManifests(stack: LaneStack, address: { readonly accountId: string; readonly productionId: string }) {
  const head = await readStudioHead(stack.local.deps.db, address);
  requireThat(head, "produce history has no head");
  const entries = await loadHistory(stack.local.deps.db, studioProductionScope(address.accountId, address.productionId), head);
  return entries.flatMap((entry) => {
    const payload = entry.payload;
    if (entry.kind !== "studio.lock" || payload === null || typeof payload !== "object" || Array.isArray(payload) || payload.station !== "produce") return [];
    const manifest = payload.manifest;
    requireThat(manifest !== null && typeof manifest === "object" && !Array.isArray(manifest), "produce lock has no cut manifest");
    const editDecisionDigest = manifest.editDecisionDigest;
    const cutLockDecisionIds = manifest.cutLockDecisionIds;
    requireThat(typeof editDecisionDigest === "string" && Array.isArray(cutLockDecisionIds)
      && cutLockDecisionIds.every((id) => typeof id === "string"), "produce lock has an invalid cut manifest");
    return [{ manifest, editDecisionDigest, cutLockDecisionIds }];
  });
}

export async function run(shared: LaneStack): Promise<StudioLaneResult> {
  const start = Date.now();
  const speech = await fakeSpeech();
  let local: StudioLocalStack | undefined;
  let session: BrowserSession | undefined;
  try {
    const email = "editorial-lane@baklot.test";
    const providers = shared.providers;
    local = await startStudioLocalStack({ accounts: [email], wireFakes: providers.wireFakes, providerIo: providers.io,
      pricing: providers.pricing, providerAffiliates: providers.affiliates, inspectionSpawn: speech.spawn });
    session = await openBrowserSession();
    const { page } = session;
    await page.goto(`${local.origin}/signin`, { waitUntil: "load", timeout: WAIT_MS });
    await page.waitForSelector('main[data-screen="signin"][data-ready="true"]', { timeout: WAIT_MS });
    await page.fill("#email", email);
    await page.click('form[data-action="send-code"] button[type="submit"]');
    await page.waitForSelector('form[data-action="sign-in"]:not([hidden])', { timeout: WAIT_MS });
    const message = local.resend.messages().filter((item) => item.to === email).at(-1);
    const code = message === undefined ? undefined : /\b(\d{8})\b/.exec(message.text)?.[1];
    requireThat(code, "the editorial sign-in message has no code");
    await page.fill("#code", code);
    await page.click('form[data-action="sign-in"] button[type="submit"]');
    await page.waitForURL(/\/account\/passkey(?:\?.*)?$/, { timeout: WAIT_MS });
    const accountId = await page.evaluate(async () => {
      const response = await fetch("/auth/session");
      const body = await response.json() as { accountId?: unknown };
      if (!response.ok || typeof body.accountId !== "string") throw new Error("editorial session has no account id");
      return body.accountId;
    });
    const productionId = await seedLocalStarterProduction(local, accountId, "Editorial fixture");
    providers.setAddress({ accountId, productionId });
    return await runEditorial({ local, session, accountId, productionId, providers, speech });
  } finally {
    await session?.close();
    await local?.close();
    await speech.dispose();
    timing("total", start);
    shared.providers.setAddress({ accountId: shared.accountId, productionId: shared.productionId });
  }
}

async function runEditorial(stack: LaneStack): Promise<StudioLaneResult> {
  const dir = await mkdtemp(join(tmpdir(), "studio-l-edit-"));
  let restore: (() => void) | undefined;
  let client: Client | undefined;
  let agent: Awaited<ReturnType<typeof connectProofAgent>> | undefined;
  let diagnostic: SeededEditorialProduction | undefined;
  const lines: string[] = [];
  let mark = Date.now();
  const leg = (name: string) => { timing(`leg:${name}`, mark); mark = Date.now(); };
  const worker = stack.local.deps.editorial?.worker;
  if (worker && process.env["STUDIO_LANE_TIMINGS"] === "1") {
    const render = worker.render.bind(worker);
    worker.render = async (plan, inputs) => {
      const start = Date.now();
      try { return await render(plan, inputs); }
      finally { timing(`render:${plan.kind}:${studioDigest(plan).slice(7, 19)}`, start); }
    };
  }
  try {
    const filters = spawnSync("ffmpeg", ["-hide_banner", "-filters"], { encoding: "utf8" });
    requireThat(filters.status === 0, "ffmpeg filters could not be read");
    const drawtext = /\bdrawtext\b/.test(filters.stdout);
    if (!drawtext && process.env["STUDIO_LANE_ALLOW_NO_DRAWTEXT"] !== "1") {
      throw new Error("l-edit requires ffmpeg with drawtext; set STUDIO_LANE_ALLOW_NO_DRAWTEXT=1 only for a partial run, not proof");
    }
    const fixture = await makeEditorialFixture(dir);
    leg("fixture-media");
    const seed = await seedEditorialProduction(stack, fixture);
    leg("seed-production");
    diagnostic = seed;
    const address = { accountId: seed.accountId, productionId: seed.productionId };
    const originalPolicy = await readStudioPolicy(stack.local.deps.db, address);
    requireThat(originalPolicy.version === 1, "the legacy fixture policy is not version 1");
    const legacyPolicy = { ...originalPolicy, gates: originalPolicy.gates.filter((gate) => gate.unitKind !== "cut" || !["cut_lock", "assembly"].includes(gate.gate)) };
    await stack.local.deps.db.transaction(async (tx) => { tx.set(studioPolicyPath(address.accountId, address.productionId, legacyPolicy.version), legacyPolicy); });
    const root = `/api/studio/productions/${encodeURIComponent(seed.productionId)}`;
    restore = stack.local.setRelease(seed.release);
    const { page } = stack.session;
    const credential = await addVirtualPasskey(page);
    // The scripted assistant uses the proof suite's fresh loopback sockets; Bun fetch reset this local MCP connection.
    agent = await connectProofAgent({ origin: stack.local.origin, consent: consentInBrowser(page), fetch: loopbackFetch(stack.local.port) });
    client = await openProofMcp(agent);
    await visit(page, stack.local.origin, seed.productionId, "cut");
    const inputs = await stageJson<StudioStageView>(page, `${root}/stages/cut`);
    if (inputs.inputs === "every" || inputs.inputs.length !== 4 || !inputs.inputs.every((item) => item.stamp === "passed")) {
      const audio = await Promise.all(["voice", "score", "sound"].map(async (stage) => ({ stage, view: await stageJson<StudioStageView>(page, `${root}/stages/${stage}`) })));
      throw new Error(`First cut inputs are not accepted: ${JSON.stringify({ inputs: inputs.inputs, audio: audio.map(({ stage, view }) => ({ stage, status: view.status, call: view.call })) })}`);
    }
    const runtime = studioRuntimeOf(stack.local.deps);
    console.log("l-edit proof: advancing first cut");
    await withArtifactScope({ untilMs: Date.now() + WAIT_MS }, () => advanceEditorial(runtime, address));
    leg("assistant-probe-and-first-cut-work");
    const work = await readWork(client, seed.productionId, "cut", "make");
    const cut = firstCut(seed);
    const script = validateScript((await readStudioArtifact(stack.local.deps.db, { ...address, artifactId: "script" }))?.content);
    requireThat(script.valid, "the editorial script is unavailable");
    const shotStarts = new Map<string, number>();
    let startFrame = 0;
    for (const [index, item] of cut.timeline.items.entries()) {
      requireThat(item.kind === "take", "the tone fixture requires picture takes");
      shotStarts.set(item.shotId, startFrame);
      const transition = cut.timeline.transitions[index];
      startFrame += item.outFrame - item.inFrame - (transition?.method === "dissolve" ? transition.frames : 0);
    }
    stack.speech.setToneCues(seed.lineIds.map((id) => {
      const placement = cut.sound.placements[id], line = script.value.lines.find((item) => item.id === id);
      requireThat(placement?.kind === "voice" && line, `the fixture has no voice placement or script line ${id}`);
      const start = shotStarts.get(placement.anchor.shotId);
      requireThat(start !== undefined, `the fixture has no shot for ${id}`);
      const fromMs = Math.round((start + placement.anchor.offsetFrames) * 1000 / cut.timeline.fps);
      return { frequency: EDITORIAL_TONE_HZ[id], fromMs, toMs: fromMs + Math.round(placement.durationInFrames * 1000 / cut.timeline.fps), text: line.text };
    }));
    const submitted = await submitDocuments(client, work, [{ artifactId: "timeline", value: cut.timeline }, { artifactId: "sound-edit", value: cut.sound }]);
    console.log("l-edit proof: waiting for first cut candidate");
    requireThat(submitted.result === "candidate", `First cut was refused: ${JSON.stringify(submitted)}`);
    const ready = await waitStage(page, root, "cut", (view) => view.candidate !== null && view.candidate !== undefined && view.call.kind === "decide" && view.call.accept.enabled);
    leg("submit-and-render-cut-v1");
    requireThat(ready.made.kind === "player", `First cut accepted candidate has no player: ${JSON.stringify({ made: ready.made, call: ready.call, candidate: ready.candidate })}`);
    requireThat(ready.call.kind === "decide" && ready.call.starts?.accept?.line === "Accepting may start the continuity read with your connected assistant. The studio charges nothing.",
      "First cut did not show the continuity read's starts line");
    await visit(page, stack.local.origin, seed.productionId, "cut");
    await waitForPlayer(page, "cut");
    const render = await editorialRenderFor(stack.local.deps.db, address, "cut", ready.candidate!.candidateId);
    requireThat(render?.state === "finished" && render.outcome?.status === "ok" && render.outcome.facts !== null, `candidate render did not finish: ${JSON.stringify(render?.failure)}`);
    requireThat(render.outcome.facts.frames === CUT_FRAMES && render.outcome.facts.fps === 30, "candidate render has the wrong duration");
    lines.push(`first cut: version 1 rendered, ${render.outcome.facts.frames} frames at 30 fps, ${cut.timeline.items.length} picture clips and ${Object.keys(cut.sound.placements).length} sound clips`);
    const probe = await editorialRenderFor(stack.local.deps.db, address, "takes", 1);
    requireThat(probe?.kind === "probe" && probe.state === "finished" && probe.outcome?.status === "ok", "the input probe did not finish");
    const ffmpeg = spawnSync("ffmpeg", ["-version"], { encoding: "utf8" });
    const version = /^ffmpeg version (\S+)/.exec(ffmpeg.stdout)?.[1];
    requireThat(ffmpeg.status === 0 && version, "the host ffmpeg version is unavailable");
    lines.push(`render: probe, cut and review copy through declared commands; ffmpeg ${version}`);
    await completeRead(client, seed.productionId, "cut");
    console.log("l-edit proof: accepting first cut");
    await requireCutLockWaiting(page, root, "First cut");
    await callStage(page, stack.local.origin, seed.productionId, root, "cut", "accept");
    await requireCutLockWaiting(page, root, "Continuity and Sound edit");
    const cutBinding = await readStageBinding(stack.local.deps.db, address, loadStudioStageRegistry().byId.cut, seed.release);
    const cutCall = stageCallState(await readStageCalls(stack.local.deps.db, address, "cut"), cutBinding.binding.digest);
    requireThat(cutCall?.call === "accept", "the first cut acceptance did not record a current call");
    const budgetId = studioCallBudgetId("stage_call", cutCall.id);
    const budget = await readStudioCallBudget(stack.local.deps.db, address, budgetId);
    requireThat(budget?.ceilingMicros === 0, "the continuity starts line did not record its zero call budget");
    const pendingContinuity = await findWork(client, seed.productionId, "continuity", "read");
    const continuityRead = await readAgentWork(stack.local.deps.db, address, pendingContinuity.workId);
    requireThat(continuityRead, "the queued continuity read is missing");
    if (continuityRead.subject?.kind === "gate") requireThat(studioWorkBilledTo(continuityRead, budgetId), "the continuity gate read does not use the accepted call's budget");
    await completeRead(client, seed.productionId, "continuity");
    console.log("l-edit proof: finishing continuity and sound reads");
    await completeRead(client, seed.productionId, "sound-edit");
    leg("v1-reads");
    const continuity = await stageJson<StudioStageView>(page, `${root}/stages/continuity`);
    requireThat(continuity.tools.some((row) => row.lead === "Scene change" && !row.value.includes("has not been measured")), "scene changes were not measured");
    const joinScores = render.outcome.measurements.find((measurement) => measurement.id === "joins")?.values.joins;
    requireThat(Array.isArray(joinScores) && joinScores.length === 2, "the render did not measure both joins");
    await callStage(page, stack.local.origin, seed.productionId, root, "continuity", "accept");
    await requireCutLockWaiting(page, root, "Sound edit");
    await callStage(page, stack.local.origin, seed.productionId, root, "sound-edit", "accept");
    const upgradedPolicy = await readStudioPolicy(stack.local.deps.db, address);
    requireThat(upgradedPolicy.version === legacyPolicy.version + 1 && ["cut_lock", "assembly"].every((gate) =>
      upgradedPolicy.gates.some((item) => item.unitKind === "cut" && item.gate === gate)), "legacy cut policy did not acquire both gates");
    const gateDeadline = Date.now() + WAIT_MS;
    let evidenceId: string | undefined;
    let cutEvidenceIds: readonly string[] = [];
    while (Date.now() < gateDeadline) {
      const current = await readStudioProductionView(stack.local.deps.db, address, seed.release);
      const binding = current.evaluation?.units.find((unit) => unit.unit.id === "cut")?.instrumentBindings["cut_lock"]?.free;
      const evidence = current.run?.evidence.find((item) => item.unitId === "cut" && item.gate === "cut_lock" && item.authority === "instrument"
        && binding !== undefined && studioDigest(item.binding) === studioDigest(binding));
      const action = evidence && await stack.local.deps.db.get<Action>(hostedActionPath(address.accountId, evidence.evidenceId));
      if (evidence && JSON.stringify(action?.result).includes("edit-validity-buildtimeline")) {
        evidenceId = evidence.evidenceId;
        cutEvidenceIds = (current.run?.evidence ?? []).filter((item) => item.unitId === "cut" && item.gate === "cut_lock" && item.authority === "instrument").map((item) => item.evidenceId).sort();
        break;
      }
      await Bun.sleep(100);
    }
    requireThat(evidenceId, "the upgraded cut lock has no current edit-validity-buildtimeline evidence");
    await withArtifactScope({ untilMs: Date.now() + WAIT_MS }, () => advanceEditorial(runtime, address));
    requireThat(studioDigest(await readStudioPolicy(stack.local.deps.db, address)) === studioDigest(upgradedPolicy), "repeated advance changed the upgraded policy");
    const repeatedView = await readStudioProductionView(stack.local.deps.db, address, seed.release);
    requireThat(studioDigest((repeatedView.run?.evidence ?? []).filter((item) => item.unitId === "cut" && item.gate === "cut_lock" && item.authority === "instrument").map((item) => item.evidenceId).sort())
      === studioDigest(cutEvidenceIds), "repeated advance changed cut evidence");
    lines.push("legacy picture policy upgraded once with cut-lock and assembly gates");
    console.log("l-edit proof: cut inputs accepted");
    lines.push("first cut accepted; continuity and sound edit read version 1; scene change at 2 joins");
    leg("v1-accept-and-cut-gate");

    await visit(page, stack.local.origin, seed.productionId, "cut-review");
    await waitForPlayer(page, "cut-review");
    await stepAndRead(page, 60);
    await page.locator('.player [data-player="note"]').click();
    await page.locator('.player-note-form input[name="pin"][value="moment"]').check();
    await page.locator(".player-note-form textarea").fill("Change this moment on SH002.");
    const pinResponse = page.waitForResponse((item) => new URL(item.url()).pathname === `${root}/stages/cut-review/notes` && item.request().method() === "POST", { timeout: WAIT_MS });
    await page.locator('.player-note-form [data-player="pin"]').click();
    const pin = await pinResponse;
    const pinBody = await pin.json() as { noteId?: string };
    requireThat(pin.status() === 200 && typeof pinBody.noteId === "string", `the note was refused: ${JSON.stringify(pinBody)}`);
    await page.locator(".stage-notes li.note").filter({ hasText: "Change this moment on SH002." }).waitFor({ timeout: WAIT_MS });
    await callStage(page, stack.local.origin, seed.productionId, root, "cut-review", "send-back");
    console.log("l-edit proof: reviewing revised cut");
    lines.push(`cut review: note pinned to SH002 at 00:00:02:00; sent back with passkey ${credential}`);
    const revise = await readWork(client, seed.productionId, "cut", "revise");
    const answer = [{ noteId: pinBody.noteId, body: "Changed the noted picture." }];
    const wrong = structuredClone(cut.timeline);
    const wrongShot = wrong.items[2];
    requireThat(wrongShot?.kind === "take", "SH003 is not a take");
    wrongShot.inFrame = 15; wrongShot.outFrame = 15 + SHOT_FRAMES.SH003;
    const rejected = await submitDocuments(client, revise, [{ artifactId: "timeline", value: wrong }, { artifactId: "sound-edit", value: cut.sound }], answer);
    requireThat(rejected.result === "refused" && JSON.stringify(rejected.refusal).includes("unchanged_at_note"), `wrong-shot answer was not refused: ${JSON.stringify(rejected)}`);
    const afterRefusal = await stageJson<StudioStageView>(page, `${root}/stages/cut-review`);
    requireThat(afterRefusal.notes.some((note) => note.id === pinBody.noteId && note.state === "sent" && note.answer === null), "the refused answer changed the sent note");
    const revised = structuredClone(cut.timeline);
    const changedShot = revised.items[1];
    requireThat(changedShot?.kind === "take", "SH002 is not a take");
    changedShot.inFrame = 15; changedShot.outFrame = 15 + SHOT_FRAMES.SH002;
    const accepted = await submitDocuments(client, revise, [{ artifactId: "timeline", value: revised }, { artifactId: "sound-edit", value: cut.sound }], answer);
    requireThat(accepted.result === "candidate", `the corrected revision was refused: ${JSON.stringify(accepted)}`);
    const candidate2 = await waitStage(page, root, "cut", (view) => view.candidate != null && view.call.kind === "decide" && view.call.accept.enabled);
    leg("pin-revise-and-render-cut-v2");
    await visit(page, stack.local.origin, seed.productionId, "cut");
    await waitForPlayer(page, "cut");
    const beforeAfter = await compareReviewVersions(page, 60, 1);
    requireThat(beforeAfter.before.frame === 60 && beforeAfter.after.frame === 60 && beforeAfter.before.center.some((value, index) => Math.abs(value - beforeAfter.after.center[index]!) >= 10), "version comparison did not preserve the frame or show the change");
    requireThat(candidate2.candidate !== null, "version 2 is not waiting at First cut");
    requireThat(candidate2.candidate?.answers.some((item) => item.noteId === pinBody.noteId), "version 2 did not answer the pinned note");
    requireThat((await page.locator("main").innerText()).includes("Addressed in version 2"), "the page did not show the note as addressed in version 2");
    const changes = (await stageJson<StudioStageView>(page, `${root}/stages/cut`)).tools.find((row) => row.lead === "What changed");
    requireThat(changes?.value.includes("1 picture") && changes.value.includes("0 sound"), `unexpected version change row: ${JSON.stringify(changes)}`);
    lines.push("version 2 waits at First cut; Addressed in version 2; What changed: 1 picture clip and 0 sound clips");
    lines.push("negative control: a submission answering the note without a change at its pin was refused unchanged_at_note; no answer was recorded");
    lines.push("compare: version 1 and version 2 differ at frame 60; frame kept");
    console.log("l-edit proof: accepting revised cut");
    await callStage(page, stack.local.origin, seed.productionId, root, "cut", "accept");
    const continuity2 = await pricedContinuityRead(stack, client, address, 2);
    await completeRead(client, seed.productionId, "continuity", continuity2);
    await completeRead(client, seed.productionId, "sound-edit");
    await callStage(page, stack.local.origin, seed.productionId, root, "continuity", "accept");
    await callStage(page, stack.local.origin, seed.productionId, root, "sound-edit", "accept");
    leg("v2-compare-and-accept");
    // Pricing data is a local fixture. No hosted runner or provider is started in this stack.
    await stack.local.deps.db.transaction(async (tx) => {
      const path = productionBudgetPath(address.accountId, address.productionId);
      const budget = await tx.get<Record<string, unknown>>(path);
      requireThat(budget, "the production budget is missing");
      tx.set(path, { ...budget, limitMicros: 20_000_000 });
      tx.set(operationClassSettingsPath(address.accountId), { schemaVersion: 1, revision: 1, classes: {
        "agent-authoring": { maxOperationMicroUsd: 120_000 }, "model-review": { maxOperationMicroUsd: 30_000 },
      } });
      for (const provider of ["gemini", "openai"]) tx.set(`providerCredentials/${hostedCredentialDocumentId(address.accountId, provider)}`, { schema: 1, state: "active", revision: 1 });
    });
    const executor = await readAgentExecutor(stack.local.deps.db, address.accountId);
    requireThat(executor.choice === "assistant", "the proof assistant was not the selected executor");
    await chooseExecutor(page, "studio", executor.revision);
    await callStage(page, stack.local.origin, seed.productionId, root, "cut-review", "accept");
    console.log("l-edit proof: confirming finishing prices");
    await waitStage(page, root, "mix", (view) => JSON.stringify(view).includes("Choose how loud the film plays first."));
    lines.push("picture locked on version 2; Mix waits: Choose how loud the film plays first.");
    leg("lock-picture");
    await visit(page, stack.local.origin, seed.productionId, "mix");
    const chooser = page.locator('fieldset input[type="radio"][value="ebu-r128"]');
    requireThat(await chooser.count() === 1, "Mix's loudness chooser is not present on the page");
    await chooser.check();
    const loudnessResponse = page.waitForResponse((item) => new URL(item.url()).pathname === `${root}/loudness` && item.request().method() === "POST", { timeout: WAIT_MS });
    await page.getByRole("button", { name: "Use this standard" }).click();
    const chosen = await loudnessResponse;
    requireThat(chosen.status() === 200, `loudness choice refused: ${chosen.status()} ${await chosen.text()}`);
    const heldMix = await waitStage(page, root, "mix", (view) => view.call.kind === "waiting" && view.call.confirmMake === true);
    requireThat(heldMix.call.kind === "waiting" && heldMix.call.line.includes("at most $"), "the deferred Mix has no quoted price");
    const heldRecords = await readAgentWorkIndex(stack.local.deps.db, address);
    const heldEntry = heldRecords.open.find((entry) => entry.stageId === "mix" && entry.kind === "make" && entry.state === "held");
    requireThat(heldEntry, "the deferred Mix maker was not held for its price");
    await visit(page, stack.local.origin, seed.productionId, "mix");
    const confirmResponse = page.waitForResponse((item) => new URL(item.url()).pathname === `${root}/stages/mix/work/confirm` && item.request().method() === "POST", { timeout: WAIT_MS });
    await page.getByRole("button", { name: "Confirm this make" }).click();
    const confirmed = await confirmResponse;
    requireThat(confirmed.status() === 200, `Mix price confirmation refused: ${confirmed.status()} ${await confirmed.text()}`);
    const pricedMix = await readAgentWork(stack.local.deps.db, address, heldEntry.workId);
    requireThat(pricedMix?.state === "queued" && pricedMix.budgetId, "the confirmed Mix did not queue with its own budget");
    const mixBudget = await readStudioCallBudget(stack.local.deps.db, address, pricedMix.budgetId);
    requireThat(mixBudget?.ceilingMicros !== null && mixBudget?.ceilingMicros !== undefined && mixBudget.ceilingMicros > 0,
      "the confirmed Mix has no finite positive budget");
    const heldTitles = await waitStage(page, root, "titles-captions", (view) => view.call.kind === "waiting" && view.call.confirmMake === true);
    requireThat(heldTitles.call.kind === "waiting" && heldTitles.call.line.includes("at most $"), "the deferred Titles make has no quoted price");
    const titleEntry = (await readAgentWorkIndex(stack.local.deps.db, address)).open
      .find((entry) => entry.stageId === "titles-captions" && entry.kind === "make" && entry.state === "held");
    requireThat(titleEntry, "the deferred Titles maker was not held for its price");
    await visit(page, stack.local.origin, seed.productionId, "titles-captions");
    const titleResponse = page.waitForResponse((item) => new URL(item.url()).pathname === `${root}/stages/titles-captions/work/confirm` && item.request().method() === "POST", { timeout: WAIT_MS });
    await page.getByRole("button", { name: "Confirm this make" }).click();
    const titleConfirmed = await titleResponse;
    requireThat(titleConfirmed.status() === 200, `Titles price confirmation refused: ${titleConfirmed.status()} ${await titleConfirmed.text()}`);
    const pricedTitles = await readAgentWork(stack.local.deps.db, address, titleEntry.workId);
    requireThat(pricedTitles?.state === "queued" && pricedTitles.budgetId, "the confirmed Titles make did not queue with its own budget");
    const titlesBudget = await readStudioCallBudget(stack.local.deps.db, address, pricedTitles.budgetId);
    requireThat(titlesBudget?.ceilingMicros !== null && titlesBudget?.ceilingMicros !== undefined && titlesBudget.ceilingMicros > 0,
      "the confirmed Titles make has no finite positive budget");
    lines.push("deferred Titles: owner saw and confirmed its finite price; the same make queued with that budget");
    await chooseExecutor(page, "assistant", executor.revision + 1);
    lines.push("deferred Mix: owner saw and confirmed its finite price; the same make queued with that budget");
    for (const item of [
      { stageId: "mix", workId: heldEntry.workId, budgetId: pricedMix.budgetId },
      { stageId: "titles-captions", workId: titleEntry.workId, budgetId: pricedTitles.budgetId },
    ]) {
      const reheld = await readAgentWork(stack.local.deps.db, address, item.workId);
      requireThat(reheld?.state === "held" && reheld.hold?.detail === STUDIO_EDITORIAL_PRICE_LINE,
        `${item.stageId} did not return to its price hold after the executor changed`);
      const listed = await listProductionWork(client, seed.productionId);
      requireThat(listed !== null && typeof listed === "object" && "items" in listed && Array.isArray(listed.items),
        `the assistant's ${item.stageId} work list is unavailable`);
      requireThat(!listed.items.some((work: unknown) => work !== null && typeof work === "object" && "workId" in work && work.workId === item.workId),
        `the assistant could see ${item.stageId} before its price was reconfirmed`);
      const freshPrice = await waitStage(page, root, item.stageId, (view) => view.call.kind === "waiting" && view.call.confirmMake === true);
      requireThat(freshPrice.call.kind === "waiting" && freshPrice.call.line.includes("connected assistant") && freshPrice.call.line.includes("charges nothing"),
        `${item.stageId} did not show the connected assistant's price`);
      await visit(page, stack.local.origin, seed.productionId, item.stageId);
      requireThat((await page.locator("main").innerText()).includes(freshPrice.call.line), `${item.stageId}'s new quote was not shown on the page`);
      const response = page.waitForResponse((value) => new URL(value.url()).pathname === `${root}/stages/${item.stageId}/work/confirm` && value.request().method() === "POST", { timeout: WAIT_MS });
      await page.getByRole("button", { name: "Confirm this make" }).click();
      const result = await response;
      requireThat(result.status() === 200, `${item.stageId} assistant price confirmation refused: ${result.status()} ${await result.text()}`);
      const requeued = await readAgentWork(stack.local.deps.db, address, item.workId);
      requireThat(requeued?.state === "queued" && requeued.budgetId === item.budgetId,
        `${item.stageId} did not requeue the same make under its own budget`);
      const budget = await readStudioCallBudget(stack.local.deps.db, address, item.budgetId);
      const confirmation = await stack.local.deps.db.get<{ executor?: unknown; ceilingMicros?: unknown }>(studioEditorialMakeConfirmationPath(address, item.workId));
      requireThat(budget?.ceilingMicros === 0 && budget.committedMicros === 0 && confirmation?.executor === "assistant" && confirmation.ceilingMicros === 0,
        `${item.stageId} did not record the assistant's zero-price confirmation`);
    }
    lines.push("executor change: Mix and Titles returned to a price hold; the owner confirmed the connected assistant's zero price for each");
    leg("finish-price-confirmations");
    const standard = STUDIO_LOUDNESS_STANDARDS.standards.find((item) => item.id === "ebu-r128");
    requireThat(standard, "the EBU standard is absent");
    const grade = {
      schemaVersion: 2, look: "Warm light", gradeIntent: "Warm the shadows slightly.",
      filter: { colorbalance: { shadows: { r: 0.1, g: 0, b: -0.1 }, midtones: { r: 0, g: 0, b: 0 }, highlights: { r: 0, g: 0, b: 0 } },
        eq: { contrast: 1.05, brightness: 0.03, saturation: 1, gamma: 1 } },
    };
    const mix = { schemaVersion: 2, standard: standard.id,
      program: { targetLufs: standard.targetLufs, toleranceLu: standard.toleranceLu, maxTruePeakDbfs: standard.maxTruePeakDbfs, maxLoudnessRangeLu: standard.maxLoudnessRangeLu },
      rule: "linear", stems: { voice: { gainDb: 0 }, score: { gainDb: 0 }, bed: { gainDb: 0 }, effect: { gainDb: 0 } } };
    const pictureWork = await readWork(client, seed.productionId, "picture", "make");
    const pictureResult = await submitDocuments(client, pictureWork, [{ artifactId: "picture-treatment", value: grade }]);
    requireThat(pictureResult.result === "candidate", `grade was refused: ${JSON.stringify(pictureResult)}`);
    const mixWork = await readWork(client, seed.productionId, "mix", "make");
    const mixResult = await submitDocuments(client, mixWork, [{ artifactId: "mix", value: mix }]);
    requireThat(mixResult.result === "candidate", `mix was refused: ${JSON.stringify(mixResult)}`);
    for (const stageId of ["picture", "mix"]) {
      await waitStage(page, root, stageId, (view) => view.candidate != null && view.call.kind === "decide" && view.call.accept.enabled);
    }
    leg("finish-candidates-and-renders");
    await visit(page, stack.local.origin, seed.productionId, "picture");
    await waitForPlayer(page, "picture");
    await page.locator('[data-player="grade:as-cut"]').click();
    const asCut = await stepAndRead(page, 15);
    await page.locator('[data-player="grade:graded"]').click();
    const graded = await stepAndRead(page, 15);
    requireThat(asCut.frame === graded.frame && asCut.center.some((value, index) => Math.abs(value - graded.center[index]!) >= 2), "the grade did not change the decoded picture");
    const picture = await stageJson<StudioStageView>(page, `${root}/stages/picture`);
    const levels = picture.tools.find((row) => row.lead === "Levels")?.value ?? "";
    const levelMatch = /between (\d+) and (\d+)/.exec(levels);
    requireThat(levelMatch, `grade levels were not measured: ${levels}`);
    const mixed = await stageJson<StudioStageView>(page, `${root}/stages/mix`);
    const mixLine = mixed.tools.find((row) => row.lead === "Mix on the render")?.value ?? "";
    const mixMatch = /(-?[\d.]+) LUFS.*(?:peak|Peak) (-?[\d.]+) dB/.exec(mixLine);
    requireThat(mixMatch, `mix was not measured: ${mixLine}`);
    lines.push(`mix: ${mixMatch[1]} LUFS against Television and streaming (EBU R 128); loudest peak ${mixMatch[2]} dB`);
    lines.push(`color: as cut and graded differ at frame 15; levels ${levelMatch[1]} to ${levelMatch[2]}`);
    await callStage(page, stack.local.origin, seed.productionId, root, "picture", "accept");
    if (drawtext) {
      // Wait for the accepted grade before starting titles, so the candidate uses its final graded plan.
      const titleWork = await readWork(client, seed.productionId, "titles-captions", "make");
      const titleSheet = titleWork.material.items.find((item) => item.id === "title-sheet")?.value;
      requireThat(titleSheet && typeof titleSheet === "object" && "names" in titleSheet && Array.isArray(titleSheet.names), "title work has no names");
      const names = titleSheet.names.filter((item): item is string => typeof item === "string");
      requireThat(names.length >= 2, "the title work has fewer than two authored names");
      const titles = { schemaVersion: 2, titles: {
        first: { text: names[0]!, placement: "upper-third", face: "serif", size: "title", fromFrame: 0, toFrame: 45 },
        second: { text: names[1]!, placement: "lower-third", face: "sans", size: "credit", fromFrame: 45, toFrame: 90 },
      } };
      const titleResult = await submitDocuments(client, titleWork, [{ artifactId: "titles", value: titles }]);
      requireThat(titleResult.result === "candidate", `titles were refused: ${JSON.stringify(titleResult)}`);
    }
    await callStage(page, stack.local.origin, seed.productionId, root, "mix", "accept");
    console.log("l-edit proof: assembling final checks");
    if (!drawtext) {
      const captionArtifact = await readStudioArtifact(stack.local.deps.db, { ...address, artifactId: "captions" });
      const captionDocument = validateCaptions(captionArtifact?.content);
      const facts = await readMediaFacts(stack.local.deps.db, address, [seed.voices.L2.digest]);
      requireThat(captionDocument.valid && (facts.get(seed.voices.L2.digest)?.silences?.length ?? 0) > 0, "captions or the detected pause are unavailable");
      lines.push("titles and captions, final checks, void: not run, this machine's ffmpeg has no drawtext");
      const external = stack.session.nonLoopbackRequests().length + stack.local.vendor.refused();
      requireThat(external === 0, `the lane made ${external} non-loopback requests`);
      lines.push("network: 0 non-loopback requests");
      return { partial: true, lines };
    }
    await waitStage(page, root, "titles-captions", (view) => view.candidate != null && view.call.kind === "decide" && view.call.accept.enabled);
    const captions = await waitStage(page, root, "titles-captions", (view) => view.tools.some((row) => row.lead === "Captions" && /^\d+ captions/.test(row.value)));
    const captionLine = captions.tools.find((row) => row.lead === "Captions")?.value ?? "";
    const captionCount = /^(\d+) captions/.exec(captionLine);
    requireThat(captionCount, `captions were not measured: ${captionLine}`);
    lines.push(`titles and captions: ${captionCount[1]} captions timed at pauses; 2 title cards`);
    await callStage(page, stack.local.origin, seed.productionId, root, "titles-captions", "accept");
    leg("finish-inspection-and-accept");
    const assemblyDeadline = Date.now() + WAIT_MS;
    let assembly: { status: string; reason: string } | undefined;
    while (Date.now() < assemblyDeadline) {
      const current = await readStudioProductionView(stack.local.deps.db, address, seed.release);
      assembly = current.evaluation?.graph.stations.flatMap((station) => station.units)
        .find((unit) => unit.id === "cut")?.gates.find((gate) => gate.id === "assembly");
      if (assembly?.status === "passed" || assembly?.status === "failed") break;
      await Bun.sleep(100);
    }
    requireThat(assembly?.status === "passed", `Final checks did not settle passing: ${JSON.stringify(assembly)}`);
    const qcReady = await waitStage(page, root, "qc", (view) => view.call.kind === "decide" && view.call.accept.enabled);
    const instruments = ["conformance-to-locked-edit", "archive-matches-request", "loudness-measured", "audio-cohesion-rendered-mix", "caption-timing-vs-narration-cues", "text-integrity-titled-windows"];
    const missing = instruments.filter((instrument) => !qcReady.tools.some((row) => row.detail.record.instrument === instrument));
    requireThat(missing.length === 0, `Final checks omitted assembly rows: ${missing.join(", ")}`);
    requireThat(qcReady.tools.some((row) => row.detail.record.instrument === "text-integrity-titled-windows" && row.detail.decides === false),
      "the unarmed text-integrity check was not shown as advisory");
    await callStage(page, stack.local.origin, seed.productionId, root, "qc", "accept");
    await waitStage(page, root, "qc", (view) => view.status.stamp === "passed");
    const lockDeadline = Date.now() + WAIT_MS;
    let produceLocked = false;
    while (Date.now() < lockDeadline) {
      const head = await readStudioHead(stack.local.deps.db, address);
      produceLocked = head !== null && (await loadStudioRun(stack.local.deps.db, address, head)).run.stations.some((station) => station.slug === "produce" && station.status === "locked");
      if (produceLocked) break;
      await Bun.sleep(100);
    }
    requireThat(produceLocked, "the produce station did not lock");
    const firstManifests = await produceManifests(stack, address);
    requireThat(firstManifests.length === 1 && firstManifests[0]!.cutLockDecisionIds.length > 0, "the first produce manifest is missing its cut decision");
    lines.push("final checks: accepted; produce locked");
    leg("first-final-render-and-lock");
    await visit(page, stack.local.origin, seed.productionId, "sound-edit");
    await waitForPlayer(page, "sound-edit");
    await stepAndRead(page, 50);
    await page.locator('.player [data-player="note"]').click();
    await page.locator('.player-note-form input[name="pin"][value="moment"]').check();
    await page.locator(".player-note-form textarea").fill("Change the sound at this moment.");
    const soundPin = page.waitForResponse((item) => new URL(item.url()).pathname === `${root}/stages/sound-edit/notes` && item.request().method() === "POST", { timeout: WAIT_MS });
    await page.locator('.player-note-form [data-player="pin"]').click();
    const soundPinResult = await soundPin;
    const soundNote = await soundPinResult.json() as { noteId?: string };
    requireThat(soundPinResult.status() === 200 && typeof soundNote.noteId === "string", `sound note was refused: ${soundPinResult.status()} ${JSON.stringify(soundNote)}`);
    const reopen = await stageJson<StudioStageView>(page, `${root}/stages/sound-edit`);
    requireThat(reopen.call.kind === "made" && reopen.call.starts?.sendBack?.line.includes("studio charges nothing")
      && reopen.call.startsDigest !== undefined, "Sound edit did not show the price before sending the accepted sound back");
    await callStage(page, stack.local.origin, seed.productionId, root, "sound-edit", "send-back");
    const sentSound = (await readStageCalls(stack.local.deps.db, address, "sound-edit")).at(-1);
    requireThat(sentSound?.call === "send_back", "the sound send-back call was not recorded");
    const soundBudget = await readStudioCallBudget(stack.local.deps.db, address, studioCallBudgetId("stage_call", sentSound.id));
    requireThat(soundBudget?.ceilingMicros === 0, "the sound send-back did not record the confirmed price");
    lines.push("sound reopen: owner saw the connected-assistant price and the send-back recorded its zero call budget");
    const soundWork = await readWork(client, seed.productionId, "sound-edit", "revise");
    const revisedSound = structuredClone(cut.sound);
    revisedSound.placements.L2!.volume = 0.75;
    const soundResult = await submitDocuments(client, soundWork, [{ artifactId: "sound-edit", value: revisedSound }], [{ noteId: soundNote.noteId, body: "Adjusted the narration at the note." }]);
    requireThat(soundResult.result === "candidate", `sound revision was refused: ${JSON.stringify(soundResult)}`);
    await waitStage(page, root, "sound-edit", (view) => view.candidate != null && view.call.kind === "decide" && view.call.accept.enabled);
    await completeRead(client, seed.productionId, "sound-edit");
    await callStage(page, stack.local.origin, seed.productionId, root, "sound-edit", "accept");
    const voidLine = "Made from version 2. Runs again when picture is locked.";
    await waitStage(page, root, "mix", (view) => JSON.stringify(view).includes(voidLine));
    await visit(page, stack.local.origin, seed.productionId, "mix");
    await page.getByText(voidLine, { exact: false }).first().waitFor({ timeout: WAIT_MS });
    const voidView = await readStudioProductionView(stack.local.deps.db, address, seed.release);
    const currentEdit = voidView.state.artifacts.get("edit-decision");
    const currentLock = voidView.state.qualified?.get("locked")?.get("cut");
    requireThat(currentEdit?.revision === 3 && (currentLock === undefined || "unavailable" in currentLock || currentLock.digest !== currentEdit.digest),
      "the sound revision did not void the current picture lock");
    lines.push("void: sound edit version 3 accepted; Mix: Made from version 2. Runs again when picture is locked.");
    leg("sound-revision-and-void");
    await callStage(page, stack.local.origin, seed.productionId, root, "cut", "accept");
    const continuity3 = await pricedContinuityRead(stack, client, address, 3);
    await completeRead(client, seed.productionId, "continuity", continuity3);
    await waitEditorialReadCopy(stack, address, "sound-edit", 3);
    await completeRead(client, seed.productionId, "sound-edit");
    await callStage(page, stack.local.origin, seed.productionId, root, "continuity", "accept");
    await callStage(page, stack.local.origin, seed.productionId, root, "cut-review", "accept");
    leg("v3-reads-and-relock");
    const newMixWork = await readWork(client, seed.productionId, "mix", "make");
    const newMixResult = await submitDocuments(client, newMixWork, [{ artifactId: "mix", value: mix }]);
    requireThat(newMixResult.result === "candidate", `revised mix was refused: ${JSON.stringify(newMixResult)}`);
    const newTitleWork = await readWork(client, seed.productionId, "titles-captions", "make");
    const newTitleSheet = newTitleWork.material.items.find((item) => item.id === "title-sheet")?.value;
    requireThat(newTitleSheet && typeof newTitleSheet === "object" && "names" in newTitleSheet && Array.isArray(newTitleSheet.names), "revised title work has no names");
    const newNames = newTitleSheet.names.filter((item): item is string => typeof item === "string");
    requireThat(newNames.length >= 2, "revised title work has fewer than two names");
    const newTitles = { schemaVersion: 2, titles: {
      first: { text: newNames[0]!, placement: "upper-third", face: "serif", size: "title", fromFrame: 0, toFrame: 45 },
      second: { text: newNames[1]!, placement: "lower-third", face: "sans", size: "credit", fromFrame: 45, toFrame: 90 },
    } };
    const newTitleResult = await submitDocuments(client, newTitleWork, [{ artifactId: "titles", value: newTitles }]);
    requireThat(newTitleResult.result === "candidate", `revised titles were refused: ${JSON.stringify(newTitleResult)}`);
    for (const stageId of ["mix", "titles-captions"]) {
      await waitStage(page, root, stageId, (view) => view.candidate != null && view.call.kind === "decide" && view.call.accept.enabled);
      await callStage(page, stack.local.origin, seed.productionId, root, stageId, "accept");
    }
    await callStage(page, stack.local.origin, seed.productionId, root, "qc", "accept");
    const relockDeadline = Date.now() + WAIT_MS;
    let manifests = await produceManifests(stack, address);
    while (manifests.length < 2 && Date.now() < relockDeadline) {
      await Bun.sleep(100);
      manifests = await produceManifests(stack, address);
    }
    requireThat(manifests.length === 2, `the revised cut did not write a second produce manifest: ${manifests.length}`);
    const revisedManifest = manifests[1]!;
    requireThat(revisedManifest.editDecisionDigest === currentEdit.digest && revisedManifest.editDecisionDigest !== firstManifests[0]!.editDecisionDigest,
      "the second produce manifest did not bind the revised edit");
    requireThat(revisedManifest.cutLockDecisionIds.length > 0 && studioDigest(revisedManifest.cutLockDecisionIds) !== studioDigest(firstManifests[0]!.cutLockDecisionIds),
      "the second produce manifest did not bind the revised cut decision");
    const relocked = await readStudioProductionView(stack.local.deps.db, address, seed.release);
    requireThat(relocked.run?.run.stations.find((station) => station.slug === "deliver")?.units.some((unit) => unit.outputs.includes(studioDigest(revisedManifest.manifest))),
      "Deliver did not receive the revised produce manifest");
    lines.push("reopened cut: owner locked version 3, accepted new Final checks, and Deliver received the second produce cut manifest");
    leg("second-final-render-and-deliver");
    const external = stack.session.nonLoopbackRequests().length + stack.local.vendor.refused();
    requireThat(external === 0, `the lane made ${external} non-loopback requests`);
    lines.push("network: 0 non-loopback requests");
    return lines;
  } catch (error) {
    if (diagnostic) {
      const address = { accountId: diagnostic.accountId, productionId: diagnostic.productionId };
      const release = diagnostic.release;
      const db = stack.local.deps.db;
      const [journal, work, proxy, render, view] = await Promise.all([
        readStudioActJournal(db, address), readAgentWorkIndex(db, address),
        readStudioArtifact(db, { ...address, artifactId: "cut-proxy" }),
        editorialRenderFor(db, address, "cut", 1), readStudioProductionView(db, address, release),
      ]);
      const assemblyActions = await Promise.all((view.run?.evidence ?? [])
        .filter((evidence) => evidence.unitId === "cut" && evidence.gate === "assembly" && evidence.authority === "instrument")
        .map(async (evidence) => {
          const action = await db.get<Action>(hostedActionPath(address.accountId, evidence.evidenceId));
          return { id: evidence.evidenceId, status: action?.status ?? "missing", result: action?.result ?? null };
        }));
      let finalLockDebug: unknown = null;
      if (error instanceof Error && error.message === "the produce station did not lock") {
        const runtime = studioRuntimeOf(stack.local.deps);
        const calls = await Promise.all((["picture", "mix", "titles-captions", "qc"] as const).map(async (stageId) => {
          const binding = await readStageBinding(db, address, loadStudioStageRegistry().byId[stageId], release);
          return { stageId, current: stageCallState(await readStageCalls(db, address, stageId), binding.binding.digest) };
        }));
        const before = { canMake: await canMakeFinal(runtime, address), lock: !!(await finishingLock(runtime, address)).decision,
          status: await db.get(finishingStatusPath(address)), calls };
        let retryError: string | null = null;
        try { await advanceFinalLock(runtime, address); } catch (retry) { retryError = retry instanceof Error ? retry.message : String(retry); }
        const after = await readStudioProductionView(db, address, release);
        finalLockDebug = { before, retryError, afterStatus: await db.get(finishingStatusPath(address)),
          produce: after.run?.run.stations.find((station) => station.slug === "produce") };
      }
      const editorialWork = await Promise.all(work.open.filter((item) => ["cut", "continuity", "sound-edit", "cut-review", "picture", "mix", "titles-captions", "qc"].includes(item.stageId)).map((item) => readAgentWork(db, address, item.workId)));
      const runtime = studioRuntimeOf(stack.local.deps);
      const [accountOpen, executor, visible, price] = await Promise.all([readAgentWorkOpen(db, address.accountId), readAgentExecutor(db, address.accountId),
        listAgentWorkForExecutor(runtime, address.accountId, "assistant"), studioEditorialPriceAwaiting(runtime, address, "continuity")]);
      console.error("l-edit diagnostic", JSON.stringify({ cause: error instanceof Error ? error.stack ?? error.message : String(error), address, journal, work, accountOpen, executor, visible: visible.map((item) => ({ workId: item.workId, stageId: item.stageId, kind: item.kind })), price, editorialWork, proxy: proxy?.revision, render: render && { state: render.state, kind: render.kind, failure: render.failure }, gates: view.evaluation?.graph, assemblyActions, finalLockDebug, completed: lines }));
    }
    throw error;
  } finally {
    try {
      await client?.close();
      if (agent) await revokeProofAgent(agent);
    } finally {
      stack.speech.setToneCues(null);
      restore?.();
      await rm(dir, { recursive: true, force: true });
    }
  }
}
