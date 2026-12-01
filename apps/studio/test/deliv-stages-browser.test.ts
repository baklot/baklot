import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "playwright";
import type { StudioProductionFrameView, StudioStageView } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { buildStudioBundle } from "../build.ts";
import { openBrowserSession, type BrowserSession } from "../proof/browser.ts";
import { measureStudioPage } from "../proof/measure.ts";
import type { StudioContext, StudioRouteModule } from "../server/http.ts";
import { createStudioServer } from "../server/app.ts";
import { loadStudioBundle, studioStaticRoutes } from "../server/static.ts";
import { closeServer, listenLoopback, testDeps } from "./support.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.join(here, "../web");
const TIMEOUT_MS = 600_000;
const SHOTS = process.env["STUDIO_DELIV_SHOTS"] ?? null;
/** The viewports these four stages are looked at in (W1d). */
const VIEWPORTS = [{ width: 1440, height: 900 }, { width: 1024, height: 768 }, { width: 768, height: 1024 }, { width: 390, height: 844 }, { width: 360, height: 740 }] as const;
const DIGEST = `sha256:${"3f9a0c1d2e4b".padEnd(64, "7")}`;
const WORK_ID = `dw_${"a".repeat(64)}`;
const SPEND = { spentMicros: 0, reservedMicros: 0, budgetMicros: null, leftMicros: null, line: "No spending limit set. Nothing can be spent until you set one." } as const;
const SYSTEM = (label: string) => ({ maker: { kind: "system" as const, label }, at: "2026-11-20T10:00:00.000Z" });
const TIMELINE_NAME = "the-harbor-v3.otio";
const OTIO = {
  OTIO_SCHEMA: "Timeline.1", name: "the-harbor-v3",
  tracks: {
    OTIO_SCHEMA: "Stack.1", children: [
      { OTIO_SCHEMA: "Track.1", kind: "Video", children: [{ OTIO_SCHEMA: "Clip.2", name: "SH01", source_range: { start_time: { value: 0, rate: 24 }, duration: { value: 120, rate: 24 } } }, { OTIO_SCHEMA: "Clip.2", name: "SH02", source_range: { start_time: { value: 0, rate: 24 }, duration: { value: 96, rate: 24 } } }] },
      { OTIO_SCHEMA: "Track.1", kind: "Audio", children: [{ OTIO_SCHEMA: "Clip.2", name: "Mix", source_range: { start_time: { value: 0, rate: 24 }, duration: { value: 216, rate: 24 } } }] },
    ],
  },
};

/** Section 7's words for these stages that the client prints itself; every other line is the server's, sent in the view. */
const CLIENT_WORDS = ["\"Open the timeline file\"", "\"Download the timeline file\"", "\"The timeline as editing software opens it: OpenTimelineIO.\"", "\"The timeline file did not load.\"", "frames at ${", "a second, ${", "\"Files\""];
/** Section 7's server words these fixtures carry, which must reach the page exactly. */
const SERVER_WORDS = {
  "master-spec": ["1920 by 1080 picture and sound", "1920 by 1080, 24 frames a second, H.264", "AAC, 48 kHz, stereo", "-14 LUFS, plus or minus 1", "No higher than -1 dB", "No more than 7 LU", "A WebVTT file beside the picture", "Format check on the 20 November master", "Picture and sound match the format.", "39,447,085 bytes", "3f9a0c1d2e4b"],
  package: ["Timeline: OpenTimelineIO, the-harbor-v3.otio", "Picture and sound: MP4 (H.264, AAC)", "Notes: every note with its timecode", "Open the timeline file", "the-harbor-v3.otioz"],
  release: ["Picture locked (Cut review)", "Mix", "Final checks", "Handoff", "1 of the 4 stages it depends on are not accepted yet.", "Every likeness, voice, licence and consent this film uses is on record."],
  destinations: ["YouTube: picture and sound with captions", "Podcast feed: the soundtrack alone", "The studio does not publish to these places. Once the film is released, get a link to each file below and upload it there yourself."],
} as const;
const PRE_RELEASE = "Nothing is released yet. Links can be made once Release is accepted.";
const RELEASED = "Released by you, 21 November.";

const STAGES = [
  { id: "master-spec", label: "Master format" }, { id: "package", label: "Handoff" }, { id: "release", label: "Release" }, { id: "destinations", label: "Destinations" },
] as const;
type DelivStage = (typeof STAGES)[number]["id"];

function frameView(): StudioProductionFrameView {
  return {
    viewer: { kind: "owner" }, productionId: "prod_deliv", title: "The harbor", scope: "Film · documentary", waiting: "release", spend: SPEND, paused: false, followOn: 0,
    phases: [{ id: "deliver", name: "Deliver", number: "09", stages: STAGES.map((stage) => ({ id: stage.id, label: stage.label, purpose: "Delivery.", stamp: stage.id === "release" ? "waiting_human" : "passed", word: stage.id === "release" ? "Waiting for you" : "Accepted" })) }],
  } as unknown as StudioProductionFrameView;
}

function tool(lead: string, value: string, status: "passed" | "held") {
  return { lead, value, tool: "Counted", status, detail: { command: null, input: [], sha256: DIGEST, values: null, ran: null, ranWhen: null, note: null, record: { instrument: "fixture", check: null, planRevision: null, notRequiredFor: null } } };
}

function stageView(id: DelivStage, released: boolean): StudioStageView {
  const label = STAGES.find((stage) => stage.id === id)!.label;
  const release = id === "release";
  const base = {
    viewer: { kind: "owner" }, productionId: "prod_deliv", productionTitle: "The harbor",
    stage: { id, label, phase: { id: "deliver", name: "Deliver", number: "09" }, craft: null, purpose: "Delivery.", question: release ? "Release the film?" : null, kind: release ? "decision" : "projection" },
    status: { stamp: release ? "waiting_human" : "passed", word: release ? "Waiting for you" : "Accepted", line: "", links: [], engine: null },
    version: 3,
    call: release
      ? { kind: "decide", question: "Release the film?", starts: null, accept: { label: "Release", enabled: false, why: "Release waits for Handoff.", whyLinks: [], passkey: true, hasPasskey: true }, sendBack: { enabled: true, passkey: true }, invite: null, links: [] }
      : { kind: "not_applicable", text: "", go: null, next: null, links: [] },
    madeWhen: "20 November", inherited: [], share: null, change: null, notes: [], agents: [],
    empty: { tools: "No tool measures this stage.", agents: "No agent has read this stage." },
    versions: [], inputs: [], feeds: [], spend: SPEND, costNote: null, costEmpty: null, cost: [], detailsNote: [], next: null, viewDigest: "sha256:view", delivery: null,
  };
  switch (id) {
    case "master-spec":
      return {
        ...base,
        made: { kind: "document", madeBy: SYSTEM("the master tool"), blocks: [
          { type: "heading", text: "1920 by 1080 picture and sound" },
          { type: "rows", rows: [["Picture", "1920 by 1080, 24 frames a second, H.264"], ["Sound", "AAC, 48 kHz, stereo"], ["Loudness", "-14 LUFS, plus or minus 1"], ["Peak", "No higher than -1 dB"], ["Loudness range", "No more than 7 LU"], ["Captions", "A WebVTT file beside the picture"]] },
          { type: "list", items: ["The master is made."] },
        ] },
        tools: [tool("Format check on the 20 November master", "Picture and sound match the format.", "passed")],
        files: [{ name: "the-harbor-main.mp4", bytes: 39_447_085, sha256: DIGEST }, { name: "the-harbor-main.vtt", bytes: 2_048, sha256: DIGEST }],
      } as unknown as StudioStageView;
    case "package":
      return {
        ...base,
        made: { kind: "player", madeBy: SYSTEM("the master tool, from the locked cut"), player: { stageId: "package", title: "The handoff", focus: "handoff", emphasize: [], shotDetails: false, range: null, current: 3, timelines: [], pins: [], state: "preparing", line: "The handoff is being prepared.", records: [] }, blocks: [{ type: "list", items: ["Timeline: OpenTimelineIO, the-harbor-v3.otio", "Picture and sound: MP4 (H.264, AAC)", "Notes: every note with its timecode"] }] },
        tools: [tool("OTIO check", "The timeline opens and every clip's media is found.", "passed")],
        files: [{ name: "the-harbor-v3.otioz", bytes: 41_200_113, sha256: DIGEST }, { name: "master/main", bytes: 39_447_085, sha256: DIGEST }],
      } as unknown as StudioStageView;
    case "release":
      return {
        ...base,
        made: { kind: "document", madeBy: SYSTEM("the release gate"), blocks: [{ type: "release", gates: [
          { id: "cut-review", label: "Picture locked (Cut review)", stamp: "passed", word: "Accepted" },
          { id: "mix", label: "Mix", stamp: "passed", word: "Accepted" },
          { id: "qc", label: "Final checks", stamp: "passed", word: "Accepted" },
          { id: "package", label: "Handoff", stamp: "waiting_human", word: "Waiting for you" },
        ] }] },
        tools: [tool("Gate", "1 of the 4 stages it depends on are not accepted yet.", "held"), tool("Rights", "Every likeness, voice, licence and consent this film uses is on record.", "passed")],
        files: [],
      } as unknown as StudioStageView;
    case "destinations":
      return {
        ...base,
        made: { kind: "document", madeBy: SYSTEM("you"), blocks: [{ type: "list", items: ["Podcast feed: the soundtrack alone", "YouTube: picture and sound with captions"] }, { type: "read", text: SERVER_WORDS.destinations[2] }] },
        tools: [], files: [],
        delivery: {
          release: { current: released, line: released ? RELEASED : PRE_RELEASE },
          files: released ? [
            { key: "master/main", label: "The main master", format: "MP4 (H.264, AAC), 1920 by 1080", size: "39,447,085 bytes", digest: DIGEST, linkable: true },
            { key: "the-harbor-main.vtt", label: "Captions for the main master", format: "WebVTT", size: "2,048 bytes", digest: DIGEST, linkable: true },
            { key: "the-harbor-v3.otioz", label: "The handoff", format: "OpenTimelineIO with its media (.otioz)", size: "41,200,113 bytes", digest: DIGEST, linkable: true },
          ] : [],
          links: [], owner: true, timeline: null, again: null, exportable: false, note: null,
        },
      } as unknown as StudioStageView;
  }
}

const state = { released: false, rebuilt: false, timelineReads: [] as string[], timelineFails: false, failed: false, member: false, againRequests: [] as unknown[], againError: "" };

function stub(): StudioRouteModule {
  return [
    { method: "GET", path: "/auth/session", handle: (ctx: StudioContext) => ctx.json(200, { accountId: "acct_deliv", email: "owner@example.test", standing: state.member ? "member" : "owner", fresh: true, csrfToken: "csrf-deliv" }) },
    { method: "GET", path: "/api/studio/productions/:id", handle: (ctx: StudioContext) => ctx.json(200, frameView()) },
    { method: "GET", path: "/api/studio/productions/:id/stages/:stageId", handle: (ctx: StudioContext) => {
      const id = ctx.params["stageId"] ?? "";
      if (!STAGES.some((stage) => stage.id === id)) return ctx.json(404, { error: "not_found" });
      const base = stageView(id as DelivStage, state.released);
      // A rebuilt production: the old release is voided (Out of date) and the new handoff is ready, so the server's call state is the decision, enabled.
      const view = state.rebuilt && id === "release" && base.call.kind === "decide"
        ? { ...base, status: { ...base.status, stamp: "stale", word: "Out of date" }, call: { ...base.call, accept: { ...base.call.accept, enabled: true, why: null } } } as StudioStageView : base;
      const retry = state.failed && (id === "master-spec" || id === "package") ? {
        release: { line: "", current: false }, files: [], links: [], owner: true, timeline: null,
        again: { kind: id === "master-spec" ? "masters" : "package", line: id === "master-spec" ? "The master could not be made. The studio could not store a file." : "The handoff could not be made.", workId: WORK_ID },
        exportable: false, note: null,
      } : null;
      ctx.json(200, { ...view, viewer: state.member ? { kind: "member", role: "approver" } : view.viewer,
        ...(retry === null ? {} : { delivery: retry }),
        ...(state.failed && id === "package" ? { made: { kind: "nothing", text: "Nothing was made." } } : {}),
      });
    } },
    { method: "POST", path: "/api/studio/productions/:id/delivery/again", handle: (ctx: StudioContext) => {
      state.againRequests.push(ctx.readJson());
      if (state.againError !== "") return ctx.json(409, { error: state.againError });
      state.failed = false;
      ctx.json(200, { workId: "dw_test" });
    } },
    { method: "GET", path: "/api/studio/productions/:id/delivery/timeline/:revision", handle: (ctx: StudioContext) => {
      state.timelineReads.push(ctx.params["revision"] ?? "");
      if (state.timelineFails) return ctx.json(500, { error: "store_failed" });
      ctx.json(200, OTIO);
    } },
  ];
}

let server: Server;
let origin = "";
let bundleDir = "";
let session: BrowserSession;

beforeAll(async () => {
  bundleDir = await mkdtemp(path.join(os.tmpdir(), "studio-deliv-"));
  await buildStudioBundle({ outDir: bundleDir });
  server = createStudioServer(testDeps(), [studioStaticRoutes(await loadStudioBundle(bundleDir)), stub()]);
  origin = `http://127.0.0.1:${await listenLoopback(server)}`;
  session = await openBrowserSession();
  if (SHOTS !== null) await mkdir(SHOTS, { recursive: true });
}, TIMEOUT_MS);

afterAll(async () => {
  try {
    await session?.close();
  } finally {
    await closeServer(server);
    await rm(bundleDir, { recursive: true, force: true });
  }
});

async function open(page: Page, stageId: DelivStage): Promise<void> {
  await page.goto(`${origin}/studio/prod_deliv/${stageId}`, { waitUntil: "load" });
  await page.waitForFunction(() => document.querySelector("main")?.dataset.ready === "true", undefined, { timeout: 15_000 });
}

const mainText = (page: Page) => page.evaluate(() => document.querySelector("main")?.textContent ?? "");

describe("the delivery stages' client modules", () => {
  test("every client word of section 7 for these stages is in their sources, and they load no blob, data or markup", async () => {
    const files = ["stages/delivery.ts", "stages/master-spec.ts", "stages/package.ts", "stages/release.ts", "stages/destinations.ts", "deliv-styles.ts", "styles/85-l-deliv.css"];
    const text = (await Promise.all(files.map((file) => readFile(path.join(WEB, file), "utf8")))).join("\n");
    expect(CLIENT_WORDS.filter((word) => !text.includes(word))).toEqual([]);
    for (const banned of ["innerHTML", "outerHTML", "insertAdjacentHTML", "setAttribute(\"style\"", "style=\"", "\"blob:", "\"data:", "\u2014", "\u2013", "Get a link", "Copy the link"]) {
      expect({ banned, found: text.includes(banned) }).toEqual({ banned, found: false });
    }
  });

  test("each stage prints its section 7 words exactly, and Destinations offers no link before or after release", async () => {
    const page = session.page;
    await page.setViewportSize({ width: 1440, height: 900 });
    for (const released of [false, true]) {
      state.released = released;
      for (const { id } of STAGES) {
        await open(page, id);
        const text = await mainText(page);
        expect({ id, missing: SERVER_WORDS[id].filter((word) => !text.includes(word)) }).toEqual({ id, missing: [] });
      }
      const text = await mainText(page);
      expect(text.includes(released ? RELEASED : PRE_RELEASE)).toBe(true);
      expect(await page.evaluate(() => ({
        files: document.querySelectorAll("main .delivery-files > li").length,
        links: document.querySelectorAll("main .delivery-area a, main .delivery-area button").length,
      }))).toEqual({ files: released ? 3 : 0, links: 0 });
    }
    state.released = false;
    await open(page, "release");
    expect(await page.evaluate(() => Array.from(document.querySelectorAll("main ul.gate-list.release-gates > li"), (li) => [li.querySelector("a")?.getAttribute("href"), li.querySelector(".stamp")?.textContent]))).toEqual([
      ["/studio/prod_deliv/cut-review", "Accepted"], ["/studio/prod_deliv/mix", "Accepted"], ["/studio/prod_deliv/qc", "Accepted"], ["/studio/prod_deliv/package", "Waiting for you"],
    ]);
    expect(await mainText(page)).toContain("Release the film?");
    // The Gate, Rights and format check rows are only under Measured by tools, never in What was made (spec 4.5, RD2).
    for (const id of ["master-spec", "release"] as const) {
      await open(page, id);
      expect({ id, made: await page.evaluate(() => Array.from(document.querySelectorAll("main [data-artifact]"), (el) => el.textContent ?? "").join(" ")) }).toEqual({ id, made: expect.not.stringMatching(/Format check on|Every likeness|stages it depends on are not accepted/) });
    }
  }, TIMEOUT_MS);

  test("a rebuilt Release keeps its Out of date label and still renders the decision, enabled, before any round is open", async () => {
    const page = session.page;
    await page.setViewportSize({ width: 1440, height: 900 });
    state.rebuilt = true;
    try {
      await open(page, "release");
      expect(await page.evaluate(() => ({
        stamp: document.querySelector("header.stage-head .stamp")?.textContent,
        accept: document.querySelector<HTMLButtonElement>("header.stage-head [data-action=accept]")?.disabled,
        sendBack: document.querySelector<HTMLButtonElement>("header.stage-head [data-action=send-back]")?.disabled,
      }))).toEqual({ stamp: "Out of date", accept: false, sendBack: false });
    } finally {
      state.rebuilt = false;
    }
  }, TIMEOUT_MS);

  test("Open the timeline file shows the file, saves it only when asked, leaves no address in the page, and Escape closes it", async () => {
    const page = session.page;
    await page.setViewportSize({ width: 1440, height: 900 });
    state.timelineReads = [];
    state.timelineFails = false;
    await open(page, "package");
    const addresses = () => page.evaluate(() => Array.from(document.querySelectorAll("[href],[src]"), (element) => element.getAttribute("href") ?? element.getAttribute("src") ?? "").filter((value) => value.startsWith("blob:") || value.startsWith("data:")));
    expect(await addresses()).toEqual([]);
    await page.click("button[data-action='open-timeline']");
    await page.waitForSelector("dialog[open] pre.otio-file");
    if (SHOTS !== null) await page.screenshot({ path: path.join(SHOTS, "package-timeline-dialog-1440x900.png") });
    expect(state.timelineReads).toEqual(["3"]);
    expect(await page.evaluate(() => ({
      title: document.querySelector("dialog #dialog-title")?.textContent,
      lines: Array.from(document.querySelectorAll("dialog .dialog-body > p"), (p) => p.textContent),
      text: document.querySelector("dialog pre.otio-file")?.textContent?.split("\n")[1],
    }))).toEqual({
      title: TIMELINE_NAME,
      lines: ["The timeline as editing software opens it: OpenTimelineIO.", "the-harbor-v3: 216 frames at 24 a second, 2 tracks, 3 clips.", "Download the timeline file"],
      text: "  \"OTIO_SCHEMA\": \"Timeline.1\",",
    });
    expect(await addresses()).toEqual([]);
    const saved = page.waitForEvent("download");
    await page.click("dialog button[data-action='download-timeline']");
    const file = await saved;
    expect(file.suggestedFilename()).toBe(TIMELINE_NAME);
    expect(JSON.parse(await readFile((await file.path())!, "utf8"))).toEqual(OTIO);
    expect(await addresses()).toEqual([]);
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.querySelector("dialog")?.open === false);

    state.timelineFails = true;
    await page.click("button[data-action='open-timeline']");
    await page.waitForSelector("dialog[open] [role='alert']");
    expect(await page.evaluate(() => document.querySelector("dialog [role='alert']")?.textContent)).toBe("The timeline file did not load.");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.querySelector("dialog")?.open === false);
    state.timelineFails = false;
  }, TIMEOUT_MS);

  test("Make again reaches delivery for an owner and is absent for a member", async () => {
    const page = session.page;
    state.failed = true;
    state.member = false;
    state.againRequests = [];
    await open(page, "master-spec");
    const button = page.locator("button.lit[data-action='delivery-again']");
    expect(await button.count()).toBe(1);
    expect(await button.textContent()).toBe("Make again");
    state.againError = "view_changed";
    await button.click();
    await page.waitForSelector(".frame-notice[role='status']");
    expect(await mainText(page)).toContain("This stage changed while you were reading it.");
    state.againError = "";
    await button.click();
    await page.waitForFunction(() => document.querySelector("button[data-action='delivery-again']") === null);
    expect(state.againRequests).toEqual([
      { stageId: "master-spec", viewDigest: "sha256:view", workId: WORK_ID },
      { stageId: "master-spec", viewDigest: "sha256:view", workId: WORK_ID },
    ]);
    state.failed = true;
    await open(page, "package");
    expect(await page.locator("button.lit[data-action='delivery-again']").count()).toBe(1);
    state.againError = "nothing_to_make_again";
    await page.click("button[data-action='delivery-again']");
    await page.waitForSelector("[role='alert']:not([hidden])");
    expect(await mainText(page)).toContain("There is nothing to make again here.");
    state.againError = "";
    await page.click("button[data-action='delivery-again']");
    await page.waitForFunction(() => document.querySelector("button[data-action='delivery-again']") === null);
    expect(state.againRequests.at(-1)).toEqual({ stageId: "package", viewDigest: "sha256:view", workId: WORK_ID });
    state.failed = true;
    state.member = true;
    await open(page, "master-spec");
    expect(await page.locator("button[data-action='delivery-again']").count()).toBe(0);
    state.failed = false;
    await open(page, "package");
    await page.click("button[data-action='open-timeline']");
    await page.waitForSelector("dialog[open] pre.otio-file");
    expect(await page.locator("dialog").textContent()).toContain("Notes are left out of this copy.");
    await page.keyboard.press("Escape");
    state.member = false;
  }, TIMEOUT_MS);

  test("at every viewport the four stages measure clean", async () => {
    const page = session.page;
    const failures: { stage: string; viewport: string; failures: readonly string[] }[] = [];
    for (const released of [false, true]) {
      state.released = released;
      for (const viewport of VIEWPORTS) {
        await page.setViewportSize(viewport);
        for (const { id } of STAGES) {
          if (released && id !== "destinations") continue;
          await open(page, id);
          const result = await measureStudioPage(page, { keyboard: true });
          const name = `${id}${released ? "-released" : ""}-${viewport.width}x${viewport.height}`;
          if (SHOTS !== null) await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });
          if (result.failures.length > 0) failures.push({ stage: id, viewport: name, failures: result.failures });
        }
      }
    }
    state.released = false;
    expect(failures).toEqual([]);
  }, TIMEOUT_MS);
});
