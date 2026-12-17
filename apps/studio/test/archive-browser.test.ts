import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, randomBytes, verify, type KeyObject } from "node:crypto";
import { cp, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import type { Page } from "playwright";
import type { StudioChangeRequestView } from "../../../packages/pipeline/src/hosted/studio/change-quote.ts";
import type { StudioSpendView, StudioStageView } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { buildStudioBundle, STUDIO_PROVENANCE_FILE, type StudioProvenance } from "../build.ts";
import { openBrowserSession, type BrowserSession } from "../proof/browser.ts";
import { measureStudioPage, STUDIO_VIEWPORTS } from "../proof/measure.ts";
import { settleStudioPage } from "../proof/settle.ts";
import { createStudioServer } from "../server/app.ts";
import type { StudioContext, StudioRouteModule } from "../server/http.ts";
import { loadStudioBundle, studioStaticRoutes, type StudioBundle } from "../server/static.ts";
import type { StudioArchivedView, StudioHomeView, StudioProductionFrameView, StudioResumePage } from "../web/api.ts";
import { drawFrames, HELD_FRAMES, holdObservers, releaseObservers } from "./held-page.ts";
import { closeServer, listenLoopback, testDeps } from "./support.ts";

/**
 * Archive and Pause in an isolated headless browser: the built client against a stub server that keeps which productions
 * are archived or paused and records every archive, restore and pause it is sent. This is acceptance of the screens
 * against the routes' shapes (POST archive, restore and pause, GET /api/studio/archived, the frame's 409 `archived`, the
 * follow-on counts of the frame, the home and Review waiting work), not proof of the routes: the server's own tests are
 * that.
 */

const TIMEOUT_MS = 600_000;
const CSRF = "csrf-archive";
const BUSY = "This production has unfinished work. Archive it after that work is resolved.";
const NOT_READY = "Archive is unavailable until this production's existing work has been checked.";
const NOT_YOURS = "This production is not in your studio.";
const REFUSED = "The studio refused this change. Reload the page and try again.";
const UNREACHABLE = "The studio could not be reached. Try again.";
const UPDATED = "The studio was updated. Reload to continue.";
/** When the stub archives a production it is sent: the page prints it as this day and time, in UTC. */
const ARCHIVED_NOW = "2026-11-18T10:30:00.000Z";
const NO_LIMIT: StudioSpendView = { spentMicros: 0, reservedMicros: 0, budgetMicros: null, leftMicros: null, line: "No spending limit set. Nothing can be spent until you set one." };
const LIMITED: StudioSpendView = { spentMicros: 400_000, reservedMicros: 100_000, budgetMicros: 5_000_000, leftMicros: 4_500_000, line: "$0.40 spent and $0.10 reserved of a $5.00 limit." };
/** A request whose paid answer was not saved, as the archive refusal names it and its page draws it (change-quote.ts). */
const MISSING_ANSWER = "A request has a missing answer. Open the request to review it.";
const LOST_REQUEST = "/studio/prod_night/pages/requests/req_lost";
const LOSS_WARNING = "The original worker may still hold the answer. Stopping prevents it from saving that answer. The request will not be sent again.";
const LOST_LINE = "The provider response was not saved. The original worker may still finish. The recorded amount is $0.0012.";
const LOSS_CLOSED_LINE = "The response was not saved. You stopped waiting. The recorded amount is $0.0012.";
const CANCELLED = "No change was made. The passkey was cancelled.";
const BRIEF = { id: "brief", label: "Brief", purpose: "What was asked for.", stamp: "waiting_human", word: "Waiting for you" } as const;
/** A plan that does not compile, as Review waiting work says it: the compiler's findings, and what resuming without the plan update does. */
const PLAN_REFUSAL = "Overnight, Episode 2's plan does not compile, so its waiting work cannot continue: script: names no beat of the beat map: missing-beat (lines[0].beatId); beats: a second finding with no document; and 2 more. The saved plan's inputs differ from the current documents. The plan blocker clears when it compiles, and while it is paused its documents cannot be changed. Archiving keeps its waiting work held, but may be blocked by other work or readiness checks. Resuming without the plan update starts nothing and keeps all of this waiting work held. Once the production is resumed you can correct the documents named here; then pause and resume it again to apply the corrected plan.";
const PLAN_DEFERRAL: NonNullable<StudioResumePage["deferral"]> = {
  failures: [{ artifactId: "script", field: "lines[0].beatId", reason: "names no beat of the beat map: missing-beat" }, { artifactId: null, field: "beats", reason: "a second finding with no document" }],
  omitted: 2, sharedEditable: true,
};

interface Production {
  readonly productionId: string;
  readonly title: string;
  readonly formWord: string;
  readonly scope: string;
  readonly spend: StudioSpendView;
  /** The signed-in owner's own production, or another studio's shared with them. */
  readonly own: boolean;
  archivedAt: string | null;
  /** Restored and not yet resumed: its work waits for the owner's Resume. */
  paused?: boolean;
  /** Follow-on steps from approved work waiting on an active production, as the frame and the home count them. */
  followOn?: number;
  /** The follow-on steps its pause holds, as Review waiting work counts them. */
  heldFollowOn?: number;
  /** Its plan does not compile: Review waiting work reads the compiler's findings and offers Resume without the plan update. */
  planFailure?: boolean;
}

/** Two of the owner's own productions, one with a spending limit, and one another studio shares with them. */
function freshProductions(): Map<string, Production> {
  const list: Production[] = [
    { productionId: "prod_night", title: "Overnight, Episode 2", formWord: "Episode", scope: "Episode · Overnight", spend: NO_LIMIT, own: true, archivedAt: null },
    { productionId: "prod_lamp", title: "Desk lamp, six seconds", formWord: "Commercial", scope: "Commercial · Harbor Lamps", spend: LIMITED, own: true, archivedAt: null },
    { productionId: "prod_harbor", title: "Harbor at night", formWord: "Film", scope: "Film · Harbor Lamps", spend: NO_LIMIT, own: false, archivedAt: null },
  ];
  return new Map(list.map((production) => [production.productionId, production]));
}

const state = {
  standing: "owner" as "owner" | "member",
  productions: freshProductions(),
  /** Answered, in order, by the next archives and restores instead of doing them. */
  refusals: [] as { readonly status: number; readonly body: unknown }[],
  /** Holds the next archive or restore until the test releases it, so it is still being sent while the page is driven. */
  gate: null as Promise<void> | null,
  /** While set, a frame waits for the page's notes to be answered, so the page's own read answers first. */
  notesAnswered: null as { readonly promise: Promise<void>; readonly resolve: () => void } | null,
  posts: [] as { readonly path: string; readonly body: unknown; readonly csrf: unknown }[],
  reads: { home: 0, archived: 0 },
  /** Whether the lost request is closed: the owner stopped waiting on it. */
  lostClosed: false,
  /** The passkey the stub checks a Stop waiting against, and the challenge it last handed the page. */
  passkey: null as { readonly credentialId: string; readonly publicKey: KeyObject } | null,
  challenge: null as { readonly challengeId: string; readonly webAuthnChallenge: string } | null,
  stopPosts: [] as { readonly step: "options" | "record"; readonly body: unknown; readonly csrf: unknown; readonly verified?: string }[],
};

function production(productionId: string): Production {
  const found = state.productions.get(productionId);
  if (found === undefined) throw new Error(`the stub has no ${productionId}`);
  return found;
}

/** The home as the server sends it: the owner's listed productions with their spend and the archived count; a member's without either. */
function homeView(): StudioHomeView {
  // The server counts follow-on only while a production is active; paused, its hold keeps it.
  const listed = [...state.productions.values()].filter((entry) => entry.archivedAt === null).map((entry) => ({
    entry,
    item: { productionId: entry.productionId, title: entry.title, form: null, formWord: entry.formWord, scope: entry.scope, waiting: { id: BRIEF.id, label: BRIEF.label, stamp: BRIEF.stamp, word: BRIEF.word }, followOn: entry.paused === true ? 0 : entry.followOn ?? 0 },
  }));
  const shared = listed.filter(({ entry }) => !entry.own).map(({ item }) => item);
  if (state.standing === "member") return { canCreate: false, items: shared };
  const archived = [...state.productions.values()].filter((entry) => entry.own && entry.archivedAt !== null).length;
  return { canCreate: true, archived, items: [...listed.filter(({ entry }) => entry.own).map(({ entry, item }) => ({ ...item, spend: entry.spend })), ...shared] };
}

/** Archived productions as the server sends them: newest archived first. */
function archivedView(): StudioArchivedView {
  const archived = [...state.productions.values()].filter((entry) => entry.own && entry.archivedAt !== null);
  archived.sort((a, b) => (b.archivedAt ?? "").localeCompare(a.archivedAt ?? ""));
  return { items: archived.map((entry) => ({ productionId: entry.productionId, title: entry.title, formWord: entry.formWord, archivedAt: entry.archivedAt ?? "", spend: entry.spend })) };
}

/** The Resume routes' stub: reads and presses counted, refusals answered in order, and a page that changed once read. */
const HOLD_ID = "0f8c6a52-6f3e-4d55-9c1b-3e7a2b4c5d6e";
const resumeStub = { reads: 0, posts: [] as { readonly path: string; readonly body: unknown; readonly csrf: unknown }[], refusals: [] as { readonly status: number; readonly body: unknown }[], changed: false };

/** Review waiting work as the server sends it: one piece of each cost, and the amounts in money words. */
function resumePage(entry: Production): StudioResumePage {
  return {
    productionId: entry.productionId, title: entry.title, holdId: HOLD_ID, previewDigest: `sha256:${(resumeStub.changed ? "b" : "a").repeat(64)}`,
    items: [
      { id: "continuation:act_1", kind: "continuation", label: "Brief: continue accepted work", availability: "ready", cost: "no_studio_charge" },
      { id: "agent:work_1", kind: "agent", label: "Script: work", availability: "ready", cost: "priced_at_start" },
      { id: "agent:work_2", kind: "agent", label: "Script: review", availability: "waiting", cost: "external" },
      { id: "renderer:step_1", kind: "renderer", label: "Shot SH071: still renderer", availability: "blocked", cost: "priced_at_start" },
    ],
    budget: { spentMicros: 400_000, reservedMicros: 100_000, remainingMicros: resumeStub.changed ? 1_500_000 : 4_500_000 },
    amounts: { spent: "$0.40", reserved: "$0.10", remaining: resumeStub.changed ? "$1.50" : "$4.50" },
    refusal: entry.planFailure === true ? { code: "unresolved_work", message: PLAN_REFUSAL } : null,
    deferral: entry.planFailure === true ? PLAN_DEFERRAL : null,
    followOn: entry.heldFollowOn ?? 0,
  };
}

function frameView(entry: Production): StudioProductionFrameView {
  const phases = [{ id: "development", name: "Development", number: "01", stages: [BRIEF] }];
  const followOn = entry.paused === true ? 0 : entry.followOn ?? 0;
  return state.standing === "member"
    ? { viewer: { kind: "member", role: "approver" }, productionId: entry.productionId, title: entry.title, scope: entry.scope, waiting: BRIEF.id, paused: entry.paused === true, followOn, phases }
    : { viewer: { kind: "owner" }, productionId: entry.productionId, title: entry.title, scope: entry.scope, waiting: BRIEF.id, spend: entry.spend, paused: entry.paused === true, followOn, phases };
}

/** Brief, waiting on the owner: what the production opens on once it is back. */
function briefView(entry: Production): StudioStageView {
  return {
    viewer: { kind: "owner" }, productionId: entry.productionId, productionTitle: entry.title,
    stage: { id: BRIEF.id, label: BRIEF.label, phase: { id: "development", name: "Development", number: "01" }, craft: null, purpose: BRIEF.purpose, question: "Is this what you asked for?", kind: "authoring" },
    status: { stamp: BRIEF.stamp, word: BRIEF.word, line: "", links: [], engine: null },
    version: 1,
    call: {
      kind: "decide", question: "Is this what you asked for?", starts: null,
      accept: { label: "Accept", enabled: true, why: null, whyLinks: [], passkey: false, hasPasskey: true }, sendBack: { enabled: true, passkey: false }, invite: null, links: [],
    },
    made: { kind: "document", madeBy: { maker: { kind: "person", name: "you" }, at: "2026-11-16T09:00:00.000Z" }, blocks: [{ type: "rows", rows: [["Title", entry.title], ["Form", entry.formWord]] }] },
    madeWhen: "16 November", inherited: [], share: null, change: null, notes: [], tools: [], agents: [],
    empty: { tools: "No tool measures this stage.", agents: "No agent has read this stage." },
    versions: [{ version: 1, date: "2026-11-16T09:00:00.000Z", when: "16 November", summary: "The brief", by: "you", origin: "human_edit", proposalId: null }],
    inputs: [], feeds: [], spend: entry.spend, costNote: null, costEmpty: "No generation at this stage.", cost: [], files: [], detailsNote: [], next: null,
    viewDigest: "sha256:brief",
    delivery: null,
  };
}

/** The request whose paid answer was not saved: waiting on the owner, or closed once they stopped waiting. */
function lostRequestView(): StudioChangeRequestView {
  const closed = state.lostClosed;
  return {
    requestId: "req_lost", productionId: "prod_night", productionTitle: "Overnight, Episode 2", stageId: "pages", stageLabel: "Script",
    target: { artifactId: "script", baseRevision: 1, baseDigest: `sha256:${"a".repeat(64)}` }, text: 'Replace "dusk" with "night"',
    quote: { kind: "quoted", provider: "openai", model: "gpt-4o-mini", maximumMicros: 3100, capMicros: 50_000, quotedCandidates: 2, quoteDigest: `sha256:${"b".repeat(64)}` },
    expired: false, metaLine: "script revision 1", interpreterLine: "Hosted · OpenAI · gpt-4o-mini", selectionLine: "Chosen as the cheapest eligible model",
    maximumLine: "At most $0.0031", maximumAmount: "$0.0031", providerLine: "On your OpenAI key", capLine: "Under the change-interpretation cap of $0.05",
    requoteLine: null, expiredLine: null, stageLink: { text: "Script revision 1", path: "/studio/prod_night/pages" }, sent: null, inProgress: null,
    answerUnavailable: true, canCloseLoss: !closed, lossWarning: closed ? null : LOSS_WARNING, readyLine: closed ? LOSS_CLOSED_LINE : LOST_LINE,
  };
}

/**
 * What the stub makes of a signed Stop waiting, as a WebAuthn verifier would: the challenge it handed out, signed by the
 * enrolled passkey on this page's origin with the person verified. "verified", or the first thing that does not hold.
 */
function checkedAssertion(body: unknown, pageOrigin: string): string {
  const object = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {});
  const step = object(body);
  const response = object(step["response"]);
  const signed = object(response["response"]);
  if (state.challenge === null || state.passkey === null) return "no challenge was handed out";
  if (Object.keys(step).sort().join() !== "challengeId,response" || step["challengeId"] !== state.challenge.challengeId) return "another challenge";
  if (response["id"] !== state.passkey.credentialId) return "another credential";
  const bytes = (value: unknown): Buffer => Buffer.from(typeof value === "string" ? value : "", "base64url");
  const clientDataJSON = bytes(signed["clientDataJSON"]);
  const authenticatorData = bytes(signed["authenticatorData"]);
  const clientData = object(JSON.parse(clientDataJSON.toString("utf8") || "{}"));
  if (clientData["type"] !== "webauthn.get" || clientData["challenge"] !== state.challenge.webAuthnChallenge || clientData["origin"] !== pageOrigin) return "another ceremony";
  if (!authenticatorData.subarray(0, 32).equals(createHash("sha256").update("localhost").digest())) return "another relying party";
  if (((authenticatorData[32] ?? 0) & 0x04) === 0) return "the person was not verified";
  const data = Buffer.concat([authenticatorData, createHash("sha256").update(clientDataJSON).digest()]);
  return verify("sha256", data, state.passkey.publicKey, bytes(signed["signature"])) ? "verified" : "a bad signature";
}

/** An archive, a restore or a pause: recorded, held while the test holds it, then refused as queued, or done. */
async function act(ctx: StudioContext, kind: "archive" | "restore" | "pause"): Promise<void> {
  const productionId = ctx.params["id"] ?? "";
  state.posts.push({ path: `/api/studio/productions/${productionId}/${kind}`, body: ctx.readJson(), csrf: ctx.headers["x-csrf-token"] });
  const gate = state.gate;
  state.gate = null;
  if (gate !== null) await gate;
  const refusal = state.refusals.shift();
  if (refusal !== undefined) return ctx.json(refusal.status, refusal.body);
  const entry = state.productions.get(productionId);
  if (entry === undefined || !entry.own || state.standing === "member") return ctx.json(404, { error: "not_found" });
  if (kind === "pause") {
    // Paused already, or archived since the page was read: nothing changes, and the answer says so.
    const changed = entry.paused !== true && entry.archivedAt === null;
    if (changed) Object.assign(entry, { paused: true, heldFollowOn: entry.followOn ?? 0, followOn: 0 });
    return ctx.json(200, { productionId, paused: true, changed });
  }
  entry.archivedAt = kind === "archive" ? entry.archivedAt ?? ARCHIVED_NOW : null;
  // Restore leaves the work the archive held waiting: the production comes back paused.
  if (kind === "restore") entry.paused = true;
  ctx.json(200, { productionId, archived: kind === "archive" });
}

function stub(): StudioRouteModule {
  return [
    { method: "GET", path: "/auth/session", handle: (ctx: StudioContext) => ctx.json(200, { accountId: "acct_archive", email: "owner@example.test", standing: state.standing, fresh: true, csrfToken: CSRF }) },
    {
      method: "GET",
      path: "/api/studio/home",
      handle: (ctx: StudioContext) => {
        state.reads.home += 1;
        ctx.json(200, homeView());
      },
    },
    {
      method: "GET",
      path: "/api/studio/archived",
      handle: (ctx: StudioContext) => {
        state.reads.archived += 1;
        if (state.standing === "member") return ctx.json(404, { error: "not_found" });
        ctx.json(200, archivedView());
      },
    },
    { method: "POST", path: "/api/studio/productions/:id/archive", handle: (ctx: StudioContext) => act(ctx, "archive") },
    { method: "POST", path: "/api/studio/productions/:id/restore", handle: (ctx: StudioContext) => act(ctx, "restore") },
    { method: "POST", path: "/api/studio/productions/:id/pause", handle: (ctx: StudioContext) => act(ctx, "pause") },
    {
      method: "GET",
      path: "/api/studio/productions/:id/resume",
      handle: (ctx: StudioContext) => {
        resumeStub.reads += 1;
        const entry = state.productions.get(ctx.params["id"] ?? "");
        if (entry === undefined || !entry.own || state.standing === "member" || entry.archivedAt !== null) return ctx.json(404, { error: "not_found" });
        if (entry.paused !== true) return ctx.json(409, { error: "not_paused", message: "This production is not paused." });
        ctx.json(200, resumePage(entry));
      },
    },
    {
      method: "POST",
      path: "/api/studio/productions/:id/resume",
      handle: (ctx: StudioContext) => {
        const productionId = ctx.params["id"] ?? "";
        const body = ctx.readJson();
        resumeStub.posts.push({ path: `/api/studio/productions/${productionId}/resume`, body, csrf: ctx.headers["x-csrf-token"] });
        const refusal = resumeStub.refusals.shift();
        if (refusal !== undefined) return ctx.json(refusal.status, refusal.body);
        const entry = state.productions.get(productionId);
        if (entry === undefined || !entry.own || state.standing === "member") return ctx.json(404, { error: "not_found" });
        entry.paused = false;
        const deferred = typeof body === "object" && body !== null && "deferPlanUpdate" in body && body.deferPlanUpdate === true;
        ctx.json(200, { productionId, holdId: HOLD_ID, changed: true, ...(deferred ? { deferred: true } : {}) });
      },
    },
    {
      method: "GET",
      path: "/api/studio/productions/:id",
      handle: async (ctx: StudioContext) => {
        if (state.notesAnswered !== null) await state.notesAnswered.promise;
        const entry = state.productions.get(ctx.params["id"] ?? "");
        if (entry === undefined || (state.standing === "member" && (entry.own || entry.archivedAt !== null))) return ctx.json(404, { error: "not_found" });
        if (entry.archivedAt !== null) return ctx.json(409, { error: "archived", productionId: entry.productionId, title: entry.title, archivedAt: entry.archivedAt, spend: entry.spend });
        ctx.json(200, frameView(entry));
      },
    },
    {
      method: "GET",
      path: "/api/studio/productions/:id/stages/:stageId",
      handle: (ctx: StudioContext) => {
        const entry = state.productions.get(ctx.params["id"] ?? "");
        if (entry === undefined || entry.archivedAt !== null || ctx.params["stageId"] !== BRIEF.id) return ctx.json(404, { error: "not_found" });
        ctx.json(200, briefView(entry));
      },
    },
    // Every other read of an archived production answers 404. Its answer releases a held frame.
    {
      method: "GET",
      path: "/api/studio/productions/:id/notes-calls",
      handle: (ctx: StudioContext) => {
        ctx.json(404, { error: "not_found" });
        state.notesAnswered?.resolve();
      },
    },
    {
      method: "GET",
      path: "/api/studio/productions/:id/requests/:requestId",
      handle: (ctx: StudioContext) => {
        if (ctx.params["id"] !== "prod_night" || ctx.params["requestId"] !== "req_lost") return ctx.json(404, { error: "not_found" });
        ctx.json(200, lostRequestView());
      },
    },
    {
      method: "POST",
      path: "/api/studio/productions/:id/requests/:requestId/stop-waiting/options",
      handle: (ctx: StudioContext) => {
        state.stopPosts.push({ step: "options", body: ctx.readJson(), csrf: ctx.headers["x-csrf-token"] });
        if (state.lostClosed) return ctx.json(409, { error: "moved" });
        state.challenge = { challengeId: `challenge_${randomBytes(6).toString("hex")}`, webAuthnChallenge: randomBytes(32).toString("base64url") };
        ctx.json(200, { ...state.challenge, expiresAt: Date.now() + 300_000 });
      },
    },
    {
      method: "POST",
      path: "/api/studio/productions/:id/requests/:requestId/stop-waiting",
      handle: (ctx: StudioContext) => {
        const body = ctx.readJson();
        const verified = checkedAssertion(body, origin.replace("127.0.0.1", "localhost"));
        state.stopPosts.push({ step: "record", body, csrf: ctx.headers["x-csrf-token"], verified });
        if (verified !== "verified") return ctx.json(403, { error: "verifier_refused" });
        state.lostClosed = true;
        state.challenge = null;
        ctx.json(200, { kind: "closed" });
      },
    },
  ];
}

/** A second, self-consistent module graph with different chunk names, as after a deploy. */
async function nextRevision(source: string, target: string): Promise<void> {
  await cp(source, target, { recursive: true });
  const provenance = JSON.parse(await readFile(path.join(source, STUDIO_PROVENANCE_FILE), "utf8")) as StudioProvenance;
  const renamed = new Map<string, string>();
  for (const file of provenance.files) {
    if (!/^[a-z]+-[0-9a-z]{8}\.js$/.test(file.path)) continue;
    const bytes = await readFile(path.join(source, file.path));
    const hash = new Bun.CryptoHasher("sha256").update(bytes).update("revision-b").digest("hex").slice(0, 8);
    const next = `${file.path.split("-")[0]}-${hash}.js`;
    expect(next).not.toBe(file.path);
    renamed.set(file.path, next);
    await rename(path.join(target, file.path), path.join(target, next));
  }
  expect(new Set([...renamed.keys()].map((name) => name.split("-")[0]))).toEqual(new Set(["archived", "capabilities", "checks", "main", "prices", "setup", "shared", "shot", "shots"]));
  const files: { path: string; sha256: string }[] = [];
  for (const file of provenance.files) {
    const name = renamed.get(file.path) ?? file.path;
    const targetFile = path.join(target, name);
    if (name.endsWith(".js")) {
      let code = await readFile(targetFile, "utf8");
      for (const [oldName, newName] of renamed) code = code.replaceAll(oldName, newName);
      if (renamed.has(file.path)) code += "\n;void 0;\n";
      await writeFile(targetFile, code);
    }
    const bytes = await readFile(targetFile);
    files.push({ path: name, sha256: `sha256:${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}` });
  }
  files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  await writeFile(path.join(target, STUDIO_PROVENANCE_FILE), `${JSON.stringify({ ...provenance, files }, null, 2)}\n`);
}

let revision: "a" | "b" = "a";
let switchAfterApp = false;

/** Only the selected revision's assets are available. The app response can trigger a cutover before its imports. */
function switchableStaticRoutes(a: StudioBundle, b: StudioBundle): StudioRouteModule {
  const routesA = new Map(studioStaticRoutes(a).map((route) => [route.path, route]));
  const routesB = new Map(studioStaticRoutes(b).map((route) => [route.path, route]));
  return [...new Set([...routesA.keys(), ...routesB.keys()])].map((routePath) => ({
    method: "GET",
    path: routePath,
    handle: (ctx: StudioContext) => {
      const route = (revision === "a" ? routesA : routesB).get(routePath);
      if (route === undefined) return ctx.json(404, { error: "not_found" });
      if (routePath === "/app.js" && switchAfterApp) {
        switchAfterApp = false;
        revision = "b";
      }
      return route.handle(ctx);
    },
  }));
}

let work = "";
let bundleA: StudioBundle;
let bundleB: StudioBundle;
let server: Server;
let origin = "";
let session: BrowserSession;

beforeAll(async () => {
  work = await mkdtemp(path.join(os.tmpdir(), "studio-archive-"));
  const first = path.join(work, "a");
  const second = path.join(work, "b");
  await buildStudioBundle({ outDir: first });
  await nextRevision(first, second);
  bundleA = await loadStudioBundle(first);
  bundleB = await loadStudioBundle(second);
  server = createStudioServer(testDeps(), [switchableStaticRoutes(bundleA, bundleB), stub()]);
  origin = `http://127.0.0.1:${await listenLoopback(server)}`;
  session = await openBrowserSession({});
}, TIMEOUT_MS);

afterAll(async () => {
  try {
    await session?.close();
  } finally {
    if (server !== undefined) await closeServer(server);
    await rm(work, { recursive: true, force: true });
  }
});

beforeEach(() => {
  revision = "a";
  switchAfterApp = false;
  state.standing = "owner";
  state.productions = freshProductions();
  state.refusals = [];
  state.gate = null;
  state.notesAnswered = null;
  state.posts = [];
  state.lostClosed = false;
  state.passkey = null;
  state.challenge = null;
  state.stopPosts = [];
});

async function open(page: Page, address: string, screen: string): Promise<void> {
  await page.goto(`${origin}${address}`, { waitUntil: "load" });
  await page.waitForSelector(`main[data-screen="${screen}"][data-ready="true"]`, { timeout: 10_000 });
}

const rowTitles = (page: Page): Promise<(string | null)[]> => page.$$eval("main .project-row h2", (titles) => titles.map((title) => title.textContent));
const dialogOpen = (page: Page): Promise<boolean> => page.evaluate(() => document.querySelector("dialog")?.open === true);
const archivedRows = (page: Page) => page.$$eval("main .archived-rows > li", (rows) => rows.map((row) => ({
  title: row.querySelector("h2")?.textContent ?? null,
  form: row.querySelector(".project-form")?.textContent ?? null,
  when: row.querySelector(".meta")?.textContent ?? null,
  spend: row.querySelector(".spend-line")?.textContent ?? null,
  restore: row.querySelector("button")?.textContent ?? null,
})));

/**
 * What overlaps on the page as it is now: a control under a production's row that meets the row's words, another
 * control or the window's edge, or wraps its words; a part of the open dialog that leaves it or meets another part; a
 * Restore that meets its row's words or leaves the window.
 */
async function overlaps(page: Page): Promise<string[]> {
  await settleStudioPage(page);
  return page.evaluate(() => {
    const meets = (a: DOMRect, b: DOMRect): boolean => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
    const outside = (box: DOMRect): boolean => box.left < -0.5 || box.right > innerWidth + 0.5;
    const name = (element: Element): string => (element.textContent ?? "").trim() || element.getAttribute("class") || element.tagName;
    const found: string[] = [];
    for (const limits of Array.from(document.querySelectorAll("main .row-limits"))) {
      const content = Array.from(limits.previousElementSibling?.querySelectorAll(".project-thumb, h2, .project-form, .spend-line, .spend-meter, .project-stage > *") ?? []);
      const controls = Array.from(limits.children);
      for (const control of controls) {
        const box = control.getBoundingClientRect();
        if (outside(box)) found.push(`${name(control)}: outside the window`);
        // Archive production keeps its words on one line.
        if (box.height > 60) found.push(`${name(control)}: ${Math.round(box.height)}px tall`);
        for (const part of [...content, ...controls]) if (part !== control && meets(box, part.getBoundingClientRect())) found.push(`${name(control)}: over ${name(part)}`);
      }
    }
    const dialog = document.querySelector("dialog[open]");
    if (dialog !== null) {
      const frame = dialog.getBoundingClientRect();
      if (outside(frame) || frame.top < -0.5 || frame.bottom > innerHeight + 0.5) found.push("the dialog leaves the window");
      const parts = Array.from(dialog.querySelectorAll("h2, .dialog-body > p, button"));
      for (const part of parts) {
        const box = part.getBoundingClientRect();
        if (box.left < frame.left - 0.5 || box.right > frame.right + 0.5) found.push(`${name(part)}: outside the dialog`);
        for (const other of parts) if (other !== part && meets(box, other.getBoundingClientRect())) found.push(`${name(part)}: over ${name(other)}`);
      }
    }
    for (const row of Array.from(document.querySelectorAll("main .archived-rows > li"))) {
      const button = row.querySelector(":scope > button");
      if (button === null) continue;
      const title = name(row.querySelector("h2") ?? row);
      const box = button.getBoundingClientRect();
      if (outside(box)) found.push(`${title}: Restore outside the window`);
      for (const part of Array.from(row.querySelectorAll(":scope > div > *"))) if (meets(box, part.getBoundingClientRect())) found.push(`${title}: Restore over ${name(part)}`);
    }
    return found;
  });
}

describe("Archive in the browser", () => {
  test("the owner's own rows carry Archive production, each named for its production; a shared row carries none, and no count shows with nothing archived", async () => {
    const page = session.page;
    await open(page, "/studio", "studio");
    expect(await rowTitles(page)).toEqual(["Overnight, Episode 2", "Desk lamp, six seconds", "Harbor at night"]);
    // Under each of the owner's rows: Spending limits where no limit is set, then Archive production. The shared row has nothing.
    expect(await page.$$eval("main .project-list > *", (children) => children.map((child) => child.classList.contains("row-limits") ? Array.from(child.children, (control) => control.textContent) : child.querySelector("h2")?.textContent))).toEqual([
      "Overnight, Episode 2", ["Spending limits", "Archive production"], "Desk lamp, six seconds", ["Archive production"], "Harbor at night",
    ]);
    for (const title of ["Overnight, Episode 2", "Desk lamp, six seconds"]) {
      expect(await page.getByRole("button", { name: `Archive production ${title}`, exact: true }).count()).toBe(1);
    }
    expect(await page.locator('main a[href="/studio/archived"]').count()).toBe(0);
    expect(await page.locator("main [data-action='archive']").count()).toBe(2);
  }, TIMEOUT_MS);

  test("Keep it, Close and Escape archive nothing and give the keyboard back to the row's button", async () => {
    const page = session.page;
    await open(page, "/studio", "studio");
    await page.click("#production-0-archive");
    expect(await page.evaluate(() => {
      const dialog = document.querySelector("dialog");
      if (dialog === null) throw new Error("the page has no dialog");
      return {
        open: dialog.open,
        title: dialog.querySelector(".dialog-head h2")?.textContent ?? null,
        body: dialog.querySelector(".dialog-body > p")?.textContent ?? null,
        buttons: Array.from(dialog.querySelectorAll("button"), (button) => button.textContent ?? ""),
        lit: Array.from(dialog.querySelectorAll("button.lit"), (button) => button.textContent ?? ""),
      };
    })).toEqual({
      open: true,
      title: "Archive this production?",
      body: "Overnight, Episode 2 leaves your productions. Its files, versions and spending are kept, and you can restore it from Archived productions.",
      buttons: ["Close", "Archive production", "Keep it"],
      lit: ["Archive production"],
    });
    await page.click('dialog[open] button[data-action="keep"]');
    await page.waitForFunction(() => document.querySelector("dialog")?.open === false && document.activeElement?.id === "production-0-archive");

    // From the keyboard: Enter opens it, Escape closes it.
    await page.keyboard.press("Enter");
    await page.waitForSelector("dialog[open]");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.querySelector("dialog")?.open === false && document.activeElement?.id === "production-0-archive");

    // Close, in the dialog's head.
    await page.keyboard.press("Enter");
    await page.waitForSelector("dialog[open]");
    await page.click("dialog[open] .dialog-head button");
    await page.waitForFunction(() => document.querySelector("dialog")?.open === false && document.activeElement?.id === "production-0-archive");

    // Tab reaches Archive production, then Keep it; Enter on Keep it closes the dialog.
    await page.keyboard.press("Enter");
    await page.waitForSelector("dialog[open]");
    const reached: string[] = [];
    for (let step = 0; step < 4 && reached.at(-1) !== "Keep it"; step += 1) {
      await page.keyboard.press("Tab");
      reached.push(await page.evaluate(() => document.activeElement?.textContent ?? ""));
    }
    expect(reached.slice(-2)).toEqual(["Archive production", "Keep it"]);
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelector("dialog")?.open === false && document.activeElement?.id === "production-0-archive");

    expect(state.posts).toEqual([]);
    expect(await rowTitles(page)).toEqual(["Overnight, Episode 2", "Desk lamp, six seconds", "Harbor at night"]);
    expect(await page.locator("main .page-notice").count()).toBe(0);
  }, TIMEOUT_MS);

  test("a confirmed archive is sent once and holds the dialog; the home is then drawn from the server's answer", async () => {
    const page = session.page;
    await open(page, "/studio", "studio");
    const reads = state.reads.home;
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    state.gate = held;
    await page.click("#production-0-archive");
    const sent = page.waitForRequest((request) => request.method() === "POST" && request.url().endsWith("/api/studio/productions/prod_night/archive"));
    await page.dblclick('dialog[open] button[data-action="archive-confirm"]');
    await sent;
    expect(await page.evaluate(() => ({
      confirm: document.querySelector('dialog button[data-action="archive-confirm"]')?.getAttribute("aria-disabled") ?? null,
      keep: document.querySelector<HTMLButtonElement>('dialog button[data-action="keep"]')?.disabled ?? null,
      close: document.querySelector<HTMLButtonElement>("dialog .dialog-head button")?.disabled ?? null,
      focus: document.activeElement?.getAttribute("data-action") ?? null,
    }))).toEqual({ confirm: "true", keep: true, close: true, focus: "archive-confirm" });
    // While it is sent, Escape does not take the dialog away.
    await page.keyboard.press("Escape");
    expect(await dialogOpen(page)).toBe(true);
    release();
    await page.waitForSelector("main .page-notice");
    expect(await dialogOpen(page)).toBe(false);
    expect(await page.evaluate(() => ({
      notice: document.querySelector("main .page-notice")?.textContent ?? null,
      role: document.querySelector("main .page-notice")?.getAttribute("role") ?? null,
      link: document.querySelector("main .page-notice a")?.getAttribute("href") ?? null,
      count: document.querySelector('main .studio-head a[href="/studio/archived"]')?.textContent ?? null,
      focus: document.activeElement?.tagName ?? null,
    }))).toEqual({ notice: "Overnight, Episode 2 is archived. Archived productions", role: "status", link: "/studio/archived", count: "Archived productions (1)", focus: "H1" });
    expect(await rowTitles(page)).toEqual(["Desk lamp, six seconds", "Harbor at night"]);
    expect(state.reads.home).toBe(reads + 1);
    expect(state.posts).toEqual([{ path: "/api/studio/productions/prod_night/archive", body: {}, csrf: CSRF }]);
  }, TIMEOUT_MS);

  test("busy, not ready and every other refusal are said in the dialog, one at a time, and nothing is shown as done", async () => {
    const page = session.page;
    await open(page, "/studio", "studio");
    const reads = state.reads.home;
    state.refusals = [
      { status: 409, body: { error: "busy", message: BUSY } },
      { status: 409, body: { error: "busy" } },
      { status: 409, body: { error: "not_ready", message: NOT_READY } },
      { status: 409, body: { error: "not_ready" } },
      { status: 404, body: { error: "not_found" } },
      { status: 403, body: { error: "csrf_refused" } },
      { status: 500, body: { error: "internal" } },
    ];
    await page.click("#production-1-archive");
    for (const words of [BUSY, BUSY, NOT_READY, NOT_READY, NOT_YOURS, REFUSED, UNREACHABLE]) {
      const answered = state.posts.length + 1;
      await page.click('dialog[open] button[data-action="archive-confirm"]');
      await page.waitForFunction((text) => document.querySelector("dialog .call-alert")?.textContent === text, words);
      expect(state.posts.length).toBe(answered);
      expect(await page.evaluate(() => ({
        alerts: Array.from(document.querySelectorAll("dialog .call-alert"), (alert) => alert.getAttribute("role")),
        open: document.querySelector("dialog")?.open === true,
        held: document.querySelector('dialog button[data-action="archive-confirm"]')?.getAttribute("aria-disabled") ?? null,
        keep: document.querySelector<HTMLButtonElement>('dialog button[data-action="keep"]')?.disabled ?? null,
      }))).toEqual({ alerts: ["alert"], open: true, held: null, keep: false });
    }
    await page.click('dialog[open] button[data-action="keep"]');
    await page.waitForFunction(() => document.querySelector("dialog")?.open === false);
    expect(await rowTitles(page)).toEqual(["Overnight, Episode 2", "Desk lamp, six seconds", "Harbor at night"]);
    expect(await page.locator("main .page-notice").count()).toBe(0);
    expect(await page.locator('main a[href="/studio/archived"]').count()).toBe(0);
    expect(state.reads.home).toBe(reads);
    expect(production("prod_lamp").archivedAt).toBeNull();
  }, TIMEOUT_MS);

  test("a session that ends while archiving leaves for sign-in, with the dialog closed", async () => {
    const page = session.page;
    await open(page, "/studio", "studio");
    state.refusals = [{ status: 401, body: { error: "unauthenticated" } }];
    await page.click("#production-0-archive");
    await page.click('dialog[open] button[data-action="archive-confirm"]');
    await page.waitForURL(`${origin}/signin`);
    expect(await dialogOpen(page)).toBe(false);
  }, TIMEOUT_MS);

  test("a busy archive that names a request links its words to that request; a link that leaves the studio stays words", async () => {
    const page = session.page;
    await open(page, "/studio", "studio");
    const named = (path: string) => ({ status: 409, body: { error: "busy", message: MISSING_ANSWER, links: [{ text: "Open the request", path }] } });
    state.refusals = [
      named("https://elsewhere.example/studio/prod_night"), named("//elsewhere.example/studio/prod_night"),
      named(`${LOST_REQUEST}?next=x`), named(`${LOST_REQUEST}#answer`), named("/studio\\elsewhere"), named("/account/keys"),
      { status: 409, body: { error: "busy", message: MISSING_ANSWER, links: [{ text: "", path: LOST_REQUEST }] } },
      named(LOST_REQUEST),
    ];
    await page.click("#production-0-archive");
    const answers = state.refusals.length;
    for (let answered = 1; answered <= answers; answered += 1) {
      await page.click('dialog[open] button[data-action="archive-confirm"]');
      await page.waitForFunction((text) => document.querySelector("dialog .call-alert")?.textContent === text, MISSING_ANSWER);
      expect(state.posts.length).toBe(answered);
      const links = await page.$$eval("dialog .call-alert a", (found) => found.map((link) => [link.textContent, link.getAttribute("href")]));
      expect({ answered, links }).toEqual({ answered, links: answered === answers ? [["Open the request", LOST_REQUEST]] : [] });
    }
    // The link is a whole target, and choosing it closes the dialog and opens the request with nothing archived.
    await settleStudioPage(page);
    const box = await page.locator("dialog .call-alert a").boundingBox();
    expect(box !== null && box.width >= 44 && box.height >= 44).toBe(true);
    await page.click("dialog .call-alert a");
    await page.waitForURL(`${origin}${LOST_REQUEST}`);
    await page.waitForSelector('main[data-screen="quote"][data-ready="true"]');
    expect(await dialogOpen(page)).toBe(false);
    expect(await page.textContent(".memo-head .verdict")).toBe("Answer not saved");
    expect(await page.textContent(".price .loss-line")).toBe(LOST_LINE);
    expect(production("prod_night").archivedAt).toBeNull();
    expect(state.posts.map((post) => post.path)).toEqual(Array.from({ length: 8 }, () => "/api/studio/productions/prod_night/archive"));
  }, TIMEOUT_MS);

  test("Stop waiting on the request the archive named is confirmed by a real passkey ceremony; a passkey that does not verify the person records nothing", async () => {
    const page = session.page;
    // WebAuthn needs a domain, not an IP address: this test runs on localhost, the same server.
    const local = origin.replace("127.0.0.1", "localhost");
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const credentialId = randomBytes(16);
    state.passkey = { credentialId: credentialId.toString("base64url"), publicKey };
    await session.cdp.send("WebAuthn.addCredential", {
      authenticatorId: session.authenticator.authenticatorId,
      credential: {
        credentialId: credentialId.toString("base64"), isResidentCredential: true, rpId: "localhost",
        privateKey: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"), userHandle: randomBytes(16).toString("base64"), signCount: 0,
      },
    });
    try {
      await page.goto(`${local}/studio`, { waitUntil: "load" });
      await page.waitForSelector('main[data-screen="studio"][data-ready="true"]', { timeout: 10_000 });
      state.refusals = [{ status: 409, body: { error: "busy", message: MISSING_ANSWER, links: [{ text: "Open the request", path: LOST_REQUEST }] } }];
      await page.click("#production-0-archive");
      await page.click('dialog[open] button[data-action="archive-confirm"]');
      await page.click("dialog .call-alert a");
      await page.waitForURL(`${local}${LOST_REQUEST}`);
      await page.waitForSelector("main[data-screen='quote'][data-ready='true'] form[data-action='stop-waiting']", { timeout: 10_000 });
      expect(await page.textContent(".price .loss-warning")).toBe(LOSS_WARNING);
      await session.setUserVerified(false);
      await page.click("form[data-action='stop-waiting'] button");
      await page.waitForFunction((line) => document.querySelector("#send-status")?.textContent === line, CANCELLED, { timeout: 30_000 });
      expect(await page.isDisabled("form[data-action='stop-waiting'] button")).toBe(false);
      expect({ steps: state.stopPosts.map((post) => post.step), closed: state.lostClosed }).toEqual({ steps: ["options"], closed: false });
      await session.setUserVerified(true);
      await page.click("form[data-action='stop-waiting'] button");
      await page.waitForFunction((line) => document.querySelector(".price .loss-line")?.textContent === line, LOSS_CLOSED_LINE, { timeout: 30_000 });
      expect(state.stopPosts.map((post) => ({ step: post.step, body: post.step === "options" ? post.body : null, csrf: post.csrf, verified: post.verified ?? null }))).toEqual([
        { step: "options", body: { acknowledgeLostAnswer: true }, csrf: CSRF, verified: null },
        { step: "options", body: { acknowledgeLostAnswer: true }, csrf: CSRF, verified: null },
        { step: "record", body: null, csrf: CSRF, verified: "verified" },
      ]);
      expect(state.lostClosed).toBe(true);
      expect(await page.evaluate(() => ({
        verdict: document.querySelector(".memo-head .verdict")?.textContent ?? null,
        stop: document.querySelectorAll("form[data-action='stop-waiting']").length,
        send: document.querySelectorAll("form[data-action='send']").length,
      }))).toEqual({ verdict: "Answer not saved", stop: 0, send: 0 });
    } finally {
      await session.setUserVerified(true);
      await session.cdp.send("WebAuthn.clearCredentials", { authenticatorId: session.authenticator.authenticatorId });
    }
  }, TIMEOUT_MS);

  test("at every studio viewport the refusal that names a request, its link in the dialog, measures clean with nothing overlapping", async () => {
    const page = session.page;
    try {
      for (const viewport of STUDIO_VIEWPORTS) {
        await page.setViewportSize(viewport);
        await open(page, "/studio", "studio");
        state.refusals = [{ status: 409, body: { error: "busy", message: MISSING_ANSWER, links: [{ text: "Open the request", path: LOST_REQUEST }] } }];
        await page.click("#production-0-archive");
        await page.click('dialog[open] button[data-action="archive-confirm"]');
        await page.waitForSelector("dialog .call-alert a");
        expect({ viewport, failures: (await measureStudioPage(page)).failures, overlaps: await overlaps(page) }).toEqual({ viewport, failures: [], overlaps: [] });
        await page.click('dialog[open] button[data-action="keep"]');
      }
    } finally {
      await page.setViewportSize({ width: 1440, height: 900 });
    }
  }, TIMEOUT_MS);

  test("Archived productions lists what was archived, newest first, with what each spent; Restore brings one back from the server's answer", async () => {
    const page = session.page;
    production("prod_night").archivedAt = "2026-11-18T09:14:00.000Z";
    production("prod_lamp").archivedAt = "2026-11-17T16:05:00.000Z";
    await open(page, "/studio", "studio");
    expect(await page.textContent('main .studio-head a[href="/studio/archived"]')).toBe("Archived productions (2)");
    await page.click('main .studio-head a[href="/studio/archived"]');
    await page.waitForSelector('main[data-screen="archived"][data-ready="true"]');
    expect(await page.title()).toBe("Archived productions · Baklot");
    expect(await page.$$eval("main .crumbs a", (links) => links.map((link) => [link.textContent, link.getAttribute("href")]))).toEqual([["Productions", "/studio"]]);
    expect(await archivedRows(page)).toEqual([
      { title: "Overnight, Episode 2", form: "Episode", when: "Archived by you, 18 November 2026, 09:14 UTC", spend: NO_LIMIT.line, restore: "Restore" },
      { title: "Desk lamp, six seconds", form: "Commercial", when: "Archived by you, 17 November 2026, 16:05 UTC", spend: LIMITED.line, restore: "Restore" },
    ]);
    // The spend under a limit draws its meter, as on the home; the words say what it is.
    expect(await page.locator("main .archived-rows .spend-meter").count()).toBe(1);
    for (const title of ["Overnight, Episode 2", "Desk lamp, six seconds"]) {
      expect(await page.getByRole("button", { name: `Restore ${title}`, exact: true }).count()).toBe(1);
    }

    // Restore holds while it is sent, so a second press sends nothing.
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    state.gate = held;
    const sent = page.waitForRequest((request) => request.method() === "POST" && request.url().endsWith("/api/studio/productions/prod_night/restore"));
    await page.dblclick("#archived-0-restore");
    await sent;
    expect([await page.getAttribute("#archived-0-restore", "aria-disabled"), await page.evaluate(() => document.activeElement?.id ?? "")]).toEqual(["true", "archived-0-restore"]);
    release();
    await page.waitForSelector("main .page-notice");
    expect(await page.evaluate(() => ({
      notice: document.querySelector("main .page-notice")?.textContent ?? null,
      link: document.querySelector("main .page-notice a")?.getAttribute("href") ?? null,
      focus: document.activeElement?.tagName ?? null,
    }))).toEqual({ notice: "Overnight, Episode 2 is back in your productions. Anything that was waiting on it stays on hold until you resume it. Open it", link: "/studio/prod_night", focus: "H1" });
    expect((await archivedRows(page)).map((row) => row.title)).toEqual(["Desk lamp, six seconds"]);
    expect(state.posts).toEqual([{ path: "/api/studio/productions/prod_night/restore", body: {}, csrf: CSRF }]);

    // Open it: the production opens on Brief, where it stood.
    await page.click("main .page-notice a");
    await page.waitForURL(`${origin}/studio/prod_night/brief`);
    await page.waitForSelector('main[data-screen="brief"][data-ready="true"]');

    // Home: the production is listed again, and the count is the server's.
    await open(page, "/studio", "studio");
    expect(await rowTitles(page)).toEqual(["Overnight, Episode 2", "Harbor at night"]);
    expect(await page.textContent('main .studio-head a[href="/studio/archived"]')).toBe("Archived productions (1)");

    // The last one restored: nothing is archived, and the home carries no count.
    await open(page, "/studio/archived", "archived");
    await page.click("#archived-0-restore");
    await page.waitForFunction(() => document.querySelector("main .page-list .empty")?.textContent === "Nothing is archived.");
    await open(page, "/studio", "studio");
    expect(await page.locator('main a[href="/studio/archived"]').count()).toBe(0);
    expect(await rowTitles(page)).toEqual(["Overnight, Episode 2", "Desk lamp, six seconds", "Harbor at night"]);
  }, TIMEOUT_MS);

  test("a restored production opens paused; its owner reviews the waiting work, refreshes a changed page and resumes it once", async () => {
    const page = session.page;
    production("prod_night").archivedAt = "2026-11-18T09:14:00.000Z";
    Object.assign(resumeStub, { reads: 0, posts: [], refusals: [], changed: false });
    await open(page, "/studio/archived", "archived");
    await page.click("#archived-0-restore");
    await page.waitForSelector("main .page-notice a");
    await page.click("main .page-notice a");
    await page.waitForSelector('main[data-screen="brief"][data-ready="true"]');
    // Every page of a paused production says so first; the owner's line leads to Review waiting work.
    expect(await page.evaluate(() => ({
      line: document.querySelector("main .paused-line[data-paused]")?.textContent ?? null,
      stamp: document.querySelector("main .paused-line .stamp")?.getAttribute("data-status") ?? null,
      link: document.querySelector("main .paused-line a")?.getAttribute("href") ?? null,
    }))).toEqual({ line: "Production pausedNothing on it starts until you resume it.Review waiting work", stamp: "held", link: "/studio/prod_night/resume" });
    await page.click("main .paused-line a");
    await page.waitForSelector('main[data-screen="resume"][data-ready="true"]');
    expect(await page.title()).toBe("Review waiting work · Overnight, Episode 2 · Baklot");
    expect(await page.$$eval("main .held-table tbody tr", (rows) => rows.map((row) => [row.getAttribute("data-item"), ...Array.from(row.children, (cell) => cell.textContent)]))).toEqual([
      ["continuation:act_1", "Brief: continue accepted work", "Next step", "ReadyCan start after you resume.", "No Studio spend ($0.00)"],
      ["agent:work_1", "Script: work", "Agent work", "ReadyCan start after you resume.", "Priced when work starts"],
      ["agent:work_2", "Script: review", "Agent work", "WaitingStarts after the work it waits for.", "Outside Studio: your connected agent's own costs"],
      ["renderer:step_1", "Shot SH071: still renderer", "Render", "BlockedBlocked before the pause. Resume does not start it.", "Priced when work starts"],
    ]);
    expect(await page.$$eval("main .resume-page .spend-rules .rule", (rules) => rules.map((rule) => rule.textContent))).toEqual(["Spent$0.40", "Reserved for work in progress$0.10", "Production budget left to reserve$4.50"]);
    expect(await page.textContent('main section[aria-labelledby="resume-spend-title"] p')).toBe("The budget left is shared across the production. Each paid start is quoted, then checked against the job cap and any stage budget.");
    // What Resume does is read as rows over the button, with any refusal directly above it.
    expect(await page.evaluate(() => Array.from(document.querySelector("main .resume-act")?.children ?? [], (child) => child.tagName === "H2" ? `h2:${child.textContent}` : child.className))).toEqual(["h2:When you resume", "rules on-resume", "resume-alert", "toolbar"]);
    expect(await page.getAttribute('main .resume-page a[href^="/account/limits"]', "href")).toBe("/account/limits?productionId=prod_night");
    expect(await page.locator("main .paused-line").count()).toBe(0);

    // The limits changed after the page was read: Resume is refused, nothing is resumed, and Refresh takes its place.
    resumeStub.refusals.push({ status: 409, body: { error: "preview_changed", message: "Waiting work or limits changed. Review the updated information before resuming." } });
    await page.click('main [data-action="resume"]');
    await page.waitForSelector('main [data-action="resume-refresh"]');
    expect(await page.textContent("main .resume-act .call-alert")).toBe("The work or the spending limits changed after this page was read. Refresh to see them as they are now, then resume.");
    expect([await page.locator('main [data-action="resume"]').count(), await page.evaluate(() => document.activeElement?.getAttribute("data-action") ?? null)]).toEqual([0, "resume-refresh"]);
    expect(resumeStub.posts).toEqual([{ path: "/api/studio/productions/prod_night/resume", body: { holdId: HOLD_ID, previewDigest: `sha256:${"a".repeat(64)}` }, csrf: CSRF }]);

    // Refresh reads the page again and presses nothing; the next Resume sends what that read showed.
    resumeStub.changed = true;
    const reads = resumeStub.reads;
    await page.click('main [data-action="resume-refresh"]');
    await page.waitForFunction(() => document.querySelectorAll("main .resume-page .spend-rules .rule")[2]?.textContent === "Production budget left to reserve$1.50");
    expect([resumeStub.reads, resumeStub.posts.length]).toEqual([reads + 1, 1]);
    await page.dblclick('main [data-action="resume"]');
    await page.waitForSelector("main .page-notice[data-resumed]");
    expect(await page.evaluate(() => ({
      notice: document.querySelector("main .page-notice[data-resumed]")?.textContent ?? null,
      open: document.querySelector("main .page-notice[data-resumed] a")?.getAttribute("href") ?? null,
      paused: document.querySelectorAll("main .paused-line").length,
    }))).toEqual({ notice: "Overnight, Episode 2 is resumed. Waiting work continues, except what was blocked, and each paid start is checked against your limits. New reviews, revisions and checks a next step creates wait for your next Resume, free checks included; approved generation, locks and replans do not wait behind them. Open it", open: "/studio/prod_night", paused: 0 });
    expect(resumeStub.posts.slice(1)).toEqual([{ path: "/api/studio/productions/prod_night/resume", body: { holdId: HOLD_ID, previewDigest: `sha256:${"b".repeat(64)}` }, csrf: CSRF }]);

    // A production that is not paused has nothing to resume.
    await open(page, "/studio/prod_night/resume", "resume");
    expect(await page.textContent("main .resume-not-paused")).toBe("Not paused, so there is nothing to resume. Its work runs as asked.");
    expect(await page.locator('main [data-action="resume"]').count()).toBe(0);
  }, TIMEOUT_MS);

  test("a plan that does not compile is read in the compiler's words, and Resume without the plan update sends the deferral and says nothing waiting started", async () => {
    const page = session.page;
    Object.assign(resumeStub, { reads: 0, posts: [], refusals: [], changed: false });
    Object.assign(production("prod_night"), { paused: true, heldFollowOn: 2, planFailure: true });
    await open(page, "/studio/prod_night/resume", "resume");
    // The alert over the button says what is refused and what to press. The findings are named once in the plan pane, the server's
    // whole reason is folded there once, and the waiting work is said to be held once over its rows.
    expect(await page.textContent("main .resume-act .call-alert")).toBe("Resume production is unavailable until the plan compiles. You can resume without the plan update.");
    expect(await page.getAttribute("main .resume-act .call-alert", "role")).toBe("alert");
    expect(await page.evaluate(() => {
      const fold = document.querySelector<HTMLDetailsElement>("main .resume-defer details.refusal-full");
      return { open: fold?.open ?? null, summary: fold?.querySelector("summary")?.textContent ?? null, reason: fold?.querySelector("p")?.textContent ?? null, alerts: document.querySelectorAll('main [role="alert"]:not([hidden])').length };
    })).toEqual({ open: false, summary: "Studio's full reason", reason: PLAN_REFUSAL, alerts: 1 });
    expect(await page.locator("main .resume-defer details.refusal-full p").isVisible()).toBe(false);
    await page.click("main .resume-defer details.refusal-full summary");
    // The fold flows open rather than cutting; once settled, the whole reason is shown.
    await page.waitForFunction(() => document.querySelector("main details.refusal-full p")?.checkVisibility() === true);
    expect(await page.locator("main .resume-defer details.refusal-full p").isVisible()).toBe(true);
    expect((await page.textContent("main")) ?? "").not.toContain("Stays held. A later Resume");
    expect(await page.$$eval("main .plan-failures li", (items) => items.map((item) => item.textContent))).toEqual([
      "script: names no beat of the beat map: missing-beat (lines[0].beatId)",
      "beats: a second finding with no document",
    ]);
    expect(await page.textContent("main .resume-defer .meta")).toBe("2 more findings are not listed.");
    expect(await page.textContent("main .resume-held-note")).toBe("All of it stays held. A later Resume, once the plan compiles, can start it.");
    expect(await page.$$eval("main .held-table tbody tr", (rows) => rows.map((row) => row.children[2]?.textContent))).toEqual(Array.from({ length: 4 }, () => "Held"));
    expect(await page.textContent("main .resume-act .meta")).toBe("Nothing listed here starts. It stays held for a later Resume.");
    expect(await page.textContent("main .resume-act h2")).toBe("Resume without the plan update");
    expect(await page.$$eval("main .resume-defer .defer-steps .rule", (rules) => rules.map((rule) => rule.textContent))).toEqual([
      "1. ResumeWithout the plan update, below. The production becomes active; nothing waiting starts or is lost.",
      "2. CorrectThe documents named above, once resumed.",
      "Shared documentsDocuments it shares with its projects can be corrected now.",
      "3. Pause and resumeThe corrected plan is reviewed before anything starts.",
    ]);
    expect(await page.locator('main [data-action="resume"]').count()).toBe(0);
    expect(await page.$$eval("main .resume-act .toolbar button", (buttons) => buttons.map((button) => [button.getAttribute("data-action"), button.hasAttribute("data-primary")]))).toEqual([["resume-defer", true], ["resume-refresh", false]]);

    // A refused press says why, in the server's words, and Refresh takes its place; nothing is resumed.
    resumeStub.refusals.push({ status: 409, body: { error: "unresolved_work", message: "Some other earlier work also could not be verified." } });
    await page.click('main [data-action="resume-defer"]');
    await page.waitForSelector('main [data-action="resume-refresh"][data-primary]');
    expect(await page.textContent("main .resume-act .call-alert")).toBe("Some other earlier work also could not be verified.");
    expect(await page.locator('main [data-action="resume-defer"]').count()).toBe(0);
    expect(production("prod_night").paused).toBe(true);
    await page.click('main [data-action="resume-refresh"]');
    await page.waitForSelector('main [data-action="resume-defer"]');

    // Sent once, with the hold and the preview it read and the deferral; the page then says that nothing waiting started.
    await page.dblclick('main [data-action="resume-defer"]');
    await page.waitForSelector("main .page-notice[data-resumed]");
    expect(await page.evaluate(() => ({
      notice: document.querySelector("main .page-notice[data-resumed]")?.textContent ?? null,
      deferred: document.querySelector("main .page-notice[data-resumed]")?.hasAttribute("data-deferred") ?? null,
      open: document.querySelector("main .page-notice[data-resumed] a")?.getAttribute("href") ?? null,
    }))).toEqual({
      notice: "Overnight, Episode 2 is resumed without the plan update. Nothing waiting has started; it all stays held for a later Resume. Next: correct the documents the plan failure named, then pause and resume again so the corrected plan is reviewed before anything starts. Open it",
      deferred: true, open: "/studio/prod_night",
    });
    const body = { holdId: HOLD_ID, previewDigest: `sha256:${"a".repeat(64)}`, deferPlanUpdate: true };
    expect(resumeStub.posts).toEqual([
      { path: "/api/studio/productions/prod_night/resume", body, csrf: CSRF },
      { path: "/api/studio/productions/prod_night/resume", body, csrf: CSRF },
    ]);
    expect(production("prod_night").paused).toBe(false);
  }, TIMEOUT_MS);

  test("an invited member sees a paused production's status only: no link, no waiting work and no Resume", async () => {
    const page = session.page;
    state.standing = "member";
    production("prod_harbor").paused = true;
    Object.assign(resumeStub, { reads: 0, posts: [], refusals: [], changed: false });
    await open(page, "/studio/prod_harbor/brief", "brief");
    expect(await page.evaluate(() => ({
      line: document.querySelector("main .paused-line[data-paused]")?.textContent ?? null,
      links: document.querySelectorAll("main .paused-line a").length,
    }))).toEqual({ line: "Production pausedNothing on it starts until its owner resumes it.", links: 0 });
    await open(page, "/studio/prod_harbor/resume", "not-found");
    expect([await page.locator("main .held-table, main [data-action='resume']").count(), resumeStub.reads, resumeStub.posts.length]).toEqual([0, 0, 0]);
  }, TIMEOUT_MS);

  test("a refused restore is said on its row, and the row stays", async () => {
    const page = session.page;
    production("prod_lamp").archivedAt = "2026-11-17T16:05:00.000Z";
    await open(page, "/studio/archived", "archived");
    state.refusals = [{ status: 404, body: { error: "not_found" } }];
    await page.click("#archived-0-restore");
    await page.waitForFunction((text) => document.querySelector("main .archived-rows > li > .call-alert")?.textContent === text, NOT_YOURS);
    expect(await page.evaluate(() => ({
      role: document.querySelector("main .archived-rows .call-alert")?.getAttribute("role") ?? null,
      held: document.getElementById("archived-0-restore")?.getAttribute("aria-disabled") ?? null,
      notices: document.querySelectorAll("main .page-notice").length,
    }))).toEqual({ role: "alert", held: null, notices: 0 });
    expect((await archivedRows(page)).map((row) => row.title)).toEqual(["Desk lamp, six seconds"]);
    expect(production("prod_lamp").archivedAt).not.toBeNull();
  }, TIMEOUT_MS);

  test("an archived production's addresses show its owner the archived page, and Restore opens the address that was asked for", async () => {
    const page = session.page;
    production("prod_night").archivedAt = "2026-11-18T09:14:00.000Z";
    await open(page, "/studio/prod_night/invite", "archived-production");
    expect(await page.evaluate(() => ({
      title: document.title,
      crumbs: Array.from(document.querySelectorAll("main .crumbs a"), (link) => [link.textContent, link.getAttribute("href")]),
      heading: document.querySelector("main h1")?.textContent ?? null,
      lead: document.querySelector("main .lead")?.textContent ?? null,
      spend: document.querySelector("main .spend-line")?.textContent ?? null,
      primary: Array.from(document.querySelectorAll("main [data-primary]"), (control) => control.textContent),
      rail: document.querySelectorAll("#rail").length,
      stages: document.querySelectorAll('main a[href^="/studio/prod_night/"]').length,
    }))).toEqual({
      title: "Overnight, Episode 2 · Archived productions · Baklot",
      crumbs: [["Productions", "/studio"], ["Archived productions", "/studio/archived"]],
      heading: "Overnight, Episode 2",
      lead: "Archived by you, 18 November 2026, 09:14 UTC. Its files, versions and spending are kept.",
      spend: NO_LIMIT.line,
      primary: ["Restore"],
      rail: 0,
      stages: 0,
    });
    await page.click('main button[data-action="restore"]');
    await page.waitForSelector('main[data-screen="invite"][data-ready="true"]');
    expect(new URL(page.url()).pathname).toBe("/studio/prod_night/invite");
    expect(state.posts).toEqual([{ path: "/api/studio/productions/prod_night/restore", body: {}, csrf: CSRF }]);

    // Its own address, archived again: once restored it opens on the stage that waits.
    production("prod_night").archivedAt = "2026-11-18T09:14:00.000Z";
    await open(page, "/studio/prod_night", "archived-production");
    await page.click('main button[data-action="restore"]');
    await page.waitForURL(`${origin}/studio/prod_night/brief`);
    await page.waitForSelector('main[data-screen="brief"][data-ready="true"]');

    // A page read beside the frame answers 404 first; the frame's answer is still the one shown.
    production("prod_night").archivedAt = "2026-11-18T09:14:00.000Z";
    state.notesAnswered = Promise.withResolvers<void>();
    await open(page, "/studio/prod_night/notes", "archived-production");
    state.notesAnswered = null;

    // A refused restore is said under the head, and Restore can be pressed again.
    state.refusals = [{ status: 404, body: { error: "not_found" } }];
    await page.click('main button[data-action="restore"]');
    await page.waitForFunction((text) => document.querySelector("main .page-notice")?.textContent === text, NOT_YOURS);
    expect(await page.evaluate(() => ({
      role: document.querySelector("main .page-notice")?.getAttribute("role") ?? null,
      held: document.querySelector('main button[data-action="restore"]')?.getAttribute("aria-disabled") ?? null,
      path: location.pathname,
    }))).toEqual({ role: "alert", held: null, path: "/studio/prod_night/notes" });
  }, TIMEOUT_MS);

  test("an invited member sees no count, no Archive production, no Archived productions page and no archived production", async () => {
    const page = session.page;
    state.standing = "member";
    production("prod_night").archivedAt = "2026-11-18T09:14:00.000Z";
    await open(page, "/studio", "studio");
    expect(await page.evaluate(() => ({
      rows: Array.from(document.querySelectorAll("main .project-row h2"), (title) => title.textContent),
      archive: document.querySelectorAll('main [data-action="archive"]').length,
      count: document.querySelectorAll('main a[href="/studio/archived"]').length,
      money: document.querySelectorAll("main .spend, main .row-limits").length,
      words: (document.querySelector("main")?.textContent ?? "").includes("rchive"),
    }))).toEqual({ rows: ["Harbor at night"], archive: 0, count: 0, money: 0, words: false });

    const reads = state.reads.archived;
    await open(page, "/studio/archived", "not-found");
    expect(state.reads.archived).toBe(reads);
    expect((await page.textContent("main")) ?? "").not.toContain("rchive");

    // The shared production, archived by its owner, is no longer in the member's studio.
    production("prod_harbor").archivedAt = "2026-11-18T09:14:00.000Z";
    await open(page, "/studio/prod_harbor", "message");
    expect(await page.textContent("main")).toBe(NOT_YOURS);
  }, TIMEOUT_MS);

  for (const [address, screen, restore] of [
    ["/studio/archived", "archived", "#archived-0-restore"],
    ["/studio/prod_night", "archived-production", 'main button[data-action="restore"]'],
  ] as const) {
    test(`a tab on revision A recovers the ${screen} lazy import after revision B deploys`, async () => {
      const page = session.page;
      production("prod_night").archivedAt = ARCHIVED_NOW;
      const oldChunk = [...bundleA.files.keys()].find((name) => name.startsWith("archived-"))!;
      const newChunk = [...bundleB.files.keys()].find((name) => name.startsWith("archived-"))!;
      expect(oldChunk).not.toBe(newChunk);
      expect(bundleB.files.has(oldChunk)).toBe(false);
      await open(page, "/studio", "studio");
      revision = "b";
      const missing = page.waitForResponse((response) => response.url() === `${origin}/${oldChunk}`);
      await page.evaluate((url) => {
        history.pushState(null, "", url);
        window.dispatchEvent(new PopStateEvent("popstate"));
      }, address);
      expect((await missing).status()).toBe(404);
      await page.waitForSelector('main[data-screen="message"][data-ready="true"]');
      expect(await page.textContent("main [role=alert]")).toBe(UPDATED);
      expect(new URL(page.url()).pathname).toBe(address);

      const replacement = page.waitForResponse((response) => response.url() === `${origin}/${newChunk}`);
      await page.reload({ waitUntil: "load" });
      expect((await replacement).status()).toBe(200);
      await page.waitForSelector(`main[data-screen="${screen}"][data-ready="true"]`);
      expect(await page.locator(restore).count()).toBe(1);
    }, TIMEOUT_MS);
  }

  test("the boot fallback recovers when app.js belongs to A but its static shared chunk is missing on B", async () => {
    const page = session.page;
    // The chunk app.js imports statically: other "main-" chunks (the one the capabilities, prices and setup screens share) are loaded lazily.
    const staticMain = (bundle: StudioBundle): string => new RegExp(`\\bfrom\\s*["']\\./(main-[0-9a-z]{8}\\.js)["']`).exec(new TextDecoder().decode(bundle.files.get("app.js")!.bytes))![1]!;
    const oldChunk = staticMain(bundleA);
    const newChunk = staticMain(bundleB);
    expect(oldChunk).not.toBe(newChunk);
    expect(bundleB.files.has(oldChunk)).toBe(false);
    const app = new TextDecoder().decode(bundleA.files.get("app.js")!.bytes);
    expect(app).toMatch(new RegExp(`\\bfrom\\s*["']\\./${oldChunk.replace(".", "\\.")}["']`));
    const missing = page.waitForResponse((response) => response.url() === `${origin}/${oldChunk}`);
    switchAfterApp = true;
    await page.goto(`${origin}/studio`, { waitUntil: "load" });
    expect((await missing).status()).toBe(404);
    await page.waitForSelector('main[data-screen="message"][data-ready="true"]');
    expect(await page.textContent("main [role=alert]")).toBe(UPDATED);

    const replacement = page.waitForResponse((response) => response.url() === `${origin}/${newChunk}`);
    await page.reload({ waitUntil: "load" });
    expect((await replacement).status()).toBe(200);
    await page.waitForSelector('main[data-screen="studio"][data-ready="true"]');
    expect(await rowTitles(page)).toEqual(["Overnight, Episode 2", "Desk lamp, six seconds", "Harbor at night"]);
  }, TIMEOUT_MS);

  for (const [address, screen] of [
    ["/studio/archived", "archived list"],
    ["/studio/prod_night", "archived production"],
  ] as const) {
    for (const outcome of ["resolve", "reject"] as const) {
      test(`a late ${outcome} of the ${screen} import cannot overwrite a newer route`, async () => {
        const page = session.page;
        production("prod_night").archivedAt = ARCHIVED_NOW;
        await open(page, "/studio", "studio");
        const gate = Promise.withResolvers<void>();
        const pattern = "**/archived-*.js";
        await page.route(pattern, async (route) => {
          await gate.promise;
          if (outcome === "resolve") await route.continue();
          else await route.fulfill({ status: 404, contentType: "application/json", body: '{"error":"not_found"}' });
        });
        try {
          const pending = page.waitForRequest((request) => /\/archived-[0-9a-z]{8}\.js$/.test(request.url()));
          await page.evaluate((url) => {
            history.pushState(null, "", url);
            window.dispatchEvent(new PopStateEvent("popstate"));
          }, address);
          const request = await pending;
          state.productions.delete("prod_lamp");
          await page.evaluate(() => {
            history.pushState(null, "", "/studio");
            window.dispatchEvent(new PopStateEvent("popstate"));
          });
          await page.waitForFunction(() => {
            const titles = Array.from(document.querySelectorAll("main .project-row h2"), (title) => title.textContent);
            return document.querySelector('main[data-screen="studio"][data-ready="true"]') !== null
              && titles.length === 1 && titles[0] === "Harbor at night";
          });
          const response = page.waitForResponse((candidate) => candidate.url() === request.url());
          gate.resolve();
          expect((await response).status()).toBe(outcome === "resolve" ? 200 : 404);
          await page.evaluate(async (url) => {
            // This is the runtime-selected chunk under test, including the browser's cached rejection.
            await import(url).catch(() => undefined);
            const frame = Promise.withResolvers<void>();
            requestAnimationFrame(() => frame.resolve());
            await frame.promise;
          }, request.url());
          expect(new URL(page.url()).pathname).toBe("/studio");
          expect(await page.getAttribute("main", "data-screen")).toBe("studio");
          expect(await rowTitles(page)).toEqual(["Harbor at night"]);
          expect(await page.getByRole("button", { name: /^Restore/ }).count()).toBe(0);
        } finally {
          gate.resolve();
          await page.unroute(pattern);
        }
      }, TIMEOUT_MS);
    }
  }

  test("at every studio viewport the home, the confirmation, Archived productions and an archived production measure clean, nothing overlapping", async () => {
    const page = session.page;
    state.productions.set("prod_card", { productionId: "prod_card", title: "Battery storage card", formWord: "Episode", scope: "Episode · factual essay", spend: LIMITED, own: true, archivedAt: "2026-11-16T12:00:00.000Z" });
    try {
      for (const viewport of STUDIO_VIEWPORTS) {
        await page.setViewportSize(viewport);
        await open(page, "/studio", "studio");
        expect({ viewport, failures: (await measureStudioPage(page, { primary: true, keyboard: true })).failures, overlaps: await overlaps(page) }).toEqual({ viewport, failures: [], overlaps: [] });
        await page.click("#production-1-archive");
        expect({ viewport, failures: (await measureStudioPage(page)).failures, overlaps: await overlaps(page) }).toEqual({ viewport, failures: [], overlaps: [] });
        await page.click('dialog[open] button[data-action="keep"]');
        await open(page, "/studio/archived", "archived");
        expect({ viewport, failures: (await measureStudioPage(page, { keyboard: true })).failures, overlaps: await overlaps(page) }).toEqual({ viewport, failures: [], overlaps: [] });
        await open(page, "/studio/prod_card", "archived-production");
        expect({ viewport, failures: (await measureStudioPage(page, { primary: true, keyboard: true })).failures, overlaps: await overlaps(page) }).toEqual({ viewport, failures: [], overlaps: [] });
      }
    } finally {
      await page.setViewportSize({ width: 1440, height: 900 });
    }
    expect(state.posts).toEqual([]);
  }, TIMEOUT_MS);
});

/** Where the maker's seal sits once the page is scrolled to its end: in the page's flow, over no words and no control. */
async function sealOver(page: Page): Promise<string[]> {
  // The identity script mounts the seal on an animation frame after the screen sets data-ready.
  await page.waitForSelector(".maker-seal", { state: "attached" });
  // The seal rises clear of a bar along the window's foot when the page's observers report the bar, a frame or two after the
  // page is drawn, so the read waits for the page to settle.
  await settleStudioPage(page);
  return readSealOver(page);
}

/** The same read with no wait: the control that holds the page's observers back reads the page as it stands. */
function readSealOver(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const seal = document.querySelector(".maker-seal");
    if (seal === null) return ["the page has no seal"];
    const found: string[] = [];
    const position = getComputedStyle(seal).position;
    if (position !== "relative") found.push(`the seal is ${position}`);
    scrollTo(0, document.documentElement.scrollHeight);
    const mark = seal.getBoundingClientRect();
    const meets = (box: DOMRect): boolean => box.width > 0 && box.left < mark.right - 0.5 && mark.left < box.right - 0.5 && box.top < mark.bottom - 0.5 && mark.top < box.bottom - 0.5;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const words = (node.textContent ?? "").trim();
      if (words === "" || node.parentElement?.closest(".maker-seal, dialog:not([open]), [hidden]")) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      if (Array.from(range.getClientRects()).some(meets)) found.push(`the seal is over "${words.slice(0, 40)}"`);
    }
    for (const control of Array.from(document.querySelectorAll("a, button, input, select, textarea"))) {
      if (control.closest(".maker-seal") === null && meets(control.getBoundingClientRect())) found.push(`the seal is over ${control.tagName.toLowerCase()} "${(control.textContent ?? "").trim().slice(0, 40)}"`);
    }
    scrollTo(0, 0);
    return found;
  });
}

describe("Pause in the browser", () => {
  test("the seal measurement waits for identity to mount after screen readiness", async () => {
    const page = await session.context.newPage();
    try {
      await page.setViewportSize({ width: 360, height: 844 });
      await page.addInitScript(() => {
        const request = window.requestAnimationFrame.bind(window);
        const pending: FrameRequestCallback[] = [];
        window.requestAnimationFrame = (callback) => { pending.push(callback); return pending.length; };
        Reflect.set(window, "__releaseStudioFrames", () => {
          window.requestAnimationFrame = request;
          for (const callback of pending) request(callback);
        });
      });
      await open(page, "/studio", "studio");
      expect(await page.locator(".maker-seal").count()).toBe(0);
      const measured = sealOver(page);
      await page.evaluate(() => {
        const release = Reflect.get(window, "__releaseStudioFrames");
        if (typeof release !== "function") throw new Error("frame release missing");
        release();
      });
      expect(await measured).toEqual([]);
    } finally {
      await page.close();
    }
  }, TIMEOUT_MS);

  test("the seal measurement waits for the page's observers to lift the seal clear of the stage tabs", async () => {
    const page = await session.context.newPage();
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      // identity.js lifts the seal clear of a bar along the window's foot when an intersection observer reports the bar.
      // Here the observers hear back late: every answer is held until the test releases it.
      await holdObservers(page);
      await open(page, "/studio/prod_night/brief", "brief");
      await page.waitForSelector(".maker-seal", { state: "attached" });
      await drawFrames(page, HELD_FRAMES);
      // The control: with the answer held the seal still sits over the stage tabs' Details button, as in the runs that failed.
      expect(await readSealOver(page)).toContain('the seal is over button "Details"');
      const measured = sealOver(page);
      await drawFrames(page, HELD_FRAMES);
      await releaseObservers(page);
      expect(await measured).toEqual([]);
    } finally {
      await page.close();
    }
  }, TIMEOUT_MS);

  test("follow-on from approved work: the owner's line over the production's page with Pause and review, the count on the owner's own rows, one step said as one", async () => {
    const page = session.page;
    production("prod_night").followOn = 2;
    production("prod_lamp").followOn = 1;
    production("prod_harbor").followOn = 4;
    await open(page, "/studio", "studio");
    expect(await page.$$eval("main .project-row", (rows) => rows.map((row) => [
      row.querySelector("h2")?.textContent ?? null,
      row.querySelector(".row-follow-on")?.textContent ?? null,
      row.querySelector(".row-follow-on .stamp")?.getAttribute("data-status") ?? null,
    ]))).toEqual([
      ["Overnight, Episode 2", "Needs approval2 follow-on steps", "waiting_human"],
      ["Desk lamp, six seconds", "Needs approval1 follow-on step", "waiting_human"],
      ["Harbor at night", null, null],
    ]);
    await open(page, "/studio/prod_night/brief", "brief");
    expect(await page.evaluate(() => {
      const line = document.querySelector("main .follow-on-line");
      return {
        line: line?.textContent ?? null,
        stamp: line?.querySelector(".stamp")?.getAttribute("data-status") ?? null,
        role: line?.getAttribute("role") ?? null,
        first: document.querySelector("main #work")?.firstElementChild === line,
        paused: document.querySelectorAll("main .paused-line[data-paused]").length,
      };
    })).toEqual({
      line: "Needs your approval2 follow-on steps from approved work are waiting. Pausing stops new work here until you review it and resume.Pause and review",
      stamp: "waiting_human",
      role: "status",
      first: true,
      paused: 0,
    });
    expect(await page.getByRole("button", { name: "Pause and review", exact: true }).count()).toBe(1);
    await open(page, "/studio/prod_lamp/brief", "brief");
    expect(await page.textContent("main .follow-on-line")).toBe("Needs your approval1 follow-on step from approved work is waiting. Pausing stops new work here until you review it and resume.Pause and review");
    // Nothing waiting: no line.
    production("prod_night").followOn = 0;
    await open(page, "/studio/prod_night/brief", "brief");
    expect(await page.locator("main .follow-on-line").count()).toBe(0);
    expect(state.posts).toEqual([]);
  }, TIMEOUT_MS);

  test("an invited member reads how many follow-on steps wait for the owner, with no Pause and no mark on the row", async () => {
    const page = session.page;
    state.standing = "member";
    production("prod_harbor").followOn = 3;
    await open(page, "/studio", "studio");
    expect(await page.locator("main .row-follow-on").count()).toBe(0);
    await open(page, "/studio/prod_harbor/brief", "brief");
    expect(await page.evaluate(() => ({
      line: document.querySelector("main .follow-on-line")?.textContent ?? null,
      controls: document.querySelectorAll("main .follow-on-line button, main .follow-on-line a, main [data-action='pause']").length,
    }))).toEqual({ line: "Needs approval3 follow-on steps are waiting for the owner's approval.", controls: 0 });
    expect(state.posts).toEqual([]);
  }, TIMEOUT_MS);

  test("Not now, Close and Escape pause nothing and give the keyboard back to Pause and review", async () => {
    const page = session.page;
    production("prod_night").followOn = 2;
    await open(page, "/studio/prod_night/brief", "brief");
    await page.click('main [data-action="pause"]');
    expect(await page.evaluate(() => {
      const dialog = document.querySelector("dialog");
      if (dialog === null) throw new Error("the page has no dialog");
      return {
        open: dialog.open,
        title: dialog.querySelector(".dialog-head h2")?.textContent ?? null,
        body: dialog.querySelector(".dialog-body > p")?.textContent ?? null,
        buttons: Array.from(dialog.querySelectorAll("button"), (button) => button.textContent ?? ""),
        lit: Array.from(dialog.querySelectorAll("button.lit"), (button) => button.textContent ?? ""),
      };
    })).toEqual({
      open: true,
      title: "Pause this production?",
      body: "Overnight, Episode 2 stays in your productions, and nothing new starts on it until you resume it. Next you review its waiting work and what it may spend.",
      buttons: ["Close", "Pause production", "Not now"],
      lit: ["Pause production"],
    });
    const closedOnPause = () => page.waitForFunction(() => document.querySelector("dialog")?.open === false && document.activeElement?.getAttribute("data-action") === "pause");
    await page.click('dialog[open] button[data-action="keep"]');
    await closedOnPause();
    await page.keyboard.press("Enter");
    await page.waitForSelector("dialog[open]");
    await page.keyboard.press("Escape");
    await closedOnPause();
    await page.keyboard.press("Enter");
    await page.waitForSelector("dialog[open]");
    await page.click("dialog[open] .dialog-head button");
    await closedOnPause();
    expect([state.posts, new URL(page.url()).pathname]).toEqual([[], "/studio/prod_night/brief"]);
  }, TIMEOUT_MS);

  test("Pause production is sent once and holds the dialog; Review waiting work then opens with the follow-on count over its list, and nothing is resumed", async () => {
    const page = session.page;
    production("prod_night").followOn = 2;
    Object.assign(resumeStub, { reads: 0, posts: [], refusals: [], changed: false });
    await open(page, "/studio/prod_night/brief", "brief");
    await page.click('main [data-action="pause"]');
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    state.gate = held;
    const sent = page.waitForRequest((request) => request.method() === "POST" && request.url().endsWith("/api/studio/productions/prod_night/pause"));
    await page.dblclick('dialog[open] button[data-action="pause-confirm"]');
    await sent;
    expect(await page.evaluate(() => ({
      confirm: document.querySelector('dialog button[data-action="pause-confirm"]')?.getAttribute("aria-disabled") ?? null,
      keep: document.querySelector<HTMLButtonElement>('dialog button[data-action="keep"]')?.disabled ?? null,
      close: document.querySelector<HTMLButtonElement>("dialog .dialog-head button")?.disabled ?? null,
      focus: document.activeElement?.getAttribute("data-action") ?? null,
    }))).toEqual({ confirm: "true", keep: true, close: true, focus: "pause-confirm" });
    // While it is sent, Escape does not take the dialog away.
    await page.keyboard.press("Escape");
    expect(await dialogOpen(page)).toBe(true);
    release();
    await page.waitForURL(`${origin}/studio/prod_night/resume`);
    await page.waitForSelector('main[data-screen="resume"][data-ready="true"]');
    expect(await dialogOpen(page)).toBe(false);
    expect(state.posts).toEqual([{ path: "/api/studio/productions/prod_night/pause", body: {}, csrf: CSRF }]);
    expect(await page.evaluate(() => {
      const list = document.querySelector('main section[aria-labelledby="resume-work-title"]');
      return {
        order: Array.from(list?.children ?? [], (child) => child.tagName === "H2" ? "heading" : child.classList.contains("held-count") ? "count" : child.classList.contains("scrolltable") ? "work" : child.tagName),
        count: list?.querySelector(".held-count")?.textContent ?? null,
        stamp: list?.querySelector(".held-count .stamp")?.getAttribute("data-status") ?? null,
        rows: list?.querySelectorAll(".held-table tbody tr").length ?? 0,
        notice: document.querySelectorAll("main [data-already-paused]").length,
        act: Array.from(document.querySelectorAll("main .resume-act .on-resume .rule"), (row) => row.textContent ?? ""),
      };
    })).toEqual({
      order: ["heading", "count", "work"],
      count: "Needs your approval2 follow-on steps from approved work are waiting.",
      stamp: "waiting_human",
      rows: 4,
      notice: 0,
      act: [
        "ContinuesThe waiting work above, except what is blocked. Work your own call creates can start.",
        "Waits for your next ResumeNew reviews, revisions and checks a next step creates, including after a send-back or reject. Free checks too.",
        "Does not waitGeneration, locks and replans you approved. A waiting check has not started and costs nothing.",
        "Approved stepsA step waiting on work you authorized continues once that work finishes.",
      ],
    });
    expect([resumeStub.reads, resumeStub.posts]).toEqual([1, []]);
    // Paused, every page of the production says so; the hold keeps the follow-on, so no line and no row mark count it.
    await open(page, "/studio/prod_night/brief", "brief");
    expect([await page.locator("main .paused-line[data-paused]").count(), await page.locator("main .follow-on-line").count()]).toEqual([1, 0]);
    await open(page, "/studio", "studio");
    expect(await page.locator("main .row-follow-on").count()).toBe(0);
  }, TIMEOUT_MS);

  test("a refused Pause is said under its buttons; the dialog stays and the production is not paused", async () => {
    const page = session.page;
    production("prod_night").followOn = 2;
    Object.assign(resumeStub, { reads: 0, posts: [], refusals: [], changed: false });
    await open(page, "/studio/prod_night/brief", "brief");
    await page.click('main [data-action="pause"]');
    state.refusals = [
      { status: 409, body: { error: "busy", message: "The production isn't ready to pause." } },
      { status: 409, body: { error: "busy", message: MISSING_ANSWER, links: [{ text: "Open the request", path: LOST_REQUEST }] } },
      { status: 409, body: { error: "not_ready", message: "Pause is unavailable right now." } },
      { status: 404, body: { error: "not_found" } },
    ];
    const said: (string | null)[][] = [];
    for (let answer = 0; answer < 4; answer += 1) {
      await page.click('dialog[open] button[data-action="pause-confirm"]');
      await page.waitForFunction(() => document.querySelector("dialog[open] .call-alert") !== null && !document.querySelector('dialog[open] button[data-action="pause-confirm"]')?.hasAttribute("aria-disabled"));
      said.push(await page.evaluate(() => [
        document.querySelector("dialog[open] .call-alert")?.textContent ?? null,
        document.querySelector("dialog[open] .call-alert a")?.getAttribute("href") ?? null,
      ]));
    }
    expect(said).toEqual([
      ["Work is running on this production. Pause it once that work has finished.", null],
      [MISSING_ANSWER, LOST_REQUEST],
      ["Pause is unavailable right now.", null],
      ["This production is not in your studio.", null],
    ]);
    expect([await dialogOpen(page), await page.locator("dialog[open] .call-alert").count(), new URL(page.url()).pathname, production("prod_night").paused === true]).toEqual([true, 1, "/studio/prod_night/brief", false]);
    expect(state.posts).toEqual(Array.from({ length: 4 }, () => ({ path: "/api/studio/productions/prod_night/pause", body: {}, csrf: CSRF })));
    expect([resumeStub.reads, resumeStub.posts]).toEqual([0, []]);
  }, TIMEOUT_MS);

  test("a Pause that changed nothing says so once on Review waiting work; archived meanwhile, the archived page answers and nothing claims a pause", async () => {
    const page = session.page;
    Object.assign(resumeStub, { reads: 0, posts: [], refusals: [], changed: false });
    production("prod_night").followOn = 2;
    await open(page, "/studio/prod_night/brief", "brief");
    // Another tab paused it after this page was read.
    Object.assign(production("prod_night"), { paused: true, heldFollowOn: 2, followOn: 0 });
    await page.click('main [data-action="pause"]');
    await page.click('dialog[open] button[data-action="pause-confirm"]');
    await page.waitForURL(`${origin}/studio/prod_night/resume`);
    await page.waitForSelector('main[data-screen="resume"][data-ready="true"]');
    expect(await page.evaluate(() => ({
      notice: document.querySelector("main [data-already-paused]")?.textContent ?? null,
      role: document.querySelector("main [data-already-paused]")?.getAttribute("role") ?? null,
      count: document.querySelector("main .held-count")?.textContent ?? null,
    }))).toEqual({ notice: "Overnight, Episode 2 was already paused, so nothing changed.", role: "status", count: "Needs your approval2 follow-on steps from approved work are waiting." });
    // Said once: read again, the page does not repeat it.
    await page.reload({ waitUntil: "load" });
    await page.waitForSelector('main[data-screen="resume"][data-ready="true"]');
    expect(await page.locator("main [data-already-paused]").count()).toBe(0);

    // Archived after the page was read: the production's archived page answers, and nothing says it was paused.
    production("prod_lamp").followOn = 1;
    await open(page, "/studio/prod_lamp/brief", "brief");
    production("prod_lamp").archivedAt = ARCHIVED_NOW;
    await page.click('main [data-action="pause"]');
    await page.click('dialog[open] button[data-action="pause-confirm"]');
    await page.waitForSelector('main[data-screen="archived-production"][data-ready="true"]');
    expect(await page.evaluate(() => ({
      notices: document.querySelectorAll("main [data-already-paused]").length,
      claim: /already paused/.test(document.querySelector("main")?.textContent ?? ""),
    }))).toEqual({ notices: 0, claim: false });
    expect(state.posts.map((post) => post.path)).toEqual(["/api/studio/productions/prod_night/pause", "/api/studio/productions/prod_lamp/pause"]);
    expect(resumeStub.posts).toEqual([]);
  }, TIMEOUT_MS);

  test("at every studio viewport the rows, the follow-on line, its confirmation and refusal, and Review waiting work measure clean, with the seal after the content over nothing", async () => {
    const page = session.page;
    try {
      for (const viewport of STUDIO_VIEWPORTS) {
        await page.setViewportSize(viewport);
        state.productions = freshProductions();
        production("prod_night").followOn = 2;
        production("prod_lamp").followOn = 1;
        await open(page, "/studio", "studio");
        expect({ viewport, failures: (await measureStudioPage(page, { primary: true, keyboard: true })).failures, seal: await sealOver(page) }).toEqual({ viewport, failures: [], seal: [] });
        await open(page, "/studio/prod_night/brief", "brief");
        expect({ viewport, failures: (await measureStudioPage(page, { keyboard: true })).failures, seal: await sealOver(page) }).toEqual({ viewport, failures: [], seal: [] });
        await page.click('main [data-action="pause"]');
        expect({ viewport, failures: (await measureStudioPage(page)).failures, overlaps: await overlaps(page) }).toEqual({ viewport, failures: [], overlaps: [] });
        state.refusals = [{ status: 409, body: { error: "busy", message: "The production isn't ready to pause." } }];
        await page.click('dialog[open] button[data-action="pause-confirm"]');
        await page.waitForSelector("dialog[open] .call-alert");
        expect({ viewport, failures: (await measureStudioPage(page)).failures, overlaps: await overlaps(page) }).toEqual({ viewport, failures: [], overlaps: [] });
        await page.click('dialog[open] button[data-action="pause-confirm"]');
        await page.waitForSelector('main[data-screen="resume"][data-ready="true"]');
        expect({ viewport, failures: (await measureStudioPage(page, { keyboard: true })).failures, seal: await sealOver(page) }).toEqual({ viewport, failures: [], seal: [] });
      }
    } finally {
      await page.setViewportSize({ width: 1440, height: 900 });
    }
  }, TIMEOUT_MS);
});
