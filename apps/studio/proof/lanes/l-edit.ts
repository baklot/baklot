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
import { hostedActionPath, type Action } from "../../../../packages/pipeline/src/hosted/production-state.ts";
import { validateCaptions } from "../../../../packages/core/src/studio/documents/captions.ts";
import { advanceEditorial } from "../../../../packages/pipeline/src/hosted/studio/editorial/advance.ts";
import { advanceFinalLock } from "../../../../packages/pipeline/src/hosted/studio/editorial/finishing-advance.ts";
import { canMakeFinal, finishingLock, finishingStatusPath } from "../../../../packages/pipeline/src/hosted/studio/editorial/finishing-candidates.ts";
import { readStageBinding, readStageCalls, stageCallState } from "../../../../packages/pipeline/src/hosted/studio/stage-calls.ts";
import { loadStudioStageRegistry } from "../../../../packages/pipeline/src/hosted/studio/stage-registry.ts";
import { editorialRenderFor } from "../../../../packages/pipeline/src/hosted/studio/editorial/renders.ts";
import { readMediaFacts } from "../../../../packages/pipeline/src/hosted/studio/editorial/facts.ts";
import { readStudioActJournal } from "../../../../packages/pipeline/src/hosted/studio/act-journal-store.ts";
import { readAgentWork, readAgentWorkIndex } from "../../../../packages/pipeline/src/hosted/studio/agent-records.ts";
import { readStudioArtifact } from "../../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { readStudioProductionView } from "../../../../packages/pipeline/src/hosted/studio/controller.ts";
import { loadStudioRun, readStudioHead } from "../../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import type { StudioStageView } from "../../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { studioRuntimeOf } from "../../server/app.ts";
import { startStudioLocalStack, type StudioLocalStack } from "../../server/local-stack.ts";
import { fakeSpeech } from "../../test/fake-speech.ts";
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

type Work = { readonly workId: string; readonly stageId: string; readonly kind: string; readonly claimed: boolean };
type Bound = { readonly workId: string; readonly challengeId: string; readonly kind: string; readonly notes: readonly { readonly noteId: string; readonly body: string }[]; readonly material: { readonly items: readonly { readonly id: string; readonly digest: string; readonly kind: string; readonly value?: unknown }[] }; readonly media: readonly { readonly id: string; readonly digest: string }[] };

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
    seen = await listProductionWork(client, productionId);
    const items = (seen as { items?: Work[] }).items ?? [];
    const work = items.find((item) => item.stageId === stageId && item.kind === kind && !item.claimed);
    if (work) return work;
    await Bun.sleep(300);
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

async function completeRead(client: Client, productionId: string, stageId: string): Promise<void> {
  const work = await readWork(client, productionId, stageId, "read");
  const cited = work.media.length > 0 ? work.media : work.material.items.filter((item) => item.kind === "subject");
  requireThat(cited.length > 0, `${stageId} read had no subject`);
  const result = await tool(client, "studio_read_submit", {
    workId: work.workId, challengeId: work.challengeId, outcome: "no_concerns",
    text: "The fixture read found no concerns.", evidence: cited.slice(0, 50).map(({ id, digest }) => ({ id, digest })),
  });
  requireThat(result.result === "recorded" || result.result === "pass" || result.result === "held", `${stageId} read was refused: ${JSON.stringify(result)}`);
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

function firstCut(seed: SeededEditorialProduction): { timeline: Timeline; sound: SoundEdit } {
  const timeline: Timeline = {
    schemaVersion: 1, fps: 30,
    items: seed.shotIds.map((shotId) => ({ kind: "take" as const, shotId, take: seed.takes[shotId], inFrame: 0, outFrame: 45 })),
    transitions: [
      { from: "SH001", to: "SH002", method: "cut", frames: 0, audioRelation: "none" },
      { from: "SH002", to: "SH003", method: "cut", frames: 0, audioRelation: "none" },
    ],
  };
  const placements: SoundEdit["placements"] = {
    L1: { kind: "voice", artifact: seed.voices.L1, anchor: { shotId: "SH001", offsetFrames: 0 }, sourceInFrame: 0, durationInFrames: 45, volume: 1, duckTo: 0.3, fadeInFrames: 0, fadeOutFrames: 0 },
    L2: { kind: "voice", artifact: seed.voices.L2, anchor: { shotId: "SH002", offsetFrames: 0 }, sourceInFrame: 0, durationInFrames: 45, volume: 1, duckTo: 0.3, fadeInFrames: 0, fadeOutFrames: 0 },
    L3: { kind: "voice", artifact: seed.voices.L3, anchor: { shotId: "SH003", offsetFrames: 0 }, sourceInFrame: 0, durationInFrames: 45, volume: 1, duckTo: 0.3, fadeInFrames: 0, fadeOutFrames: 15 },
    MUSIC: { kind: "score", artifact: seed.score, anchor: { shotId: "SH001", offsetFrames: 0 }, sourceInFrame: 0, durationInFrames: 135, volume: 0.4, fadeInFrames: 0, fadeOutFrames: 0 },
    BED: { kind: "bed", artifact: seed.bed, anchor: { shotId: "SH001", offsetFrames: 0 }, sourceInFrame: 0, durationInFrames: 90, volume: 0.4, fadeInFrames: 0, fadeOutFrames: 0, loop: false },
  };
  return { timeline, sound: { schemaVersion: 2, placements, intentionalSilences: [], duckRampFrames: 10 } };
}

async function visit(page: Page, origin: string, productionId: string, stageId: string): Promise<void> {
  await page.goto(`${origin}/studio/${encodeURIComponent(productionId)}/${stageId}`, { waitUntil: "load" });
  await page.waitForSelector(`main[data-screen="${stageId}"][data-ready="true"]`);
}

async function waitStage(page: Page, root: string, stageId: string, condition: (view: StudioStageView) => boolean): Promise<StudioStageView> {
  const end = Date.now() + WAIT_MS;
  let view: StudioStageView | undefined;
  while (Date.now() < end) {
    view = await stageJson<StudioStageView>(page, `${root}/stages/${stageId}`);
    if (condition(view)) return view;
    await Bun.sleep(300);
  }
  throw new Error(`${stageId} did not become ready: ${JSON.stringify({ status: view?.status, call: view?.call, candidate: view?.candidate })}`);
}

export async function run(shared: LaneStack): Promise<StudioLaneResult> {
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
    await page.goto(`${local.origin}/signin`, { waitUntil: "load" });
    await page.waitForSelector('main[data-screen="signin"][data-ready="true"]');
    await page.fill("#email", email);
    await page.click('form[data-action="send-code"] button[type="submit"]');
    await page.waitForSelector('form[data-action="sign-in"]:not([hidden])');
    const message = local.resend.messages().filter((item) => item.to === email).at(-1);
    const code = message === undefined ? undefined : /\b(\d{8})\b/.exec(message.text)?.[1];
    requireThat(code, "the editorial sign-in message has no code");
    await page.fill("#code", code);
    await page.click('form[data-action="sign-in"] button[type="submit"]');
    await page.waitForURL(/\/account\/passkey(?:\?.*)?$/);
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
  try {
    const filters = spawnSync("ffmpeg", ["-hide_banner", "-filters"], { encoding: "utf8" });
    requireThat(filters.status === 0, "ffmpeg filters could not be read");
    const drawtext = /\bdrawtext\b/.test(filters.stdout);
    if (!drawtext && process.env["STUDIO_LANE_ALLOW_NO_DRAWTEXT"] !== "1") {
      throw new Error("l-edit requires ffmpeg with drawtext; set STUDIO_LANE_ALLOW_NO_DRAWTEXT=1 only for a partial run, not proof");
    }
    const fixture = await makeEditorialFixture(dir);
    const seed = await seedEditorialProduction(stack, fixture);
    diagnostic = seed;
    const address = { accountId: seed.accountId, productionId: seed.productionId };
    const root = `/api/studio/productions/${encodeURIComponent(seed.productionId)}`;
    restore = stack.local.setRelease(seed.release);
    const { page } = stack.session;
    const credential = await addVirtualPasskey(page);
    agent = await connectProofAgent({ origin: stack.local.origin, consent: consentInBrowser(page) });
    client = await openProofMcp(agent);
    await visit(page, stack.local.origin, seed.productionId, "cut");
    const inputs = await stageJson<StudioStageView>(page, `${root}/stages/cut`);
    requireThat(inputs.inputs !== "every" && inputs.inputs.length === 4 && inputs.inputs.every((item) => item.stamp === "passed"), `First cut inputs are not accepted: ${JSON.stringify(inputs.inputs)}`);
    const runtime = studioRuntimeOf(stack.local.deps);
    await withArtifactScope({ untilMs: Date.now() + WAIT_MS }, () => advanceEditorial(runtime, address));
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
    requireThat(submitted.result === "candidate", `First cut was refused: ${JSON.stringify(submitted)}`);
    const ready = await waitStage(page, root, "cut", (view) => view.candidate !== null && view.candidate !== undefined && view.call.kind === "decide" && view.call.accept.enabled);
    requireThat(ready.made.kind === "player", `First cut accepted candidate has no player: ${JSON.stringify({ made: ready.made, call: ready.call, candidate: ready.candidate })}`);
    await page.reload({ waitUntil: "load" });
    await waitForPlayer(page, "cut");
    const render = await editorialRenderFor(stack.local.deps.db, address, "cut", ready.candidate!.candidateId);
    requireThat(render?.state === "finished" && render.outcome?.status === "ok" && render.outcome.facts !== null, `candidate render did not finish: ${JSON.stringify(render?.failure)}`);
    requireThat(render.outcome.facts.frames === 135 && render.outcome.facts.fps === 30, "candidate render has the wrong duration");
    lines.push(`first cut: version 1 rendered, ${render.outcome.facts.frames} frames at 30 fps, ${cut.timeline.items.length} picture clips and ${Object.keys(cut.sound.placements).length} sound clips`);
    const probe = await editorialRenderFor(stack.local.deps.db, address, "takes", 1);
    requireThat(probe?.kind === "probe" && probe.state === "finished" && probe.outcome?.status === "ok", "the input probe did not finish");
    const ffmpeg = spawnSync("ffmpeg", ["-version"], { encoding: "utf8" });
    const version = /^ffmpeg version (\S+)/.exec(ffmpeg.stdout)?.[1];
    requireThat(ffmpeg.status === 0 && version, "the host ffmpeg version is unavailable");
    lines.push(`render: probe, cut and review copy through declared commands; ffmpeg ${version}`);
    await callStage(page, stack.local.origin, seed.productionId, root, "cut", "accept");
    await completeRead(client, seed.productionId, "continuity");
    await completeRead(client, seed.productionId, "sound-edit");
    const continuity = await stageJson<StudioStageView>(page, `${root}/stages/continuity`);
    requireThat(continuity.tools.some((row) => row.lead === "Scene change" && !row.value.includes("has not been measured")), "scene changes were not measured");
    const joinScores = render.outcome.measurements.find((measurement) => measurement.id === "joins")?.values.joins;
    requireThat(Array.isArray(joinScores) && joinScores.length === 2, "the render did not measure both joins");
    await callStage(page, stack.local.origin, seed.productionId, root, "continuity", "accept");
    await callStage(page, stack.local.origin, seed.productionId, root, "sound-edit", "accept");
    lines.push("first cut accepted; continuity and sound edit read version 1; scene change at 2 joins");

    await visit(page, stack.local.origin, seed.productionId, "cut-review");
    await waitForPlayer(page, "cut-review");
    await stepAndRead(page, 60);
    await page.locator('.player [data-player="note"]').click();
    await page.locator('.player-note-form input[name="pin"][value="moment"]').check();
    await page.locator(".player-note-form textarea").fill("Change this moment on SH002.");
    const pinResponse = page.waitForResponse((item) => new URL(item.url()).pathname === `${root}/stages/cut-review/notes` && item.request().method() === "POST");
    await page.locator('.player-note-form [data-player="pin"]').click();
    const pin = await pinResponse;
    const pinBody = await pin.json() as { noteId?: string };
    requireThat(pin.status() === 200 && typeof pinBody.noteId === "string", `the note was refused: ${JSON.stringify(pinBody)}`);
    await page.locator(".stage-notes li.note").filter({ hasText: "Change this moment on SH002." }).waitFor();
    await callStage(page, stack.local.origin, seed.productionId, root, "cut-review", "send-back");
    lines.push(`cut review: note pinned to SH002 at 00:00:02:00; sent back with passkey ${credential}`);
    const revise = await readWork(client, seed.productionId, "cut", "revise");
    const answer = [{ noteId: pinBody.noteId, body: "Changed the noted picture." }];
    const wrong = structuredClone(cut.timeline);
    const wrongShot = wrong.items[2];
    requireThat(wrongShot?.kind === "take", "SH003 is not a take");
    wrongShot.inFrame = 15; wrongShot.outFrame = 60;
    const rejected = await submitDocuments(client, revise, [{ artifactId: "timeline", value: wrong }, { artifactId: "sound-edit", value: cut.sound }], answer);
    requireThat(rejected.result === "refused" && JSON.stringify(rejected.refusal).includes("unchanged_at_note"), `wrong-shot answer was not refused: ${JSON.stringify(rejected)}`);
    const afterRefusal = await stageJson<StudioStageView>(page, `${root}/stages/cut-review`);
    requireThat(afterRefusal.notes.some((note) => note.id === pinBody.noteId && note.state === "sent" && note.answer === null), "the refused answer changed the sent note");
    const revised = structuredClone(cut.timeline);
    const changedShot = revised.items[1];
    requireThat(changedShot?.kind === "take", "SH002 is not a take");
    changedShot.inFrame = 15; changedShot.outFrame = 60;
    const accepted = await submitDocuments(client, revise, [{ artifactId: "timeline", value: revised }, { artifactId: "sound-edit", value: cut.sound }], answer);
    requireThat(accepted.result === "candidate", `the corrected revision was refused: ${JSON.stringify(accepted)}`);
    const candidate2 = await waitStage(page, root, "cut", (view) => view.candidate != null && view.call.kind === "decide" && view.call.accept.enabled);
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
    await callStage(page, stack.local.origin, seed.productionId, root, "cut", "accept");
    await completeRead(client, seed.productionId, "continuity");
    await completeRead(client, seed.productionId, "sound-edit");
    await callStage(page, stack.local.origin, seed.productionId, root, "continuity", "accept");
    await callStage(page, stack.local.origin, seed.productionId, root, "sound-edit", "accept");
    await callStage(page, stack.local.origin, seed.productionId, root, "cut-review", "accept");
    await waitStage(page, root, "mix", (view) => JSON.stringify(view).includes("Choose how loud the film plays first."));
    lines.push("picture locked on version 2; Mix waits: Choose how loud the film plays first.");
    await visit(page, stack.local.origin, seed.productionId, "mix");
    const chooser = page.locator('fieldset input[type="radio"][value="ebu-r128"]');
    requireThat(await chooser.count() === 1, "Mix's loudness chooser is not present on the page");
    await chooser.check();
    const loudnessResponse = page.waitForResponse((item) => new URL(item.url()).pathname === `${root}/loudness` && item.request().method() === "POST");
    await page.getByRole("button", { name: "Use this standard" }).click();
    const chosen = await loudnessResponse;
    requireThat(chosen.status() === 200, `loudness choice refused: ${chosen.status()} ${await chosen.text()}`);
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
    if (drawtext) {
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
    // Same-role candidate reads are excluded by the studio's maker-independence rule.
    for (const stageId of (drawtext ? ["picture", "mix", "titles-captions"] : ["picture", "mix"])) {
      await waitStage(page, root, stageId, (view) => view.candidate != null && view.call.kind === "decide" && view.call.accept.enabled);
    }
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
    await callStage(page, stack.local.origin, seed.productionId, root, "mix", "accept");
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
    const captions = await waitStage(page, root, "titles-captions", (view) => view.tools.some((row) => row.lead === "Captions" && /^\d+ captions/.test(row.value)));
    const captionLine = captions.tools.find((row) => row.lead === "Captions")?.value ?? "";
    const captionCount = /^(\d+) captions/.exec(captionLine);
    requireThat(captionCount, `captions were not measured: ${captionLine}`);
    lines.push(`titles and captions: ${captionCount[1]} captions timed at pauses; 2 title cards`);
    await callStage(page, stack.local.origin, seed.productionId, root, "titles-captions", "accept");
    const assemblyDeadline = Date.now() + WAIT_MS;
    let assembly: { status: string; reason: string } | undefined;
    while (Date.now() < assemblyDeadline) {
      const current = await readStudioProductionView(stack.local.deps.db, address, seed.release);
      assembly = current.evaluation?.graph.stations.flatMap((station) => station.units)
        .find((unit) => unit.id === "cut")?.gates.find((gate) => gate.id === "assembly");
      if (assembly?.status === "passed" || assembly?.status === "failed") break;
      await Bun.sleep(300);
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
      await Bun.sleep(300);
    }
    requireThat(produceLocked, "the produce station did not lock");
    lines.push("final checks: accepted; produce locked");
    await visit(page, stack.local.origin, seed.productionId, "sound-edit");
    await waitForPlayer(page, "sound-edit");
    await stepAndRead(page, 50);
    await page.locator('.player [data-player="note"]').click();
    await page.locator('.player-note-form input[name="pin"][value="moment"]').check();
    await page.locator(".player-note-form textarea").fill("Change the sound at this moment.");
    const soundPin = page.waitForResponse((item) => new URL(item.url()).pathname === `${root}/stages/sound-edit/notes` && item.request().method() === "POST");
    await page.locator('.player-note-form [data-player="pin"]').click();
    const soundPinResult = await soundPin;
    const soundNote = await soundPinResult.json() as { noteId?: string };
    requireThat(soundPinResult.status() === 200 && typeof soundNote.noteId === "string", `sound note was refused: ${soundPinResult.status()} ${JSON.stringify(soundNote)}`);
    await callStage(page, stack.local.origin, seed.productionId, root, "sound-edit", "send-back");
    const soundWork = await readWork(client, seed.productionId, "sound-edit", "revise");
    const revisedSound = structuredClone(cut.sound);
    revisedSound.placements.L2!.volume = 0.75;
    const soundResult = await submitDocuments(client, soundWork, [{ artifactId: "sound-edit", value: revisedSound }], [{ noteId: soundNote.noteId, body: "Adjusted the narration at the note." }]);
    requireThat(soundResult.result === "candidate", `sound revision was refused: ${JSON.stringify(soundResult)}`);
    await waitStage(page, root, "sound-edit", (view) => view.candidate != null && view.call.kind === "decide" && view.call.accept.enabled);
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
      console.error("l-edit diagnostic", JSON.stringify({ address, journal, work, editorialWork, proxy: proxy?.revision, render: render && { state: render.state, kind: render.kind, failure: render.failure }, gates: view.evaluation?.graph, assemblyActions, finalLockDebug, completed: lines }));
    }
    throw error;
  } finally {
    await client?.close();
    if (agent) await revokeProofAgent(agent);
    stack.speech.setToneCues(null);
    restore?.();
    await rm(dir, { recursive: true, force: true });
  }
}
