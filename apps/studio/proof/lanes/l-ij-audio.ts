import { mkdir } from "node:fs/promises";
import type { Page } from "playwright";
import { validateProductionPlanAudioV1 } from "../../../../packages/core/src/production-plan-audio-v1.ts";
import { readStudioArtifact } from "../../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { readStudioAnimaticEvidence } from "../../../../packages/pipeline/src/hosted/studio/animatic-record.ts";
import { StateConflict } from "../../../../packages/pipeline/src/hosted/production-state.ts";
import { loadStudioBindingState, recompileStudioPlan } from "../../../../packages/pipeline/src/hosted/studio/controller.ts";
import { loadStudioRun, outstandingStudioActions, readStudioHead } from "../../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { advanceStudio } from "../../../../packages/pipeline/src/hosted/studio/loop.ts";
import { readStudioMediaJob } from "../../../../packages/pipeline/src/hosted/studio/media-jobs.ts";
import { ledgerRights } from "../../../../packages/pipeline/src/hosted/studio/production-rights.ts";
import { STUDIO_GATE_RELEASE } from "../../../../packages/pipeline/src/hosted/studio/release-data.ts";
import { readStudioWorkFence } from "../../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import { loadStudioReviewState } from "../../../../packages/pipeline/src/hosted/studio/review.ts";
import { nudgeStudioWork } from "../../../../packages/pipeline/src/hosted/studio/work-index.ts";
import { advanceStudioListeningRoughAfterAct } from "../../../../packages/pipeline/src/hosted/studio/audio/continuation.ts";
import type { StudioListeningRoughProgress } from "../../../../packages/pipeline/src/hosted/studio/audio/listening-rough.ts";
import { readStudioTranscripts } from "../../../../packages/pipeline/src/hosted/studio/audio/transcripts.ts";
import type { StudioStageView } from "../../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { ELEVENLABS_FAKE_API_KEY } from "../../../../packages/providers/test/wire-fakes/elevenlabs.ts";
import { studioRuntimeOf } from "../../server/app.ts";
import { studioWorkRuntime } from "../../server/runtime.ts";
import { assertPasskey } from "../browser.ts";
import { connectProofAgent, openProofMcp, readBoundPlan, submitPlanVerdict } from "../agent.ts";
import { consentInBrowser } from "../consent.ts";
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
    const recorded = await post(page, `${root}/stages/${id}/calls`, { viewDigest: view.viewDigest, call: "accept" });
    return { ok: recorded.status === 200, passkey: false, detail: JSON.stringify(recorded) };
  }
  const prepared = await post(page, `${root}/stages/${id}/calls/prepare`, { viewDigest: view.viewDigest, call: "accept" });
  const challenge = prepared.body as { challengeId?: unknown; webAuthnChallenge?: unknown };
  if (prepared.status !== 200 || typeof challenge.challengeId !== "string" || typeof challenge.webAuthnChallenge !== "string") return { ok: false, passkey: true, detail: JSON.stringify(prepared) };
  const assertion = await assertPasskey(page, challenge.webAuthnChallenge);
  const recorded = await post(page, `${root}/stages/${id}/calls/record`, { challengeId: challenge.challengeId, response: assertion });
  return { ok: recorded.status === 200, passkey: true, detail: JSON.stringify(recorded) };
}

async function configureFakes(stack: LaneStack, productionId: string): Promise<void> {
  const { page } = stack.session;
  for (const [provider, key] of [["elevenLabs", ELEVENLABS_FAKE_API_KEY], ["atlasCloud", "atlas-lane-fixture-key"]] as const) {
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
  for (const id of ["scratch-narration", "temp-score"]) await page.fill(`#limits-cap-${id}`, "1");
  await page.click('form[data-action="save-limits"] button[type="submit"]');
  await page.waitForFunction(() => document.querySelector("#limits-status")?.textContent === "Limits saved.");
}

/** A connected proof agent reads the actual audio plan and checks its recording and line references. */
async function reviewAudioPlan(stack: LaneStack, productionId: string): Promise<string> {
  const agent = await connectProofAgent({ origin: stack.local.origin, consent: consentInBrowser(stack.session.page) });
  const client = await openProofMcp(agent);
  try {
    const bound = await readBoundPlan(client, productionId);
    const checked = validateProductionPlanAudioV1(bound.plan);
    if (!checked.valid || !checked.plan) throw new Error(`audio plan read is invalid: ${JSON.stringify(checked.failures)}`);
    const plan = checked.plan;
    const recordings = new Set(plan.recordings.map((item) => item.id));
    const cast = new Set(plan.cast.map((item) => item.id));
    if (plan.recordings.length !== 2 || plan.lines.length !== 2 || plan.lines.some((line) => !recordings.has(line.recordingId) || !cast.has(line.speakerId))) {
      throw new Error("the audio plan read did not name the two recordings and their assigned lines");
    }
    const result = await submitPlanVerdict(client, {
      workId: bound.workId, challengeId: bound.challengeId, outcome: "pass",
      summary: "Deterministic proof agent, no model judgment. The two recordings and both lines name recorded speakers.",
      evidence: [{ id: bound.subjectId, digest: bound.subjectDigest }],
    });
    return result.result;
  } finally { await client.close(); }
}

async function screenshotStages(stack: LaneStack, productionId: string, lines: string[]): Promise<void> {
  const { page } = stack.session;
  const directory = "/tmp/w4-audio-shots";
  await mkdir(directory, { recursive: true });
  for (const id of ["people", "shot-plan", "screening", "voice"] as const) {
    for (const size of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(size);
      await page.goto(`${stack.local.origin}/studio/${encodeURIComponent(productionId)}/${id}`, { waitUntil: "load" });
      await page.waitForSelector('main[data-ready="true"]');
      const screen = await page.locator("main").getAttribute("data-screen");
      if (screen !== id) lines.push(`not proven: ${id} rendered as ${screen ?? "unknown"}`);
      if (id === "people" && screen === "people") {
        const visible = await page.locator("#consent-guest").waitFor({ state: "visible", timeout: 5_000 }).then(() => true, () => false);
        if (!visible) lines.push(`not proven: guest consent form at ${size.width}px`);
        else {
          const measurements = await page.locator("#consent-guest").evaluate((field) => {
            const form = field.closest("form");
            if (form === null) return null;
            const bounds = form.getBoundingClientRect();
            return { width: bounds.width, scroll: form.scrollWidth, client: form.clientWidth };
          });
          if (measurements === null || measurements.scroll > measurements.client + 1) lines.push(`not proven: guest consent form overflow at ${size.width}px: ${JSON.stringify(measurements)}`);
          else lines.push(`guest consent form visible without horizontal overflow at ${size.width}px`);
        }
      }
      await page.screenshot({ path: `${directory}/${id}-${size.width}.png`, fullPage: true });
    }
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
  const compiled = await recompileStudioPlan(db, address);
  requireThat(compiled.failures.length === 0, `audio plan failed to compile: ${JSON.stringify(compiled.failures)}`);
  const released = STUDIO_GATE_RELEASE.instruments["audio-plan-preflight"];
  requireThat(released?.implementationDigest && released.controls.document, "the audio plan check has no released implementation and document controls");
  const rt = studioRuntimeOf(stack.local.deps);
  const advance = await advanceStudio(db, address, { ...rt, release: STUDIO_GATE_RELEASE });
  lines.push(`audio plan compiled; audio-plan-preflight uses its released document controls; advancement: ${JSON.stringify(advance.waiting)}`);
  await configureFakes(stack, productionId);

  const missing: string[] = [];
  for (const [id, sentence] of NOT_NEEDED) {
    const view = await stageJson<StudioStageView>(page, `${root}/stages/${id}`);
    if (view.call.kind !== "not_applicable" || view.call.text !== sentence) missing.push(`${id}: ${JSON.stringify(view.call)}`);
  }
  if (missing.length === 0) lines.push("Storyboard, Animatic, Color, Takes, Shot review and Look & direction say Not needed");
  else lines.push(`not proven: sound-only exclusions: ${missing.join("; ")}`);

  const transitions = await stageJson<StudioStageView>(page, `${root}/stages/bridges`);
  const transitionText = transitions.made.kind === "document" || transitions.made.kind === "table" || transitions.made.kind === "player"
    ? transitions.made.blocks.flatMap((block) => block.type === "list" ? block.items : []).join(" ") : "";
  if (transitionText.includes("R01 to R02: the next voice starts 1.5 seconds early")) lines.push("transitions: R01 to R02: the next voice starts 1.5 seconds early");
  else lines.push(`not proven: Transitions did not show the J-cut: ${transitionText || transitions.made.kind}`);

  const greenlight = await decide(page, root, "shot-plan");
  const planView = await stageJson<StudioStageView>(page, `${root}/stages/shot-plan`);
  requireThat(planView.next?.id === "bridges" && (planView.call.kind !== "made" || planView.call.next?.id === "bridges"), `Recording plan does not lead to Transitions: ${JSON.stringify({ next: planView.next, call: planView.call })}`);
  const planReview = await loadStudioReviewState(db, address);
  const approvedPlan = planReview.versions.some((record) => record.version.stage === "plan" && record.decisions.some((decision) => decision.decision === "approve"));
  if (greenlight.ok && greenlight.passkey && approvedPlan && planView.call.kind === "made" && planView.call.outcome === "accepted") lines.push("recording plan accepted with a passkey: greenlight, human stage plan");
  else lines.push(`not proven: recording plan greenlight: ${greenlight.detail}; view=${JSON.stringify(planView.call)}; plan approval=${approvedPlan}`);

  for (const id of ["pages", "bridges"] as const) {
    const result = await decide(page, root, id);
    if (!result.ok) lines.push(`not proven: ${id} acceptance: ${result.detail}`);
  }

  const pending = await outstandingStudioActions(db, address);
  if (pending.some((action) => action.kind === "studio.gate" && typeof action.payload === "object" && action.payload !== null
    && !Array.isArray(action.payload) && action.payload.authority === "agent" && action.payload.gate === "plan")) {
    try {
      const result = await reviewAudioPlan(stack, productionId);
      lines.push(`plan read: deterministic connected proof agent returned ${result}; no model judged the plan`);
    } catch (error) {
      lines.push(`not proven: connected audio plan read: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      await page.goto(`${stack.local.origin}/studio/${encodeURIComponent(productionId)}/shot-plan`, { waitUntil: "load" });
      await page.waitForSelector('main[data-screen="shot-plan"][data-ready="true"]');
    }
  }

  const workLog: string[] = [];
  const work = studioWorkRuntime(stack.local.deps, rt, { log: (line) => workLog.push(line) });
  const epoch = (await readStudioWorkFence(db, address)).epoch;
  let rough = await readStudioArtifact(db, { ...address, artifactId: "animatic" });
  let roughProgress: StudioListeningRoughProgress | null = null;
  if (greenlight.ok && approvedPlan) for (let i = 0; i < 12 && rough === null; i++) {
    const nudged = await nudgeStudioWork(work, address, { budgetMs: 60_000 });
    workLog.push(JSON.stringify(nudged));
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
      if (!(error instanceof StateConflict) || error.message !== "an action is outstanding for this production") throw error;
      const outstanding = await outstandingStudioActions(db, address);
      roughProgress = { kind: "held", detail: `${error.message}: ${JSON.stringify(outstanding.map(({ id, kind, status, result, payload }) => ({ id, kind, status, result, payload })))}; work=${workLog.join("; ")}` };
      break;
    }
    if (roughProgress === null || roughProgress.kind === "held") break;
    rough = await readStudioArtifact(db, { ...address, artifactId: "animatic" });
  }
  const afterSources = await loadStudioBindingState(db, address);
  const clips = ["scratch-narration/L01", "scratch-narration/L02", "scratch-narration/R01-place", "scratch-narration/R02-place"];
  if (clips.every((id) => afterSources.artifacts.has(id)) && stack.providers.elevenLabs.generations.length >= 4) {
    lines.push("four scratch-voice clips made through the ElevenLabs wire fake");
  }
  let screened = false;
  if (rough === null && roughProgress?.kind === "held" && roughProgress.detail.includes("temp-score") && roughProgress.detail.includes("route_unavailable")) {
    lines.push("not proven: temp-score route held (route_unavailable) so the rough is not made through the real server route");
  } else if (rough === null) {
    const outstanding = await outstandingStudioActions(db, address);
    lines.push(`not proven: listening rough has not been made: ${JSON.stringify(roughProgress)}; pending=${JSON.stringify(outstanding.map(({ kind, status }) => ({ kind, status })))}; work=${workLog.join("; ")}`);
  }
  else {
    const screener = await inviteAndSignIn({ ...stack, productionId }, "screener");
    try {
      await addVirtualPasskey(screener.session.page);
      const call = await decide(screener.session.page, root, "screening");
      screened = call.ok && call.passkey;
      const evidence = await readStudioAnimaticEvidence(db, address, rough.revision.revision, rough.revision.digest);
      const source = evidence?.audio?.reviewSource;
      const fourLines = source?.markers.length === 4 && source.programs.every((program) => program.mediaType.startsWith("audio/"));
      if (call.ok && call.passkey && fourLines) lines.push("listening rough made: 2 recordings, 4 lines, sound only; approved for production");
      else if (call.ok) lines.push(`not proven: listening review evidence or passkey: ${JSON.stringify({ passkey: call.passkey, markers: source?.markers.length, programs: source?.programs })}`);
      else lines.push(`not proven: listening review approval: ${call.detail}`);
      if (screener.session.nonLoopbackRequests().length !== 0) throw new Error("the screener browser made a non-loopback request");
    } finally { await screener.session.close(); }
  }

  const head = await readStudioHead(db, address);
  const run = head === null ? null : await loadStudioRun(db, address, head);
  const intent = run?.run.stations.find((station) => station.slug === "intent");
  const produce = run?.run.stations.find((station) => station.slug === "produce");
  const units = produce?.units.map((unit) => unit.id).sort() ?? [];
  const locked = intent?.status === "locked" && JSON.stringify(units) === JSON.stringify(["audio", "cut"]);
  if (locked && screened) lines.push("intent locked with no shots: units audio, cut");
  else lines.push(`not proven: intent lock (intent=${intent?.status ?? "absent"}, units=${units.join(",") || "none"})`);
  if (locked) {
    const wav = await proofWav();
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
    if (refused.status === 409 && refused.body.error === "consent_missing" && refused.body.line?.includes("Ana Ruiz has no consent on record for this recording")) lines.push("recording refused: Ana Ruiz has no consent on record for this recording");
    else lines.push(`not proven: missing consent refusal: ${JSON.stringify(refused)}`);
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
    if (added.status === 200 && uses.some((use) => use.kind === "consent" && use.scopeId === "R01" && use.cites === grantId)) {
      await page.waitForFunction(() => Array.from(document.querySelectorAll(".stage-made [role=status]")).some((item) => item.textContent === "Added as version 1."));
      lines.push(`recording R01 added with passkey-confirmed consent; use cites grant ${grantId}`);
    } else lines.push(`not proven: recording with cited consent: ${JSON.stringify(added)}`);
    let transcripts = await readStudioTranscripts(db, address);
    for (let i = 0; i < 100 && !transcripts.some((item) => item.recordingId === "R01"); i++) {
      await Bun.sleep(100);
      transcripts = await readStudioTranscripts(db, address);
    }
    if (transcripts.some((item) => item.recordingId === "R01")) lines.push("transcript written for R01");
    else lines.push("not proven: the R01 transcription did not finish");
  } else {
    lines.push("not proven: recording refusal, consented upload and transcription require the locked intent");
  }

  await screenshotStages(stack, productionId, lines);
  const state = await loadStudioBindingState(db, address);
  if (state.medium !== "audio") lines.push(`not proven: production medium was ${state.medium ?? "unset"}`);
  return lines;
}

export async function run(stack: LaneStack): Promise<readonly string[]> {
  await stack.providers.setSyntheticAudio(true);
  try { return await runAudio(stack); }
  finally { await stack.providers.setSyntheticAudio(false); }
}
