import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Locator, Page } from "playwright";
import type { StudioDeliveryExport, StudioDeliveryFile, StudioDeliveryView, StudioProductionFrameView, StudioStageView } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { buildStudioBundle } from "../build.ts";
import { openBrowserSession, type BrowserSession } from "../proof/browser.ts";
import { measureStudioPage } from "../proof/measure.ts";
import { settleStudioPage } from "../proof/settle.ts";
import type { StudioContext, StudioRouteModule } from "../server/http.ts";
import { createStudioServer } from "../server/app.ts";
import { loadStudioBundle, studioStaticRoutes } from "../server/static.ts";
import { closeServer, listenLoopback, testDeps } from "./support.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.join(here, "../web");
const TIMEOUT_MS = 600_000;
const SHOTS = process.env["STUDIO_DELIV_SHOTS"] ?? null;
/** The viewports these stages are looked at in (W1d). */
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

/** Section 7's and 3.7's words for these stages that the client prints itself; every other line is the server's, sent in the view. */
const CLIENT_WORDS = [
  "\"Open the timeline file\"", "\"Download the timeline file\"", "\"The timeline as editing software opens it: OpenTimelineIO.\"", "\"The timeline file did not load.\"", "frames at ${", "a second, ${", "\"Files\"",
  "\"Get a link\"", "\"Download\"", "\"Copy the link\"", "\"Stop this link\"", "\"Copied.\"", "\"Links you made\"", "\"The link could not be copied.\"",
  "\"Audit exports\"", "\"Make an audit export now\"", "\"What\"", "\"Version\"", "\"Date\"", "\"Digest\"", "\"Record\"", "\"Not recorded\"",
];
/** Section 7's server words these fixtures carry, which must reach the page exactly. */
const SERVER_WORDS = {
  "master-spec": ["1920 by 1080 picture and sound", "1920 by 1080, 24 frames a second, H.264", "AAC, 48 kHz, stereo", "-14 LUFS, plus or minus 1", "No higher than -1 dB", "No more than 7 LU", "A WebVTT file beside the picture", "Format check on the 20 November master", "Picture and sound match the format.", "39,447,085 bytes", "3f9a0c1d2e4b"],
  package: ["Timeline: OpenTimelineIO, the-harbor-v3.otio", "Picture and sound: MP4 (H.264, AAC)", "Notes: every note with its timecode", "Open the timeline file", "the-harbor-v3.otioz"],
  release: ["Picture locked (Cut review)", "Mix", "Final checks", "Handoff", "1 of the 4 stages it depends on are not accepted yet.", "Every likeness, voice, licence and consent this film uses is on record."],
  destinations: ["YouTube: picture and sound with captions", "Podcast feed: the soundtrack alone", "The studio does not publish to these places. Once the film is released, get a link to each file below and upload it there yourself."],
  archive: ["Animatic", "26 October 2026", "d872f76b81f8", "Titles & captions", "captions/16x9", "Audit export 2", "Every archived file matches its digest."],
} as const;
const PRE_RELEASE = "Nothing is released yet. Links can be made once Release is accepted.";
const RELEASED = "Released by you, 21 November.";
const VOIDED = "The last release no longer holds: what it released has changed. Release it again to make new links.";
const MEMBER_WHY = {
  destinations: "Only the owner of this production can get a link to these files.",
  archive: "Only the owner of this production can get a link to an audit export or make one.",
} as const;
const NO_SIGNER_WHY = "The studio cannot make links here, so no file has Get a link.";
const PRODUCTION = "prod_deliv";

/** The released files, keyed as the server keys them: a request names only these keys. */
const RELEASED_FILES = [
  { key: "master:16x9", label: "The 16x9 master", format: "MP4 (H.264, AAC), 1920 by 1080", size: "39,447,085 bytes", digest: DIGEST },
  { key: "master:soundtrack", label: "The soundtrack master", format: "M4A (AAC)", size: "14,203,381 bytes", digest: DIGEST },
  { key: "captions:16x9", label: "Captions for the 16x9 master", format: "WebVTT", size: "2,048 bytes", digest: DIGEST },
  { key: "handoff", label: "The handoff", format: "OpenTimelineIO with its media (.otioz)", size: "41,200,113 bytes", digest: DIGEST },
] as const;

/** Archive's ledger: one row a version, a missing record date and digest included. */
const LEDGER = [
  { what: "Animatic", version: 1, date: "26 October 2026", digest: "d872f76b81f8", record: "animatic" },
  { what: "Script", version: 1, date: null, digest: "Not recorded", record: "script" },
  { what: "Master", version: 1, date: "28 November 2026", digest: "4f1c0a9e2b77", record: "master/16x9" },
  { what: "Titles & captions", version: 2, date: "26 November 2026", digest: "d27b81c6f04e", record: "captions/16x9" },
  { what: "Handoff", version: 1, date: "29 November 2026", digest: "c0f6e1d48a39", record: "handoff" },
] as const;
const exportWork = (n: number): string => `dw_${String(n).repeat(64)}`;
const MATCHES = "Every archived file matches its digest.";
const CHECK_LINE = "1 archived file does not match its digest: captions/16x9, version 2.";
const MISSING_RECORDS = "2 records the production holds are missing from the export.";
const NONE_YET = "No audit export has been made yet.";
const BEING_MADE = "The audit export is being made.";
const COULD_NOT = "The audit export could not be made: The studio could not store a file.";
const KEPT = "Kept: 214 files, 2,931,447,205 bytes. Nothing is deleted: no retention rule is set.";
const LABELS = new Map<string, string>([...RELEASED_FILES.map((file) => [file.key, file.label] as const), ...[1, 2, 3].map((n) => [`export:${exportWork(n)}`, `Audit export ${n}`] as const)]);

/** What each refused link says, under the Get a link that was pressed (3.7 and L-DELIV 7.6). */
const LINK_REFUSALS = [
  [409, "not_released", "Nothing is released yet."],
  [409, "release_moved", "The release no longer holds. Reload to see what changed."],
  [409, "file_not_released", "That file is not part of the current release."],
  [409, "file_unverified", "That file does not match its digest, so no link was made."],
  [503, "signer_unavailable", "The studio cannot make links here."],
  [409, "link_limit", "This production cannot keep more links."],
  [410, "link_stopped", "This link has stopped working. Make a new one."],
  [403, "not_an_owner", "This is for the production's owner."],
] as const;
const VIEW_CHANGED = "This stage changed while you were reading it. Reload and make the call again.";

const STAGES = [
  { id: "master-spec", label: "Master format" }, { id: "package", label: "Handoff" }, { id: "release", label: "Release" }, { id: "destinations", label: "Destinations" },
  { id: "archive", label: "Archive" },
] as const;
type DelivStage = (typeof STAGES)[number]["id"];

function frameView(): StudioProductionFrameView {
  return {
    viewer: { kind: "owner" }, productionId: PRODUCTION, title: "The harbor", scope: "Film · documentary", waiting: "release", spend: SPEND, paused: false, followOn: 0,
    phases: [{ id: "deliver", name: "Deliver", number: "09", stages: STAGES.map((stage) => ({ id: stage.id, label: stage.label, purpose: "Delivery.", stamp: stage.id === "release" ? "waiting_human" : "passed", word: stage.id === "release" ? "Waiting for you" : "Accepted" })) }],
  } as unknown as StudioProductionFrameView;
}

function tool(lead: string, value: string, status: "passed" | "held") {
  return { lead, value, tool: "Counted", status, detail: { command: null, input: [], sha256: DIGEST, values: null, ran: null, ranWhen: null, note: null, record: { instrument: "fixture", check: null, planRevision: null, notRequiredFor: null } } };
}

type ArchiveCase = "none" | "exports" | "running" | "failed" | "check" | "missing";
interface StubLink {
  readonly linkId: string;
  readonly fileKey: string;
  state: "live" | "expired" | "stopped";
  line: string;
  /** The answer's sentence when the link was made. */
  readonly made: string;
  stoppedAt: string | null;
}

const state = {
  hasDestinations: true,
  released: false, rebuilt: false, timelineReads: [] as string[], timelineFails: false, failed: false, member: false, againRequests: [] as unknown[], againError: "",
  signer: true, voided: false, archive: "exports" as ArchiveCase, archiveDigest: "sha256:view", links: [] as StubLink[], linkCount: 0,
  refusal: null as { readonly status: number; readonly code: string } | null,
  linkRequests: [] as { readonly body: unknown; readonly csrf: string | undefined; readonly tz: string | null }[],
  stopRequests: [] as { readonly linkId: string; readonly body: string; readonly csrf: string | undefined }[],
  exportRequests: [] as { readonly body: unknown; readonly csrf: string | undefined; readonly tz: string | null }[],
};

/** The delivery stages back to an owner's released production with nothing linked, refused or asked. */
function resetDelivery(): void {
  state.hasDestinations = true;
  state.released = false;
  state.member = false;
  state.failed = false;
  state.againError = "";
  state.againRequests = [];
  state.signer = true;
  state.voided = false;
  state.archive = "exports";
  state.archiveDigest = "sha256:view";
  state.links = [];
  state.linkCount = 0;
  state.refusal = null;
  state.linkRequests = [];
  state.stopRequests = [];
  state.exportRequests = [];
}

const pad = (n: number): string => String(n).padStart(2, "0");
const linkPath = (linkId: string): string => `/api/studio/productions/${PRODUCTION}/delivery/links/${linkId}`;

/** A link the stub's links engine holds, newest first, with the sentences the server prints for it (3.7). */
function addLink(fileKey: string, linkState: StubLink["state"]): StubLink {
  state.linkCount += 1;
  const n = state.linkCount;
  const label = LABELS.get(fileKey) ?? fileKey;
  const named = label.startsWith("Audit export") ? label : `${label.charAt(0).toLowerCase()}${label.slice(1)}`;
  const end = linkState === "live" ? `It works until 11:${pad(n)}.` : linkState === "expired" ? `It stopped working at 11:${pad(n)}.` : "You stopped it at 10:30.";
  const link: StubLink = {
    linkId: `link_${n.toString(16).padStart(24, "0")}`, fileKey, state: linkState, line: `You made a link to ${named} on 21 November at 10:${pad(n)}. ${end}`,
    made: `This link works until 11:${pad(n)} on 21 November. It opens only for you, signed in to the studio.`, stoppedAt: linkState === "stopped" ? "2026-11-21T10:30:00.000Z" : null,
  };
  state.links.unshift(link);
  return link;
}

const linkItem = (link: StubLink) => ({ linkId: link.linkId, fileKey: link.fileKey, state: link.state, line: link.line, path: link.state === "live" ? linkPath(link.linkId) : null });

/** What a member's area holds: the one sentence, and nothing from the owner's area (scope.ts). */
function memberDelivery(id: "destinations" | "archive"): StudioDeliveryView {
  return { release: { line: "", current: false }, files: [], links: [], owner: false, timeline: null, again: null, exportable: false, note: null, why: MEMBER_WHY[id] };
}

function destinationsDelivery(): StudioDeliveryView {
  if (state.member) return memberDelivery("destinations");
  const current = state.released && !state.voided;
  const line = state.voided ? VOIDED : state.released ? RELEASED : PRE_RELEASE;
  return {
    release: { current, line },
    files: current ? RELEASED_FILES.map((file) => ({ ...file, linkable: state.signer })) : [],
    links: state.links.filter((link) => !link.fileKey.startsWith("export:")).map(linkItem),
    owner: true, timeline: null, again: null, exportable: false, note: null,
    why: !current ? line : state.signer ? null : NO_SIGNER_WHY,
  };
}

function auditExport(n: number): StudioDeliveryExport {
  const check = state.archive === "check" && n === 3;
  return {
    number: n, workId: exportWork(n), fileKey: `export:${exportWork(n)}`,
    line: `Audit export ${n}, made 21 November at 1${n}:00 ${n === 1 ? "for the release" : "on request"}.`,
    digestLine: check ? "1 archived file does not match its digest." : MATCHES, ...(check ? { checkLine: CHECK_LINE } : {}),
    askedLine: state.archive === "missing" && n === 1 ? MISSING_RECORDS : `The export holds every record the production had at 1${n}:00 on 21 November.`,
    links: state.links.filter((link) => link.fileKey === `export:${exportWork(n)}`).map(linkItem),
  };
}

function archiveDelivery(): StudioDeliveryView {
  if (state.member) return memberDelivery("archive");
  const numbers = state.archive === "none" ? [] : state.archive === "check" ? [3, 2, 1] : state.archive === "exports" ? [2, 1] : [1];
  const waiting = state.archive === "running" ? BEING_MADE : state.archive === "failed" ? COULD_NOT : null;
  const files: StudioDeliveryFile[] = numbers.map((n) => ({ key: `export:${exportWork(n)}`, label: `Audit export ${n}`, format: "JSON", size: `3,96${n},115 bytes`, digest: DIGEST, linkable: state.signer }));
  return {
    release: { line: "", current: true }, files, links: state.links.filter((link) => link.fileKey.startsWith("export:")).map(linkItem), owner: true, timeline: null,
    again: state.archive === "failed" ? { kind: "export", line: COULD_NOT, workId: WORK_ID } : null,
    exportable: state.archive !== "running",
    note: numbers.length === 0 ? null : KEPT,
    why: numbers.length === 0 ? (waiting ?? NONE_YET) : state.signer ? null : NO_SIGNER_WHY,
    archive: { exports: numbers.map(auditExport), line: waiting ?? (numbers.length === 0 ? NONE_YET : null) },
  };
}

function stageView(id: DelivStage): StudioStageView {
  const label = STAGES.find((stage) => stage.id === id)!.label;
  const release = id === "release";
  const base = {
    viewer: { kind: "owner" }, productionId: PRODUCTION, productionTitle: "The harbor",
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
        made: state.hasDestinations
          ? { kind: "document", madeBy: SYSTEM("you"), blocks: [{ type: "list", items: ["Podcast feed: the soundtrack alone", "YouTube: picture and sound with captions"] }, { type: "read", text: SERVER_WORDS.destinations[2] }] }
          : { kind: "nothing", text: "Nothing made yet." },
        tools: [], files: [], delivery: destinationsDelivery(),
      } as unknown as StudioStageView;
    case "archive":
      return {
        ...base,
        viewDigest: state.archiveDigest,
        made: { kind: "document", madeBy: SYSTEM("the archive, as each version is made"), blocks: [{ type: "archive", rows: LEDGER }] },
        tools: [], files: [], delivery: archiveDelivery(),
      } as unknown as StudioStageView;
  }
}

const csrfOf = (ctx: StudioContext): string | undefined => {
  const value = ctx.headers["x-csrf-token"];
  return Array.isArray(value) ? value[0] : value;
};

function stub(): StudioRouteModule {
  return [
    { method: "GET", path: "/auth/session", handle: (ctx: StudioContext) => ctx.json(200, { accountId: "acct_deliv", email: "owner@example.test", standing: state.member ? "member" : "owner", fresh: true, csrfToken: "csrf-deliv" }) },
    { method: "GET", path: "/api/studio/productions/:id", handle: (ctx: StudioContext) => ctx.json(200, frameView()) },
    { method: "GET", path: "/api/studio/productions/:id/stages/:stageId", handle: (ctx: StudioContext) => {
      const id = ctx.params["stageId"] ?? "";
      if (!STAGES.some((stage) => stage.id === id)) return ctx.json(404, { error: "not_found" });
      const base = stageView(id as DelivStage);
      // A rebuilt production: the old release is voided (Out of date) and the new handoff is ready, so the server's call state is the decision, enabled.
      const view = state.rebuilt && id === "release" && base.call.kind === "decide"
        ? { ...base, status: { ...base.status, stamp: "stale", word: "Out of date" }, call: { ...base.call, accept: { ...base.call.accept, enabled: true, why: null } } } as StudioStageView : base;
      const retry = state.failed && (id === "master-spec" || id === "package") ? {
        release: { line: "", current: false }, files: [], links: [], owner: true, timeline: null,
        again: { kind: id === "master-spec" ? "masters" : "package", line: id === "master-spec" ? "The master could not be made. The studio could not store a file." : "The handoff could not be made.", workId: WORK_ID },
        exportable: false, note: null, why: null,
      } : null;
      ctx.json(200, { ...view, viewer: state.member ? { kind: "member", role: "approver" } : view.viewer,
        ...(retry === null ? {} : { delivery: retry }),
        ...(state.failed && id === "package" ? { made: { kind: "nothing", text: "Nothing was made." } } : {}),
      });
    } },
    { method: "POST", path: "/api/studio/productions/:id/delivery/again", handle: (ctx: StudioContext) => {
      const body = ctx.readJson();
      state.againRequests.push(body);
      if (state.againError !== "") return ctx.json(409, { error: state.againError });
      state.failed = false;
      if (typeof body === "object" && body !== null && "stageId" in body && body.stageId === "archive") state.archive = "running";
      ctx.json(200, { workId: "dw_test" });
    } },
    { method: "GET", path: "/api/studio/productions/:id/delivery/timeline/:revision", handle: (ctx: StudioContext) => {
      state.timelineReads.push(ctx.params["revision"] ?? "");
      if (state.timelineFails) return ctx.json(500, { error: "store_failed" });
      ctx.json(200, OTIO);
    } },
    // The links engine as the routes answer it (routes/delivery.ts): the four keys of a made link, `{error}` for a refusal, a 302 to the file
    // for a live link, 410 for one that stopped, and `{linkId, stoppedAt}` for a stop, the same for a second one.
    { method: "POST", path: "/api/studio/productions/:id/delivery/links", handle: (ctx: StudioContext) => {
      const body = ctx.readJson();
      state.linkRequests.push({ body, csrf: csrfOf(ctx), tz: ctx.url.searchParams.get("tz") });
      if (state.refusal !== null) return ctx.json(state.refusal.status, { error: state.refusal.code });
      const file = typeof body === "object" && body !== null && "file" in body && typeof body.file === "string" ? body.file : "";
      const link = addLink(file, "live");
      ctx.json(200, { linkId: link.linkId, path: linkPath(link.linkId), expiresAt: "2026-11-21T11:00:00.000Z", line: link.made });
    } },
    { method: "GET", path: "/api/studio/productions/:id/delivery/links/:linkId", handle: (ctx: StudioContext) => {
      const link = state.links.find((item) => item.linkId === ctx.params["linkId"]);
      if (link === undefined) return ctx.json(404, { error: "not_found" });
      if (link.state !== "live") {
        if (String(ctx.headers.accept ?? "").includes("text/html")) return ctx.send(410, { "content-type": "text/html; charset=utf-8" }, "<!doctype html><title>Stopped</title><p>This link has stopped working. Make a new one.</p>");
        return ctx.json(410, { error: "link_stopped" });
      }
      ctx.send(302, { location: `/stub-bytes/${link.linkId}`, "cache-control": "private, no-store", "referrer-policy": "no-referrer" }, "");
    } },
    { method: "GET", path: "/stub-bytes/:linkId", handle: (ctx: StudioContext) => {
      const link = state.links.find((item) => item.linkId === ctx.params["linkId"]);
      if (link === undefined) return ctx.json(404, { error: "not_found" });
      ctx.send(200, { "content-type": "application/octet-stream", "content-disposition": `attachment; filename="${link.fileKey.replace(/[^A-Za-z0-9]+/g, "-")}.bin"` }, `bytes of ${link.fileKey}`);
    } },
    { method: "POST", path: "/api/studio/productions/:id/delivery/links/:linkId/stop", handle: (ctx: StudioContext) => {
      const linkId = ctx.params["linkId"] ?? "";
      state.stopRequests.push({ linkId, body: ctx.body.toString("utf8"), csrf: csrfOf(ctx) });
      if (state.refusal !== null) return ctx.json(state.refusal.status, { error: state.refusal.code });
      const link = state.links.find((item) => item.linkId === linkId);
      if (link === undefined) return ctx.json(404, { error: "not_found" });
      if (link.stoppedAt === null) {
        link.state = "stopped";
        link.stoppedAt = "2026-11-21T10:30:00.000Z";
        link.line = link.line.replace(/ It works until \d\d:\d\d\.$/, " You stopped it at 10:30.");
      }
      ctx.json(200, { linkId, stoppedAt: link.stoppedAt });
    } },
    { method: "POST", path: "/api/studio/productions/:id/delivery/exports", handle: (ctx: StudioContext) => {
      state.exportRequests.push({ body: ctx.readJson(), csrf: csrfOf(ctx), tz: ctx.url.searchParams.get("tz") });
      if (state.refusal !== null) return ctx.json(state.refusal.status, { error: state.refusal.code });
      // Archive's view folds in the export's state, so the page read before the request no longer names the view.
      state.archive = "running";
      state.archiveDigest = "sha256:view-running";
      ctx.json(200, { workId: exportWork(4) });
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
  // Copy the link writes the clipboard; the proof reads it back.
  await session.context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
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
  await page.goto(`${origin}/studio/${PRODUCTION}/${stageId}`, { waitUntil: "load" });
  await page.waitForFunction(() => document.querySelector("main")?.dataset.ready === "true", undefined, { timeout: 15_000 });
}

const mainText = (page: Page) => page.evaluate(() => document.querySelector("main")?.textContent ?? "");
const activeIs = (page: Page, selector: string) => page.waitForFunction((wanted) => document.activeElement?.matches(wanted) === true, selector, { timeout: 5_000 });
const fileRow = (page: Page, key: string) => page.locator(`.delivery-files > li[data-file="${key}"]`);

/** Get a link on one file, and the link the stub made for it once its block is drawn and holds focus. */
async function makeLink(page: Page, row: Locator): Promise<StubLink> {
  const before = state.linkCount;
  await row.locator('[data-action="get-link"]').click();
  await row.locator(".delivery-link").waitFor();
  await activeIs(page, '.delivery-link a[data-action="download"]');
  expect(state.linkCount).toBe(before + 1);
  return state.links[0]!;
}

/** The controls of each item of Links you made, by link id: what an owner can do with it now. */
const listControls = (page: Page) => page.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>("main .delivery-links > li"), (item) => ({
  link: item.dataset.link, state: item.dataset.linkState, line: item.querySelector("p")?.textContent,
  controls: Array.from(item.querySelectorAll("a, button"), (control) => [control.getAttribute("data-action"), control.getAttribute("aria-label"), control.getAttribute("href"), control.getAttribute("aria-describedby")]),
})));

describe("the delivery stages' client modules", () => {
  test("every client word of section 7 for these stages is in their sources, and they load no blob, data or markup", async () => {
    const files = ["stages/delivery.ts", "stages/master-spec.ts", "stages/package.ts", "stages/release.ts", "stages/destinations.ts", "stages/archive.ts", "deliv-styles.ts", "styles/85-l-deliv.css"];
    const text = (await Promise.all(files.map((file) => readFile(path.join(WEB, file), "utf8")))).join("\n");
    expect(CLIENT_WORDS.filter((word) => !text.includes(word))).toEqual([]);
    for (const banned of ["innerHTML", "outerHTML", "insertAdjacentHTML", "setAttribute(\"style\"", "style=\"", "\"blob:", "\"data:", "\u2014", "\u2013"]) {
      expect({ banned, found: text.includes(banned) }).toEqual({ banned, found: false });
    }
  });

  test("owners can still see release status and get files without a destinations document", async () => {
    resetDelivery();
    state.hasDestinations = false;
    const page = session.page;
    await open(page, "destinations");
    expect(await page.locator(".delivery-release").innerText()).toBe(PRE_RELEASE);
    expect(await page.locator('[data-action="get-link"]').count()).toBe(0);
    state.released = true;
    await open(page, "destinations");
    expect(await page.locator(".delivery-release").innerText()).toBe(RELEASED);
    expect(await page.locator('[data-action="get-link"]').count()).toBe(RELEASED_FILES.length);
  }, TIMEOUT_MS);

  test("each stage prints its section 7 words exactly, and Destinations offers Get a link for each released file only after release", async () => {
    const page = session.page;
    await page.setViewportSize({ width: 1440, height: 900 });
    resetDelivery();
    for (const released of [false, true]) {
      state.released = released;
      for (const { id } of STAGES) {
        await open(page, id);
        const text = await mainText(page);
        expect({ id, missing: SERVER_WORDS[id].filter((word) => !text.includes(word)) }).toEqual({ id, missing: [] });
      }
      await open(page, "destinations");
      const text = await mainText(page);
      expect(text.split(released ? RELEASED : PRE_RELEASE).length - 1).toBe(1);
      expect(await page.evaluate(() => ({
        order: Array.from(document.querySelector("main .delivery-doc")?.children ?? [], (element) => element.matches("ul.made-list") ? "places" : element.matches("h3") ? element.textContent : element.matches("p.read") ? "read" : element.matches("section.delivery-area") ? "area" : element.tagName),
        files: Array.from(document.querySelectorAll("main .delivery-files > li"), (item) => [item.getAttribute("data-file"), item.querySelector("strong")?.textContent, item.querySelector(".meta")?.textContent]),
        getLinks: Array.from(document.querySelectorAll("main .delivery-area [data-action='get-link']"), (button) => button.getAttribute("aria-label")),
        lines: Array.from(document.querySelectorAll("main .delivery-area > p"), (line) => [line.className, line.textContent]),
        lists: document.querySelectorAll("main .delivery-links").length,
      }))).toEqual({
        order: ["places", "Get a link", "read", "area"],
        files: released ? RELEASED_FILES.map((file) => [file.key, file.label, `${file.format} · ${file.size} · 3f9a0c1d2e4b`]) : [],
        getLinks: released ? RELEASED_FILES.map((file) => `Get a link to ${file.label}`) : [],
        lines: [["delivery-release", released ? RELEASED : PRE_RELEASE]],
        lists: 0,
      });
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

  test("Get a link draws the answer in its file's place and focuses Download, which the browser follows through the studio path; Copy the link copies only that path", async () => {
    const page = session.page;
    await page.setViewportSize({ width: 1440, height: 900 });
    resetDelivery();
    state.released = true;
    await open(page, "destinations");
    const row = fileRow(page, "master:16x9");
    const link = await makeLink(page, row);
    expect(state.linkRequests).toEqual([{ body: { stageId: "destinations", viewDigest: "sha256:view", file: "master:16x9" }, csrf: "csrf-deliv", tz: expect.any(String) }]);
    expect(await row.evaluate((item) => {
      const block = item.querySelector<HTMLElement>(".delivery-link");
      const download = block?.querySelector("a[data-action='download']");
      return {
        link: block?.dataset.link, getLink: item.querySelectorAll("[data-action='get-link']").length, line: block?.querySelector("p")?.textContent,
        download: [download?.getAttribute("href"), download?.getAttribute("rel"), download?.hasAttribute("download"), download?.getAttribute("aria-label"), download?.textContent],
        buttons: Array.from(block?.querySelectorAll("button") ?? [], (button) => [button.dataset.action, button.getAttribute("aria-label"), button.textContent, button.dataset.focusKey]),
      };
    })).toEqual({
      link: link.linkId, getLink: 0, line: link.made,
      download: [linkPath(link.linkId), "noreferrer", false, "Download The 16x9 master", "Download"],
      buttons: [["copy-link", "Copy the link to The 16x9 master", "Copy the link", `copy-link:${link.linkId}`], ["stop-link", "Stop this link to The 16x9 master", "Stop this link", `stop-link:${link.linkId}`]],
    });
    // The link just made is listed with its line and no controls of its own: its address is on the page once.
    expect(await listControls(page)).toEqual([{ link: link.linkId, state: "live", line: link.line, controls: [] }]);
    expect(await page.evaluate((href) => document.querySelectorAll(`a[href="${href}"]`).length, linkPath(link.linkId))).toBe(1);

    await row.locator("[data-action='copy-link']").click();
    await page.waitForFunction(() => document.querySelector(".delivery-link .status-line[role='status']")?.textContent === "Copied.");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`${origin}${linkPath(link.linkId)}`);
    expect(await page.evaluate(() => document.activeElement?.getAttribute("data-action"))).toBe("copy-link");

    const [download] = await Promise.all([page.waitForEvent("download"), row.locator("a[data-action='download']").click()]);
    expect(download.suggestedFilename()).toBe("master-16x9.bin");
    expect(await readFile((await download.path())!, "utf8")).toBe("bytes of master:16x9");
    expect(new URL(page.url()).pathname).toBe(`/studio/${PRODUCTION}/destinations`);
    expect(await row.locator(".delivery-link").count()).toBe(1);

    // A reload of the page (a refused request that finds the view changed) draws the made link again in its place.
    state.refusal = { status: 409, code: "view_changed" };
    await fileRow(page, "handoff").locator("[data-action='get-link']").click();
    await page.waitForSelector(".frame-notice[role='status']");
    expect(await page.locator(".frame-notice[role='status']").textContent()).toBe(VIEW_CHANGED);
    expect(await row.locator(`.delivery-link[data-link="${link.linkId}"]`).count()).toBe(1);
    state.refusal = null;

    // Leaving the page lets it go: back on Destinations, the link is in Links you made, with its controls there.
    await page.evaluate(() => document.querySelector<HTMLAnchorElement>("a[href='/studio/prod_deliv/release']")?.click());
    await page.waitForFunction(() => document.querySelector("main")?.dataset.screen === "release" && document.querySelector("main")?.dataset.ready === "true");
    await page.evaluate(() => document.querySelector<HTMLAnchorElement>("a[href='/studio/prod_deliv/destinations']")?.click());
    await page.waitForFunction(() => document.querySelector("main")?.dataset.screen === "destinations" && document.querySelector("main .delivery-files") !== null);
    expect(await page.locator(".delivery-link").count()).toBe(0);
    expect(await row.locator("[data-action='get-link']").count()).toBe(1);
    expect(await listControls(page)).toEqual([{ link: link.linkId, state: "live", line: link.line, controls: [
      ["download", "Download The 16x9 master", linkPath(link.linkId), null], ["copy-link", "Copy the link to The 16x9 master", null, null], ["stop-link", "Stop this link to The 16x9 master", null, null],
    ] }]);
  }, TIMEOUT_MS);

  test("Stop this link stops it with an empty body, says when in Links you made, and gives focus to its file's Get a link", async () => {
    const page = session.page;
    await page.setViewportSize({ width: 1440, height: 900 });
    resetDelivery();
    state.released = true;
    await open(page, "destinations");
    // From the link just made: its block goes, and Get a link is back in its place with focus.
    const made = await makeLink(page, fileRow(page, "handoff"));
    await fileRow(page, "handoff").locator(".delivery-link [data-action='stop-link']").click();
    await page.waitForSelector(`.delivery-links > li[data-link="${made.linkId}"][data-link-state="stopped"]`);
    await activeIs(page, '.delivery-files > li[data-file="handoff"] button[data-action="get-link"]');
    expect(await fileRow(page, "handoff").locator(".delivery-link").count()).toBe(0);
    expect(state.stopRequests).toEqual([{ linkId: made.linkId, body: "{}", csrf: "csrf-deliv" }]);
    // From Links you made: an older live link.
    const older = addLink("captions:16x9", "live");
    await open(page, "destinations");
    await page.locator(`.delivery-links > li[data-link="${older.linkId}"] [data-action='stop-link']`).click();
    await page.waitForSelector(`.delivery-links > li[data-link="${older.linkId}"][data-link-state="stopped"]`);
    await activeIs(page, '.delivery-files > li[data-file="captions:16x9"] button[data-action="get-link"]');
    expect(await listControls(page)).toEqual([
      { link: older.linkId, state: "stopped", line: "You made a link to captions for the 16x9 master on 21 November at 10:02. You stopped it at 10:30.", controls: [] },
      { link: made.linkId, state: "stopped", line: "You made a link to the handoff on 21 November at 10:01. You stopped it at 10:30.", controls: [] },
    ]);
    // A stopped link's address answers the studio's page, not a file.
    const opened = await page.request.get(`${origin}${linkPath(older.linkId)}`, { headers: { accept: "text/html" }, maxRedirects: 0 });
    expect({ status: opened.status(), page: (await opened.text()).includes("This link has stopped working. Make a new one.") }).toEqual({ status: 410, page: true });
  }, TIMEOUT_MS);

  test("Links you made lists live, expired and stopped links; a live one keeps Download, Copy and Stop, named by its line once its file is gone", async () => {
    const page = session.page;
    await page.setViewportSize({ width: 1440, height: 900 });
    resetDelivery();
    state.released = true;
    const live = addLink("master:16x9", "live");
    const expired = addLink("captions:16x9", "expired");
    const stopped = addLink("handoff", "stopped");
    await open(page, "destinations");
    expect(await listControls(page)).toEqual([
      { link: stopped.linkId, state: "stopped", line: stopped.line, controls: [] },
      { link: expired.linkId, state: "expired", line: expired.line, controls: [] },
      { link: live.linkId, state: "live", line: live.line, controls: [
        ["download", "Download The 16x9 master", linkPath(live.linkId), null], ["copy-link", "Copy the link to The 16x9 master", null, null], ["stop-link", "Stop this link to The 16x9 master", null, null],
      ] },
    ]);
    // After the release is voided no file is listed, the old link still works, and its controls are described by its line.
    state.voided = true;
    await open(page, "destinations");
    const lineId = `link-line-${live.linkId}`;
    expect(await page.evaluate(() => ({
      files: document.querySelectorAll("main .delivery-files").length,
      lines: Array.from(document.querySelectorAll("main .delivery-area > p"), (line) => line.textContent),
    }))).toEqual({ files: 0, lines: [VOIDED] });
    expect((await listControls(page)).find((item) => item.link === live.linkId)?.controls).toEqual([
      ["download", null, linkPath(live.linkId), lineId], ["copy-link", null, null, lineId], ["stop-link", null, null, lineId],
    ]);
    expect(await page.evaluate((id) => document.getElementById(id)?.textContent, lineId)).toBe(live.line);
  }, TIMEOUT_MS);

  test("every refusal prints its sentence under the control that was pressed, gives the control back and keeps focus on it", async () => {
    const page = session.page;
    await page.setViewportSize({ width: 1440, height: 900 });
    resetDelivery();
    state.released = true;
    await open(page, "destinations");
    const row = fileRow(page, "captions:16x9");
    for (const [status, code, sentence] of LINK_REFUSALS) {
      state.refusal = { status, code };
      await row.locator("[data-action='get-link']").click();
      await page.waitForFunction((words) => document.querySelector('li[data-file="captions:16x9"] p.call-alert[role="alert"]')?.textContent === words, sentence);
      expect({ code, alerts: await row.locator("p.call-alert[role='alert']").count(), made: await row.locator(".delivery-link").count(), disabled: await row.locator("[data-action='get-link']").isDisabled() }).toEqual({ code, alerts: 1, made: 0, disabled: false });
      await activeIs(page, '.delivery-files > li[data-file="captions:16x9"] button[data-action="get-link"]');
    }
    expect(state.linkRequests.map((request) => request.body)).toEqual(LINK_REFUSALS.map(() => ({ stageId: "destinations", viewDigest: "sha256:view", file: "captions:16x9" })));
    state.refusal = null;
    await makeLink(page, row);
    expect(await row.locator("p.call-alert").count()).toBe(0);

    // Copy the link that does not reach the clipboard.
    await page.evaluate(() => { navigator.clipboard.writeText = () => Promise.reject(new Error("refused")); });
    await row.locator("[data-action='copy-link']").click();
    await page.waitForFunction(() => document.querySelector(".delivery-link p.call-alert[role='alert']")?.textContent === "The link could not be copied.");
    await activeIs(page, ".delivery-link button[data-action='copy-link']");

    // A refused stop, under the Stop that was pressed.
    state.refusal = { status: 403, code: "not_an_owner" };
    await row.locator("[data-action='stop-link']").click();
    await page.waitForFunction(() => document.querySelectorAll(".delivery-link p.call-alert[role='alert']").length === 1 && document.querySelector(".delivery-link p.call-alert[role='alert']")?.textContent === "This is for the production's owner.");
    await activeIs(page, ".delivery-link button[data-action='stop-link']:not([disabled])");

    // Archive: a refused export under Make an audit export now; a changed view reads the stage again with the sentence on top.
    state.refusal = { status: 409, code: "export_running" };
    await open(page, "archive");
    await page.locator("[data-action='make-export']").click();
    await page.waitForFunction(() => document.querySelector("[data-action='make-export']")?.closest(".toolbar")?.nextElementSibling?.textContent === "An audit export is already being made.");
    await activeIs(page, "button[data-action='make-export']:not([disabled])");
    state.refusal = { status: 409, code: "view_changed" };
    await page.locator("[data-action='make-export']").click();
    await page.waitForSelector(".frame-notice[role='status']");
    expect(await page.locator(".frame-notice[role='status']").textContent()).toBe(VIEW_CHANGED);
    expect(state.exportRequests.map((request) => [request.body, request.csrf])).toEqual([[{ viewDigest: "sha256:view" }, "csrf-deliv"], [{ viewDigest: "sha256:view" }, "csrf-deliv"]]);
    state.refusal = null;
  }, TIMEOUT_MS);

  test("a member reads only the server's sentence on Destinations and Archive, with no control, and sees the ledger", async () => {
    const page = session.page;
    await page.setViewportSize({ width: 1440, height: 900 });
    resetDelivery();
    state.released = true;
    state.member = true;
    addLink("master:16x9", "live");
    for (const stage of ["destinations", "archive"] as const) {
      await open(page, stage);
      expect(await page.evaluate(() => {
        const area = document.querySelector<HTMLElement>("main .delivery-area");
        return { text: area?.innerText.split("\n").filter((line) => line !== ""), controls: area?.querySelectorAll("button, a, .delivery-files, .delivery-links, .delivery-exports").length };
      })).toEqual({ text: stage === "archive" ? ["Audit exports", MEMBER_WHY.archive] : [MEMBER_WHY.destinations], controls: 0 });
    }
    expect(await page.locator(".scrolltable table.ledger tbody tr").count()).toBe(LEDGER.length);
  }, TIMEOUT_MS);

  test("with no signer, the owner reads why and no file or export offers Get a link", async () => {
    const page = session.page;
    await page.setViewportSize({ width: 1440, height: 900 });
    resetDelivery();
    state.released = true;
    state.signer = false;
    for (const stage of ["destinations", "archive"] as const) {
      await open(page, stage);
      expect(await page.evaluate(() => ({
        why: document.querySelector("main .delivery-why")?.textContent,
        listed: document.querySelectorAll("main .delivery-files > li, main .delivery-exports > li").length,
        getLinks: document.querySelectorAll("main [data-action='get-link']").length,
      }))).toEqual({ why: NO_SIGNER_WHY, listed: stage === "archive" ? 2 : RELEASED_FILES.length, getLinks: 0 });
    }
  }, TIMEOUT_MS);

  test("Archive draws its ledger, its exports newest first with their checks, links an export, and makes one or makes it again", async () => {
    const page = session.page;
    await page.setViewportSize({ width: 1440, height: 900 });
    resetDelivery();
    await open(page, "archive");
    expect(await page.evaluate(() => ({
      head: Array.from(document.querySelectorAll("main .scrolltable > table.ledger thead th"), (th) => th.textContent),
      rows: Array.from(document.querySelectorAll("main .scrolltable > table.ledger tbody tr"), (tr) => Array.from(tr.children, (td) => [td.getAttribute("data-label"), td.textContent])),
    }))).toEqual({
      head: ["What", "Version", "Date", "Digest", "Record"],
      rows: LEDGER.map((row) => [["What", row.what], ["Version", String(row.version)], ["Date", row.date ?? "Not recorded"], ["Digest", row.digest], ["Record", row.record]]),
    });
    const area = () => page.evaluate(() => {
      const section = document.querySelector("main .delivery-area");
      return {
        lines: Array.from(section?.children ?? [], (child) => child.matches("h3, p") ? `${child.tagName}.${child.className}: ${child.textContent}` : child.matches(".toolbar") ? `toolbar: ${child.textContent}` : child.matches(".delivery-again") ? `again: ${child.textContent}` : child.matches("ul") ? `${child.className}` : child.tagName),
        exports: Array.from(section?.querySelectorAll(".delivery-exports > li") ?? [], (item) => ({
          number: item.getAttribute("data-export"), file: item.getAttribute("data-file"), bold: item.querySelector("p > strong")?.textContent,
          lines: Array.from(item.querySelectorAll(":scope > p"), (line) => [line.className, line.textContent]),
          getLink: item.querySelector("[data-action='get-link']")?.getAttribute("aria-label") ?? null,
        })),
      };
    });
    const exportItem = (n: number, lines: string[][]) => ({
      number: String(n), file: `export:${exportWork(n)}`, bold: `Audit export ${n}`, getLink: `Get a link to Audit export ${n}`,
      lines: [["", `Audit export ${n}, made 21 November at 1${n}:00 ${n === 1 ? "for the release" : "on request"}.`], ["meta", `JSON · 3,96${n},115 bytes · 3f9a0c1d2e4b`], ...lines],
    });
    const asked = (n: number): string[] => ["", `The export holds every record the production had at 1${n}:00 on 21 November.`];
    expect(await area()).toEqual({
      lines: ["H3.made-heading: Audit exports", `P.delivery-kept: ${KEPT}`, "toolbar: Make an audit export now", "delivery-exports"],
      exports: [exportItem(2, [["", MATCHES], asked(2)]), exportItem(1, [["", MATCHES], asked(1)])],
    });

    // An export's link is made with Archive's view and the export's own key, drawn in its item, and listed once.
    const exportTwo = page.locator('li[data-export="2"]');
    await exportTwo.locator("[data-action='get-link']").click();
    await exportTwo.locator(".delivery-link").waitFor();
    await activeIs(page, 'li[data-export="2"] .delivery-link a[data-action="download"]');
    expect(state.linkRequests.map((request) => request.body)).toEqual([{ stageId: "archive", viewDigest: "sha256:view", file: `export:${exportWork(2)}` }]);
    const exportLink = state.links[0]!;
    expect(await exportTwo.locator(".delivery-link > p").first().textContent()).toBe(exportLink.made);
    expect(await listControls(page)).toEqual([{ link: exportLink.linkId, state: "live", line: exportLink.line, controls: [] }]);

    // Make an audit export now asks with the view it was read from; the stage then says the export is being made, once.
    await page.locator("[data-action='make-export']").click();
    await page.waitForFunction((words) => document.querySelector("main .delivery-line")?.textContent === words, BEING_MADE);
    expect(state.exportRequests).toEqual([{ body: { viewDigest: "sha256:view" }, csrf: "csrf-deliv", tz: expect.any(String) }]);
    expect((await area()).lines).toEqual(["H3.made-heading: Audit exports", `P.delivery-kept: ${KEPT}`, `P.delivery-line: ${BEING_MADE}`, "delivery-exports", "H3.made-heading: Links you made", "delivery-links"]);
    expect(await page.locator("[data-action='make-export']").count()).toBe(0);

    // A failed export: its sentence once, then Make again, which asks with the view and the work it names.
    state.archive = "failed";
    state.archiveDigest = "sha256:view";
    await open(page, "archive");
    expect((await area()).lines.slice(0, 5)).toEqual(["H3.made-heading: Audit exports", `P.delivery-kept: ${KEPT}`, "toolbar: Make an audit export now", `P.delivery-line: ${COULD_NOT}`, "again: Make again"]);
    await page.locator("button.lit[data-action='delivery-again']").click();
    await page.waitForFunction((words) => document.querySelector("main .delivery-line")?.textContent === words, BEING_MADE);
    expect(state.againRequests).toEqual([{ stageId: "archive", viewDigest: "sha256:view", workId: WORK_ID }]);

    // A failed Digest check names the failing file in place of the digest line; missing records are said as asked.
    state.archive = "check";
    await open(page, "archive");
    expect((await area()).exports.map((item) => item.lines.slice(2))).toEqual([[["delivery-check", CHECK_LINE], asked(3)], [["", MATCHES], asked(2)], [["", MATCHES], asked(1)]]);
    state.archive = "missing";
    await open(page, "archive");
    expect((await area()).exports.map((item) => item.lines.slice(2))).toEqual([[["", MATCHES], ["", MISSING_RECORDS]]]);
    // Before any export: the sentence once, and Make an audit export now.
    state.archive = "none";
    state.links = [];
    await open(page, "archive");
    expect(await area()).toEqual({ lines: ["H3.made-heading: Audit exports", "toolbar: Make an audit export now", `P.delivery-line: ${NONE_YET}`], exports: [] });
  }, TIMEOUT_MS);
});

/** One state the measure looks at: the stage, what the stub holds, and what the person did on the page first. */
interface Shown {
  readonly name: string;
  readonly stage: DelivStage;
  readonly setup?: () => void;
  readonly act?: (page: Page) => Promise<void>;
  /** The state's clipboard holds the studio address of the newest link. */
  readonly copied?: true;
}

const released = () => { state.released = true; };
const refusedState = ([status, code]: (typeof LINK_REFUSALS)[number]): Shown => ({
  name: `destinations-refused-${code.replace(/_/g, "-")}`, stage: "destinations",
  setup: () => { released(); state.refusal = { status, code }; },
  act: async (page) => {
    await fileRow(page, "captions:16x9").locator("[data-action='get-link']").click();
    await page.waitForSelector('li[data-file="captions:16x9"] p.call-alert[role="alert"]');
  },
});

const DESTINATION_STATES: readonly Shown[] = [
  { name: "master-spec", stage: "master-spec" },
  { name: "package", stage: "package" },
  { name: "release", stage: "release" },
  { name: "destinations-before-release", stage: "destinations" },
  { name: "destinations-released", stage: "destinations", setup: released },
  { name: "destinations-link-made", stage: "destinations", setup: released, act: async (page) => { await makeLink(page, fileRow(page, "master:16x9")); } },
  {
    name: "destinations-copied", stage: "destinations", setup: released, copied: true,
    act: async (page) => {
      await makeLink(page, fileRow(page, "handoff"));
      await page.locator(".delivery-link [data-action='copy-link']").click();
      await page.waitForFunction(() => document.querySelector(".delivery-link .status-line")?.textContent === "Copied.");
    },
  },
  {
    name: "destinations-stopped", stage: "destinations", setup: released,
    act: async (page) => {
      await makeLink(page, fileRow(page, "captions:16x9"));
      await page.locator(".delivery-link [data-action='stop-link']").click();
      await page.waitForSelector('.delivery-links > li[data-link-state="stopped"]');
    },
  },
  { name: "destinations-links", stage: "destinations", setup: () => { released(); addLink("master:16x9", "live"); addLink("captions:16x9", "expired"); addLink("handoff", "stopped"); } },
  { name: "destinations-voided", stage: "destinations", setup: () => { released(); addLink("master:16x9", "live"); addLink("handoff", "stopped"); state.voided = true; } },
  { name: "destinations-member", stage: "destinations", setup: () => { released(); state.member = true; } },
  { name: "destinations-no-signer", stage: "destinations", setup: () => { released(); state.signer = false; } },
];

const REFUSAL_STATES: readonly Shown[] = LINK_REFUSALS.map(refusedState);

const ARCHIVE_STATES: readonly Shown[] = [
  { name: "archive-none", stage: "archive", setup: () => { state.archive = "none"; } },
  { name: "archive-exports", stage: "archive" },
  {
    name: "archive-export-link", stage: "archive",
    act: async (page) => {
      await page.locator('li[data-export="2"] [data-action="get-link"]').click();
      await page.locator('li[data-export="2"] .delivery-link').waitFor();
    },
  },
  { name: "archive-running", stage: "archive", setup: () => { state.archive = "running"; } },
  { name: "archive-failed", stage: "archive", setup: () => { state.archive = "failed"; } },
  { name: "archive-check", stage: "archive", setup: () => { state.archive = "check"; } },
  { name: "archive-missing-records", stage: "archive", setup: () => { state.archive = "missing"; } },
  { name: "archive-member", stage: "archive", setup: () => { state.member = true; } },
  { name: "archive-no-signer", stage: "archive", setup: () => { state.signer = false; } },
  {
    name: "archive-export-refused", stage: "archive", setup: () => { state.refusal = { status: 409, code: "export_running" }; },
    act: async (page) => {
      await page.locator("[data-action='make-export']").click();
      await page.waitForSelector(".delivery-area p.call-alert[role='alert']");
    },
  },
];

/**
 * Looks at each state at every viewport: the page measure with its keyboard pass, no address in any href or src that is not the studio's
 * own path, and, where Copy the link was pressed, the clipboard read back. Each state's screenshot goes to STUDIO_DELIV_SHOTS when set.
 */
async function measureStates(states: readonly Shown[]): Promise<{ readonly state: string; readonly failures: readonly string[] }[]> {
  const page = session.page;
  const failed: { state: string; failures: string[] }[] = [];
  for (const viewport of VIEWPORTS) {
    await page.setViewportSize(viewport);
    for (const shown of states) {
      resetDelivery();
      shown.setup?.();
      await open(page, shown.stage);
      await shown.act?.(page);
      const name = `${shown.name}-${viewport.width}x${viewport.height}`;
      // The picture is of the state as the person left it, focus included, before the keyboard pass moves focus and scroll.
      if (SHOTS !== null) {
        await settleStudioPage(page);
        await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });
      }
      const result = await measureStudioPage(page, { keyboard: true });
      const failures = [...result.failures];
      // No address in the document is a blob, data, signed storage address or token, and none in the stage page is another site at all; the
      // identity seal outside it links to the collective's own site (identity.js).
      const addresses = await page.evaluate(() => Array.from(document.querySelectorAll("[href], [src]"), (element) => [element.getAttribute("href") ?? element.getAttribute("src") ?? "", element.closest("main") !== null] as const)
        .filter(([value, inMain]) => /^(?:blob:|data:)/i.test(value) || value.includes("X-Goog") || value.includes("generation=") || (inMain && /^https?:|^\/\//i.test(value)))
        .map(([value]) => value));
      failures.push(...addresses.map((address) => `Address in the page: ${address}`));
      if (shown.copied === true) {
        const copied = await page.evaluate(() => navigator.clipboard.readText());
        const newest = state.links[0];
        if (newest === undefined || copied !== `${origin}${linkPath(newest.linkId)}`) failures.push(`Clipboard holds ${copied}`);
      }
      if (failures.length > 0) failed.push({ state: name, failures });
    }
  }
  resetDelivery();
  return failed;
}

describe("the delivery stages at every viewport", () => {
  test("Master format, Handoff, Release and each Destinations state measure clean", async () => {
    expect(await measureStates(DESTINATION_STATES)).toEqual([]);
  }, TIMEOUT_MS);

  test("each refusal of Get a link measures clean", async () => {
    expect(await measureStates(REFUSAL_STATES)).toEqual([]);
  }, TIMEOUT_MS);

  test("each Archive state measures clean", async () => {
    expect(await measureStates(ARCHIVE_STATES)).toEqual([]);
  }, TIMEOUT_MS);
});
