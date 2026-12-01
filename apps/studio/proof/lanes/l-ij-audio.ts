import { mkdir } from "node:fs/promises";
import type { Page } from "playwright";
import { withArtifactScope } from "../../../../packages/core/src/gcs-store.ts";
import { createStudioKieTransport } from "../../../../packages/cli/src/studio/kie-transport.ts";
import { hostedActionPath, type Action } from "../../../../packages/pipeline/src/hosted/production-state.ts";
import { validateProductionPlanAudioV1 } from "../../../../packages/core/src/production-plan-audio-v1.ts";
import { loadStudioArtifacts, readStudioArtifact, writeStudioArtifact } from "../../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { readStudioAnimaticEvidence } from "../../../../packages/pipeline/src/hosted/studio/animatic-record.ts";
import { loadStudioBindingState, recompileStudioPlan } from "../../../../packages/pipeline/src/hosted/studio/controller.ts";
import { loadStudioRun, outstandingStudioActions, readStudioHead } from "../../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { advanceStudio } from "../../../../packages/pipeline/src/hosted/studio/loop.ts";
import { advanceStudioMediaJob, readStudioMediaJob } from "../../../../packages/pipeline/src/hosted/studio/media-jobs.ts";
import { ledgerRights } from "../../../../packages/pipeline/src/hosted/studio/production-rights.ts";
import { STUDIO_GATE_RELEASE } from "../../../../packages/pipeline/src/hosted/studio/release-data.ts";
import { StudioProductionWaiting } from "../../../../packages/pipeline/src/hosted/studio/held-gates.ts";
import { readStudioListeningAcceptance } from "../../../../packages/pipeline/src/hosted/studio/audio/acceptance-order.ts";
import { readStudioCallBudget, studioActionBudgetId } from "../../../../packages/pipeline/src/hosted/studio/call-budget.ts";
import { readAgentWork, readAgentWorkIndex } from "../../../../packages/pipeline/src/hosted/studio/agent-records.ts";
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

async function createPodcast(stack: LaneStack): Promise<string> {
  const { page } = stack.session;
  await page.goto(`${stack.local.origin}/studio/new`, { waitUntil: "load" });
  await page.waitForSelector('main[data-screen="new"][data-ready="true"]');
  await page.fill("#new-title", AUDIO_TITLE);
  await page.selectOption("#new-for", { label: "A new client" });
  await page.fill("#new-client-name", "Audio proof client");
  await page.getByLabel("A new project").check();
  await page.selectOption("#new-part-kind", "series");
  await page.fill("#new-part-name", "Audio proof series");
  await page.selectOption("#new-form", "podcast");
  requireThat(await page.inputValue("#new-medium") === "audio", "Podcast did not select sound only");
  await page.selectOption("#new-story", "documentary/interview");
  await page.fill("#new-ask", "Record a conversation about the second attempt.");
  await page.click('form[data-action="create"] button[type="submit"]');
  await page.waitForURL(/\/studio\/[^/]+\/brief$/, { timeout: 20_000 });
  await page.waitForSelector('main[data-screen="brief"][data-ready="true"]');
  return decodeURIComponent(new URL(page.url()).pathname.split("/")[2]!);
}

async function decide(page: Page, root: string, id: string): Promise<{ ok: boolean; passkey: boolean; detail: string }> {
  const view = await stageJson<StudioStageView>(page, `${root}/stages/${id}`);
  if (view.call.kind !== "decide" || !view.call.accept.enabled) return { ok: false, passkey: false, detail: JSON.stringify(view.call) };
  if (!view.call.accept.passkey) {
    const recorded = await post(page, `${root}/stages/${id}/calls`, { viewDigest: view.viewDigest, ...(view.call.startsDigest === undefined ? {} : { startsDigest: view.call.startsDigest }), call: "accept" });
    return { ok: recorded.status === 200, passkey: false, detail: JSON.stringify(recorded) };
  }
  const prepared = await post(page, `${root}/stages/${id}/calls/prepare`, { viewDigest: view.viewDigest, ...(view.call.startsDigest === undefined ? {} : { startsDigest: view.call.startsDigest }), call: "accept" });
  const challenge = prepared.body as { challengeId?: unknown; webAuthnChallenge?: unknown };
  if (prepared.status !== 200 || typeof challenge.challengeId !== "string" || typeof challenge.webAuthnChallenge !== "string") return { ok: false, passkey: true, detail: JSON.stringify(prepared) };
  const assertion = await assertPasskey(page, challenge.webAuthnChallenge);
  const recorded = await post(page, `${root}/stages/${id}/calls/record`, { challengeId: challenge.challengeId, response: assertion });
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

async function runAudio(stack: LaneStack): Promise<readonly string[]> {
  const lines: string[] = [];
  const { page } = stack.session;
  await addVirtualPasskey(page);
  const productionId = await createPodcast(stack);
  const address = { accountId: stack.accountId, productionId };
  const db = stack.local.deps.db;
  const root = `/api/studio/productions/${encodeURIComponent(productionId)}`;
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
  });
  const modelRoute = await readStudioArtifact(db, { ...address, artifactId: "routing/class/model-review" });
  await writeStudioArtifact(db, {
    ...address, artifactId: "routing/class/model-review", type: "routing", baseRevision: modelRoute?.pointer.revision ?? null,
    content: {
      schemaVersion: 1, scope: { kind: "class", operationClass: "model-review" }, rules: {
      permitted: [{ provider: "gemini", model: "gemini-3.5-flash-lite" }], mode: "pinned", pin: { provider: "gemini", model: "gemini-3.5-flash-lite" }, fallback: false, estimates: false,
      }
    }, author: { kind: "person", accountId: stack.accountId }, origin: "human_edit", summary: "Use the local Gemini wire for this proof.",
  });
  const compiled = await recompileStudioPlan(db, address);
  requireThat(compiled.failures.length === 0, `audio plan failed to compile: ${JSON.stringify(compiled.failures)}`);
  const released = STUDIO_GATE_RELEASE.instruments["audio-plan-preflight"];
  requireThat(released?.implementationDigest && released.controls.document, "the audio plan check has no released implementation and document controls");
  const rt = studioRuntimeOf(stack.local.deps);
  const advance = await advanceStudio(db, address, { ...rt, release: STUDIO_GATE_RELEASE });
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
    const input = page.locator('.stage-made input[type="file"]').first();
    requireThat(await input.count() === 1, "Recording did not offer its upload input");
    const put = async () => {
      const answer = page.waitForResponse((response) => new URL(response.url()).pathname === `${root}/recordings/R01/files/sha256/${wav.hex}` && response.request().method() === "PUT");
      await input.setInputFiles({ name: "recording.wav", mimeType: "audio/wav", buffer: Buffer.from(wav.bytes) });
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
  }
  lines.push("not proven: audio final lock needs the sound-only editorial timeline (finished-cut requires picture-treatment, plans.ts requires a renderable picture), owned by the cut lane");

  await screenshotStages(stack, productionId, lines);
  const state = await loadStudioBindingState(db, address);
  requireThat(state.medium === "audio", `production medium was ${state.medium ?? "unset"}`);
  const external = stack.session.nonLoopbackRequests().length + screener.session.nonLoopbackRequests().length + stack.local.vendor.refused();
  requireThat(external === 0, `the lane made ${external} non-loopback requests`);
  lines.push(`network: ${external} non-loopback requests`);
  return lines;
  } finally {
    await screener.session.close();
  }
}

export async function run(stack: LaneStack): Promise<readonly string[]> {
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
    return await runAudio(stack);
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
