import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright";
import candidateFixture from "../../../contracts/studio/agent-candidate/valid-made.json";
import workFixture from "../../../contracts/studio/agent-work/valid-queued.json";
import { withArtifactScope } from "../../../packages/core/src/gcs-store.ts";
import { PASSAGE_CLIP, passageClip } from "../../../packages/bridge/test/fixtures/passage-clip.ts";
import { studioAgentCandidateSchema, studioAgentWorkRecordSchema } from "../../../packages/core/src/studio/agent-work.ts";
import { operationClassSettingsPath } from "../../../packages/pipeline/src/hosted/operation-class-settings.ts";
import type { Json } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { publishJsonValue } from "../../../packages/pipeline/src/hosted/state-values.ts";
import { assembleAgentContext } from "../../../packages/pipeline/src/hosted/studio/agent-context.ts";
import { agentCandidateHeadPath, agentCandidatePath, agentWorkPath } from "../../../packages/pipeline/src/hosted/studio/agent-records.ts";
import { readStudioArtifact } from "../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { ensureStudioIndexEntry, ensureStudioTitle } from "../../../packages/pipeline/src/hosted/studio/commission.ts";
import { INTENT_UNIT, studioDigest, studioProductionScope, type StudioRuntime } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { readStudioShotAcceptance } from "../../../packages/pipeline/src/hosted/studio/shot-acceptance.ts";
import type { StudioAddress } from "../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import type { StudioShotsView, StudioShotView } from "../../../packages/pipeline/src/hosted/studio/shot-phases.ts";
import type { StudioStageView } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import type { StudioChangeRequestView } from "../../../packages/pipeline/src/hosted/studio/change-quote.ts";
import { acceptStage, spend } from "../../../packages/pipeline/test/studio/fixtures/l-prod-world.ts";
import { clock, judgeStillGate, lockIntent, person, RecordingTakeTransport, requireGenerated, reviewStills, RoutedTransport, runGate, runtimeOf, stillFakes } from "../../../packages/pipeline/test/studio/fixtures/produce-flow.ts";
import { F3_CUE_IDS, F3_SHOT_IDS, f3Documents, seedF3 } from "../../../packages/pipeline/test/studio/fixtures/produce-production.ts";
import { syntheticPng } from "../../../packages/providers/test/wire-fakes/png.ts";
import { openBrowserSession } from "../proof/browser.ts";
import { measureStudioPage } from "../proof/measure.ts";
import { startStudioLocalStack, type StudioLocalStack } from "../server/local-stack.ts";
import { testBundleDirectory } from "./bundle.ts";
import { OPENAI_KEY, enrollPasskey, jsonOf, saveKey, send, signIn, textOf, type Session } from "./integration-change-support.ts";

const PRODUCTION_ID = "f3-shots-browser";
const OWNER = "owner@example.test";
const MEMBER = "member@example.test";
const OTHER = "other@example.test";
const SHOT = "SH02";
const camera = { element: "camera", reason: "Follow the light across the floor.", params: { size: "wide", angle: "eye", lensMm: 35, move: { kind: "dolly", direction: "in", speed: "slow" } } };
const floor = { element: "floor-plan", reason: "Keep the window and table on their sides of the room.", params: {
  subjects: [{ id: "window", label: "Window", at: [1, 1] }, { id: "table", label: "Table", at: [5, 3], path: [{ atFrame: 24, to: [4, 3] }] }],
  camera: { at: [1, 4], to: [4, 3] }, axis: { a: "window", b: "table", side: "left" }, crossesLine: false,
} };
const SCREENS = process.env["STUDIO_SCREENS_DIR"];

function docObject(value: Json | undefined): { [key: string]: Json } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("expected a fixture document");
  return value;
}

/** Stock F3 contracts and media grants, with generic shot design and bytes in the local store. */
async function seed(stack: StudioLocalStack, owner: Session) {
  const rt = stack.composition().runtime;
  const media = rt.media;
  if (media === undefined) throw new Error("the local media port is missing");
  const { db } = stack.deps;
  const address = { accountId: owner.accountId, productionId: PRODUCTION_ID };
  const documents = f3Documents().map((doc) => {
    if (doc.artifactId === `shot-contract/${SHOT}`) return { ...doc, content: { ...docObject(doc.content), design: { elements: [camera, floor] } } };
    if (doc.artifactId === "shot-contract/SH04") return { ...doc, content: { ...docObject(doc.content), visualStudy: "The room darkens as the light fades.", prohibitions: [{ kind: "generated_imagery", detail: "Words only for this shot." }] } };
    return doc;
  });
  const seeded = await seedF3(db, { clock, ownerAccountId: owner.accountId, custom: {
    address, documents, shotIds: F3_SHOT_IDS.filter((id) => id !== "SH04"), cueIds: F3_CUE_IDS,
    async mediaDigest(artifactId) {
      if (!artifactId.startsWith("board-study/")) return null;
      const shot = artifactId.split("/")[1]!;
      const width = 320 + F3_SHOT_IDS.indexOf(shot as typeof F3_SHOT_IDS[number]);
      const image = await withArtifactScope({ untilMs: Date.now() + 60_000 }, () =>
        media.store.put({ ...address, unitId: `fixture-${shot}`, operation: "fixture-study" }, syntheticPng(width, 180, "gradient"), "image/png"));
      return image.digest;
    },
  } });
  stack.setRelease(seeded.release);
  await ensureStudioTitle(db, address, "The room");
  await ensureStudioIndexEntry(db, owner.accountId, PRODUCTION_ID, new Date(clock()).toISOString());
  const capsPath = operationClassSettingsPath(owner.accountId);
  await db.transaction(async (tx) => {
    const caps = await tx.get<{ schemaVersion: 1; revision: number; classes: Record<string, { maxOperationMicroUsd: number }> }>(capsPath);
    if (caps === null) throw new Error("fixture caps are missing");
    tx.set(capsPath, { ...caps, revision: caps.revision + 1, classes: { ...caps.classes,
      "board-study": { maxOperationMicroUsd: 50_000 }, "change-interpretation": { maxOperationMicroUsd: 500_000 } } });
  });
  return seeded;
}

/** Reuse the normal accepted-candidate fixtures. Only the camera's reason changes, so no new study is needed to render these states. */
async function prepareCandidate(rt: StudioRuntime, address: StudioAddress) {
  const base = await readStudioArtifact(rt.db, { ...address, artifactId: `shot-contract/${SHOT}` });
  if (base === null) throw new Error("camera shot is missing");
  const ref = { artifactId: base.revision.artifactId, revision: base.revision.revision, digest: base.revision.digest };
  const edited = { ...docObject(base.content), design: { elements: [{ ...camera, reason: "Keep the floor in frame as the light moves." }, floor] } };
  const content = await publishJsonValue(rt.db, studioProductionScope(address.accountId, address.productionId), "studio-document", edited);
  const work = studioAgentWorkRecordSchema.parse({ ...workFixture, productionId: address.productionId, stageId: "shot-plan", role: "art-director",
    bases: [ref], startedBy: { kind: "commission", stageId: "shot-plan", id: address.productionId, at: workFixture.createdAt, person: person(address.accountId) } });
  await rt.db.transaction(async (tx) => tx.set(agentWorkPath(address, work.workId), work));
  const assembled = await assembleAgentContext(rt, address, work);
  if (assembled.kind !== "ready") throw new Error(`candidate material held: ${assembled.detail}`);
  const instructionsDigest = studioDigest("Synthetic shot notes");
  const candidate = studioAgentCandidateSchema.parse({ ...candidateFixture, productionId: address.productionId, stageId: "shot-plan", role: "art-director",
    workId: work.workId, documents: [{ artifactId: ref.artifactId, base: { revision: ref.revision, digest: ref.digest }, content }],
    context: assembled.context, instructionsDigest, answerDigest: studioDigest("Synthetic shot answer") });
  await rt.db.transaction(async (tx) => {
    tx.set(agentWorkPath(address, work.workId), { ...work, executor: "assistant", state: "done", resultId: candidate.candidateId,
      context: assembled.context, contextDigest: assembled.context.digest, instructionsDigest });
    tx.set(agentCandidatePath(address, candidate.candidateId), candidate);
    tx.set(agentCandidateHeadPath(address, "shot-plan"), { schemaVersion: 1, format: "studio-agent-candidate-head-v1", candidateId: candidate.candidateId });
  });
  return { candidate, ref };
}

async function measured(page: Page, tag: string, width: number): Promise<void> {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
  const result = await measureStudioPage(page);
  expect(result.failures).toEqual([]);
  const geometry = await page.evaluate(async () => {
    const imgs = Array.from(document.querySelectorAll<HTMLImageElement>(".shot-strip img, .phase-viewer img"));
    await Promise.all(imgs.map(async (img) => { img.loading = "eager"; await img.decode(); }));
    const ink = Array.from(document.querySelectorAll<HTMLElement>(".phase-cell p, .phase-line, .shot-row-shows")).filter((el) => el.getClientRects().length !== 0);
    const overflow = ink.filter((el) => {
      const own = el.getBoundingClientRect();
      const range = document.createRange(); range.selectNodeContents(el);
      return Array.from(range.getClientRects()).some((rect) => rect.right > own.right + 2 || rect.left < own.left - 2);
    }).map((el) => el.textContent);
    return { width: innerWidth, overflow: document.documentElement.scrollWidth - innerWidth, inkOverflow: overflow, images: imgs.length,
      sheet: Array.from(document.styleSheets).some((sheet) => /l-shots-[a-f0-9]{64}\.css$/u.test(sheet.href ?? "")) };
  });
  expect(geometry).toMatchObject({ width, overflow: 0, inkOverflow: [], sheet: true });
  if (SCREENS !== undefined) {
    await mkdir(SCREENS, { recursive: true });
    await page.screenshot({ path: join(SCREENS, `${tag}-${width}.png`), fullPage: true, animations: "disabled" });
  }
  console.log(`SHOTS ${tag} ${JSON.stringify(geometry)}`);
}

const api = `/api/studio/productions/${PRODUCTION_ID}`;
const shell = `/studio/${PRODUCTION_ID}`;

async function visit(page: Page, stack: StudioLocalStack, path: string, screen: string): Promise<void> {
  await page.goto(`${stack.origin}${path}`, { waitUntil: "load" });
  await page.waitForSelector(`main[data-screen="${screen}"][data-ready="true"]`, { timeout: 15_000 });
}

async function read<T>(stack: StudioLocalStack, owner: Session, path: string): Promise<T> {
  const response = await send(stack, "GET", path, owner);
  if (response.status !== 200) throw new Error(`${path}: ${response.status} ${response.body}`);
  return jsonOf(response) as T;
}

test("a proposed shot list keeps its note and records one acceptance without a second Accept", async () => {
  const stack = await startStudioLocalStack({ accounts: [OWNER, OTHER], bundleDir: await testBundleDirectory(), clock: { now: clock } });
  const browser = await openBrowserSession();
  try {
    const owner = await signIn(stack, OWNER);
    const { address, release } = await seed(stack, owner);
    const rt = stack.composition().runtime;
    const actor = person(owner.accountId);
    await acceptStage(rt.db, "pages", release, address, actor);
    await acceptStage(rt.db, "direction-book", release, address, actor);
    const { candidate, ref } = await prepareCandidate(rt, address);
    const page = browser.page;
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await browser.context.addCookies([{ name: "baklot-studio", value: owner.cookie.split("=")[1]!, url: stack.origin }]);
    const cdp = await browser.context.newCDPSession(page);
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
    const candidatePath = `${api}/stages/shot-plan`;
    await visit(page, stack, `${shell}/shots`, "shots");
    expect(await page.getByText("Shots appear here once you accept the").isVisible()).toBe(true);
    await page.getByRole("link", { name: "Shot list", exact: true }).last().click();
    await page.waitForSelector(`main[data-screen="shot-plan"] [data-candidate="${candidate.candidateId}"]`);
    const proposed = page.locator(`[data-candidate-content] [data-shot="${SHOT}"]`);
    expect(await proposed.locator(".phase-label").allTextContents()).toEqual(["Sketch", "Still", "Camera and lens", "Floor plan", "Take"]);
    expect(await proposed.locator(".phase-reason").allTextContents()).toEqual(["Keep the floor in frame as the light moves.", floor.reason]);
    expect(await proposed.locator('[data-element="camera"] .phase-price').textContent()).toBe("No separate paid operation.");
    for (const width of [1440, 390]) await measured(page, "proposed", width);

    await proposed.getByRole("button", { name: `Remove Camera and lens from ${SHOT}` }).click();
    await proposed.getByLabel("What should change?").fill("The frame can stay wide.");
    const pendingNote = page.waitForResponse((response) => new URL(response.url()).pathname === `${candidatePath}/notes` && response.request().method() === "POST");
    await proposed.getByRole("button", { name: "Pin note" }).click();
    const noted = await pendingNote;
    expect(noted.status()).toBe(200);
    const note = await noted.json() as { readonly noteId: string };
    const afterNote = await read<StudioStageView>(stack, owner, candidatePath);
    expect(afterNote.candidate?.notes.find(({ id }) => id === note.noteId)).toMatchObject({ anchor: null, body: `${SHOT}: Remove Camera and lens.\nThe frame can stay wide.` });
    expect((await send(stack, "POST", `${candidatePath}/notes/${note.noteId}/withdraw`, { ...owner, json: {} })).status).toBe(200);
    await visit(page, stack, `${shell}/shot-plan`, "shot-plan");
    const accepted = page.waitForResponse((response) => new URL(response.url()).pathname === `${candidatePath}/calls` && response.request().method() === "POST");
    await page.locator('button[data-action="accept"]').click();
    const acceptedReply = await accepted;
    if (acceptedReply.status() !== 200) throw new Error(`Shot list acceptance: ${acceptedReply.status()} ${await acceptedReply.text()}`);
    expect((await readStudioArtifact(rt.db, { ...address, artifactId: ref.artifactId }))?.revision.revision).toBe(ref.revision + 1);
    const acceptance = await readStudioShotAcceptance(rt.db, address, candidate.candidateId);
    expect(acceptance).not.toBeNull();
    await visit(page, stack, `${shell}/shot-plan`, "shot-plan");
    expect(await page.locator('button[data-action="accept"]').count()).toBe(0);
    const readback = await read<StudioStageView>(stack, owner, candidatePath);
    if (acceptance?.state === "pending") expect(readback.call.kind).toBe("running");
    else expect(readback.call).toMatchObject({ kind: "made", outcome: "accepted" });
    console.log(`SHOTS candidate note persisted; single acceptance ${acceptance?.state}; no second Accept`);
    expect(errors).toEqual([]);
    expect(browser.nonLoopbackRequests()).toEqual([]);
  } finally {
    await browser.close();
    await stack.close();
  }
}, 120_000);

test("owner follows the accepted shot strip to its existing calls; direct links and prices stay owner-only", async () => {
  const stack = await startStudioLocalStack({ accounts: [OWNER, OTHER], bundleDir: await testBundleDirectory(), clock: { now: clock } });
  const browser = await openBrowserSession();
  try {
    const owner = await signIn(stack, OWNER);
    const auth = await enrollPasskey(stack, owner);
    const { address, release } = await seed(stack, owner);
    expect((await saveKey(stack, owner, auth, "openai", OPENAI_KEY)).status).toBe(200);
    const rt = stack.composition().runtime;
    const actor = person(owner.accountId);
    // This is a distinct read-model fixture. The candidate test above makes its own acceptance through the real page.
    await acceptStage(rt.db, "shot-plan", release, address, actor);
    const base = await readStudioArtifact(rt.db, { ...address, artifactId: `shot-contract/${SHOT}` });
    if (base === null) throw new Error("accepted fixture shot is missing");
    for (const [gate, authority] of [["plan", "instrument"], ["plan", "agent"], ["board", "instrument"], ["greenlight", "instrument"]] as const) {
      await runGate(rt.db, release, INTENT_UNIT, gate, authority, undefined, address);
    }
    const page = browser.page;
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await browser.context.addCookies([{ name: "baklot-studio", value: owner.cookie.split("=")[1]!, url: stack.origin }]);
    const cdp = await browser.context.newCDPSession(page);
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
    const candidatePath = `${api}/stages/shot-plan`;

    await visit(page, stack, `${shell}/shots`, "shots");
    const shotView = await read<StudioShotsView>(stack, owner, `${api}/shots`);
    expect(shotView.waiting).toMatchObject({ shots: 3, items: [{ stage: { id: "storyboard" }, count: 3 }] });
    expect(shotView.shots.map(({ shotId }) => shotId)).toEqual([...F3_SHOT_IDS]);
    expect(await page.locator(".waiting-summary").getAttribute("data-waiting-shots")).toBe("3");
    expect(await page.locator('[data-shot="SH04"] [data-element="sketch"] .stamp').textContent()).toBe("Words only");
    expect(await page.locator('[data-shot="SH01"] [data-element="still"] .stamp').textContent()).toBe("Waits for Storyboard");
    for (const width of [1440, 390]) await measured(page, "shots", width);
    await page.getByRole("navigation", { name: "Show" }).getByRole("link", { name: /Waiting for you/u }).click();
    await page.waitForURL(`**/shots?filter=waiting`);
    await page.waitForFunction(() => document.querySelectorAll(".shots-list .shot-row").length === 3);
    await page.locator(`[data-shot="${SHOT}"] .shot-row-link`).click();
    await page.waitForSelector('main[data-screen="shot"] #phase-floor-plan');
    await page.locator('.shot-head a[href="#phase-floor-plan"]').click();
    await page.waitForURL(`**/shots/${SHOT}#phase-floor-plan`);
    expect(await page.locator("#phase-floor-plan svg.floor-plan").isVisible()).toBe(true);
    expect(await page.locator("#phase-camera").getByText("35 mm").isVisible()).toBe(true);
    expect(await page.locator("#phase-take").getByText("The take waits for its still to be approved.").isVisible()).toBe(true);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await visit(page, stack, `${shell}/shots/${SHOT}#phase-floor-plan`, "shot");
      expect(await page.locator(".contract-fold").getAttribute("open") !== null).toBe(width === 1440);
      await measured(page, "shot", width);
    }

    await page.locator("#phase-sketch").getByRole("link", { name: "Approve the board" }).click();
    await page.waitForSelector('main[data-screen="storyboard"] button[data-action="accept"]');
    const boardPath = `${api}/stages/storyboard`;
    const board = await read<StudioStageView>(stack, owner, boardPath);
    const prepare = await send(stack, "POST", `${boardPath}/calls/prepare`, { ...owner, json: { call: "accept", viewDigest: board.viewDigest } });
    if (prepare.status !== 200) throw new Error(`Board greenlight prepare: ${prepare.status} ${prepare.body}`);
    const response = auth.assert({ challenge: textOf(prepare, "webAuthnChallenge"), rpId: stack.deps.config.relyingPartyId, origin: stack.origin });
    const record = await send(stack, "POST", `${boardPath}/calls/record`, { ...owner, json: { challengeId: textOf(prepare, "challengeId"), response } });
    if (record.status !== 200) throw new Error(`Board greenlight record: ${record.status} ${record.body}`);
    await visit(page, stack, `${shell}/shots/${SHOT}`, "shot");
    expect(await page.locator("#phase-sketch .stamp").textContent()).toBe("Approved");
    expect(await page.locator("#phase-still .stamp").textContent()).toBe("Waits for Sources");
    expect(await page.locator("#phase-take .stamp").textContent()).toBe("Waits for Sources");
    await page.locator("#phase-still").getByRole("link", { name: "Open Sources" }).click();
    await page.waitForSelector(`main[data-screen="sources"] [data-shot="${SHOT}"]`);
    await page.locator(`[data-shot="${SHOT}"]`).getByRole("link", { name: "All phases of this shot" }).click();
    await page.waitForSelector('main[data-screen="shot"] #phase-camera');
    await page.locator("#phase-camera").getByRole("button", { name: `Remove Camera and lens from ${SHOT}` }).click();
    await page.getByLabel("What should change?").fill("Leave the floor plan in place.");
    const quoting = page.waitForResponse((reply) => new URL(reply.url()).pathname === `${api}/changes` && reply.request().method() === "POST");
    await page.locator('[data-action="shot-change"]').getByRole("button", { name: "Change", exact: true }).click();
    const quoted = await quoting;
    const quotePayload = await quoted.json() as { readonly kind: string; readonly requestId?: string };
    if (quoted.status() !== 200 || quotePayload.kind !== "quoted" || quotePayload.requestId === undefined) throw new Error(`Shot change quote: ${quoted.status()} ${JSON.stringify(quotePayload)}`);
    await page.waitForURL(`**/shot-plan/requests/${quotePayload.requestId}`);
    const quote = await read<StudioChangeRequestView>(stack, owner, `${api}/requests/${quotePayload.requestId}`);
    expect(quote).toMatchObject({ target: { artifactId: base.revision.artifactId, baseRevision: base.revision.revision }, text: `${SHOT}: Remove Camera and lens.\nLeave the floor plan in place.`, sent: null });

    expect((await send(stack, "POST", `${api}/invitations`, { ...owner, json: { email: MEMBER, role: "delegate" } })).status).toBe(200);
    const member = await signIn(stack, MEMBER);
    const stranger = await signIn(stack, OTHER);
    for (const signedIn of [member, stranger]) for (const path of [`${api}/shots`, `${api}/shots/${SHOT}`]) {
      const result = await send(stack, "GET", path, signedIn);
      expect([result.status, jsonOf(result)]).toEqual([404, { error: "not_found" }]);
    }
    const memberStage = await read<Record<string, unknown>>(stack, member, candidatePath);
    expect(JSON.stringify(memberStage)).not.toMatch(/forecastLine|maximumMicros|shotQuote|shotHref|\$[0-9]/u);
    const memberContext = await browser.context.browser()!.newContext();
    try {
      const memberPage = await memberContext.newPage();
      await memberContext.addCookies([{ name: "baklot-studio", value: member.cookie.split("=")[1]!, url: stack.origin }]);
      await visit(memberPage, stack, `${shell}/shots/${SHOT}`, "not-found");
      expect(await memberPage.getByRole("heading", { name: "Not found" }).isVisible()).toBe(true);
    } finally { await memberContext.close(); }
    expect((await send(stack, "GET", `${api}/shots/missing`, owner)).status).toBe(404);
    expect(errors).toEqual([]);
    expect(browser.nonLoopbackRequests()).toEqual([]);
    expect(stack.vendor.sends()).toBe(0);
  } finally {
    await browser.close();
    await stack.close();
  }
}, 120_000);

test("a committed take plays on the opened shot in a preaccepted local fixture", async () => {
  const stack = await startStudioLocalStack({ accounts: [OWNER], bundleDir: await testBundleDirectory(), clock: { now: clock } });
  const browser = await openBrowserSession();
  try {
    const owner = await signIn(stack, OWNER);
    const { address, release } = await seed(stack, owner);
    const { db } = stack.deps;
    const actor = person(owner.accountId);
    // The earlier browser test makes its one Shot list acceptance. This fixture starts at that completed stage.
    await acceptStage(db, "shot-plan", release, address, actor);
    await acceptStage(db, "references", release, address, actor);
    await lockIntent(db, release, actor, address);
    const driver = runtimeOf(release, spend, new RoutedTransport(spend, stillFakes(), new RecordingTakeTransport({ [SHOT]: passageClip() })), owner.accountId);
    await requireGenerated(db, driver, SHOT, "shot-still", address);
    await judgeStillGate(db, driver, release, SHOT, address);
    await reviewStills(db, release, [SHOT], { [SHOT]: "approve" }, undefined, address);
    await requireGenerated(db, driver, SHOT, "take", address);

    // The driver and the browser server have separate byte stores. Copy only the bytes the driver actually committed.
    const media = stack.composition().runtime.media;
    if (media === undefined) throw new Error("the local media port is missing");
    const takeId = `take/${SHOT}/1`;
    const stillId = `shot-still/${SHOT}/1`;
    const take = await readStudioArtifact(db, { ...address, artifactId: takeId });
    const still = await readStudioArtifact(db, { ...address, artifactId: stillId });
    if (still === null || take === null) throw new Error("the post-Sources artifacts were not committed");
    const stillRef = { artifactId: stillId, revision: still.revision.revision, digest: still.revision.digest };
    expect(take.revision.inputs).toContainEqual(stillRef);
    for (const artifact of [still, take]) {
      const { digest, type } = artifact.revision;
      const { bytes, mediaType } = driver.artifacts.bytesOf(digest);
      const stored = await withArtifactScope({ untilMs: Date.now() + 60_000 }, () =>
        media.store.put({ ...address, unitId: `fixture-${SHOT}`, operation: `fixture-${type}` }, bytes, mediaType));
      expect(stored.digest).toBe(digest);
    }

    const view = await read<StudioShotView>(stack, owner, `${api}/shots/${SHOT}`);
    expect(view.phases.find(({ element }) => element === "still")).toMatchObject({ state: "approved", thumb: stillRef });
    const result = view.phases.find(({ element }) => element === "take")?.output;
    expect(result).toMatchObject({ kind: "video", media: { artifactId: takeId, revision: take.revision.revision, digest: take.revision.digest } });
    if (result?.kind !== "video") throw new Error("the current take was not projected");
    const errors: string[] = [];
    const page = browser.page;
    page.on("pageerror", (error) => errors.push(error.message));
    await browser.context.addCookies([{ name: "baklot-studio", value: owner.cookie.split("=")[1]!, url: stack.origin }]);
    const cdp = await browser.context.newCDPSession(page);
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      const mediaPath = new URL(result.media.url, stack.origin).pathname;
      const request = page.waitForResponse((reply) => new URL(reply.url()).pathname === mediaPath, { timeout: 10_000 });
      await visit(page, stack, `${shell}/shots/${SHOT}?proof-width=${width}#phase-take`, "shot");
      const received = await request;
      expect([200, 206]).toContain(received.status());
      expect(received.headers()["content-type"]).toBe("video/mp4");
      const video = page.locator("#phase-take video");
      expect(await video.getAttribute("src")).toBe(result.media.url);
      await video.evaluate(async (element) => {
        if (!(element instanceof HTMLVideoElement)) throw new Error("the Take does not have a video");
        element.muted = true;
        await element.play();
      });
      await page.waitForFunction(() => {
        const element = document.querySelector<HTMLVideoElement>("#phase-take video");
        return element !== null && element.currentTime >= 0.2 && element.getVideoPlaybackQuality().totalVideoFrames > 3;
      }, undefined, { timeout: 5_000 });
      const frame = await video.evaluate((element) => {
        if (!(element instanceof HTMLVideoElement)) throw new Error("the Take does not have a video");
        element.pause();
        const pixel = document.createElement("canvas");
        pixel.width = pixel.height = 1;
        const ctx = pixel.getContext("2d");
        if (ctx === null) throw new Error("could not read the decoded frame");
        ctx.drawImage(element, 0, 0, 1, 1);
        return { width: element.videoWidth, height: element.videoHeight, luma: ctx.getImageData(0, 0, 1, 1).data[0]!, time: element.currentTime };
      });
      expect([frame.width, frame.height]).toEqual([PASSAGE_CLIP.width, PASSAGE_CLIP.height]);
      expect(frame.time).toBeGreaterThanOrEqual(0.2);
      expect(frame.luma).toBeGreaterThan(25);
      console.log(`SHOTS playback fixture ${width}px HTTP ${received.status()} ${frame.width}x${frame.height}, decoded frame luma ${frame.luma}`);
      await measured(page, "shot-playback", width);
    }
    expect(errors).toEqual([]);
    expect(browser.nonLoopbackRequests()).toEqual([]);
    expect(stack.vendor.sends()).toBe(0);
  } finally {
    await browser.close();
    await stack.close();
  }
}, 120_000);
