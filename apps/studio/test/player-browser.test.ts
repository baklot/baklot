import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { Browser, Page, Request } from "playwright";
import type { StudioReviewSource } from "../../../packages/core/src/studio/review-media.ts";
import { IsolatedMediaClient } from "../../../packages/bridge/src/isolated-media.ts";
import { withArtifactScope } from "../../../packages/core/src/gcs-store.ts";
import type { StudioMediaRuntime } from "../../../packages/pipeline/src/hosted/studio/media-ports.ts";
import type { StudioReviewRuntime } from "../../../packages/pipeline/src/hosted/studio/review-media.ts";
import { requestStudioReviewMedia } from "../../../packages/pipeline/src/hosted/studio/review-media.ts";
import { STUDIO_REVIEW_WORK_MAX, writeStudioReviewWorkIndex } from "../../../packages/pipeline/src/hosted/studio/review-media-index.ts";
import { writeStudioArtifact } from "../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import type { StudioStageView } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { openBrowserSession, type BrowserSession } from "../proof/browser.ts";
import { makeReviewFixture, type ReviewFixture } from "../proof/fixtures/review-media.ts";
import { measureStudioPage, STUDIO_VIEWPORTS, type StudioViewport } from "../proof/measure.ts";
import { studioRuntimeOf } from "../server/app.ts";
import type { StudioLocalStack } from "../server/local-stack.ts";
import { createProduction, jsonOf, LISTED, send, signIn, startChangeStack, textOf, type Session } from "./integration-change-support.ts";
import { STUDIO_MAX_CLOCK_SKEW_MS } from "../server/clock.ts";
import { fakeSpeech, type FakeSpeech } from "./fake-speech.ts";
import { commissionBody, type LoopbackResponse } from "./support.ts";

/**
 * The player on real stage pages (L-F 6, 7.2): the local stack with its media runtime, real stage views, the media route,
 * review copies made by the local media jobs from media stored through `deps.media`, and notes pinned and answered through
 * the stage's routes by the page. Nothing is stubbed. Some copies are held while they are made: the real media tool waits
 * at a gate for their pictures until the test lets it run, so the waiting states can be looked at, and one stage read is
 * held back, never answered by the test, so a copy can fail before the page reads the stage again. Set STUDIO_SCREENS_DIR
 * to keep, for every state at the five viewports, a full-page screenshot, one of the window at What was made, and the
 * measurement.
 */

const exec = promisify(execFile);
const BROWSER_TIMEOUT_MS = 900_000;
const SCREENS = process.env["STUDIO_SCREENS_DIR"] ?? null;
const DESKTOP: StudioViewport = { width: 1440, height: 900 };
const PREPARING = "Preparing this for review.";
const TAKING_LONGER = "This is taking longer than expected. Reload to check again.";
const WAITING_FOR_ROOM = "The review copy limit has been reached. The studio will try again.";
/** As many review jobs as a production may have in progress, none of them this page's: a request for another is refused for room. */
const FULL = Array.from({ length: STUDIO_REVIEW_WORK_MAX }, (_, index) => `rm_${(index + 1).toString(16).padStart(40, "0")}`);
const NOTE = "Hold the second shot a beat longer before the cut.";
const ANSWER = "Version 2 holds it for twelve more frames.";
const KEPT = "The magenta ground on the second shot is too loud.";
const MEANWHILE = "Check the sound under the second shot.";
/** Frame 75 lies in the second item, where the two versions differ (green in version 1, magenta in version 2). */
const COMPARE_FRAME = 75;

let dir = "";
let stack: StudioLocalStack;
let browser: BrowserSession;
let apiPage: Page;
let owner: Session;
let fixture: ReviewFixture;
/** The shot the plan names, whose still the Sources page offers. */
let stillShot = "";
/** The animatic at versions 1 and 2, both copies made, and a still on Sources. */
let compared = "";
/** The animatic at version 1, its copy made from a review source with no tracks. */
let whole = "";
/** The animatic at versions 1 and 2, each copy made from the fixture's review source: two shots, their lines and a join at frame 60. */
let joined = "";
/** The animatic at version 1, a picture at 30000/1001 frames a second, its copy held at the media tool's gate. */
let held = "";
let holding = true;
let gate = Promise.withResolvers<void>();
let heldDigest = "";
let restoreDecoder: (() => void) | null = null;
/** The animatic at version 1, no copy asked for yet: the page asks while the production has no room for another job. */
let crowded = "";
/** The animatic at version 1, a second picture whose copy cannot be made, its copy failed: Try again is refused for room. */
let crowdedFailed = "";
let crowdedFailedRecord = "";
/** Copies of a picture whose digest has a gate here wait at the media tool's decoder call until the gate opens. */
const gates = new Map<string, { readonly promise: Promise<void>; readonly open: () => void }>();
const failedDigests = new Set<string>();
/**
 * The animatic at versions 1 and 2, no copy asked for yet: version 1 the compared production's second picture, its copy
 * held at its gate while Try again on version 2 waits for room; version 2 a picture whose copy cannot be made.
 */
let paired = "";
let pairedSecond = "";
/** The animatic at versions 1 and 2, no copy asked for yet: two pictures whose copies cannot be made, each held at its gate. */
let opening = "";
let openingFirst = "";
let openingSecond = "";
const measured: Record<string, unknown>[] = [];

const apiRoot = (productionId: string): string => `/api/studio/productions/${encodeURIComponent(productionId)}`;

// Fixture media is published inside the scope a request gives it: the bounded local cache refuses writes without one.
const inRequestScope = <T>(run: () => Promise<T>): Promise<T> => withArtifactScope({ untilMs: Date.now() + 60_000 }, run);

function mediaOf(local: StudioLocalStack): StudioMediaRuntime {
  const media = local.deps.media;
  if (media === undefined || media.tool === null) throw new Error("the local media runtime is missing");
  return media;
}

function browserOf(opened: BrowserSession): Browser {
  const found = opened.context.browser();
  if (found === null) throw new Error("the headless browser is unavailable");
  return found;
}

/** Issue owner requests from a separate page in the real browser session, without navigating the page under test. */
async function ownerRequest(method: "GET" | "POST", requestPath: string, json?: unknown): Promise<LoopbackResponse> {
  return apiPage.evaluate(async ({ method, requestPath, csrf, json }) => {
    const headers: Record<string, string> = { accept: "application/json" };
    if (json !== undefined) headers["content-type"] = "application/json";
    if (method === "POST") headers["x-csrf-token"] = csrf;
    const response = await fetch(requestPath, {
      method, headers, credentials: "same-origin",
      ...(json === undefined ? {} : { body: JSON.stringify(json) }),
    });
    const responseHeaders: Record<string, string> = {};
    response.headers.forEach((value, name) => { responseHeaders[name] = value; });
    return { status: response.status, headers: responseHeaders, body: await response.text() };
  }, { method, requestPath, csrf: owner.csrf, json });
}

async function stageView(productionId: string, stageId: string): Promise<StudioStageView> {
  const read = await ownerRequest("GET", `${apiRoot(productionId)}/stages/${stageId}`);
  expect(read.status).toBe(200);
  return JSON.parse(read.body) as StudioStageView;
}

function playerOf(view: StudioStageView) {
  if (view.made.kind !== "player") throw new Error(`${view.stage.id} shows no player`);
  return view.made.player;
}

/** Writes the animatic's versions, each a picture stored through the media store. */
async function seedAnimatic(productionId: string, programs: readonly Uint8Array[]): Promise<void> {
  const address = { accountId: owner.accountId, productionId };
  for (const [index, bytes] of programs.entries()) {
    const stored = await inRequestScope(() => mediaOf(stack).store.put({ ...address, unitId: "fixture", operation: `animatic-${index + 1}` }, bytes, "video/mp4"));
    await writeStudioArtifact(stack.deps.db, { lineage: { from: "human_input" },
      ...address, artifactId: "animatic", type: "animatic", baseRevision: index === 0 ? null : index,
      content: null, digest: stored.digest, author: { kind: "person", accountId: owner.accountId }, origin: "human_edit", summary: `Version ${index + 1}.`
    });
  }
}

async function seedStill(productionId: string): Promise<void> {
  const address = { accountId: owner.accountId, productionId };
  // Sources lists the plan's shots, each with its still: the still is written for the shot the page offers, not for a shot of the review fixture.
  const offered = await send(stack, "GET", `${apiRoot(productionId)}/stages/sources`, { cookie: owner.cookie });
  expect(offered.status).toBe(200);
  const made = (JSON.parse(offered.body) as StudioStageView).made;
  const block = made.kind === "table" ? made.blocks.find((item) => item.type === "stills") : undefined;
  if (block?.type !== "stills" || block.cards.length !== 1) throw new Error("Sources does not offer one shot's still");
  stillShot = block.cards[0]!.shotId;
  const stored = await inRequestScope(() => mediaOf(stack).store.put({ ...address, unitId: "fixture", operation: "still" }, fixture.still.bytes, "image/png"));
  await writeStudioArtifact(stack.deps.db, { lineage: { from: "human_input" },
    ...address, artifactId: `shot-still/${stillShot}/1`, type: "shot-still", baseRevision: null, content: null,
    digest: stored.digest, author: { kind: "person", accountId: owner.accountId }, origin: "human_edit", summary: "Still."
  });
}

/** Asks for the stage's review copies through the review media route, as the page does. */
async function requestCopies(productionId: string, stageId: string): Promise<readonly string[]> {
  const view = await stageView(productionId, stageId);
  const asked = await ownerRequest("POST", `${apiRoot(productionId)}/stages/${stageId}/review-media`, { viewDigest: view.viewDigest });
  expect(asked.status).toBe(200);
  const ids: unknown = Reflect.get(Object(jsonOf(asked)), "ids");
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string")) throw new Error("the review request named no copies");
  return ids;
}

/**
 * Reads a copy's state through the route the page polls until it is finished or failed. The copy is made by a job in
 * this process that offers nothing to await, so the route is read again after a short real wait, as the page does.
 */
async function settled(productionId: string, stageId: string, id: string): Promise<string> {
  for (let attempt = 0; attempt < 1200; attempt++) {
    const read = await ownerRequest("GET", `${apiRoot(productionId)}/stages/${stageId}/review-media/${id}`);
    expect(read.status).toBe(200);
    const state = textOf(read, "state");
    if (state === "finished" || state === "failed") return state;
    await Bun.sleep(100);
  }
  throw new Error(`the copy ${id} did not settle`);
}

/** A picture whose rate is not a whole number of frames a second: its review copy cannot be made. */
async function ntscPicture(directory: string, colour = "0x404040"): Promise<Uint8Array> {
  const file = path.join(directory, `ntsc-${colour}.mp4`);
  await exec("ffmpeg", ["-nostdin", "-y", "-v", "error", "-f", "lavfi", "-i", `color=c=${colour}:s=320x180:r=30000/1001:d=2`,
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", "-f", "mp4", file]);
  return readFile(file);
}

/** Sets the production's index of review jobs in progress, as the studio keeps it. */
async function setReviewWork(productionId: string, ids: readonly string[]): Promise<void> {
  await stack.deps.db.transaction(async (tx) => { writeStudioReviewWorkIndex(tx, { accountId: owner.accountId, productionId }, ids); });
}

/** The browser clock does not expire the server's launch permit. Advance both independently. */
function steppedServerClock() {
  const clock = stack.deps.clock;
  const realNow = clock.now.bind(clock);
  let offset = 0;
  const spy = spyOn(clock, "now").mockImplementation(() => realNow() + offset);
  return {
    expireLaunchPermit() { offset += 30_000 + STUDIO_MAX_CLOCK_SKEW_MS + 1; },
    restore() { spy.mockRestore(); },
  };
}

function digestOf(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/** Holds every copy of the picture with this digest at the decoder's call until the function returned opens the gate. */
function hold(digest: string): () => void {
  const opened = Promise.withResolvers<void>();
  const gated = { promise: opened.promise, open: () => opened.resolve() };
  gates.set(digest, gated);
  return () => {
    if (gates.get(digest) === gated) gates.delete(digest);
    gated.open();
  };
}

async function visit(page: Page, productionId: string, stageId: string): Promise<void> {
  await page.goto(`${stack.origin}/studio/${encodeURIComponent(productionId)}/${stageId}`, { waitUntil: "load" });
  await page.waitForSelector(`main[data-screen="${stageId}"][data-ready="true"]`, { timeout: 30_000 });
}

/** The player has its picture: the media element holds the frame asked for and the state rests. */
async function pictureSettled(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    const video = document.querySelector<HTMLVideoElement>(".made-player video.frame");
    const state = document.querySelector(".made-player section.player")?.getAttribute("data-state");
    return video !== null && video.readyState >= 2 && !video.seeking && (state === "ready" || state === "paused");
  }, null, { timeout: 30_000 });
}

async function seekTo(page: Page, frame: number): Promise<void> {
  await page.evaluate((target) => {
    const scrub = document.querySelector<HTMLInputElement>(".made-player input.player-scrub");
    if (scrub === null) throw new Error("the player has no position slider");
    scrub.value = String(target);
    scrub.dispatchEvent(new Event("input", { bubbles: true }));
  }, frame);
  await pictureSettled(page);
}

/** The colour of the picture's ground at the top left of the frame shown, read from a canvas the page draws it into. */
async function groundColour(page: Page): Promise<readonly number[]> {
  return page.evaluate(() => {
    const video = document.querySelector<HTMLVideoElement>(".made-player video.frame");
    if (video === null) throw new Error("no picture");
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const context = canvas.getContext("2d");
    if (context === null) throw new Error("no canvas");
    context.drawImage(video, 0, 0);
    return Array.from(context.getImageData(20, 20, 1, 1).data.slice(0, 3));
  });
}

/** Fonts, images, pictures and running animations are in; the page is shown from its top with nothing focused. */
async function settle(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await document.fonts.ready;
    for (const image of Array.from(document.images)) {
      if (image.complete) continue;
      const loaded = Promise.withResolvers<void>();
      image.addEventListener("load", () => loaded.resolve(), { once: true });
      image.addEventListener("error", () => loaded.resolve(), { once: true });
      await loaded.promise;
    }
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    for (const animation of document.getAnimations()) {
      // An animation without end cannot be finished; it is left running.
      if (Number.isFinite(animation.effect?.getComputedTiming().endTime ?? Number.POSITIVE_INFINITY)) animation.finish();
    }
    window.scrollTo(0, 0);
  });
  await page.waitForFunction(() => Array.from(document.querySelectorAll("video")).every((video) => video.readyState >= 2 || video.getAttribute("src") === null || video.error !== null), null, { timeout: 30_000 });
}

/**
 * When STUDIO_SCREENS_DIR is set, a full-page screenshot of the state and one of the window scrolled to What was made (a
 * small window's fixed Stage and Details bar sits over the full-page one); then the measurement of 13 section 7 with the
 * keyboard check.
 */
async function capture(page: Page, state: string, viewport: StudioViewport, mock: string): Promise<readonly string[]> {
  await settle(page);
  const name = `${state}-${viewport.width}x${viewport.height}`;
  if (SCREENS !== null) {
    await mkdir(SCREENS, { recursive: true });
    await page.screenshot({ path: path.join(SCREENS, `${name}.png`), fullPage: true });
    await page.evaluate(() => document.querySelector(".stage-made")?.scrollIntoView({ block: "start" }));
    await page.screenshot({ path: path.join(SCREENS, `${name}-view.png`) });
    await page.evaluate(() => window.scrollTo(0, 0));
  }
  const result = await measureStudioPage(page, { primary: true, keyboard: true });
  measured.push({ state, viewport: `${viewport.width}x${viewport.height}`, mock, screen: result.screen, failures: result.failures, minima: result.minima, counts: result.counts });
  return result.failures.map((failure) => `${name}: ${failure}`);
}

/** Every request the page makes to a path that matches, from now on. */
function requestsTo(page: Page, match: (request: Request) => boolean): Request[] {
  const seen: Request[] = [];
  page.on("request", (request) => {
    if (match(request)) seen.push(request);
  });
  return seen;
}

/** Polls from the test process, so a page whose clock is installed is read without the page's own timers. */
async function until<T>(read: () => Promise<T>, ok: (value: T) => boolean, what: string, ms = 30_000): Promise<T> {
  const started = Date.now();
  for (; ;) {
    const value = await read();
    if (ok(value)) return value;
    if (Date.now() - started > ms) throw new Error(`${what}: still ${JSON.stringify(value)}`);
    await Bun.sleep(50);
  }
}

/** A page's requests to a production's animatic review media route, from now on: each named `POST`, or `GET <record>`. */
function reviewRequests(page: Page, productionId: string): {
  readonly posts: () => Request[];
  readonly after: (request: Request | undefined) => string[];
  readonly count: () => number;
  readonly from: (index: number) => string[];
} {
  const root = `${apiRoot(productionId)}/stages/animatic/review-media`;
  const seen = requestsTo(page, (request) => new URL(request.url()).pathname.startsWith(root));
  const name = (request: Request): string => request.method() === "POST" ? "POST" : `GET ${new URL(request.url()).pathname.slice(root.length + 1)}`;
  return {
    posts: () => seen.filter((request) => request.method() === "POST"),
    after: (request) => {
      const at = request === undefined ? -1 : seen.indexOf(request);
      if (at < 0) throw new Error("the request was not sent");
      return seen.slice(at + 1).map(name);
    },
    count: () => seen.length,
    from: (index) => seen.slice(index).map(name),
  };
}

/** What each request was answered with: its status, or null for one that failed. */
function statuses(requests: readonly Request[]): Promise<(number | null)[]> {
  return Promise.all(requests.map(async (request) => (await request.response())?.status() ?? null));
}

/** The made region's line while the copy is made, or null when it shows none. */
function waitingLine(page: Page): Promise<string | null> {
  return page.locator('.made-player .made-wait p[role="status"]').textContent({ timeout: 1_000 }).catch(() => null);
}

/** The made region's line when the copy could not be made, or null when it shows none. */
function failureLine(page: Page): Promise<string | null> {
  return page.locator('.made-player .made-error p[role="alert"]').textContent({ timeout: 1_000 }).catch(() => null);
}

/** One seeded starter per account (createProduction); a production after it in the same account is a real commission. */
async function commissionProduction(stack: StudioLocalStack, session: Session, title: string, createToken: string): Promise<string> {
  const created = await send(stack, "POST", "/api/studio/productions", { ...session, json: commissionBody(title, createToken) });
  expect(created.status).toBe(200);
  return textOf(created, "productionId");
}

let speech: FakeSpeech;
beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "studio-player-browser-"));
  fixture = await makeReviewFixture(dir);
  speech = await fakeSpeech();
  stack = await startChangeStack({ accounts: [LISTED], inspectionSpawn: speech.spawn });
  owner = await signIn(stack, LISTED);
  if (mediaOf(stack).tool === null) throw new Error("the local media tool is missing");
  const decoder = IsolatedMediaClient.prototype;
  const decodeOriginal = decoder.reviewMedia;
  // Hold the selected copy, then fail it with a retryable worker error. Other copies may have their own gates.
  decoder.reviewMedia = async function(this: IsolatedMediaClient, ...args: Parameters<IsolatedMediaClient["reviewMedia"]>) {
    if (args[0].sourceDigest === heldDigest) {
      if (holding) await gate.promise;
      throw new Error("the review media worker did not answer");
    }
    await gates.get(args[0].sourceDigest)?.promise;
    if (failedDigests.has(args[0].sourceDigest)) throw new Error("the review media worker did not answer");
    return decodeOriginal.apply(this, args);
  };
  restoreDecoder = () => { decoder.reviewMedia = decodeOriginal; };
  compared = await createProduction(stack, owner, "player-compared");
  whole = await commissionProduction(stack, owner, "Player whole", "player-whole");
  held = await commissionProduction(stack, owner, "Player held", "player-held");
  crowded = await commissionProduction(stack, owner, "Player crowded", "player-crowded");
  crowdedFailed = await commissionProduction(stack, owner, "Player crowded and failed", "player-crowded-failed");
  paired = await commissionProduction(stack, owner, "Player paired", "player-paired");
  opening = await commissionProduction(stack, owner, "Player opening", "player-opening");

  browser = await openBrowserSession();
  await browser.context.addCookies([{ name: "baklot-studio", value: owner.cookie.slice("baklot-studio=".length), url: stack.origin }]);
  apiPage = await browser.context.newPage();
  const probe = await apiPage.goto(`${stack.origin}/probe`, { waitUntil: "load" });
  expect(probe?.status()).toBe(200);

  await seedAnimatic(compared, [fixture.versions[0].bytes, fixture.versions[1].bytes]);
  await seedStill(compared);
  const copies = await requestCopies(compared, "animatic");
  expect(copies).toHaveLength(2);
  for (const id of copies) expect(await settled(compared, "animatic", id)).toBe("finished");

  await seedAnimatic(whole, [fixture.versions[0].bytes]);
  const runtime = studioRuntimeOf(stack.deps) as StudioReviewRuntime;
  const empty: StudioReviewSource = { ...fixture.versions[0].source(whole), tracks: [], markers: [], joins: null };
  const requested = await inRequestScope(() => requestStudioReviewMedia(runtime, { accountId: owner.accountId, productionId: whole }, empty, null));
  expect(await settled(whole, "animatic", requested.id)).toBe("finished");

  joined = await commissionProduction(stack, owner, "Player joined", "player-joined");
  await seedAnimatic(joined, [fixture.versions[0].bytes, fixture.versions[1].bytes]);
  for (const item of fixture.versions) {
    const made = await inRequestScope(() => requestStudioReviewMedia(runtime, { accountId: owner.accountId, productionId: joined }, item.source(joined), null));
    expect(await settled(joined, "animatic", made.id)).toBe("finished");
  }

  const heldPicture = await ntscPicture(dir);
  heldDigest = `sha256:${createHash("sha256").update(heldPicture).digest("hex")}`;
  await seedAnimatic(held, [heldPicture]);

  await seedAnimatic(crowded, [fixture.versions[0].bytes]);
  // A picture of its own fails with a retryable worker error, without sharing the held production's gate.
  const crowdedFailedPicture = await ntscPicture(dir, "0x606060");
  failedDigests.add(digestOf(crowdedFailedPicture));
  await seedAnimatic(crowdedFailed, [crowdedFailedPicture]);
  const refused = await requestCopies(crowdedFailed, "animatic");
  expect(refused).toHaveLength(1);
  crowdedFailedRecord = refused[0] ?? "";
  expect(await settled(crowdedFailed, "animatic", crowdedFailedRecord)).toBe("failed");

  const pairedPicture = await ntscPicture(dir, "0x703050");
  pairedSecond = digestOf(pairedPicture);
  await seedAnimatic(paired, [fixture.versions[1].bytes, pairedPicture]);
  const openingFirstPicture = await ntscPicture(dir, "0x507030");
  const openingSecondPicture = await ntscPicture(dir, "0x705030");
  openingFirst = digestOf(openingFirstPicture);
  openingSecond = digestOf(openingSecondPicture);
  failedDigests.add(pairedSecond);
  failedDigests.add(openingFirst);
  failedDigests.add(openingSecond);
  await seedAnimatic(opening, [openingFirstPicture, openingSecondPicture]);
}, BROWSER_TIMEOUT_MS);

afterAll(async () => {
  await speech?.dispose();
  holding = false;
  gate.resolve();
  for (const gated of gates.values()) gated.open();
  restoreDecoder?.();
  try {
    if (SCREENS !== null) await writeFile(path.join(SCREENS, "measurements.json"), `${JSON.stringify(measured, null, 2)}\n`);
    await browser?.close();
  } finally {
    await stack?.close();
    if (dir !== "") await rm(dir, { recursive: true, force: true });
  }
});

describe("the player on real stage pages", () => {
  test("the animatic at versions 1 and 2: compared, a note pinned to a moment and answered, at five viewports", async () => {
    const page = browser.page;
    const misses: string[] = [];
    const ready = playerOf(await stageView(compared, "animatic"));
    expect({ state: ready.state, current: ready.current, versions: ready.timelines.map((timeline) => timeline.version) }).toEqual({ state: "ready", current: 2, versions: [1, 2] });

    for (const viewport of STUDIO_VIEWPORTS) {
      await page.setViewportSize(viewport);
      await visit(page, compared, "animatic");
      await pictureSettled(page);
      await seekTo(page, COMPARE_FRAME);
      expect(await page.locator(".made-player .player-versions button").allInnerTexts()).toEqual(["Version 1", "Version 2"]);
      expect(await page.getAttribute('.made-player .player-versions button[data-version="2"]', "aria-pressed")).toBe("true");
      expect(await page.locator(".made-player output.player-tc").innerText()).toBe("00:00:02:15");
      misses.push(...await capture(page, "animatic-ready", viewport, "animatic-scrubbed"));
    }

    for (const viewport of STUDIO_VIEWPORTS) {
      await page.setViewportSize(viewport);
      await visit(page, compared, "animatic");
      await pictureSettled(page);
      await seekTo(page, COMPARE_FRAME);
      const second = await groundColour(page);
      await page.click('.made-player .player-versions button[data-version="1"]');
      await page.waitForSelector(".made-player .player-comparing:not([hidden])");
      await pictureSettled(page);
      expect(await page.locator(".made-player .player-comparing span").innerText()).toBe("Showing version 1");
      expect(await page.locator('.made-player .player-comparing [data-player="back"]').innerText()).toBe("Back to version 2");
      expect(await page.locator(".made-player output.player-tc").innerText()).toBe("00:00:02:15");
      const first = await groundColour(page);
      // Version 2's ground is magenta here and version 1's green: the frame is kept and the picture is version 1's.
      expect({ secondRedOverGreen: (second[0] ?? 0) > (second[1] ?? 0) + 40, firstGreenOverRed: (first[1] ?? 0) > (first[0] ?? 0) + 40 }).toEqual({ secondRedOverGreen: true, firstGreenOverRed: true });
      misses.push(...await capture(page, "animatic-compare", viewport, "cut-review-compare"));
    }

    for (const viewport of STUDIO_VIEWPORTS) {
      await page.setViewportSize(viewport);
      await visit(page, compared, "animatic");
      await pictureSettled(page);
      await seekTo(page, COMPARE_FRAME);
      await page.click('.made-player [data-player="note"]');
      await page.waitForSelector(".made-player form.player-note-form:not([hidden])");
      expect(await page.isChecked('.made-player input[name="pin"][value="moment"]')).toBe(true);
      const moment = page.locator(".made-player .pin-choice").first();
      expect([await moment.locator(".pin-choice-name").innerText(), await moment.locator(".pin-choice-detail").innerText()]).toEqual(["This moment", "00:00:02:15"]);
      await page.fill(".made-player [data-note-field]", NOTE);
      misses.push(...await capture(page, "animatic-note-form", viewport, "animatic-note"));
    }

    await page.setViewportSize(DESKTOP);
    await visit(page, compared, "animatic");
    await pictureSettled(page);
    await seekTo(page, COMPARE_FRAME);
    await page.click('.made-player [data-player="note"]');
    // The choices are one Tab stop, the chosen one; the arrow keys move the choice and the stop with it.
    const stops = (): Promise<readonly (readonly [string, boolean, number])[]> => page.$$eval('.made-player input[name="pin"]', (radios) =>
      radios.map((radio) => [radio.getAttribute("value") ?? "", radio instanceof HTMLInputElement && radio.checked, radio instanceof HTMLElement ? radio.tabIndex : 0] as const));
    expect(await stops()).toEqual([["moment", true, 0], ["shot", false, -1], ["track", false, -1], ["none", false, -1]]);
    await page.focus('.made-player input[name="pin"][value="moment"]');
    await page.keyboard.press("ArrowDown");
    expect({ stops: await stops(), focused: await page.evaluate(() => document.activeElement?.getAttribute("value")) }).toEqual({
      stops: [["moment", false, -1], ["shot", true, 0], ["track", false, -1], ["none", false, -1]], focused: "shot"
    });
    await page.keyboard.press("ArrowUp");
    expect(await stops()).toEqual([["moment", true, 0], ["shot", false, -1], ["track", false, -1], ["none", false, -1]]);
    // Collapsing the editor keeps the note text, and not the pin choice: reopened, it chooses from the timeline state as it always has (This moment). Cancel drops the text.
    const field = '.made-player [data-note-field]';
    const checkedPin = (): Promise<string | null> => page.evaluate(() => document.querySelector<HTMLInputElement>('.made-player input[name="pin"]:checked')?.value ?? null);
    await page.fill(field, NOTE);
    await page.check('.made-player input[name="pin"][value="none"]');
    await page.click('.made-player [data-player="note"]');
    await page.waitForSelector(".made-player form.player-note-form", { state: "hidden" });
    await page.click('.made-player [data-player="note"]');
    expect({ pin: await checkedPin(), words: await page.inputValue(field) }).toEqual({ pin: "moment", words: NOTE });
    await page.click('.made-player [data-player="cancel-note"]');
    await page.click('.made-player [data-player="note"]');
    expect({ pin: await checkedPin(), words: await page.inputValue(field) }).toEqual({ pin: "moment", words: "" });
    await page.fill(".made-player [data-note-field]", NOTE);
    const pinned = page.waitForResponse((response) => response.url().endsWith(`${apiRoot(compared)}/stages/animatic/notes`) && response.request().method() === "POST");
    await page.click('.made-player [data-player="pin"]');
    expect((await pinned).status()).toBe(200);
    await page.waitForSelector('.stage-notes .note[data-note-state="open"]');
    const open = await stageView(compared, "animatic");
    const note = open.notes.find((entry) => entry.body === NOTE);
    expect(note?.anchor).toMatchObject({ kind: "timeline", start: COMPARE_FRAME, duration: 1, rate: 30 });
    expect(note?.mayAnswer).toBe(true);
    if (note === undefined) throw new Error("the note was not recorded");
    expect(await page.locator(`.note[data-note="${note.id}"] .note-anchor`).innerText()).toBe(note.anchorWords);
    expect(await page.locator(`.note[data-note="${note.id}"] [data-action="note-go"]`).innerText()).toBe("Go to 00:00:02:15");
    expect(await page.locator(".made-player .pin").count()).toBeGreaterThan(0);

    for (const viewport of STUDIO_VIEWPORTS) {
      await page.setViewportSize(viewport);
      await visit(page, compared, "animatic");
      await pictureSettled(page);
      misses.push(...await capture(page, "animatic-note-pinned", viewport, "cut-review-note"));
    }

    await page.setViewportSize(DESKTOP);
    await visit(page, compared, "animatic");
    await pictureSettled(page);
    await page.click(`.note[data-note="${note.id}"] [data-action="note-answer"]`);
    await page.fill(`#answer-${note.id}-field`, ANSWER);
    const answered = page.waitForResponse((response) => response.url().includes(`/notes/${note.id}/answer`) && response.request().method() === "POST");
    await page.click(`.note[data-note="${note.id}"] [data-action="answer-send"]`);
    expect((await answered).status()).toBe(200);
    await page.waitForSelector(`.note[data-note="${note.id}"] .note-reply`);
    const after = (await stageView(compared, "animatic")).notes.find((entry) => entry.id === note.id);
    expect({ state: after?.state, answer: after?.answer?.body }).toEqual({ state: "answered", answer: ANSWER });
    expect(await page.locator(`.note[data-note="${note.id}"] .note-reply .read`).innerText()).toBe(ANSWER);
    expect(await page.locator(`.note[data-note="${note.id}"] .stamp`).innerText()).toBe("Answered");

    for (const viewport of STUDIO_VIEWPORTS) {
      await page.setViewportSize(viewport);
      await visit(page, compared, "animatic");
      await pictureSettled(page);
      misses.push(...await capture(page, "animatic-note-answered", viewport, "cut-review-v2"));
    }

    expect(misses).toEqual([]);
    expect(browser.nonLoopbackRequests()).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  test("the player's Next and Previous, timecode, markers, inspector, join loop and side by side, each measured at five viewports", async () => {
    const page = browser.page;
    const misses: string[] = [];
    const root = ".made-player .player";
    const at = async () => ({
      scrub: await page.locator(`${root} input.player-scrub`).inputValue(),
      timecode: await page.locator(`${root} output.player-tc`).innerText(),
      caption: ((await page.locator(`${root} .viewer-caption`).textContent()) ?? "").replace(/\s+/g, " ").trim(),
    });
    const reach = (scrub: string) => page.waitForFunction((value) => document.querySelector<HTMLInputElement>(".made-player .player-scrub")?.value === value, scrub);

    for (const viewport of STUDIO_VIEWPORTS) {
      await page.setViewportSize(viewport);
      await visit(page, joined, "animatic");
      await pictureSettled(page);

      // One frame each way, and across the join from SH001 into SH002.
      await seekTo(page, 14);
      await page.click(`${root} [data-player="next"]`);
      await reach("15");
      expect((await at()).timecode).toBe("00:00:00:15");
      await page.click(`${root} [data-player="prev"]`);
      await reach("14");
      expect((await at()).timecode).toBe("00:00:00:14");
      await seekTo(page, 59);
      await page.click(`${root} [data-player="next"]`);
      await reach("60");
      const across = await at();
      expect({ timecode: across.timecode, shot: across.caption.slice(0, 5) }).toEqual({ timecode: "00:00:02:00", shot: "SH002" });
      await page.click(`${root} [data-player="prev"]`);
      await reach("59");
      expect((await at()).caption.slice(0, 5)).toBe("SH001");
      await pictureSettled(page);
      misses.push(...await capture(page, "animatic-step", viewport, "cut-review-step"));

      // A line marker puts the playhead on the frame it marks.
      await page.click(`${root} [data-player="marker"][data-marker="line-2"]`);
      await reach("60");
      expect((await at()).timecode).toBe("00:00:02:00");
      await pictureSettled(page);
      misses.push(...await capture(page, "animatic-marker", viewport, "cut-review-marker"));

      // The inspector opens on Timeline, lists the cue sheet on Markers and closes again.
      await page.click(`${root} [data-player="inspector"]`);
      await page.waitForSelector(`${root} .player-inspector`, { state: "visible" });
      expect(await page.getAttribute(`${root} [data-player="tab:timeline"]`, "aria-selected")).toBe("true");
      await page.click(`${root} [data-player="tab:markers"]`);
      expect(await page.locator(`${root} .player-marker-list > li`).count()).toBe(4);
      misses.push(...await capture(page, "animatic-inspector", viewport, "cut-review-inspector"));
      await page.click(`${root} [data-player="inspector"]`);
      await page.waitForSelector(`${root} .player-inspector`, { state: "hidden" });

      // The join: selected, looped from its window clip, and played beside version 1.
      await page.click(`${root} [data-player="join"][data-join="0"]`);
      await reach("60");
      expect(await page.locator(`${root} [data-player="loop"]`).innerText()).toBe("Loop this join");
      expect((await page.locator(`${root} .player-join`).innerText()).replace(/\s+/g, " ")).toContain("Join SH001 to SH002");
      misses.push(...await capture(page, "animatic-join", viewport, "cut-review-join"));
      await page.click(`${root} [data-player="loop"]`);
      await page.waitForFunction(() => {
        const player = document.querySelector<HTMLElement>(".made-player .player");
        const video = player?.querySelector<HTMLVideoElement>(".player-screen:first-child video");
        return video?.loop === true && player?.dataset.state === "playing" && !video.paused;
      }, undefined, { timeout: 30_000 });
      expect((await at()).caption).toBe("Looping the join from SH001 to SH002");
      expect(await page.locator(`${root} [data-player="loop"]`).innerText()).toBe("Stop looping");
      await page.click(`${root} [data-player="side"]`);
      await page.waitForFunction(() => {
        const videos = Array.from(document.querySelectorAll<HTMLVideoElement>(".made-player .player-screen video"));
        return videos.length === 2 && videos.every((video) => !video.paused && video.loop && video.readyState >= 2) && videos[1]?.muted === true;
      }, undefined, { timeout: 30_000 });
      expect((await page.locator(`${root} .player-screen-label`).allTextContents()).join("|")).toBe("Version 2|Version 1");
      misses.push(...await capture(page, "animatic-side-by-side", viewport, "cut-review-side"));
      await page.click(`${root} [data-player="side"]`);
      await page.waitForFunction(() => document.querySelectorAll(".made-player .player-screen:not([hidden]) video").length === 1);
      await page.click(`${root} [data-player="loop"]`);
      await page.waitForFunction(() => document.querySelector<HTMLVideoElement>(".made-player .player-screen:first-child video")?.loop === false);
    }
    expect(misses).toEqual([]);
    expect(browser.nonLoopbackRequests()).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  test("a pin made while the stage changed: view_changed, the stage is read again and what was typed is still there", async () => {
    const page = browser.page;
    await page.setViewportSize(DESKTOP);
    await visit(page, compared, "animatic");
    await pictureSettled(page);
    await seekTo(page, COMPARE_FRAME);
    await page.click('.made-player [data-player="note"]');
    await page.fill(".made-player [data-note-field]", KEPT);
    // The stage changes after the page read it: another note is pinned through the route.
    const before = await stageView(compared, "animatic");
    const meanwhile = await ownerRequest("POST", `${apiRoot(compared)}/stages/animatic/notes`, { viewDigest: before.viewDigest, body: MEANWHILE });
    expect(meanwhile.status).toBe(200);
    const notes = `${apiRoot(compared)}/stages/animatic/notes`;
    const refused = page.waitForResponse((response) => response.url().endsWith(notes) && response.request().method() === "POST");
    const reread = page.waitForResponse((response) => new URL(response.url()).pathname === `${apiRoot(compared)}/stages/animatic` && response.request().method() === "GET");
    await page.click('.made-player [data-player="pin"]');
    const refusal = await refused;
    expect({ status: refusal.status(), body: await refusal.json() }).toEqual({ status: 409, body: { error: "view_changed" } });
    expect((await reread).status()).toBe(200);
    await page.waitForSelector(`.stage-notes .note .note-body >> text=${MEANWHILE}`);
    await page.waitForSelector(".made-player form.player-note-form:not([hidden])");
    expect(await page.inputValue(".made-player [data-note-field]")).toBe(KEPT);
    expect(await page.isChecked('.made-player input[name="pin"][value="moment"]')).toBe(true);
    expect((await stageView(compared, "animatic")).notes.some((entry) => entry.body === KEPT)).toBe(false);
    // What was kept pins as it is once the page holds the stage as it now stands.
    const pinned = page.waitForResponse((response) => response.url().endsWith(notes) && response.request().method() === "POST");
    await page.click('.made-player [data-player="pin"]');
    expect((await pinned).status()).toBe(200);
    await page.waitForSelector(`.stage-notes .note .note-body >> text=${KEPT}`);
    expect((await stageView(compared, "animatic")).notes.find((entry) => entry.body === KEPT)?.anchor).toMatchObject({ kind: "timeline", start: COMPARE_FRAME });
    expect(browser.nonLoopbackRequests()).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  test("the still on Sources: its region picker at five viewports, and Escape leaves no box, no pending region and no request", async () => {
    const page = browser.page;
    const misses: string[] = [];
    for (const viewport of STUDIO_VIEWPORTS) {
      await page.setViewportSize(viewport);
      await visit(page, compared, "sources");
      expect(await page.locator(`img[data-anchor-artifact="shot-still/${stillShot}/1"]`).count()).toBe(1);
      misses.push(...await capture(page, "sources-still", viewport, "sources"));
      await page.click('[data-action="region-start"]');
      await page.waitForSelector(".region-pick .region-surface .region-box");
      expect(await page.locator(".region-pick .region-hint").innerText()).toBe("Drag over the part your note is about. With a keyboard: arrows move the box, Shift and arrows resize it, Enter pins it.");
      misses.push(...await capture(page, "sources-region", viewport, "storyboard-shot"));
    }

    await page.setViewportSize(DESKTOP);
    await visit(page, compared, "sources");
    const writes = requestsTo(page, (request) => request.method() !== "GET");
    const start = page.locator('[data-action="region-start"]');
    expect(await start.innerText()).toBe("Pin a note to part of this picture");
    await start.click();
    await page.waitForSelector(".region-surface .region-box");
    expect(await start.getAttribute("aria-pressed")).toBe("true");
    expect(await page.evaluate(() => document.activeElement?.classList.contains("region-surface") === true)).toBe(true);
    const box = page.locator(".region-box");
    const placed = await box.evaluate((node) => (node instanceof HTMLElement ? node.style.left : ""));
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Shift+ArrowDown");
    expect(await box.evaluate((node) => (node instanceof HTMLElement ? node.style.left : ""))).not.toBe(placed);
    await page.keyboard.press("Escape");
    expect({
      surface: await page.locator(".region-surface").count(),
      box: await page.locator(".region-box").count(),
      hint: await page.locator(".region-hint").count(),
      clear: await page.locator('[data-action="region-clear"]').count(),
      pressed: await start.getAttribute("aria-pressed"),
      focusOnStart: await page.evaluate(() => document.activeElement?.getAttribute("data-action") === "region-start"),
      composer: await page.locator("[data-composer]").count(),
      writes: writes.map((request) => `${request.method()} ${new URL(request.url()).pathname}`),
    }).toEqual({ surface: 0, box: 0, hint: 0, clear: 0, pressed: "false", focusOnStart: true, composer: 0, writes: [] });

    // The same box pinned with Enter leaves a pending region in the composer: Escape is what took it away.
    await start.click();
    await page.waitForSelector(".region-surface .region-box");
    await page.keyboard.press("Enter");
    await page.waitForSelector("[data-composer] select");
    expect(await page.locator("[data-composer] select option:checked").innerText()).toBe(`Part of the still for ${stillShot}`);
    expect(await page.locator(".region-surface.is-pinned .region-box").count()).toBe(1);
    expect(writes).toEqual([]);
    await page.click('[data-composer] [data-action="note-cancel"]');
    await page.click('[data-action="region-clear"]');
    expect(await page.locator(".region-box").count()).toBe(0);

    expect(misses).toEqual([]);
    expect(browser.nonLoopbackRequests()).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  test("a review source with no tracks plays its whole programme: media time advances and decoded bytes rise", async () => {
    const page = browser.page;
    const view = await stageView(whole, "animatic");
    const player = playerOf(view);
    const copy = Object.values(player.timelines[0]?.media ?? {})[0];
    expect({ state: player.state, versions: player.timelines.map((timeline) => timeline.version), kind: copy?.kind }).toEqual({ state: "ready", versions: [1], kind: "video" });
    const misses: string[] = [];
    for (const viewport of STUDIO_VIEWPORTS) {
      await page.setViewportSize(viewport);
      await visit(page, whole, "animatic");
      await pictureSettled(page);
      misses.push(...await capture(page, "animatic-whole", viewport, "animatic"));
    }
    expect(misses).toEqual([]);
    await page.setViewportSize(DESKTOP);
    await visit(page, whole, "animatic");
    await pictureSettled(page);
    expect(await page.locator(".made-player .player-track").count()).toBe(0);
    expect(await page.locator(".made-player video.frame").first().getAttribute("src")).toBe(copy?.url ?? "");
    await page.click('.made-player [data-player="play"]');
    // Media plays on the real clock, so the page reads it every 100 ms of real time for five seconds from the press.
    const samples = await page.evaluate(async () => {
      const video = document.querySelector(".made-player video.frame");
      const section = document.querySelector(".made-player section.player");
      if (!(video instanceof HTMLVideoElement) || section === null) throw new Error("no player");
      const out: { at: number; state: string | null; paused: boolean; time: number; picture: number; sound: number; frameTime: number | null; presented: number; readyState: number; seeking: boolean }[] = [];
      let frameTime: number | null = null;
      let presented = 0;
      const onFrame = (_now: number, metadata: VideoFrameCallbackMetadata): void => {
        frameTime = metadata.mediaTime;
        presented = metadata.presentedFrames;
        callback = video.requestVideoFrameCallback(onFrame);
      };
      let callback = video.requestVideoFrameCallback(onFrame);
      const started = performance.now();
      while (performance.now() - started < 5_000) {
        out.push({
          at: Math.round(performance.now() - started), state: section.getAttribute("data-state"), paused: video.paused, time: video.currentTime,
          picture: Number(Reflect.get(video, "webkitVideoDecodedByteCount")), sound: Number(Reflect.get(video, "webkitAudioDecodedByteCount")),
          frameTime, presented, readyState: video.readyState, seeking: video.seeking
        });
        const tick = Promise.withResolvers<void>();
        setTimeout(() => tick.resolve(), 100);
        await tick.promise;
      }
      video.cancelVideoFrameCallback(callback);
      return out;
    });
    const first = samples[0];
    const last = samples.at(-1);
    const firstPresented = samples.find((sample) => sample.frameTime !== null);
    if (first === undefined || last === undefined) throw new Error("no samples");
    // currentTime is an approximate clock, not a frame-presented signal. Check non-regression at each poll
    // and require both the native clock and presented picture to advance across the observed interval.
    const broken = samples.flatMap((sample, index) => {
      const before = samples[index - 1];
      if (sample.state !== "playing") return [];
      if (sample.paused) return [`paused at ${sample.at} ms`];
      return before !== undefined && before.state === "playing" && sample.time < before.time
        ? [`media time regressed: ${JSON.stringify({ before, sample })}`] : [];
    });
    expect({
      reachedPlaying: samples.some((sample) => sample.state === "playing"),
      advancedOneSecond: last.time - first.time >= 1,
      presentedOneSecond: firstPresented?.frameTime != null && last.frameTime !== null && last.frameTime - firstPresented.frameTime >= 1 && last.presented > firstPresented.presented,
      pictureBytesRose: last.picture > first.picture,
      soundBytesRose: last.sound > first.sound,
      broken,
    }).toEqual({ reachedPlaying: true, advancedOneSecond: true, presentedOneSecond: true, pictureBytesRose: true, soundBytesRose: true, broken: [] });
    await page.click('.made-player [data-player="play"]');
    expect(browser.nonLoopbackRequests()).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  test("while the copy is made the page waits and stops at 20 minutes; a failed copy offers Try again, at five viewports", async () => {
    const page = browser.page;
    const misses: string[] = [];
    for (const viewport of STUDIO_VIEWPORTS) {
      await page.setViewportSize(viewport);
      await visit(page, held, "animatic");
      await page.waitForSelector(`.made-player .made-wait p[role="status"] >> text=${PREPARING}`);
      misses.push(...await capture(page, "animatic-preparing", viewport, "animatic"));
    }
    const preparing = playerOf(await stageView(held, "animatic"));
    expect({ state: preparing.state, line: preparing.line, records: preparing.records.length }).toEqual({ state: "preparing", line: PREPARING, records: 1 });
    const record = preparing.records[0] ?? "";

    // The 20-minute stop, on the browser's own clock.
    const context = await browserOf(browser).newContext();
    try {
      await context.addCookies([{ name: "baklot-studio", value: owner.cookie.slice("baklot-studio=".length), url: stack.origin }]);
      const clocked = await context.newPage();
      await clocked.clock.install();
      const asked = requestsTo(clocked, (request) => new URL(request.url()).pathname.startsWith(`${apiRoot(held)}/stages/animatic/review-media`));
      await clocked.goto(`${stack.origin}/studio/${encodeURIComponent(held)}/animatic`, { waitUntil: "load" });
      const line = (): Promise<string | null> => clocked.locator('.made-player .made-wait p[role="status"]').textContent({ timeout: 1_000 }).catch(() => null);
      await until(line, (text) => text === PREPARING, "the waiting line");
      await until(async () => asked.map((request) => request.method()), (methods) => methods.includes("POST") && methods.includes("GET"), "the page asking and polling");
      await clocked.clock.fastForward("20:00");
      await until(line, (text) => text === TAKING_LONGER, "the 20-minute line");
      const atStop = asked.length;
      // Thirty more minutes on the page's clock: a page still asking would send at least one request in each jump. The
      // browser reports a request to the test over its debugging connection, so each jump is given half a real second.
      await clocked.clock.fastForward("10:00");
      await Bun.sleep(500);
      await clocked.clock.fastForward("20:00");
      await Bun.sleep(500);
      expect({ line: await line(), afterStop: asked.slice(atStop).map((request) => `${request.method()} ${new URL(request.url()).pathname}`) }).toEqual({ line: TAKING_LONGER, afterStop: [] });
    } finally {
      await context.close();
    }

    holding = false;
    gate.resolve();
    expect(await settled(held, "animatic", record)).toBe("failed");
    const failed = playerOf(await stageView(held, "animatic"));
    expect(failed.state).toBe("failed");
    expect(failed.line.startsWith("The review copy could not be made. ")).toBe(true);
    for (const viewport of STUDIO_VIEWPORTS) {
      await page.setViewportSize(viewport);
      await visit(page, held, "animatic");
      expect(await page.locator('.made-player .made-error p[role="alert"]').innerText()).toBe(failed.line);
      expect(await page.locator('.made-player .made-error [data-action="review-again"]').innerText()).toBe("Try again");
      misses.push(...await capture(page, "animatic-failed", viewport, "animatic"));
    }
    const serverClock = steppedServerClock();
    try {
      serverClock.expireLaunchPermit();

      // Try again asks for the copy again; the page then waits for it, and the stage read again polls the copy before it
      // asks again.
      holding = true;
      gate = Promise.withResolvers<void>();
      await page.setViewportSize(DESKTOP);
      await visit(page, held, "animatic");
      const log = reviewRequests(page, held);
      const again = page.waitForResponse((response) => new URL(response.url()).pathname === `${apiRoot(held)}/stages/animatic/review-media` && response.request().method() === "POST");
      await page.click('.made-player [data-action="review-again"]');
      const reply = await again;
      expect({ status: reply.status(), body: await reply.json() }).toEqual({ status: 200, body: { ids: [record], started: true } });
      await page.waitForSelector(`.made-player .made-wait p[role="status"] >> text=${PREPARING}`);
      const tried = log.posts()[0];
      await until(async () => log.after(tried), (names) => names.includes(`GET ${record}`), "the copy polled after Try again");
      expect({ posts: log.posts().length, asked: log.after(tried).filter((name) => name === "POST") }).toEqual({ posts: 1, asked: [] });
      holding = false;
      gate.resolve();
      expect(await settled(held, "animatic", record)).toBe("failed");
    } finally {
      serverClock.restore();
    }

    expect(misses).toEqual([]);
    expect(browser.nonLoopbackRequests()).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  test("a copy refused for room says why and keeps asking until there is room, from the wait and from Try again, at five viewports", async () => {
    const page = browser.page;
    const misses: string[] = [];
    await setReviewWork(crowded, FULL);
    for (const viewport of STUDIO_VIEWPORTS) {
      await page.setViewportSize(viewport);
      await visit(page, crowded, "animatic");
      await page.waitForSelector(`.made-player .made-wait p[role="status"] >> text=${WAITING_FOR_ROOM}`);
      misses.push(...await capture(page, "animatic-no-room", viewport, "animatic"));
    }
    // From here only the page on its own clock asks.
    await page.goto("about:blank");
    expect(misses).toEqual([]);
    expect(playerOf(await stageView(crowded, "animatic"))).toMatchObject({ state: "missing", records: [] });

    const context = await browserOf(browser).newContext();
    try {
      await context.addCookies([{ name: "baklot-studio", value: owner.cookie.slice("baklot-studio=".length), url: stack.origin }]);
      const clocked = await context.newPage();
      await clocked.clock.install();
      const answers = (requests: readonly Request[]): Promise<(number | null)[]> => Promise.all(requests.map(async (request) => (await request.response())?.status() ?? null));
      const waiting = (): Promise<string | null> => clocked.locator('.made-player .made-wait p[role="status"]').textContent({ timeout: 1_000 }).catch(() => null);
      const failure = '.made-player .made-error p[role="alert"]';

      // No room: the page says why, and a minute later asks again.
      const asks = requestsTo(clocked, (request) => request.method() === "POST" && new URL(request.url()).pathname === `${apiRoot(crowded)}/stages/animatic/review-media`);
      await clocked.goto(`${stack.origin}/studio/${encodeURIComponent(crowded)}/animatic`, { waitUntil: "load" });
      await until(waiting, (text) => text === WAITING_FOR_ROOM, "the line about room");
      expect(await (await asks[0]?.response())?.json()).toEqual({ error: "review_work_full" });
      await clocked.clock.fastForward("01:00");
      await until(() => answers(asks), (codes) => codes.length === 2, "the page asking again");
      expect({ codes: await answers(asks), line: await waiting() }).toEqual({ codes: [409, 409], line: WAITING_FOR_ROOM });

      // Room opens: the next request starts the copy and the page follows it to the player, with no reload by the person.
      await setReviewWork(crowded, []);
      await clocked.clock.fastForward("01:00");
      await until(() => answers(asks), (codes) => codes.length >= 3, "the request once there is room");
      expect((await answers(asks)).slice(0, 3)).toEqual([409, 409, 200]);
      await until(() => clocked.locator(".made-player section.player").count(), (count) => count === 1, "the player once the copy is made", 300_000);
      expect(playerOf(await stageView(crowded, "animatic")).state).toBe("ready");

      // Try again on a failed copy with no room: the page says why in place of the failure, then asks again on its own.
      const failed = playerOf(await stageView(crowdedFailed, "animatic"));
      expect(failed.state).toBe("failed");
      const tries = requestsTo(clocked, (request) => request.method() === "POST" && new URL(request.url()).pathname === `${apiRoot(crowdedFailed)}/stages/animatic/review-media`);
      await clocked.goto(`${stack.origin}/studio/${encodeURIComponent(crowdedFailed)}/animatic`, { waitUntil: "load" });
      await until(() => clocked.locator(failure).textContent({ timeout: 1_000 }).catch(() => null), (text) => text === failed.line, "the failed copy's line");
      await setReviewWork(crowdedFailed, FULL);
      await clocked.click('.made-player [data-action="review-again"]');
      await until(waiting, (text) => text === WAITING_FOR_ROOM, "the line about room after Try again");
      expect({ codes: await answers(tries), failures: await clocked.locator(".made-player .made-error").count() }).toEqual({ codes: [409], failures: 0 });
      await setReviewWork(crowdedFailed, []);
      await clocked.clock.fastForward("01:00");
      await until(() => answers(tries), (codes) => codes.length >= 2, "the request once there is room after Try again");
      const reply = await tries[1]?.response();
      expect({ status: reply?.status(), body: await reply?.json() }).toEqual({ status: 200, body: { ids: [crowdedFailedRecord], started: true } });
      // The stage read again follows the copy this request started, which meets the same worker failure.
      await until(() => clocked.locator(failure).textContent({ timeout: 1_000 }).catch(() => null), (text) => text === failed.line, "the copy failing again");
    } finally {
      await context.close();
    }
    expect(browser.nonLoopbackRequests()).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  test("on a two-version stage Try again refused for room keeps waiting when the comparison copy finishes and asks again on its own; Try again with room polls before it asks again", async () => {
    // Version 1's copy runs, held at its gate; version 2's meets a retryable worker failure.
    const openFirst = hold(fixture.versions[1].digest);
    const context = await browserOf(browser).newContext();
    const serverClock = steppedServerClock();
    try {
      const copies = await requestCopies(paired, "animatic");
      expect(copies).toHaveLength(2);
      const [previous = "", current = ""] = copies;
      expect(await settled(paired, "animatic", current)).toBe("failed");
      // As many copies in progress as the production may have, the comparison copy among them.
      await setReviewWork(paired, [previous, ...FULL.slice(1)]);
      const failed = playerOf(await stageView(paired, "animatic"));
      expect({ state: failed.state, current: failed.current, records: failed.records }).toEqual({ state: "failed", current: 2, records: [previous] });

      await context.addCookies([{ name: "baklot-studio", value: owner.cookie.slice("baklot-studio=".length), url: stack.origin }]);
      const clocked = await context.newPage();
      await clocked.clock.install();
      const log = reviewRequests(clocked, paired);
      await clocked.goto(`${stack.origin}/studio/${encodeURIComponent(paired)}/animatic`, { waitUntil: "load" });
      await until(() => failureLine(clocked), (text) => text === failed.line, "the failed copy's line");
      await clocked.click('.made-player [data-action="review-again"]');
      await until(() => waitingLine(clocked), (text) => text === WAITING_FOR_ROOM, "the line about room after Try again");
      expect(await statuses(log.posts())).toEqual([409]);

      // The comparison copy finishes while the request waits for room, which leaves room. The page reads the stage again,
      // where version 2's copy is still failed, and goes on waiting for room: no Try again, and no request before its
      // interval. Then it asks with no click.
      const region = await clocked.$(".made-player");
      if (region === null) throw new Error("the made region is missing");
      openFirst();
      expect(await settled(paired, "animatic", previous)).toBe("finished");
      await until(() => region.evaluate((node) => node.isConnected), (connected) => !connected, "the stage read again once the comparison copy finished");
      await until(() => waitingLine(clocked), (text) => text === WAITING_FOR_ROOM, "the line about room on the stage read again");
      expect({ failures: await clocked.locator(".made-player .made-error").count(), codes: [...new Set(await statuses(log.posts()))] }).toEqual({ failures: 0, codes: [409] });
      serverClock.expireLaunchPermit();
      await clocked.clock.fastForward("01:00");
      await until(() => statuses(log.posts()), (codes) => codes.includes(200), "the request, with no click, once there is room");
      const accepted = (await statuses(log.posts())).indexOf(200);
      const reply = await log.posts()[accepted]?.response();
      expect({ status: reply?.status(), body: await reply?.json() }).toEqual({ status: 200, body: { ids: [previous, current], started: true } });
      // The stage read again follows the copy this request started, which meets the same worker failure.
      await until(() => failureLine(clocked), (text) => text === failed.line, "the copy failing again");
      expect(log.posts()).toHaveLength(accepted + 1);

      // Try again with room: the stage read again polls the copy, held at its gate, and asks again only after its interval;
      // that request names the comparison copy too, which the stage already shows as made, so only the new copy is polled.
      const openSecond = hold(pairedSecond);
      try {
        serverClock.expireLaunchPermit();
        const sent = log.posts().length;
        await clocked.click('.made-player [data-action="review-again"]');
        await until(() => statuses(log.posts()), (codes) => codes.length > sent, "Try again with room");
        const tried = log.posts()[sent];
        const triedReply = await tried?.response();
        expect({ status: triedReply?.status(), body: await triedReply?.json() }).toEqual({ status: 200, body: { ids: [previous, current], started: true } });
        await until(() => waitingLine(clocked), (text) => text === PREPARING, "the copy being made after Try again");
        await until(async () => log.after(tried), (names) => names.includes(`GET ${current}`), "the copy polled after Try again");
        expect(log.after(tried).filter((name) => name === "POST")).toEqual([]);
        const shown = await clocked.$(".made-player");
        await clocked.clock.fastForward("01:00");
        await until(() => statuses(log.posts()), (codes) => codes.length > sent + 1, "the request after its interval");
        const asked = log.posts()[sent + 1];
        const askedReply = await asked?.response();
        expect({ status: askedReply?.status(), body: await askedReply?.json() }).toEqual({ status: 200, body: { ids: [previous, current], started: false } });
        await until(async () => log.after(asked).filter((name) => name === `GET ${current}`).length, (count) => count >= 2, "the copy polled after the request");
        expect({ others: log.after(asked).filter((name) => name !== `GET ${current}`), shown: await shown?.evaluate((node) => node.isConnected) }).toEqual({ others: [], shown: true });
      } finally {
        openSecond();
      }
      await until(() => failureLine(clocked), (text) => text === failed.line, "the copy failing once its gate opens");
    } finally {
      serverClock.restore();
      openFirst();
      await context.close();
    }
    expect(browser.nonLoopbackRequests()).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  test("on a two-version stage the request that finds room is followed: the copy it started is polled and the page asks again only after its interval, even when the comparison copy fails before the stage is read again, and it stops 20 minutes after it began", async () => {
    const openFirst = hold(openingFirst);
    const openSecond = hold(openingSecond);
    const context = await browserOf(browser).newContext();
    const serverClock = steppedServerClock();
    try {
      await setReviewWork(opening, FULL);
      expect(playerOf(await stageView(opening, "animatic"))).toMatchObject({ state: "missing", current: 2, records: [] });
      await context.addCookies([{ name: "baklot-studio", value: owner.cookie.slice("baklot-studio=".length), url: stack.origin }]);
      const clocked = await context.newPage();
      await clocked.clock.install();
      const log = reviewRequests(clocked, opening);

      // No room: the page says why and asks again a minute later.
      await clocked.goto(`${stack.origin}/studio/${encodeURIComponent(opening)}/animatic`, { waitUntil: "load" });
      await until(() => waitingLine(clocked), (text) => text === WAITING_FOR_ROOM, "the line about room");
      await clocked.clock.fastForward("01:00");
      await until(() => statuses(log.posts()), (codes) => codes.length === 2, "the page asking again");
      expect({ codes: await statuses(log.posts()), line: await waitingLine(clocked) }).toEqual({ codes: [409, 409], line: WAITING_FOR_ROOM });

      // Room opens. The stage read that follows the request it lets through waits until the comparison copy that request
      // started has failed.
      await setReviewWork(opening, []);
      const stage = `${apiRoot(opening)}/stages/animatic`;
      const comparisonFailed = Promise.withResolvers<void>();
      let reads = 0;
      await clocked.route((url) => url.pathname === stage, async (route) => {
        if (route.request().method() === "GET" && reads++ === 0) await comparisonFailed.promise;
        await route.continue();
      });
      await clocked.clock.fastForward("01:00");
      await until(() => statuses(log.posts()), (codes) => codes.length >= 3, "the request once there is room");
      const accepted = log.posts()[2];
      const body: unknown = await (await accepted?.response())?.json();
      const ids: unknown = Reflect.get(Object(body), "ids");
      if (!Array.isArray(ids) || ids.length !== 2 || !ids.every((id) => typeof id === "string")) throw new Error(`the request named no two copies: ${JSON.stringify(body)}`);
      const [previous = "", current = ""] = ids as string[];
      expect(body).toEqual({ ids: [previous, current], started: true });
      openFirst();
      expect(await settled(opening, "animatic", previous)).toBe("failed");
      comparisonFailed.resolve();

      // The stage read again shows version 2's copy being made: the page polls it and sends no request before its interval.
      await until(async () => log.after(accepted).filter((name) => name === `GET ${current}`).length, (count) => count >= 2, "the copy polled after the stage was read again");
      expect({ line: await waitingLine(clocked), others: log.after(accepted).filter((name) => name !== `GET ${current}`) }).toEqual({ line: PREPARING, others: [] });

      // After its interval it asks again, which starts the failed comparison copy again. When that copy fails again the page
      // reads the stage again, and still waits for its interval.
      serverClock.expireLaunchPermit();
      const region = await clocked.$(".made-player");
      if (region === null) throw new Error("the made region is missing");
      await clocked.clock.fastForward("01:00");
      await until(() => statuses(log.posts()), (codes) => codes.length >= 4, "the request after its interval");
      const again = await log.posts()[3]?.response();
      expect({ status: again?.status(), body: await again?.json() }).toEqual({ status: 200, body: { ids: [previous, current], started: true } });
      expect(await settled(opening, "animatic", previous)).toBe("failed");
      await until(() => region.evaluate((node) => node.isConnected), (connected) => !connected, "the stage read again once the comparison copy failed again");
      await until(() => waitingLine(clocked), (text) => text === PREPARING, "the line on the stage read again");
      expect(await statuses(log.posts())).toEqual([409, 409, 200, 200]);

      // Twenty minutes after the page began to wait, though it read the stage again twice since, it stops and says so.
      await clocked.clock.fastForward("17:00");
      await until(() => waitingLine(clocked), (text) => text === TAKING_LONGER, "the 20-minute line");
      const atStop = log.count();
      // Thirty more minutes on the page's clock: a page still waiting would send a request in each jump. Nothing signals a
      // request not sent, and the browser reports one over its debugging connection, so each jump is given half a real second.
      await clocked.clock.fastForward("10:00");
      await Bun.sleep(500);
      await clocked.clock.fastForward("20:00");
      await Bun.sleep(500);
      expect({ line: await waitingLine(clocked), afterStop: log.from(atStop) }).toEqual({ line: TAKING_LONGER, afterStop: [] });
    } finally {
      serverClock.restore();
      openFirst();
      openSecond();
      await context.close();
    }
    expect(browser.nonLoopbackRequests()).toEqual([]);
  }, BROWSER_TIMEOUT_MS);
});
