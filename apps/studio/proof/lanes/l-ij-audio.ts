import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { mkdir } from "node:fs/promises";
import { loadavg } from "node:os";
import { STUDIO_LOUDNESS_STANDARDS } from "../../../../packages/core/src/studio/loudness-standards.ts";
import { advanceEditorial } from "../../../../packages/pipeline/src/hosted/studio/editorial/advance.ts";
import { loopbackFetch } from "../../test/agent-support.ts";
import { connectProofAgent, listProductionWork, openProofMcp } from "../agent.ts";
import { consentInBrowser } from "../consent.ts";
import type { Page } from "playwright";
import { withArtifactScope } from "../../../../packages/core/src/gcs-store.ts";
import { createStudioKieTransport } from "../../../../packages/cli/src/studio/kie-transport.ts";
import { hostedActionPath, type Action } from "../../../../packages/pipeline/src/hosted/production-state.ts";
import { validateProductionPlanAudioV1 } from "../../../../packages/core/src/production-plan-audio-v1.ts";
import { graphStateOf } from "../../../../packages/pipeline/src/hosted/studio/evaluation.ts";
import { studioArtifactCurrency } from "../../../../packages/pipeline/src/hosted/studio/graph.ts";
import { loadStudioArtifacts, readStudioArtifact, writeStudioArtifact } from "../../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { readStudioAnimaticEvidence } from "../../../../packages/pipeline/src/hosted/studio/animatic-record.ts";
import { readStudioProductionView, loadStudioBindingState, recompileStudioPlan } from "../../../../packages/pipeline/src/hosted/studio/controller.ts";
import { loadStudioRun, outstandingStudioActions, readStudioHead } from "../../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { advanceStudio } from "../../../../packages/pipeline/src/hosted/studio/loop.ts";
import { advanceStudioMediaJob, readStudioMediaJob } from "../../../../packages/pipeline/src/hosted/studio/media-jobs.ts";
import { ledgerRights } from "../../../../packages/pipeline/src/hosted/studio/production-rights.ts";
import { STUDIO_GATE_RELEASE } from "../../../../packages/pipeline/src/hosted/studio/release-data.ts";
import { StudioProductionWaiting } from "../../../../packages/pipeline/src/hosted/studio/held-gates.ts";
import { readStudioListeningAcceptance } from "../../../../packages/pipeline/src/hosted/studio/audio/acceptance-order.ts";
import { readStudioCallBudget, studioActionBudgetId } from "../../../../packages/pipeline/src/hosted/studio/call-budget.ts";
import { studioReviewMediaFor } from "../../../../packages/pipeline/src/hosted/studio/review-media.ts";
import { readAgentWork, readAgentWorkIndex } from "../../../../packages/pipeline/src/hosted/studio/agent-records.ts";
import { readStudioAgentCandidate } from "../../../../packages/pipeline/src/hosted/studio/agent-candidates.ts";
import { readStudioActJournal } from "../../../../packages/pipeline/src/hosted/studio/act-journal-store.ts";
import { readStageCalls } from "../../../../packages/pipeline/src/hosted/studio/stage-calls.ts";
import { STUDIO_RECORDING_HELD_LINE, STUDIO_RECORDING_WORK_HELD_DETAIL } from "../../../../packages/pipeline/src/hosted/studio/audio/consent-fence.ts";
import { readAgentExecutor, setAgentExecutor } from "../../../../packages/pipeline/src/hosted/studio/agent-executor.ts";
import { createHostedAgentExecutor } from "../../../../packages/pipeline/src/hosted/studio/agent-hosted.ts";
import { loadStudioAgentTasks } from "../../../../packages/pipeline/src/hosted/studio/agent-instructions.ts";
import { completeStudioAgentOutput } from "../../../../packages/pipeline/src/hosted/studio/agent-reads.ts";
import { readStudioWorkFence } from "../../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import { loadStudioReviewState } from "../../../../packages/pipeline/src/hosted/studio/review.ts";
import { nudgeStudioWork, studioActionAdmitted } from "../../../../packages/pipeline/src/hosted/studio/work-index.ts";
import { advanceStudioListeningRoughAfterAct } from "../../../../packages/pipeline/src/hosted/studio/audio/continuation.ts";
import type { StudioListeningRoughProgress } from "../../../../packages/pipeline/src/hosted/studio/audio/listening-rough.ts";
import { closeStudioRecordingsForTest, openStudioRecordingsForTest, STUDIO_RECORDINGS_CLOSED_LINE, STUDIO_RECORDINGS_CLOSED_WORDS } from "../../../../packages/pipeline/src/hosted/studio/audio/recording-gate.ts";
import { readStudioTranscriptionJobs } from "../../../../packages/pipeline/src/hosted/studio/audio/transcription-work.ts";
import { readStudioTranscripts } from "../../../../packages/pipeline/src/hosted/studio/audio/transcripts.ts";
import { studioExactMoney, type StudioStageView } from "../../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { KIE_OUTPUT_HOST } from "../../../../packages/providers/test/wire-fakes/kie.ts";
import { ELEVENLABS_FAKE_API_KEY } from "../../../../packages/providers/test/wire-fakes/elevenlabs.ts";
import { createGeminiWireFake, GEMINI_FAKE_API_KEY } from "../../../../packages/providers/test/wire-fakes/gemini.ts";
import { geminiUserMessage } from "../../../../packages/providers/test/wire-fakes/text-scenarios.ts";
import { studioRuntimeOf } from "../../server/app.ts";
import { studioFetchPolicy, studioMediaRuntimeOf, studioWorkRuntime } from "../../server/runtime.ts";
import { studioModelPortOf } from "../../server/model-port.ts";
import { studioVault } from "../../server/vault.ts";
import { runProductionWork } from "../../server/work-main.ts";
import { assertPasskey } from "../browser.ts";
import { AUDIO_TITLE, GUEST_ID, proofWav, seedAudioDocuments } from "../fixtures/l-ij-audio.ts";
import type { LaneStack } from "../lanes.ts";
import { addVirtualPasskey, inviteAndSignIn } from "../review-helpers.ts";
import { stageJson } from "../stages.ts";

export const name = "l-ij-audio";

const NOT_NEEDED = [
  ["storyboard", "Audio productions have no storyboard. The recording plan takes its place."],
  ["animatic", "Audio productions have no animatic. The listening review takes its place."],
  ["picture", "Audio productions have no picture to color."],
  ["takes", "Audio productions have no footage. Recording takes its place."],
  ["shot-review", "Audio productions have no shots to review. Each recording is checked at Recording."],
  ["direction-book", "Audio productions have no picture to direct. The sound follows the creative directions."],
] as const;

type Work = { readonly workId: string; readonly stageId: string; readonly kind: string; readonly claimed: boolean };
type Bound = { readonly workId: string; readonly challengeId: string; readonly material: { readonly items: readonly { readonly id: string; readonly digest: string; readonly kind: string; readonly value?: unknown }[] }; readonly media: readonly { readonly id: string; readonly digest: string }[] };

async function tool(client: Client, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const answer = await client.callTool({ name, arguments: args });
  if (!Array.isArray(answer.content)) throw new Error(`${name} returned no content`);
  const text = answer.content.filter((item: unknown): item is { type: "text"; text: string } => typeof item === "object" && item !== null && Reflect.get(item, "type") === "text" && typeof Reflect.get(item, "text") === "string").map((item) => item.text).join("");
  const data = JSON.parse(text || "{}") as Record<string, unknown>;
  if (answer.isError) throw new Error(`${name} refused: ${JSON.stringify(data)}`);
  return data;
}

async function readWork(client: Client, productionId: string, stageId: string, kind: string): Promise<Bound> {
  const started = Date.now(), end = started + 120_000;
  let seen: unknown;
  try {
    while (Date.now() < end) {
      seen = await listProductionWork(client, productionId);
      const work = ((seen as { items?: Work[] }).items ?? []).find((item) => item.stageId === stageId && item.kind === kind && !item.claimed);
      if (work) {
        try { return await tool(client, "studio_work_read", { workId: work.workId }) as unknown as Bound; }
        catch (error) {
          // The copy a read needs may still be in the making: the work is held and offered again, so ask again.
          if (!String(error).includes("review_not_ready") || Date.now() > end - 1000) throw new Error(`${stageId} ${kind} read refused: ${String(error)}; work=${JSON.stringify(work)}`);
          await Bun.sleep(1000);
          continue;
        }
      }
      await Bun.sleep(100);
    }
    throw new Error(`no ${stageId} ${kind} work: ${JSON.stringify(seen)}`);
  } finally {
    const seconds = (Date.now() - started) / 1000;
    if (seconds > 5) console.log(`wait readWork ${stageId} ${kind}: ${seconds.toFixed(3)}s loadavg1=${loadavg()[0]}`);
  }
}

async function submitDocuments(client: Client, bound: Bound, docs: readonly { artifactId: string; value: unknown }[]): Promise<Record<string, unknown>> {
  return tool(client, "studio_work_submit", {
    workId: bound.workId, challengeId: bound.challengeId,
    documents: docs.map(({ artifactId, value }) => ({ artifactId, operations: [{ op: "set", path: "", from: null, before: null, value }] })),
    expectedEffects: ["The suggested cut from the cut sheet is placed."], answers: [],
  });
}

/** Set by the run: what the store says about the currency of the artifacts a stage waits on, so a stage that never becomes ready names why. */
let diagnoseStore: (() => Promise<string>) | null = null;

async function waitStage(page: Page, root: string, stageId: string, condition: (view: StudioStageView) => boolean): Promise<StudioStageView> {
  const started = Date.now(), end = started + 120_000;
  let view: StudioStageView | undefined;
  try {
    while (Date.now() < end) {
      view = await stageJson<StudioStageView>(page, `${root}/stages/${stageId}`);
      if (condition(view)) return view;
      await Bun.sleep(300);
    }
    throw new Error(`${stageId} did not become ready: ${JSON.stringify({ status: view?.status, call: view?.call, candidate: view?.candidate })}; ${diagnoseStore === null ? "" : await diagnoseStore()}`);
  } finally {
    const seconds = (Date.now() - started) / 1000;
    if (seconds > 5) console.log(`wait waitStage ${stageId}: ${seconds.toFixed(3)}s loadavg1=${loadavg()[0]}`);
  }
}

function requireThat(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

async function post(page: Page, path: string, body: unknown): Promise<{ status: number; body: unknown }> {
  return page.evaluate(async ({ target, data }) => {
    const session = await (await fetch("/auth/session")).json() as { csrfToken: string };
    const response = await fetch(target, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json", "x-csrf-token": session.csrfToken }, body: JSON.stringify(data) });
    return { status: response.status, body: await response.json() };
  }, { target: path, data: body });
}

async function getJson(page: Page, path: string): Promise<{ status: number; body: unknown }> {
  return page.evaluate(async (target) => {
    const response = await fetch(target, { credentials: "same-origin", headers: { accept: "application/json" } });
    return { status: response.status, body: await response.json().catch(() => null) };
  }, path);
}

async function putRecording(page: Page, path: string, bytes: Uint8Array): Promise<{ status: number; body: { error?: string; line?: string } }> {
  return page.evaluate(async ({ target, data }) => {
    const session = await (await fetch("/auth/session")).json() as { csrfToken: string };
    const response = await fetch(target, { method: "PUT", credentials: "same-origin", headers: { accept: "application/json", "content-type": "audio/wav", "x-csrf-token": session.csrfToken }, body: new Uint8Array(data) });
    return { status: response.status, body: await response.json() };
  }, { target: path, data: Array.from(bytes) });
}

/** Closed, as the deployed studio is: a new take is refused on the route and the page offers no way to add one. */
async function closedUploadLeg(stack: LaneStack, productionId: string, wav: { readonly bytes: Uint8Array; readonly hex: string }, lines: string[]): Promise<void> {
  const { page } = stack.session;
  const db = stack.local.deps.db;
  const address = { accountId: stack.accountId, productionId };
  const root = `/api/studio/productions/${encodeURIComponent(productionId)}`;
  closeStudioRecordingsForTest(db);
  await page.goto(`${stack.local.origin}/studio/${encodeURIComponent(productionId)}/voice`, { waitUntil: "load" });
  await page.waitForSelector('main[data-screen="voice"][data-ready="true"]');
  const text = await page.locator(".stage-made").innerText();
  requireThat(text.includes(STUDIO_RECORDINGS_CLOSED_LINE), `closed Recording page did not show its line: ${text.slice(0, 400)}`);
  requireThat(await page.locator('.stage-made input[type="file"]').count() === 0 && await page.getByRole("button", { name: /Add the file|Replace the file/ }).count() === 0, "closed Recording page still offered an upload");
  const refused = await putRecording(page, `${root}/recordings/R01/files/sha256/${wav.hex}`, wav.bytes);
  requireThat(refused.status === 409 && refused.body.error === "recordings_closed" && refused.body.line === STUDIO_RECORDINGS_CLOSED_LINE, `closed upload was not refused: ${JSON.stringify(refused)}`);
  const rt = studioRuntimeOf(stack.local.deps);
  const written = {
    recordings: (await loadStudioArtifacts(db, address, ["recording", "recording-set"])).length,
    consent: (await ledgerRights(db, address)).filter((use) => use.scopeId === "R01").length,
    jobs: Object.keys((await readStudioTranscriptionJobs(db, address))?.jobs ?? {}).length,
    stored: rt.media === undefined ? null : await rt.media.store.stat(address, `sha256:${wav.hex}`),
  };
  requireThat(written.recordings === 0 && written.consent === 0 && written.jobs === 0 && written.stored === null, `a refused closed upload left records: ${JSON.stringify(written)}`);
  lines.push(`recording closed: the page shows "${STUDIO_RECORDINGS_CLOSED_LINE}" with no upload, and the PUT returned 409 recordings_closed with nothing written`);
}

/** Recording closes again over a store that already holds a take: every surface that uses it holds it. */
async function closedTakeLeg(stack: LaneStack, productionId: string, hex: string, lines: string[]): Promise<void> {
  const { page } = stack.session;
  const db = stack.local.deps.db;
  const root = `/api/studio/productions/${encodeURIComponent(productionId)}`;
  closeStudioRecordingsForTest(db);
  for (const id of ["voice", "pages"] as const) {
    const view = await stageJson<StudioStageView>(page, `${root}/stages/${id}`);
    const line = id === "voice" ? STUDIO_RECORDINGS_CLOSED_LINE : STUDIO_RECORDINGS_CLOSED_WORDS;
    requireThat(view.status.stamp === "held" && view.status.line === line && view.call.kind === "waiting", `${id} did not hold the take while recording is closed: ${JSON.stringify(view.status)}`);
    if (id === "voice") {
      const blocks = view.made.kind === "document" ? view.made.blocks : [];
      requireThat(blocks.some((block) => block.type === "read" && block.text === STUDIO_RECORDINGS_CLOSED_LINE)
        && blocks.some((block) => block.type === "table" && block.rows.some((row) => row[0] === "R01" && row[1] === "Held"))
        && !blocks.some((block) => block.type === "uploads"), `the held Recording page lost its closure line or take rows: ${JSON.stringify(view.made)}`);
      await page.goto(`${stack.local.origin}/studio/${encodeURIComponent(productionId)}/voice`, { waitUntil: "load" });
      await page.waitForSelector('main[data-screen="voice"][data-ready="true"]');
      const text = await page.locator(".stage-made").innerText();
      requireThat(text.includes(STUDIO_RECORDINGS_CLOSED_LINE) && text.includes("Held") && await page.locator('.stage-made input[type="file"]').count() === 0, `the held Recording page did not show the closure line and take status: ${text.slice(0, 300)}`);
    }
  }
  const media = await getJson(page, `${root}/library/media/${hex}?${new URLSearchParams({ artifact: "recording/R01/1", revision: "1" })}`);
  requireThat(media.status === 404, `the held take was served: http ${media.status}`);
  const library = await getJson(page, `${root}/library`);
  const rows = (library.body as { items?: { artifactId: string; held: string | null; details: string[]; media: unknown }[] }).items ?? [];
  const row = rows.find((item) => item.artifactId === "recording/R01/1");
  requireThat(library.status === 200 && row !== undefined && row.held === "recordings_closed" && row.media === null && row.details.includes("Held until recording opens"), `the Library row did not read Held until recording opens: ${JSON.stringify(row)}`);
  const transcripts = await readStudioTranscripts(db, { accountId: stack.accountId, productionId });
  requireThat(transcripts.length === 1 && "withheld" in transcripts[0]! && transcripts[0].withheld === "recordings_closed", `the transcript was not held: ${JSON.stringify(transcripts)}`);
  lines.push("recording closed over a stored take: Recording keeps its closure line and Held take rows and Pages holds with the closed words, the media route is 404, the Library row reads Held until recording opens, and the transcript is withheld");
  openStudioRecordingsForTest(db);
}

export async function createPodcast(page: Page, origin: string, lane: string): Promise<string> {
  await page.goto(`${origin}/studio/new`, { waitUntil: "load" });
  await page.waitForSelector('main[data-screen="new"][data-ready="true"]');
  await page.fill("#new-title", AUDIO_TITLE);
  await page.selectOption("#new-for", { label: "A new client" });
  await page.fill("#new-client-name", `Audio proof client (${lane})`);
  await page.getByLabel("A new project").check();
  await page.selectOption("#new-part-kind", "series");
  await page.fill("#new-part-name", "Audio proof series");
  await page.selectOption("#new-form", "podcast");
  requireThat(await page.inputValue("#new-medium") === "audio", "Podcast did not select sound only");
  await page.selectOption("#new-story", "documentary/interview");
  await page.fill("#new-ask", "Record a conversation about the second attempt.");
  await page.click('form[data-action="create"] button[type="submit"]');
  try {
    await page.waitForURL(/\/studio\/[^/]+\/brief$/, { timeout: 20_000 });
  } catch (error) {
    const status = await page.locator("#new-status").textContent({ timeout: 1_000 }).catch(() => null);
    throw new Error(`${lane}: podcast did not open its brief: url=${page.url()} status=${JSON.stringify(status)}: ${String(error)}`);
  }
  await page.waitForSelector('main[data-screen="brief"][data-ready="true"]');
  return decodeURIComponent(new URL(page.url()).pathname.split("/")[2]!);
}

async function decide(page: Page, root: string, id: string): Promise<{ ok: boolean; passkey: boolean; detail: string }> {
  const view = await stageJson<StudioStageView>(page, `${root}/stages/${id}`);
  if (view.call.kind !== "decide" || !view.call.accept.enabled) return { ok: false, passkey: false, detail: JSON.stringify(view.call) };
  // A current assistant candidate must be named, as the page does; without it the route refuses with not_eligible.
  const named = view.candidate == null ? {} : { candidate: { candidateId: view.candidate.candidateId, viewDigest: view.candidate.viewDigest } };
  const starts = view.call.startsDigest === undefined ? {} : { startsDigest: view.call.startsDigest };
  if (!view.call.accept.passkey) {
    const recorded = await post(page, `${root}/stages/${id}/calls`, { viewDigest: view.viewDigest, ...starts, call: "accept", ...named });
    return { ok: recorded.status === 200, passkey: false, detail: JSON.stringify(recorded) };
  }
  const prepared = await post(page, `${root}/stages/${id}/calls/prepare`, { viewDigest: view.viewDigest, ...starts, call: "accept", ...named });
  const challenge = prepared.body as { challengeId?: unknown; webAuthnChallenge?: unknown; candidate?: unknown };
  if (prepared.status !== 200 || typeof challenge.challengeId !== "string" || typeof challenge.webAuthnChallenge !== "string") return { ok: false, passkey: true, detail: JSON.stringify(prepared) };
  const assertion = await assertPasskey(page, challenge.webAuthnChallenge);
  const recorded = await post(page, `${root}/stages/${id}/calls/record`, { challengeId: challenge.challengeId, response: assertion, ...(challenge.candidate === undefined ? {} : { candidate: challenge.candidate }) });
  return { ok: recorded.status === 200, passkey: true, detail: JSON.stringify(recorded) };
}

async function configureFakes(stack: LaneStack, productionId: string): Promise<void> {
  const { page } = stack.session;
  for (const [provider, key] of [["elevenLabs", ELEVENLABS_FAKE_API_KEY], ["atlasCloud", "atlas-lane-fixture-key"], ["kie", "kie-lane-fixture-key"], ["gemini", GEMINI_FAKE_API_KEY]] as const) {
    await page.goto(`${stack.local.origin}/account/providers/${provider}`, { waitUntil: "load" });
    await page.waitForSelector('main[data-screen="provider"][data-ready="true"]');
    const form = `form[data-action="save-key"][data-provider="${provider}"]`;
    const response = page.waitForResponse((item) => new URL(item.url()).pathname === "/account/keys/save" && item.request().method() === "POST");
    await page.fill(`${form} input[name="key"]`, key);
    await page.click(`${form} button[type="submit"]`);
    requireThat((await response).status() === 200, `${provider} fake key was refused`);
  }
  await page.goto(`${stack.local.origin}/account/limits?${new URLSearchParams({ productionId })}`, { waitUntil: "load" });
  await page.waitForSelector('main[data-screen="limits"][data-ready="true"]');
  await page.fill("#limits-production-budget", "2");
  for (const id of ["scratch-narration", "temp-score", "model-review"]) await page.fill(`#limits-cap-${id}`, "1");
  await page.click('form[data-action="save-limits"] button[type="submit"]');
  await page.waitForFunction(() => document.querySelector("#limits-status")?.textContent === "Limits saved.");
}

/** The hosted executor and its budget run against a deterministic Gemini wire, never a model. */
async function reviewAudioPlan(stack: LaneStack, productionId: string, shownPrice: string): Promise<string> {
  const db = stack.local.deps.db;
  const address = { accountId: stack.accountId, productionId };
  const rt = studioRuntimeOf(stack.local.deps);
  const index = await readAgentWorkIndex(db, address);
  const entries = await Promise.all(index.open.map((entry) => readAgentWork(db, address, entry.workId)));
  const work = entries.find((entry) => entry?.stageId === "script-review" && entry.subject?.kind === "gate");
  requireThat(work?.subject?.kind === "gate", `plan gate work missing: ${JSON.stringify(entries)}`);
  const gateId = work.subject.actionId;
  const fake = createGeminiWireFake({ answerText: JSON.stringify({ outcome: "no_concerns", text: "The recordings and lines are present.", evidence: [] }) });
  const executor = createHostedAgentExecutor({
    port: studioModelPortOf(fake.fetch),
    keys: (accountId, provider, revision) => provider === "gemini" ? studioVault(stack.local.deps).retrieveForWorker({ accountId }, provider, revision) : Promise.resolve(null),
    readInput: async () => { throw new Error("the audio plan is a document, not media"); },
  });
  const tasks = loadStudioAgentTasks();
  await runProductionWork({ ...rt, agentExecutor: executor }, address, {
    taskFor: (stage) => stage === "script-review" ? tasks[stage] : null,
    complete: completeStudioAgentOutput,
    scheduleRenewal: () => () => undefined,
  });
  const after = await readAgentWork(db, address, work.workId);
  const gate = await db.get<Action>(hostedActionPath(address.accountId, gateId));
  const budgetId = gate === null ? null : await studioActionBudgetId(db, address, gate);
  const budget = budgetId === null ? null : await readStudioCallBudget(db, address, budgetId);
  requireThat(after?.state === "done" && gate?.status === "succeeded" && budget !== null && budget.ceilingMicros !== null
    && budget.committedMicros > 0 && fake.generations.length === 1 && shownPrice.includes(`at most ${studioExactMoney(budget.ceilingMicros)}`),
    `hosted plan gate did not complete under the shown finite budget: ${JSON.stringify({ work: after, gate, budget, sends: fake.generations.length, shownPrice })}`);
  const message = geminiUserMessage(fake.generations[0]!.body);
  requireThat(message !== null, "the fake agent received no plan material");
  const data = JSON.parse(message) as { material?: { items?: { kind?: string; value?: unknown }[] } };
  const subject = data.material?.items?.find((item) => item.kind === "subject");
  const checked = validateProductionPlanAudioV1(subject?.value);
  requireThat(checked.valid && checked.plan, `audio plan read is invalid: ${JSON.stringify(checked.failures)}`);
  const plan = checked.plan;
  const recordings = new Set(plan.recordings.map((item) => item.id));
  const cast = new Set(plan.cast.map((item) => item.id));
  requireThat(plan.recordings.length === 2 && plan.lines.length === 2 && plan.lines.every((line) => recordings.has(line.recordingId) && cast.has(line.speakerId)), "the fake agent did not receive the two recordings and their assigned lines");
  return `finite ceiling ${budget.ceilingMicros} microdollars, ${budget.committedMicros} committed`;
}

async function screenshotStages(stack: LaneStack, productionId: string, lines: string[]): Promise<void> {
  const { page } = stack.session;
  const directory = "/tmp/w4-audio-shots";
  await mkdir(directory, { recursive: true });
  for (const id of ["people", "shot-plan", "screening", "voice"] as const) {
    for (const size of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(size);
      await page.goto(`${stack.local.origin}/studio/${encodeURIComponent(productionId)}/${id}`, { waitUntil: "load" });
      try {
        await page.waitForSelector('main[data-ready="true"]');
      } catch (error) {
        const body = await page.locator("body").innerText().catch(() => "");
        throw new Error(`${id} at ${size.width}px did not become ready: ${body.slice(0, 800)} (${error instanceof Error ? error.message : String(error)})`);
      }
      const screen = await page.locator("main").getAttribute("data-screen");
      requireThat(screen === id, `${id} rendered as ${screen ?? "unknown"} at ${size.width}px`);
      if (id === "people") {
        const visible = await page.locator("#consent-guest").waitFor({ state: "visible", timeout: 5_000 }).then(() => true, () => false);
        requireThat(visible, `guest consent form is not visible at ${size.width}px`);
        {
          const measurements = await page.locator("#consent-guest").evaluate((field) => {
            const form = field.closest("form");
            if (form === null) return null;
            const bounds = form.getBoundingClientRect();
            return { width: bounds.width, scroll: form.scrollWidth, client: form.clientWidth };
          });
          requireThat(measurements !== null && measurements.scroll <= measurements.client + 1, `guest consent form overflow at ${size.width}px: ${JSON.stringify(measurements)}`);
          lines.push(`guest consent form visible without horizontal overflow at ${size.width}px`);
        }
      }
      await page.screenshot({ path: `${directory}/${id}-${size.width}.png`, fullPage: true });
    }
    lines.push(`${id} rendered at desktop and mobile widths`);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}

/** What a leg that continues from the locked podcast is given: the lane's stack, the production, and the runtime the lane drove it with. */
export interface AudioLockedWorld {
  readonly stack: LaneStack;
  readonly productionId: string;
  readonly address: { readonly accountId: string; readonly productionId: string };
  readonly root: string;
}
export type AfterAudioLock = (world: AudioLockedWorld) => Promise<readonly string[]>;

async function runAudio(stack: LaneStack, lane: string, afterLock?: AfterAudioLock): Promise<readonly string[]> {
  const lines: string[] = [];
  const { page } = stack.session;
  await addVirtualPasskey(page);
  const productionId = await createPodcast(page, stack.local.origin, lane);
  const address = { accountId: stack.accountId, productionId };
  const db = stack.local.deps.db;
  const root = `/api/studio/productions/${encodeURIComponent(productionId)}`;
  diagnoseStore = async () => {
    const state = (await readStudioProductionView(db, address, STUDIO_GATE_RELEASE())).state;
    return ["recording-set", "timeline", "sound-edit", "edit-decision", "cut-proxy", "captions", "program-mix"].map((id) => {
      const held = state.artifacts.get(id);
      const currency = studioArtifactCurrency(graphStateOf(state), id);
      return `${id}@${held?.revision ?? "-"} current=${currency.current}${currency.reasons.length ? ` (${currency.reasons.join("; ").slice(0, 200)})` : ""}`;
    }).join(" | ");
  };
  stack.providers.setAddress(address);
  await seedAudioDocuments(db, address);
  const route = await readStudioArtifact(db, { ...address, artifactId: "routing/class/temp-score" });
  await writeStudioArtifact(db, {
    ...address, artifactId: "routing/class/temp-score", type: "routing", baseRevision: route?.pointer.revision ?? null,
    content: {
      schemaVersion: 1, scope: { kind: "class", operationClass: "temp-score" }, rules: {
        permitted: [{ provider: "kie", model: "suno/v6" }], mode: "pinned", pin: { provider: "kie", model: "suno/v6" }, fallback: false, estimates: false,
      }
    }, author: { kind: "person", accountId: stack.accountId }, origin: "human_edit", summary: "Use the local KIE music wire for this proof.",
    lineage: { from: "human_input" },
  });
  const modelRoute = await readStudioArtifact(db, { ...address, artifactId: "routing/class/model-review" });
  await writeStudioArtifact(db, {
    ...address, artifactId: "routing/class/model-review", type: "routing", baseRevision: modelRoute?.pointer.revision ?? null,
    content: {
      schemaVersion: 1, scope: { kind: "class", operationClass: "model-review" }, rules: {
        permitted: [{ provider: "gemini", model: "gemini-3.5-flash-lite" }], mode: "pinned", pin: { provider: "gemini", model: "gemini-3.5-flash-lite" }, fallback: false, estimates: false,
      }
    }, author: { kind: "person", accountId: stack.accountId }, origin: "human_edit", summary: "Use the local Gemini wire for this proof.", lineage: { from: "human_input" },
  });
  const compiled = await recompileStudioPlan(db, address);
  requireThat(compiled.failures.length === 0, `audio plan failed to compile: ${JSON.stringify(compiled.failures)}`);
  const released = STUDIO_GATE_RELEASE().instruments["audio-plan-preflight"];
  requireThat(released?.implementationDigest && released.controls.document, "the audio plan check has no released implementation and document controls");
  const rt = studioRuntimeOf(stack.local.deps);
  const advance = await advanceStudio(db, address, { ...rt, release: STUDIO_GATE_RELEASE() });
  lines.push(`audio plan compiled; audio-plan-preflight uses its released document controls; advancement: ${JSON.stringify(advance.waiting)}`);
  await configureFakes(stack, productionId);
  // Review eligibility is captured when the listening version opens.
  const screener = await inviteAndSignIn({ ...stack, productionId }, "screener");
  try {
    await addVirtualPasskey(screener.session.page);

    const missing: string[] = [];
    for (const [id, sentence] of NOT_NEEDED) {
      const view = await stageJson<StudioStageView>(page, `${root}/stages/${id}`);
      if (view.call.kind !== "not_applicable" || view.call.text !== sentence) missing.push(`${id}: ${JSON.stringify(view.call)}`);
    }
    requireThat(missing.length === 0, `sound-only exclusions: ${missing.join("; ")}`);
    lines.push("Storyboard, Animatic, Color, Takes, Shot review and Look & direction say Not needed");

    const transitions = await stageJson<StudioStageView>(page, `${root}/stages/bridges`);
    const transitionText = transitions.made.kind === "document" || transitions.made.kind === "table" || transitions.made.kind === "player"
      ? transitions.made.blocks.flatMap((block) => block.type === "list" ? block.items : []).join(" ") : "";
    requireThat(transitionText.includes("R01 to R02: the next voice starts 1.5 seconds early"), `Transitions did not show the J-cut: ${transitionText || transitions.made.kind}`);
    lines.push("transitions: R01 to R02: the next voice starts 1.5 seconds early");

    const shownPlan = await stageJson<StudioStageView>(page, `${root}/stages/shot-plan`);
    const planPrice = shownPlan.call.kind === "decide" ? shownPlan.call.starts?.accept?.line : null;
    requireThat(typeof planPrice === "string" && planPrice.includes("at most $"), `recording plan showed no bounded price: ${JSON.stringify(shownPlan.call)}`);
    const greenlight = await decide(page, root, "shot-plan");
    const planView = await stageJson<StudioStageView>(page, `${root}/stages/shot-plan`);
    requireThat(planView.next?.id === "bridges" && (planView.call.kind !== "made" || planView.call.next?.id === "bridges"), `Recording plan does not lead to Transitions: ${JSON.stringify({ next: planView.next, call: planView.call })}`);
    const planReview = await loadStudioReviewState(db, address);
    const approvedPlan = planReview.versions.some((record) => record.version.stage === "plan" && record.decisions.some((decision) => decision.decision === "approve"));
    requireThat(greenlight.ok && greenlight.passkey && approvedPlan && planView.call.kind === "made" && planView.call.outcome === "accepted", `recording plan greenlight failed: ${greenlight.detail}; view=${JSON.stringify(planView.call)}; plan approval=${approvedPlan}`);
    lines.push("recording plan accepted with a passkey: greenlight, human stage plan");

    let roughPrice: string | null = null;
    for (const id of ["pages", "bridges"] as const) {
      const shown = await stageJson<StudioStageView>(page, `${root}/stages/${id}`);
      if (id === "bridges" && shown.call.kind === "decide") roughPrice = shown.call.starts?.accept?.line ?? null;
      const result = await decide(page, root, id);
      requireThat(result.ok, `${id} acceptance failed: ${result.detail}`);
    }

    const acceptance = await readStudioListeningAcceptance(db, address);
    const roughBudget = acceptance?.budgetId ? await readStudioCallBudget(db, address, acceptance.budgetId) : null;
    requireThat(acceptance?.stageId === "bridges" && roughBudget?.ceilingMicros !== null && roughBudget?.ceilingMicros !== undefined
      && roughPrice?.includes(`at most ${studioExactMoney(roughBudget.ceilingMicros)}`), `listening rough did not record its displayed price: ${JSON.stringify({ acceptance, roughBudget, roughPrice })}`);
    lines.push(`listening rough accepted at its shown ceiling: ${roughPrice}`);
    const pending = await outstandingStudioActions(db, address);
    requireThat(pending.some((action) => action.kind === "studio.gate" && typeof action.payload === "object" && action.payload !== null
      && !Array.isArray(action.payload) && action.payload.authority === "agent" && action.payload.gate === "plan"),
      `plan agent gate is not pending: ${JSON.stringify(pending)}`);
    const result = await reviewAudioPlan(stack, productionId, planPrice);
    lines.push(`plan read: deterministic hosted agent passed, ${result}; no model judged the plan`);
    // A screener cannot authorize paid follow-on work whose price their page does not show.
    const executor = await readAgentExecutor(db, address.accountId);
    await setAgentExecutor(rt, address, { person: { kind: "person", accountId: address.accountId }, executor: "assistant", expectedRevision: executor.revision });

    const workLog: string[] = [];
    const baseWork = studioWorkRuntime(stack.local.deps, rt, { log: (line) => workLog.push(line) });
    // The real server holds KIE music before send: its result host is not verified. The lane alone supplies a
    // closed wire-fake route so the generated music and renderer can exercise the rest of the sound workflow.
    requireThat(studioFetchPolicy({ provider: "kie", model: "suno/v6", operationClass: "temp-score" }, "kie.music") === null, "KIE music unexpectedly has a real server fetch policy");
    lines.push("not proven: the real KIE temp-score result route is unavailable; the listening rough uses a loopback wire fake");
    const work: typeof baseWork = {
      ...baseWork,
      async stepMedia(target, actionId, untilMs, expectedEpoch) {
        const action = await db.get<Action>(hostedActionPath(target.accountId, actionId));
        const payload = action?.payload as { operationClass?: unknown } | null;
        if (payload?.operationClass !== "temp-score") return baseWork.stepMedia(target, actionId, untilMs, expectedEpoch);
        if (!action || !await studioActionAdmitted(db, target, action, expectedEpoch ?? null)) return "nothing";
        const transport = createStudioKieTransport({ fetch: stack.local.deps.vendorFetch });
        const instance = studioMediaRuntimeOf(stack.local.deps, rt, target, actionId, "audio-proof-music");
        return (await advanceStudioMediaJob(db, target, actionId, {
          ...instance, transport, expectedWorkEpoch: expectedEpoch ?? null, claimDeadlineMs: untilMs,
          withClaimScope: (lease, fn) => withArtifactScope({ untilMs: lease.expiresAtMs - rt.maxClockSkewMs }, fn),
          async downloadMedia(endpointId, url) {
            const parsed = new URL(url);
            requireThat(endpointId === "kie.music" && parsed.protocol === "https:" && parsed.hostname === KIE_OUTPUT_HOST
              && /^\/outputs\/kie-fake-task-[0-9]+\.mp3$/.test(parsed.pathname) && !parsed.search && !parsed.hash,
              `unexpected fake music result URL: ${url}`);
            const response = await stack.local.deps.vendorFetch(url, { redirect: "error" });
            const mediaType = response.headers.get("content-type")?.split(";")[0] ?? "";
            const bytes = new Uint8Array(await response.arrayBuffer());
            requireThat(response.ok && mediaType === "audio/mpeg" && bytes.length > 0 && bytes.length <= 4 * 1024 * 1024, "fake music result failed its media bounds");
            return { bytes, mediaType };
          },
        }).catch((error: unknown) => { workLog.push(`music job failed: ${error instanceof Error ? error.message : String(error)}`); throw error; })).kind;
      },
    };
    const epoch = (await readStudioWorkFence(db, address)).epoch;
    let rough = await readStudioArtifact(db, { ...address, artifactId: "animatic" });
    let roughProgress: StudioListeningRoughProgress | null = null;
    if (greenlight.ok && approvedPlan) for (let i = 0; i < 40 && rough === null; i++) {
      const nudged = await nudgeStudioWork(work, address, { budgetMs: 60_000 });
      workLog.push(JSON.stringify(nudged));
      rough = await readStudioArtifact(db, { ...address, artifactId: "animatic" });
      if (rough !== null) break;
      if (roughProgress?.kind === "queued") {
        const settled = await readStudioMediaJob(db, address, roughProgress.actionId);
        if (settled.state === "held" || settled.state === "failed") {
          roughProgress = { kind: "held", detail: JSON.stringify(settled) };
          break;
        }
      }
      try {
        roughProgress = await advanceStudioListeningRoughAfterAct(rt, address, { kind: "commission" }, epoch);
      } catch (error) {
        if (!(error instanceof StudioProductionWaiting)) throw error;
        workLog.push(`waiting for busy slot: ${JSON.stringify((await outstandingStudioActions(db, address)).map(({ id, kind, status, result }) => ({ id, kind, status, result })))}`);
        await Bun.sleep(100);
        continue;
      }
      if (roughProgress?.kind === "held") break;
      if (roughProgress === null) await Bun.sleep(100);
      rough = await readStudioArtifact(db, { ...address, artifactId: "animatic" });
    }
    const afterSources = await loadStudioBindingState(db, address);
    const clips = ["scratch-narration/L01", "scratch-narration/L02", "scratch-narration/R01-place", "scratch-narration/R02-place"];
    requireThat(clips.every((id) => afterSources.artifacts.has(id)) && stack.providers.elevenLabs.generations.length >= 4, "four scratch-voice clips were not generated");
    requireThat(rough !== null && stack.providers.kie.jobs().some((job) => job.model === "ai-music-api/generate"),
      `listening rough or fake music missing: ${JSON.stringify(roughProgress)}; pending=${JSON.stringify(await outstandingStudioActions(db, address))}; work=${workLog.join("; ")}`);
    lines.push("four scratch-voice clips and a temporary score made through provider wire fakes");
    {
      let screeningView = await stageJson<StudioStageView>(page, `${root}/stages/screening`);
      for (let i = 0; i < 120 && !(screeningView.made.kind === "player" && screeningView.made.player.state === "ready"); i++) {
        await Bun.sleep(100);
        screeningView = await stageJson<StudioStageView>(page, `${root}/stages/screening`);
      }
      requireThat(screeningView.made.kind === "player" && screeningView.made.player.state === "ready", `listening review was not prepared: ${JSON.stringify(screeningView.made)}`);
      let screenerView = await stageJson<StudioStageView>(screener.session.page, `${root}/stages/screening`);
      for (let i = 0; i < 200 && screenerView.call.kind !== "decide"; i++) {
        if (i % 5 === 0) await nudgeStudioWork(work, address, { budgetMs: 60_000 });
        await Bun.sleep(100);
        screenerView = await stageJson<StudioStageView>(screener.session.page, `${root}/stages/screening`);
      }
      requireThat(screenerView.call.kind === "decide", `the listening screening did not open: ${JSON.stringify(screenerView.call)}`);
      const call = await decide(screener.session.page, root, "screening");
      const evidence = await readStudioAnimaticEvidence(db, address, rough.revision.revision, rough.revision.digest);
      const source = evidence?.audio?.reviewSource;
      const fourLines = source?.markers.length === 4 && source.programs.length > 0 && source.programs.every((program) => program.mediaType.startsWith("audio/"));
      requireThat(call.ok && call.passkey && fourLines, `listening review approval or evidence failed: ${JSON.stringify({ call, markers: source?.markers.length, programs: source?.programs })}`);
      lines.push("listening rough made: 2 recordings, 4 lines, sound only; approved for production");
      requireThat(screener.session.nonLoopbackRequests().length === 0, "the screener browser made a non-loopback request");
    }

    const head = await readStudioHead(db, address);
    const run = head === null ? null : await loadStudioRun(db, address, head);
    const intent = run?.run.stations.find((station) => station.slug === "intent");
    const produce = run?.run.stations.find((station) => station.slug === "produce");
    const units = produce?.units.map((unit) => unit.id).sort() ?? [];
    const locked = intent?.status === "locked" && JSON.stringify(units) === JSON.stringify(["audio", "cut"]);
    requireThat(locked, `intent did not lock (intent=${intent?.status ?? "absent"}, units=${units.join(",") || "none"})`);
    lines.push("intent locked with no shots: units audio, cut");
    if (locked) {
      const wav = await proofWav();
      await closedUploadLeg(stack, productionId, wav, lines);
      openStudioRecordingsForTest(db);
      await page.goto(`${stack.local.origin}/studio/${encodeURIComponent(productionId)}/voice`, { waitUntil: "load" });
      await page.waitForSelector('main[data-screen="voice"][data-ready="true"]');
      const inputs = page.locator('.stage-made input[type="file"]');
      requireThat(await inputs.count() === 2, "Recording did not offer one upload input per recording");
      const put = async (recordingId = "R01", file = wav) => {
        const answer = page.waitForResponse((response) => new URL(response.url()).pathname === `${root}/recordings/${recordingId}/files/sha256/${file.hex}` && response.request().method() === "PUT", { timeout: 120_000 });
        await inputs.nth(recordingId === "R01" ? 0 : 1).setInputFiles({ name: "recording.wav", mimeType: "audio/wav", buffer: Buffer.from(file.bytes) });
        const response = await answer;
        return { status: response.status(), body: await response.json() as { error?: string; line?: string } };
      };
      const refused = await put();
      requireThat(refused.status === 409 && refused.body.error === "consent_missing" && refused.body.line === "Ana Ruiz has no consent on record for this recording. Add their consent in the shared library first.", `missing consent refusal: ${JSON.stringify(refused)}`);
      lines.push(`recording refused: ${refused.body.line}`);
      const choicesResponse = await page.evaluate(async (target) => {
        const response = await fetch(target, { credentials: "same-origin" });
        return { status: response.status, body: await response.json() as { places?: { projectId: string; kind: string }[] } };
      }, `${root}/consent`);
      const place = choicesResponse.body.places?.find((item) => item.kind === "client") ?? choicesResponse.body.places?.[0];
      requireThat(choicesResponse.status === 200 && place, "consent project choices are unavailable");
      const prepared = await post(page, `${root}/consent/options`, { kind: "consent", projectId: place.projectId, subject: GUEST_ID, evidence: "Ana Ruiz gave recorded consent for the local proof.", commercialUse: "allowed" });
      const challenge = prepared.body as { challengeId?: unknown; webAuthnChallenge?: unknown };
      requireThat(prepared.status === 200 && typeof challenge.challengeId === "string" && typeof challenge.webAuthnChallenge === "string", `consent options refused: ${JSON.stringify(prepared)}`);
      const assertion = await assertPasskey(page, challenge.webAuthnChallenge);
      const consent = await post(page, `${root}/consent`, { challengeId: challenge.challengeId, response: assertion });
      const consentBody = consent.body as { grant?: { useId?: unknown } };
      requireThat(consent.status === 200 && typeof consentBody.grant?.useId === "string", `consent grant refused: ${JSON.stringify(consent)}`);
      const grantId = consentBody.grant.useId;
      const added = await put();
      const uses = await ledgerRights(db, address);
      requireThat(added.status === 200 && uses.some((use) => use.kind === "consent" && use.scopeId === "R01" && use.cites === grantId), `recording with cited consent failed: ${JSON.stringify(added)}`);
      await page.waitForFunction(() => Array.from(document.querySelectorAll(".stage-made [role=status]")).some((item) => item.textContent === "Added as version 1."));
      lines.push(`recording R01 added with passkey-confirmed consent; use cites grant ${grantId}`);
      let transcripts = await readStudioTranscripts(db, address);
      for (let i = 0; i < 100 && !transcripts.some((item) => item.recordingId === "R01" && "text" in item); i++) {
        await nudgeStudioWork(work, address, { budgetMs: 60_000 });
        await Bun.sleep(100);
        transcripts = await readStudioTranscripts(db, address);
      }
      const transcript = transcripts.find((item) => item.recordingId === "R01" && "text" in item);
      requireThat(transcript && "text" in transcript && transcript.text === "Hello, world!" && transcript.recording.digest === `sha256:${wav.hex}`, `fake speech transcript missing or mismatched: ${JSON.stringify(transcripts)}`);
      lines.push("transcript written for R01 by the fake speech tool: Hello, world!");
      await closedTakeLeg(stack, productionId, wav.hex, lines);
      // The closed leg left the page on a closed Recording page with no upload input; recording is open again, so load it fresh.
      await page.goto(`${stack.local.origin}/studio/${encodeURIComponent(productionId)}/voice`, { waitUntil: "load" });
      await page.waitForSelector('main[data-screen="voice"][data-ready="true"]');
      const wav2 = await proofWav(6, 523);
      const second = await put("R02", wav2);
      requireThat(second.status === 200, `recording R02 failed: ${JSON.stringify(second)}`);
      for (let i = 0; i < 100 && !transcripts.some((item) => item.recordingId === "R02" && "text" in item); i++) {
        await nudgeStudioWork(work, address, { budgetMs: 60_000 });
        await Bun.sleep(100);
        transcripts = await readStudioTranscripts(db, address);
      }
      requireThat(transcripts.some((item) => item.recordingId === "R02" && "text" in item), "the transcript for R02 is missing");
      lines.push("recording R02 added; transcript written");
      let technical: string | undefined;
      for (let i = 0; i < 100 && technical !== "passed"; i++) {
        await nudgeStudioWork(work, address, { budgetMs: 60_000 });
        const produced = await readStudioProductionView(db, address, STUDIO_GATE_RELEASE());
        technical = produced.evaluation?.graph.stations.flatMap((station) => station.units).find((unit) => unit.id === "audio")?.gates.find((gate) => gate.id === "technical")?.status;
        if (technical !== "passed") await Bun.sleep(100);
      }
      requireThat(technical === "passed", `the audio unit's technical gate did not pass on the recordings: ${technical}`);
      lines.push("audio unit: both recordings measured by the audio technical gate, which passed");
      const listening = await stageJson<StudioStageView>(page, `${root}/stages/screening`);
      requireThat(listening.status.stamp === "passed", `the owner's Listening review is not accepted after the screener approved: ${JSON.stringify(listening.status)}`);
      // The Recording call opens when the recordings' review copy plays, as a person waits for it. A copy that is still being prepared when this
      // gives up is a failure that says so, never a silent fall-through to an accept the page correctly refuses.
      let recordingReady = false;
      const recordingUntil = Date.now() + 420_000;
      for (let i = 0; Date.now() < recordingUntil; i++) {
        const view = await stageJson<StudioStageView>(page, `${root}/stages/voice`);
        if (view.call.kind === "decide" && view.call.accept.enabled) { recordingReady = true; break; }
        if (i % 5 === 0) await nudgeStudioWork(work, address, { budgetMs: 60_000 });
        // A copy whose first attempt could not read the recordings (they were still being transcribed) is asked for again by the same route the page uses.
        if (i > 0 && i % 40 === 0) {
          const view = await stageJson<StudioStageView>(page, `${root}/stages/voice`);
          if (view.made.kind === "player" && view.made.player.state !== "ready") await post(page, `${root}/stages/voice/review-media`, { viewDigest: view.viewDigest });
        }
        await Bun.sleep(100);
      }
      if (!recordingReady) {
        const setNow = await readStudioArtifact(db, { ...address, artifactId: "recording-set" });
        const copies = await Promise.all([1, 2, 3].map(async (v) => { const c = await studioReviewMediaFor(db, address, "voice", v); return `v${v}:${c === null ? "none" : c.state.state + (c.state.failure ? ":" + JSON.stringify(c.state.failure) : "")}`; }));
        const view = await stageJson<StudioStageView>(page, `${root}/stages/voice`);
        throw new Error(`Recording never became ready to accept within 420 seconds: set rev ${setNow?.revision.revision}; copies ${copies.join(" ")}; made=${JSON.stringify(view.made).slice(0, 900)}`);
      }
      const recordingCall = await decide(page, root, "voice");
      requireThat(recordingCall.ok, `Recording could not be accepted: ${recordingCall.detail} status=${JSON.stringify((await stageJson<StudioStageView>(page, `${root}/stages/voice`)).status)}`);
      lines.push("Listening review accepted for the owner; Recording accepted over HTTP");
      const agent = await connectProofAgent({ origin: stack.local.origin, consent: consentInBrowser(page), fetch: loopbackFetch(stack.local.port) });
      const client = await openProofMcp(agent);
      type LibraryRow = { artifactId: string; held: string | null; media: { url: string } | null };
      const rows = async () => {
        const library = await page.evaluate(async (target) => {
          const response = await fetch(target, { credentials: "same-origin" });
          return { status: response.status, body: await response.json() as { items?: LibraryRow[] } };
        }, `${root}/library`);
        requireThat(library.status === 200 && library.body.items, `library read refused: ${library.status}`);
        return library.body.items;
      };
      // Use the Recording page's upload route for the replacement takes.
      const putOver = (recordingId: string, file: { readonly bytes: Uint8Array; readonly hex: string }) => page.evaluate(async ({ target, data }) => {
        const session = await (await fetch("/auth/session")).json() as { csrfToken: string };
        const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
        const response = await fetch(target, { method: "PUT", credentials: "same-origin", headers: { "content-type": "audio/wav", "x-csrf-token": session.csrfToken }, body: bytes });
        return { status: response.status, body: await response.json() as { error?: string; line?: string } };
      }, { target: `${root}/recordings/${recordingId}/files/sha256/${file.hex}`, data: Buffer.from(file.bytes).toString("base64") });
      let currentGrant = grantId;
      let generation = 1;
      let heldRevisionNoteId: string | null = null;
      const withdrawCurrent = async (): Promise<void> => {
        const withdraw = `/api/studio/projects/${encodeURIComponent(place.projectId)}/shared/rights/${encodeURIComponent(currentGrant)}/withdraw`;
        const preparedWithdrawal = await post(page, `${withdraw}/options`, {});
        const step = preparedWithdrawal.body as { challengeId?: unknown; webAuthnChallenge?: unknown };
        requireThat(preparedWithdrawal.status === 200 && typeof step.challengeId === "string" && typeof step.webAuthnChallenge === "string", `consent withdrawal could not prepare: ${JSON.stringify(preparedWithdrawal)}`);
        const withdrawn = await post(page, withdraw, { challengeId: step.challengeId, response: await assertPasskey(page, step.webAuthnChallenge) });
        requireThat(withdrawn.status === 200, `consent withdrawal refused: ${JSON.stringify(withdrawn)}`);
      };
      /** Fresh consent, a replacement for each recording citing it, and the Recording call accepted again. The earlier takes stay held. Returns the new tones. */
      const replaceTakes = async (): Promise<Record<string, number>> => {
        generation++;
        const stale = await putOver("R01", await proofWav(6, 200 + generation));
        requireThat(stale.status === 409 && stale.body.error === "consent_withdrawn", `a take with only the withdrawn consent on record was not refused as withdrawn: ${JSON.stringify(stale)}`);
        const freshPrepared = await post(page, `${root}/consent/options`, { kind: "consent", projectId: place.projectId, subject: GUEST_ID, evidence: `Ana Ruiz gave fresh recorded consent, number ${generation}.`, commercialUse: "allowed" });
        const freshStep = freshPrepared.body as { challengeId?: unknown; webAuthnChallenge?: unknown };
        requireThat(freshPrepared.status === 200 && typeof freshStep.challengeId === "string" && typeof freshStep.webAuthnChallenge === "string", `fresh consent options refused: ${JSON.stringify(freshPrepared)}`);
        const freshConsent = await post(page, `${root}/consent`, { challengeId: freshStep.challengeId, response: await assertPasskey(page, freshStep.webAuthnChallenge) });
        const freshGrantId = (freshConsent.body as { grant?: { useId?: unknown } }).grant?.useId;
        requireThat(freshConsent.status === 200 && typeof freshGrantId === "string" && freshGrantId !== currentGrant, `fresh consent refused: ${JSON.stringify(freshConsent)}`);
        const tones = { R01: 300 + generation * 25, R02: 600 + generation * 25 };
        const wavs = { R01: await proofWav(6, tones.R01), R02: await proofWav(6, tones.R02) };
        for (const id of ["R01", "R02"] as const) {
          const taken = await putOver(id, wavs[id]);
          requireThat(taken.status === 200, `replacement ${id} citing the fresh grant was refused: ${JSON.stringify(taken)}`);
        }
        const uses = await ledgerRights(db, address);
        requireThat(["R01", "R02"].every((id) => uses.some((use) => use.kind === "consent" && use.scopeId === id && use.cites === freshGrantId)), "the replacement takes do not cite the fresh grant");
        const afterReplacement = await rows();
        for (let earlier = 1; earlier < generation; earlier++) {
          for (const id of [`recording/R01/${earlier}`, `recording/R02/${earlier}`]) {
            requireThat(afterReplacement.find((item) => item.artifactId === id)?.held === "rights_withdrawn", `${id} is not still held after the fresh grant`);
          }
        }
        for (const id of [`recording/R01/${generation}`, `recording/R02/${generation}`]) {
          const row = afterReplacement.find((item) => item.artifactId === id);
          requireThat(row !== undefined && row.held === null && row.media !== null, `${id} is not served after it cited the fresh grant: ${JSON.stringify(row)}`);
        }
        lines.push(`fresh consent recorded over HTTP (passkey); replacement takes R01 and R02 (version ${generation}) cite it and are served; every earlier take stays held`);
        let spoken = await readStudioTranscripts(db, address);
        const written = () => (["R01", "R02"] as const).every((id) => spoken.some((item) => item.recordingId === id && "text" in item && item.recording.digest === `sha256:${wavs[id].hex}`));
        for (let i = 0; i < 100 && !written(); i++) {
          await nudgeStudioWork(work, address, { budgetMs: 60_000 });
          await Bun.sleep(100);
          spoken = await readStudioTranscripts(db, address);
        }
        requireThat(written(), "the replacement takes have no transcripts");
        let technicalAgain: string | undefined;
        for (let i = 0; i < 200 && technicalAgain !== "passed"; i++) {
          await nudgeStudioWork(work, address, { budgetMs: 60_000 });
          const produced = await readStudioProductionView(db, address, STUDIO_GATE_RELEASE());
          technicalAgain = produced.evaluation?.graph.stations.flatMap((station) => station.units).find((unit) => unit.id === "audio")?.gates.find((gate) => gate.id === "technical")?.status;
          if (technicalAgain !== "passed") await Bun.sleep(250);
        }
        requireThat(technicalAgain === "passed", `the audio unit's technical gate did not pass on the replacement takes: ${technicalAgain}`);
        // The Recording page asks for the review copy of the current set when it opens, as it did for the first takes.
        await page.goto(`${stack.local.origin}/studio/${encodeURIComponent(productionId)}/voice`, { waitUntil: "load" });
        await page.waitForSelector('main[data-screen="voice"][data-ready="true"]');
        let voiceReady = false;
        for (let i = 0; i < 360 && !voiceReady; i++) {
          const view = await stageJson<StudioStageView>(page, `${root}/stages/voice`);
          voiceReady = view.call.kind === "decide" && view.call.accept.enabled;
          if (!voiceReady) {
            if (i % 40 === 39) {
              if (view.made.kind === "player" && view.made.player.state !== "ready") await post(page, `${root}/stages/voice/review-media`, { viewDigest: view.viewDigest });
            }
            if (i % 5 === 0) await nudgeStudioWork(work, address, { budgetMs: 60_000 });
            await Bun.sleep(500);
          }
        }
        requireThat(voiceReady, `Recording did not open for the replacement takes: ${JSON.stringify((await stageJson<StudioStageView>(page, `${root}/stages/voice`)).call).slice(0, 400)}`);
        const replacedCall = await decide(page, root, "voice");
        requireThat(replacedCall.ok, `Recording could not be accepted for the replacement takes: ${replacedCall.detail}`);
        const staleCut = await stageJson<StudioStageView>(page, `${root}/stages/cut`);
        requireThat(staleCut.status.stamp !== "passed", `the old First cut still reads Accepted after its takes were replaced: ${JSON.stringify(staleCut.status)}`);
        currentGrant = freshGrantId;
        return tones;
      };
      let loudnessChosen = false;
      /** One pass from First cut to the produce lock. With a leg, the consent is withdrawn at that point instead and the pass stops there. */
      const produceThroughLock = async (leg: "cut" | "revise" | "lock" | null, tones: Record<string, number>): Promise<"locked" | "interrupted"> => {
        // The edit, the mix, the chapters and the lock, from the recordings now in the set. Run again after a take is replaced.
        const note = (line: string) => lines.push(generation === 1 ? line : `replacement round ${generation}: ${line}`);
        await page.goto(`${stack.local.origin}/studio/${encodeURIComponent(productionId)}/cut`, { waitUntil: "load" });
        await page.waitForSelector('main[data-screen="cut"][data-ready="true"]');
        await withArtifactScope({ untilMs: Date.now() + 120_000 }, () => advanceEditorial(rt, address));
        const cutWork = await readWork(client, productionId, "cut", "make");
        const sheet = cutWork.material.items.find((item) => item.id === "cut-sheet")?.value as { suggested?: { timeline: unknown; soundEdit: unknown } } | undefined;
        requireThat(sheet?.suggested, `the cut sheet has no suggested cut: ${JSON.stringify(cutWork.material.items.map((item) => item.id))}`);
        const submitted = await submitDocuments(client, cutWork, [{ artifactId: "timeline", value: sheet.suggested.timeline }, { artifactId: "sound-edit", value: sheet.suggested.soundEdit }]);
        requireThat(submitted.result === "candidate", `the first cut was refused: ${JSON.stringify(submitted)}`);
        const candidate = await waitStage(page, root, "cut", (view) => view.candidate != null && view.call.kind === "decide" && view.call.accept.enabled);
        requireThat(candidate.made.kind === "player", `the first cut has no player: ${candidate.made.kind}`);
        note("First cut: the editor's suggested sound-only cut accepted as a candidate, rendered to a WAV program with a review copy");
        if (leg === "cut") {
          // Submit exactly the candidate and view the owner received before the grant was withdrawn.
          requireThat(candidate.candidate != null && candidate.call.kind === "decide", "the pre-withdrawal cut candidate is missing");
          const request = { viewDigest: candidate.viewDigest, ...(candidate.call.startsDigest === undefined ? {} : { startsDigest: candidate.call.startsDigest }), call: "accept", candidate: { candidateId: candidate.candidate.candidateId, viewDigest: candidate.candidate.viewDigest } };
          await withdrawCurrent();
          const callsBefore = await readStageCalls(db, address, "cut");
          const candidateBefore = await readStudioAgentCandidate(db, address, request.candidate.candidateId);
          const journalBefore = await readStudioActJournal(db, address);
          const editBefore = (await readStudioArtifact(db, { ...address, artifactId: "edit-decision" }))?.revision.revision ?? null;
          const attempt = await post(page, `${root}/stages/cut/calls`, request);
          requireThat(attempt.status === 409 && JSON.stringify(attempt.body) === JSON.stringify({ error: "view_changed" }), `the stale pre-withdrawal cut acceptance did not return view_changed: ${JSON.stringify(attempt)}`);
          const heldCut = await stageJson<StudioStageView>(page, `${root}/stages/cut`);
          requireThat(heldCut.status.stamp === "held" && heldCut.status.line === STUDIO_RECORDING_HELD_LINE, `the reloaded cut does not show the consent hold: ${JSON.stringify(heldCut.status)}`);
          const heldRecording = await stageJson<StudioStageView>(page, `${root}/stages/voice`);
          const recordingBlocks = heldRecording.made.kind === "document" || heldRecording.made.kind === "table" || heldRecording.made.kind === "checks" || heldRecording.made.kind === "player" ? heldRecording.made.blocks : [];
          requireThat(recordingBlocks.some((block) => block.type === "uploads" && block.items.some((item) => item.id === "R01" && item.action === "replace")), `Recording has no replacement control: ${JSON.stringify(heldRecording.made)}`);
          const callsAfter = await readStageCalls(db, address, "cut");
          const candidateAfter = await readStudioAgentCandidate(db, address, request.candidate.candidateId);
          const journalAfter = await readStudioActJournal(db, address);
          const addedEntries = Object.entries(journalAfter?.entries ?? {}).filter(([key]) => !(key in (journalBefore?.entries ?? {})));
          const acceptanceEntries = addedEntries.filter(([, entry]) => (entry.act.kind === "version" || entry.act.kind === "stage_call") && entry.act.stageId === "cut");
          const editAfter = (await readStudioArtifact(db, { ...address, artifactId: "edit-decision" }))?.revision.revision ?? null;
          requireThat(JSON.stringify(callsAfter) === JSON.stringify(callsBefore), `the refused acceptance recorded a stage call: ${JSON.stringify({ callsBefore, callsAfter })}`);
          requireThat(candidateBefore?.state === "current" && JSON.stringify(candidateAfter) === JSON.stringify(candidateBefore), `the refused acceptance changed the candidate: ${JSON.stringify({ candidateBefore, candidateAfter })}`);
          requireThat(acceptanceEntries.length === 0 && editAfter === editBefore, `the refused acceptance recorded a journal entry or edit decision: ${JSON.stringify({ acceptanceEntries, editBefore, editAfter })}`);
          lines.push("leg 1 endpoint: the stale cut acceptance returned 409 view_changed; no call, candidate acceptance, journal entry or edit decision");
          lines.push("leg 1 reload: the cut displays the consent hold and Recording offers replacement");
          return "interrupted";
        }
        const accepted = await decide(page, root, "cut");
        requireThat(accepted.ok, `First cut could not be accepted over HTTP: ${accepted.detail}`);
        // A derived document (captions, the edit's measures) can land between the page load and the click: the call is then refused as view_changed, as a
        // person's would be, and the page is read again and clicked again.
        const clickCall = async (id: string, passkey: boolean) => {
          for (let attempt = 1; ; attempt++) {
            const outcome = await clickCallOnce(id, passkey, attempt < 3);
            if (outcome !== "view_changed") return;
            await Bun.sleep(1500);
          }
        };
        const clickCallOnce = async (id: string, passkey: boolean, retryable: boolean): Promise<"done" | "view_changed"> => {
          const first = await waitStage(page, root, id, (view) => view.call.kind === "decide" && view.call.accept.enabled);
          await page.goto(`${stack.local.origin}/studio/${encodeURIComponent(productionId)}/${id}`, { waitUntil: "load" });
          await page.waitForSelector(`main[data-screen="${id}"][data-ready="true"]`);
          const done = page.waitForResponse((item) => new URL(item.url()).pathname === `${root}/stages/${id}/calls${passkey ? "/record" : ""}` && item.request().method() === "POST", { timeout: 60_000 });
          const shown = await stageJson<StudioStageView>(page, `${root}/stages/${id}`);
          await page.locator('[data-action="accept"]').click();
          const result = await done;
          if (result.status() === 409 && retryable && (await result.text()).includes("view_changed")) return "view_changed";
          if (result.status() !== 200) {
            // Name what moved between the view the page carried and the view now, so a refusal is a diagnosis and not a flake.
            const now = await stageJson<StudioStageView>(page, `${root}/stages/${id}`);
            const moved: string[] = [];
            const walk = (path: string, before: unknown, after: unknown): void => {
              if (JSON.stringify(before) === JSON.stringify(after)) return;
              if (before !== null && after !== null && typeof before === "object" && typeof after === "object" && !Array.isArray(before)) {
                for (const key of new Set([...Object.keys(before), ...Object.keys(after as object)])) walk(`${path}.${key}`, (before as Record<string, unknown>)[key], (after as Record<string, unknown>)[key]);
              } else moved.push(`${path}: ${JSON.stringify(before)?.slice(0, 160)} -> ${JSON.stringify(after)?.slice(0, 160)}`);
            };
            walk("view(page load -> now)", shown, now);
            walk("view(first ready read -> now)", first, now);
            throw new Error(`${id} accept refused: ${result.status()} ${await result.text()}; moved since the page load: ${moved.slice(0, 12).join(" | ") || "nothing visible"}`);
          }
          return "done";
        };
        await clickCall("continuity", false);
        if (heldRevisionNoteId !== null) {
          const noteId = heldRevisionNoteId;
          const recovered = await waitStage(page, root, "sound-edit", (view) =>
            view.status.stamp !== "held" && view.notes.some((item) => item.id === noteId && item.mayWithdraw));
          requireThat(recovered.notes.some((item) => item.id === noteId && item.state === "sent"),
            "the superseded revise did not preserve the owner's sent note");
          await page.goto(`${stack.local.origin}/studio/${encodeURIComponent(productionId)}/sound-edit`, { waitUntil: "load" });
          await page.waitForSelector('main[data-screen="sound-edit"][data-ready="true"]');
          const response = page.waitForResponse((item) => new URL(item.url()).pathname === `${root}/stages/sound-edit/notes/${noteId}/withdraw` && item.request().method() === "POST");
          await page.locator(`[data-action="note-withdraw"][data-note-id="${noteId}"]`).click();
          const withdrawn = await response;
          requireThat(withdrawn.status() === 200, `the owner could not withdraw the old Sound edit note: ${withdrawn.status()}`);
          await waitStage(page, root, "sound-edit", (view) => view.notes.some((item) => item.id === noteId && item.state === "withdrawn"));
          heldRevisionNoteId = null;
          lines.push("the owner withdrew the unanswered note from the superseded Sound edit before accepting the replacement");
        }
        await clickCall("sound-edit", false);
        await withArtifactScope({ untilMs: Date.now() + 120_000 }, () => advanceEditorial(rt, address));
        note("Continuity and Sound edit accepted on the sound-only cut");
        if (leg === "revise") {
          // Queue the owner's Sound edit revision through the stage routes while the assistant is selected.
          const sound = await stageJson<StudioStageView>(page, `${root}/stages/sound-edit`);
          const pinned = await post(page, `${root}/stages/sound-edit/notes`, { viewDigest: sound.viewDigest, body: "Lower the voice in the sound edit." });
          const body = pinned.body;
          requireThat(pinned.status === 200 && body !== null && typeof body === "object" && "noteId" in body && typeof body.noteId === "string", `Sound edit note refused: ${JSON.stringify(pinned)}`);
          heldRevisionNoteId = body.noteId;
          const noted = await stageJson<StudioStageView>(page, `${root}/stages/sound-edit`);
          const starts = "startsDigest" in noted.call && noted.call.startsDigest !== undefined ? { startsDigest: noted.call.startsDigest } : {};
          const sent = await post(page, `${root}/stages/sound-edit/calls`, { viewDigest: noted.viewDigest, ...starts, call: "send_back" });
          requireThat(sent.status === 200, `Sound edit send-back refused: ${JSON.stringify(sent)}`);
          let revisions = (await readAgentWorkIndex(db, address)).open.filter((item) => item.stageId === "sound-edit" && item.kind === "revise");
          for (let i = 0; i < 100 && revisions.length === 0; i++) {
            await Bun.sleep(100);
            revisions = (await readAgentWorkIndex(db, address)).open.filter((item) => item.stageId === "sound-edit" && item.kind === "revise");
          }
          requireThat(revisions.length === 1, `Sound edit revise was not queued: ${JSON.stringify(revisions)}`);
          const workId = revisions[0]!.workId;
          await withdrawCurrent();
          const choice = await readAgentExecutor(db, address.accountId);
          await setAgentExecutor(rt, address, { person: { kind: "person", accountId: address.accountId }, executor: "studio", expectedRevision: choice.revision });
          const fake = createGeminiWireFake({ answerText: "{}" });
          const executor = createHostedAgentExecutor({ port: studioModelPortOf(fake.fetch), keys: async () => GEMINI_FAKE_API_KEY, readInput: async () => { throw new Error("held revise attempted a media read"); } });
          const tasks = loadStudioAgentTasks();
          try {
            await runProductionWork({ ...rt, agentExecutor: executor }, address, { taskFor: (stage) => stage === "sound-edit" ? tasks[stage] : null, complete: completeStudioAgentOutput, scheduleRenewal: () => () => undefined });
            const held = await readAgentWork(db, address, workId);
            requireThat(held?.state === "held" && held.hold?.reason === "binding_unavailable" && held.hold.detail === STUDIO_RECORDING_WORK_HELD_DETAIL && held.lease === null && fake.generations.length === 0,
              `hosted Sound edit revise was not held before generation: ${JSON.stringify({ work: held, generations: fake.generations.length })}`);
          } finally {
            const current = await readAgentExecutor(db, address.accountId);
            if (current.choice !== choice.choice) await setAgentExecutor(rt, address, { person: { kind: "person", accountId: address.accountId }, executor: choice.choice, expectedRevision: current.revision });
          }
          const heldSound = await stageJson<StudioStageView>(page, `${root}/stages/sound-edit`);
          requireThat(heldSound.status.line === STUDIO_RECORDING_HELD_LINE && heldSound.call.kind === "waiting",
            `the held Sound edit does not explain the recording hold: ${JSON.stringify(heldSound.call)}`);
          await page.goto(`${stack.local.origin}/studio/${encodeURIComponent(productionId)}/sound-edit`, { waitUntil: "load" });
          await page.waitForSelector('main[data-screen="sound-edit"][data-ready="true"]');
          const recovery = page.locator(".stage-call a").filter({ hasText: "Recording" });
          requireThat(await recovery.isVisible() && await recovery.getAttribute("href") === `/studio/${encodeURIComponent(productionId)}/voice`,
            "the held Sound edit does not offer the Recording replacement path");
          lines.push("leg 2: Sound edit note and send-back submitted over stage routes; the hosted work runner held the queued revise for binding_unavailable after withdrawal, before any fake Gemini generation");
          return "interrupted";
        }
        for (let i = 0; i < 120; i++) {
          const view = await stageJson<StudioStageView>(page, `${root}/stages/cut-review`);
          if (view.call.kind === "decide" && view.call.accept.enabled) break;
          if (i % 4 === 0) await withArtifactScope({ untilMs: Date.now() + 120_000 }, () => advanceEditorial(rt, address));
          await Bun.sleep(250);
        }
        if (leg === "lock") {
          // Leg 3: the passkey challenge is prepared, the consent is withdrawn, and the signed decision is refused: the Edit lock is not recorded.
          const view = await stageJson<StudioStageView>(page, `${root}/stages/cut-review`);
          requireThat(view.call.kind === "decide" && view.call.accept.enabled && view.call.accept.passkey, `the Edit lock is not ready: ${JSON.stringify(view.call).slice(0, 300)}`);
          const prepared = await post(page, `${root}/stages/cut-review/calls/prepare`, { viewDigest: view.viewDigest, ...(view.call.startsDigest === undefined ? {} : { startsDigest: view.call.startsDigest }), call: "accept" });
          const challenge = prepared.body as { challengeId?: unknown; webAuthnChallenge?: unknown };
          requireThat(prepared.status === 200 && typeof challenge.challengeId === "string" && typeof challenge.webAuthnChallenge === "string", `the Edit lock could not prepare: ${JSON.stringify(prepared)}`);
          await withdrawCurrent();
          const recorded = await post(page, `${root}/stages/cut-review/calls/record`, { challengeId: challenge.challengeId, response: await assertPasskey(page, challenge.webAuthnChallenge) });
          requireThat(recorded.status === 409, `the Edit lock was not refused after the withdrawal: ${JSON.stringify(recorded)}`);
          const heldLock = await stageJson<StudioStageView>(page, `${root}/stages/cut-review`);
          requireThat(heldLock.status.stamp !== "passed", `the Edit lock reads accepted after the withdrawal: ${JSON.stringify(heldLock.status)}`);
          lines.push("leg 3: the passkey Edit lock was refused after the withdrawal; nothing was recorded");
          return "interrupted";
        }
        await clickCall("cut-review", true);
        note("edit locked: Cut review accepted with a passkey");
        {
          // The fake recognizer hears a recording by its tone: each recording's words sit where its voice is placed in the program, and the
          // earlier voice stops where the next one begins, as the join's hand-over states.
          const spoken = await readStudioTranscripts(db, address);
          const timeline = sheet.suggested.timeline as { fps: number; items: { passageId: string; durationInFrames: number }[]; transitions: { method: string; frames: number }[] };
          let start = 0;
          stack.speech.setToneCues(timeline.items.map((item, index) => {
            const transcript = spoken.find((entry) => entry.recordingId === item.passageId && "text" in entry);
            requireThat(transcript !== undefined && "text" in transcript && tones[item.passageId] !== undefined, `no transcript or tone for ${item.passageId}`);
            const next = timeline.transitions[index], overlap = next?.method === "dissolve" ? next.frames : 0;
            const cue = { frequency: tones[item.passageId]!, fromMs: Math.round(start * 1000 / timeline.fps), toMs: Math.round((start + item.durationInFrames - overlap) * 1000 / timeline.fps), text: transcript.text };
            start += item.durationInFrames - overlap;
            return cue;
          }));
        }
        await page.goto(`${stack.local.origin}/studio/${encodeURIComponent(productionId)}/mix`, { waitUntil: "load" });
        await page.waitForSelector('main[data-screen="mix"][data-ready="true"]');
        if (!loudnessChosen) {
          loudnessChosen = true;
          await page.locator('fieldset input[type="radio"][value="apple-podcasts"]').check();
          const chosen = page.waitForResponse((item) => new URL(item.url()).pathname === `${root}/loudness` && item.request().method() === "POST", { timeout: 60_000 });
          await page.getByRole("button", { name: "Use this standard" }).click();
          requireThat((await chosen).status() === 200, "the loudness choice was refused");
        }
        const confirm = async (id: string) => {
          await page.goto(`${stack.local.origin}/studio/${encodeURIComponent(productionId)}/${id}`, { waitUntil: "load" });
          await page.waitForSelector(`main[data-screen="${id}"][data-ready="true"]`);
          const button = page.getByRole("button", { name: "Confirm this make" });
          if (await button.count() === 1) {
            const done = page.waitForResponse((item) => new URL(item.url()).pathname === `${root}/stages/${id}/work/confirm` && item.request().method() === "POST", { timeout: 60_000 });
            await button.click();
            requireThat((await done).status() === 200, `${id} price confirmation refused`);
            return true;
          }
          return false;
        };
        const mixConfirmed = await confirm("mix");
        const mixWork = await readWork(client, productionId, "mix", "make");
        const standard = STUDIO_LOUDNESS_STANDARDS.standards.find((item) => item.id === "apple-podcasts")!;
        const mixDoc = {
          schemaVersion: 2, standard: standard.id, program: { targetLufs: standard.targetLufs, toleranceLu: standard.toleranceLu, maxTruePeakDbfs: standard.maxTruePeakDbfs, maxLoudnessRangeLu: standard.maxLoudnessRangeLu },
          rule: "linear", stems: { voice: { gainDb: 0 }, score: { gainDb: 0 }, bed: { gainDb: 0 }, effect: { gainDb: 0 } }
        };
        requireThat((await submitDocuments(client, mixWork, [{ artifactId: "mix", value: mixDoc }])).result === "candidate", "the mix was refused");
        const titlesConfirmed = await confirm("titles-captions");
        const titleWork = await readWork(client, productionId, "titles-captions", "make");
        const chapterSheet = titleWork.material.items.find((item) => item.id === "chapter-sheet")?.value as { names?: string[]; recordings?: { start: number; frames: number; heading: string | null }[] } | undefined;
        requireThat(chapterSheet?.recordings?.length === 2, `the chapter sheet is missing: ${JSON.stringify(titleWork.material.items.map((item) => item.id))}`);
        const chapters = Object.fromEntries(chapterSheet.recordings.map((item, index) => [`C${index + 1}`, { text: item.heading ?? chapterSheet.names![0]!, placement: "lower-third", face: "sans", size: "title", fromFrame: item.start, toFrame: chapterSheet.recordings![index + 1]?.start ?? item.start + item.frames }]));
        const chapterResult = await submitDocuments(client, titleWork, [{ artifactId: "titles", value: { schemaVersion: 2, titles: chapters } }]);
        requireThat(chapterResult.result === "candidate", `the chapters were refused: ${JSON.stringify(chapterResult)} sheet=${JSON.stringify(chapterSheet)}`);
        note(`Mix and Chapters made by the connected assistant (price confirmations shown: mix=${mixConfirmed}, chapters=${titlesConfirmed}); loudness standard apple-podcasts`);
        await waitStage(page, root, "mix", (view) => view.candidate != null && view.call.kind === "decide" && view.call.accept.enabled);
        await clickCall("mix", false);
        await waitStage(page, root, "titles-captions", (view) => view.call.kind === "decide" && view.call.accept.enabled);
        await clickCall("titles-captions", false);
        for (let i = 0; i < 120; i++) {
          const view = await stageJson<StudioStageView>(page, `${root}/stages/qc`);
          if (view.call.kind === "decide" && view.call.accept.enabled) break;
          if (i % 4 === 0) await withArtifactScope({ untilMs: Date.now() + 120_000 }, () => advanceEditorial(rt, address));
          await Bun.sleep(250);
        }
        const finalChecks = await stageJson<StudioStageView>(page, `${root}/stages/qc`);
        requireThat(finalChecks.made.kind === "player" && finalChecks.made.player.state === "ready" && finalChecks.made.player.timelines.length === 1,
          `Final checks has no playable program: ${finalChecks.made.kind} ${JSON.stringify(finalChecks.made.kind === "player" ? finalChecks.made.player.state : null)}`);
        note("Final checks plays the program mix it binds (a review copy of that exact revision)");
        await clickCall("qc", false);
        let locked = false;
        for (let i = 0; i < 120 && !locked; i++) {
          await withArtifactScope({ untilMs: Date.now() + 120_000 }, () => advanceEditorial(rt, address));
          const head = await readStudioHead(db, address);
          locked = head !== null && (await loadStudioRun(db, address, head)).run.stations.some((station) => station.slug === "produce" && station.status === "locked");
          if (!locked) await Bun.sleep(250);
        }
        const programMix = await readStudioArtifact(db, { ...address, artifactId: "program-mix" });
        requireThat(programMix !== null, "the program mix was not made");
        note(`program mix made over HTTP: program-mix revision ${programMix.revision.revision} (${programMix.revision.digest.slice(0, 19)}); Mix, Chapters & transcript and Final checks accepted`);
        requireThat(locked, "produce did not lock after Final checks was accepted");
        note("final lock: Final checks accepted, the assembly gate (loudness, audio cohesion, caption timing) passed on the program mix, and produce locked");
        return "locked";
      };
      if (afterLock !== undefined) {
        // One pass from the recordings to the produce lock, with no consent withdrawn on the way: the world a delivery leg continues from.
        requireThat(await produceThroughLock(null, { R01: 440, R02: 523 }) === "locked", "the production did not lock");
        return [...lines, ...await afterLock({ stack, productionId, address, root })];
      }
      requireThat(await produceThroughLock("cut", { R01: 440, R02: 523 }) === "interrupted", "leg 1 did not run");
      let tones = await replaceTakes();
      requireThat(await produceThroughLock("revise", tones) === "interrupted", "leg 2 did not run");
      tones = await replaceTakes();
      requireThat(await produceThroughLock("lock", tones) === "interrupted", "leg 3 did not run");
      tones = await replaceTakes();
      requireThat(await produceThroughLock(null, tones) === "locked", "the production did not lock");
      {
        // The owner withdraws Ana Ruiz's consent in the shared library, over HTTP with a passkey, and every surface that carries her takes is held.
        const program = (await rows()).find((item) => item.artifactId === "program-mix");
        requireThat(program !== undefined && program.held === null && program.media !== null, `program-mix is not served before the withdrawal: ${JSON.stringify(program)}`);
        const served = await page.evaluate(async (target) => (await fetch(target, { credentials: "same-origin" })).status, program.media!.url);
        requireThat(served === 200, `the program mix did not play before the withdrawal: ${served}`);
        await withdrawCurrent();
        const after = await rows();
        const heldProgram = after.find((item) => item.artifactId === "program-mix");
        const heldTake = after.find((item) => item.artifactId === `recording/R01/${generation}`);
        requireThat(heldProgram?.held === "rights_withdrawn" && heldProgram.media === null, `program-mix is not held after the withdrawal: ${JSON.stringify(heldProgram)}`);
        requireThat(heldTake?.held === "rights_withdrawn" && heldTake.media === null, `recording R01 is not held after the withdrawal: ${JSON.stringify(heldTake)}`);
        const stillServed = await page.evaluate(async (target) => (await fetch(target, { credentials: "same-origin" })).status, program.media!.url);
        requireThat(stillServed === 404, `the program mix still plays after the withdrawal: ${stillServed}`);
        const heldFinal = await stageJson<StudioStageView>(page, `${root}/stages/qc`);
        requireThat(heldFinal.status.stamp === "held" && heldFinal.made.kind !== "player", `Final checks is not held after the withdrawal: ${heldFinal.status.stamp} ${heldFinal.made.kind}`);
        lines.push("consent withdrawn over HTTP (passkey): program-mix and recording R01 are held in the Library, their media returns 404, and Final checks no longer plays the program");

        // Fresh consent and replacement takes: the production goes on to a new produce lock, and the older takes stay held and out of the new program.
        const heldGeneration = generation;
        tones = await replaceTakes();
        requireThat(await produceThroughLock(null, tones) === "locked", "the production did not lock after the replacement");
        const finalState = await rows();
        const newProgram = finalState.find((item) => item.artifactId === "program-mix");
        requireThat(newProgram !== undefined && newProgram.held === null && newProgram.media !== null, `the new program mix is not served: ${JSON.stringify(newProgram)}`);
        const mixed = await readStudioArtifact(db, { ...address, artifactId: "program-mix" });
        const inputIds = (mixed?.revision.inputs ?? []).map((input) => input.artifactId);
        requireThat(inputIds.includes(`recording/R01/${generation}`) && inputIds.includes(`recording/R02/${generation}`)
          && inputIds.every((id) => !/^recording\/R0[12]\/\d+$/.test(id) || id.endsWith(`/${generation}`)),
          `the new program is not made from the replacement takes alone: ${inputIds.join(", ")}`);
        requireThat(heldGeneration < generation && finalState.find((item) => item.artifactId === `recording/R01/${heldGeneration}`)?.held === "rights_withdrawn", "the withdrawn takes are not still held");
        lines.push("the new program mix is made from the replacement takes alone; the withdrawn takes are absent from it and still held");
      }
    }

    await screenshotStages(stack, productionId, lines);
    const state = await loadStudioBindingState(db, address);
    requireThat(state.medium === "audio", `production medium was ${state.medium ?? "unset"}`);
    const external = stack.session.nonLoopbackRequests().length + screener.session.nonLoopbackRequests().length + stack.local.vendor.refused();
    requireThat(external === 0, `the lane made ${external} non-loopback requests`);
    lines.push(`network: ${external} non-loopback requests`);
    return lines;
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message.slice(0, 1500) : String(error)}\nLANE LINES SO FAR:\n${lines.join("\n")}`);
  } finally {
    stack.speech.setToneCues(null);
    await screener.session.close();
  }
}

export async function run(stack: LaneStack): Promise<readonly string[]> {
  return runWithAudioWorld(stack, name);
}

/** The l-ij-audio podcast, locked, then `afterLock` (when given) in place of the consent legs. */
export async function runWithAudioWorld(stack: LaneStack, lane: string, afterLock?: AfterAudioLock): Promise<readonly string[]> {
  await stack.providers.setSyntheticAudio(true);
  const rt = studioRuntimeOf(stack.local.deps);
  const address = { accountId: stack.accountId };
  const person = { kind: "person" as const, accountId: stack.accountId };
  const previous = await readAgentExecutor(rt.db, stack.accountId);
  const vault = studioVault(stack.local.deps);
  const previousKie = await vault.metadata(address, "kie");
  const previousKieKey = previousKie.state === "active" ? await vault.retrieveForWorker(address, "kie", previousKie.revision) : null;
  requireThat(previousKie.state !== "active" || previousKieKey !== null, "the prior local KIE key could not be preserved");
  try {
    if (previous.choice !== "studio") await setAgentExecutor(rt, address, { person, executor: "studio", expectedRevision: previous.revision });
    return await runAudio(stack, lane, afterLock);
  } finally {
    try {
      const currentKie = await vault.metadata(address, "kie");
      if (previousKieKey !== null) {
        await vault.save(address, "kie", previousKieKey);
      } else if (currentKie.state === "active") {
        const prepared = await post(stack.session.page, "/account/keys/remove/options", { provider: "kie" });
        const step = prepared.body as { stepId?: unknown; webAuthnChallenge?: unknown };
        requireThat(prepared.status === 200 && typeof step.stepId === "string" && typeof step.webAuthnChallenge === "string", `KIE key cleanup could not prepare: ${JSON.stringify(prepared)}`);
        const response = await assertPasskey(stack.session.page, step.webAuthnChallenge);
        const removed = await post(stack.session.page, "/account/keys/remove", { provider: "kie", stepId: step.stepId, response });
        requireThat(removed.status === 200, `KIE key cleanup failed: ${JSON.stringify(removed)}`);
      }
      const current = await readAgentExecutor(rt.db, stack.accountId);
      if (current.choice !== previous.choice) await setAgentExecutor(rt, address, { person, executor: previous.choice, expectedRevision: current.revision });
    } finally {
      closeStudioRecordingsForTest(rt.db);
      await stack.providers.setSyntheticAudio(false);
    }
  }
}
