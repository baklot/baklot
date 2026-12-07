import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createConnection } from "node:net";
import type { StageNote } from "../../../packages/core/src/studio/stage-note.ts";
import { productionBudgetPath } from "../../../packages/pipeline/src/hosted/budget-state.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import type { Json } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { STUDIO_CHANGE_SEND_READINESS_FORMAT, studioChangeSendReadinessPath } from "../../../packages/pipeline/src/hosted/studio/change-send-index.ts";
import { STUDIO_ARCHIVE_BUSY, STUDIO_ARCHIVE_NOT_READY, STUDIO_RESTORE_NOT_READY } from "../../../packages/pipeline/src/hosted/studio/production-archive.ts";
import { studioPolicyPath, studioReviewChallengePath, studioReviewDecisionPath } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { openStudioIntentReview } from "../../../packages/pipeline/src/hosted/studio/controller.ts";
import { readStudioPolicy } from "../../../packages/pipeline/src/hosted/studio/production.ts";
import { STUDIO_GATE_RELEASE } from "../../../packages/pipeline/src/hosted/studio/release-data.ts";
import { STUDIO_STAGE_NOTE_HEAD_FORMAT } from "../../../packages/pipeline/src/hosted/studio/kind.ts";
import { readStudioReviewChallenge, type StudioReviewChallengeRecord } from "../../../packages/pipeline/src/hosted/studio/review.ts";
import { readStudioReviewVersion } from "../../../packages/pipeline/src/hosted/studio/review-records.ts";
import { readStageNotesHead, studioStageNotePath, studioStageNotesHeadPath, StudioStageCallRefused } from "../../../packages/pipeline/src/hosted/studio/stage-calls.ts";
import type { StudioHomeView, StudioProductionFrameView, StudioStageView } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { STUDIO_STAGE_MODULES } from "../../../packages/pipeline/src/hosted/studio/stages/index.ts";
import type { StudioLocalStack } from "../server/local-stack.ts";
import { JSON_BODY_LIMIT } from "../server/http.ts";
import { passkeySummaryPath } from "../server/passkeys.ts";
import { storedText } from "./browser-acts.ts";
import { acceptedProduction, assertionFor, greenlightOf, prepareWith, preparedOf, recordWith, STALE_VIEW_DIGEST } from "./greenlight-support.ts";
import { createProduction, enrollPasskey, jsonOf, LISTED, OTHER_LISTED, send, signIn, startChangeStack, textOf, type Session } from "./integration-change-support.ts";
import { commissionBody, type LoopbackResponse } from "./support.ts";

const started: StudioLocalStack[] = [];
afterEach(async () => {
  for (const stack of started.splice(0)) await stack.close();
});

async function world(token: string, options: { readonly testOnlySimulatedHoldWriterCutover?: boolean } = {}) {
  const db = new MemoryStateDatabase();
  const stack = await startChangeStack({
    db, accounts: [LISTED, OTHER_LISTED],
    ...(options.testOnlySimulatedHoldWriterCutover === true ? { testOnlySimulatedHoldWriterCutover: async () => true } : {}),
  });
  started.push(stack);
  const session = await signIn(stack, LISTED);
  const productionId = await createProduction(stack, session, token);
  return { db, stack, session, productionId };
}

/** The starter with an accepted change whose plan the proof agent has assessed. The owner's passkey comes first: saving keys and limits is a passkey act. */
async function acceptedWorld(token: string) {
  const db = new MemoryStateDatabase();
  const stack = await startChangeStack({ db, accounts: [LISTED, OTHER_LISTED] });
  started.push(stack);
  const session = await signIn(stack, LISTED);
  const auth = await enrollPasskey(stack, session);
  const productionId = await acceptedProduction(stack, session, auth, token);
  return { db, stack, session, productionId, auth };
}

/** What a stage reads once its revision is queued for the producer agent with no executor connected. The lanes proof asserts the same line. */
const PRODUCER_HELD = "This stage is made by the producer agent. Connect an assistant, or choose the studio, to have it made.";

function rawMalformedRequest(port: number, accept: string): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const socket = createConnection({ host: "127.0.0.1", port });
  let response = "";
  let ended = false;
  socket.setEncoding("utf8");
  socket.setTimeout(5_000, () => socket.destroy(new Error("raw HTTP request timed out")));
  socket.once("connect", () => socket.write(`GET // HTTP/1.1\r\nHost: localhost\r\nAccept: ${accept}\r\nConnection: close\r\n\r\n`));
  socket.on("data", (chunk: string) => { response += chunk; });
  socket.once("end", () => { ended = true; resolve(response); });
  socket.once("error", reject);
  socket.once("close", (hadError) => {
    if (!ended && !hadError) reject(new Error("socket closed before a complete response"));
  });
  return promise;
}

function stagePath(productionId: string, stage: string): string {
  return `/api/studio/productions/${productionId}/stages/${stage}`;
}

async function stageOf(stack: StudioLocalStack, session: Session, productionId: string, stage: string, tz = "UTC"): Promise<StudioStageView> {
  const reply = await send(stack, "GET", `${stagePath(productionId, stage)}?tz=${encodeURIComponent(tz)}`, { cookie: session.cookie });
  expect(reply.status).toBe(200);
  return JSON.parse(reply.body) as StudioStageView;
}

function refused(reply: LoopbackResponse, status: number, code: string): void {
  expect(reply.status).toBe(status);
  expect(jsonOf(reply)).toEqual({ error: code });
}

describe("studio stage routes", () => {
  test("archive routes fence browser authority, hide members, preserve spend and restore the production", async () => {
    const { db, stack, session, productionId } = await world("stage-routes-archive", { testOnlySimulatedHoldWriterCutover: true });
    const root = `/api/studio/productions/${productionId}`;
    const memberEmail = "archive-member@example.test";
    expect((await send(stack, "POST", `${root}/invitations`, { ...session, json: { email: memberEmail, role: "approver" } })).status).toBe(200);
    const member = await signIn(stack, memberEmail);
    const stranger = await signIn(stack, OTHER_LISTED);
    const oldFrame = await send(stack, "GET", root, { cookie: session.cookie });
    expect(oldFrame.status).toBe(200);
    const before = storedText(db);
    for (const act of ["archive", "restore", "pause"]) {
      refused(await send(stack, "POST", `${root}/${act}`, { ...session, origin: "https://elsewhere.example", json: {} }), 403, "origin_refused");
      refused(await send(stack, "POST", `${root}/${act}`, { ...session, csrf: "wrong", json: {} }), 403, "csrf_refused");
      refused(await send(stack, "POST", `${root}/${act}`, { ...member, json: {} }), 404, "not_found");
      refused(await send(stack, "POST", `${root}/${act}`, { ...stranger, json: {} }), 404, "not_found");
    }
    expect(storedText(db)).toBe(before);
    refused(await send(stack, "GET", "/api/studio/archived", { cookie: member.cookie }), 404, "not_found");
    const notReady = await send(stack, "POST", `${root}/archive`, { ...session, json: {} });
    expect(notReady.status).toBe(409);
    expect(jsonOf(notReady)).toEqual({ error: "not_ready", message: STUDIO_ARCHIVE_NOT_READY });
    expect(storedText(db)).toBe(before);
    await db.transaction(async (tx) => {
      tx.set(studioChangeSendReadinessPath({ accountId: session.accountId, productionId }), {
        format: STUDIO_CHANGE_SEND_READINESS_FORMAT, sourceRevision: "a".repeat(40), verifiedAt: "2026-11-18T00:00:00.000Z",
        coverage: { changeSends: true, reviewMedia: true },
        evidence: { kind: "legacy_inventory", writerDrain: "test-only-drain", inventory: "test-only-inventory" },
      });
    });

    // The same v2 coverage does not authorize a stack without the explicit local cutover simulation.
    const withoutCutover = await startChangeStack({ db, accounts: [LISTED, OTHER_LISTED], vaultMaster: stack.deps.vaultMaster });
    started.push(withoutCutover);
    const withoutCutoverSession = await signIn(withoutCutover, LISTED);
    const beforeCutoverRefusal = storedText(db);
    const cutoverRefusal = await send(withoutCutover, "POST", `${root}/archive`, { ...withoutCutoverSession, json: {} });
    expect(cutoverRefusal.status).toBe(409);
    expect(jsonOf(cutoverRefusal)).toEqual({ error: "not_ready", message: STUDIO_ARCHIVE_NOT_READY });
    expect(storedText(db)).toBe(beforeCutoverRefusal);
    const pauseWithoutCutover = await send(withoutCutover, "POST", `${root}/pause`, { ...withoutCutoverSession, json: {} });
    expect(pauseWithoutCutover.status).toBe(409);
    expect(jsonOf(pauseWithoutCutover)).toEqual({ error: "not_ready", message: "Pause is unavailable right now." });
    expect(storedText(db)).toBe(beforeCutoverRefusal);
    for (const json of [[], { unexpected: true }, "pause"]) {
      refused(await send(stack, "POST", `${root}/pause`, { ...session, json }), 400, "invalid_body");
      expect(storedText(db)).toBe(beforeCutoverRefusal);
    }

    const budgetPath = productionBudgetPath(session.accountId, productionId);
    const original = await db.get<Record<string, unknown>>(budgetPath);
    if (original === null) throw new Error("production budget missing");
    await db.transaction(async (tx) => { tx.set(budgetPath, { ...original, reservedMicros: 1 }); });
    const beforeBusyPause = storedText(db);
    const busyPause = await send(stack, "POST", `${root}/pause`, { ...session, json: {} });
    expect(busyPause.status).toBe(409);
    expect(jsonOf(busyPause)).toEqual({ error: "busy", message: "The production isn't ready to pause." });
    expect(storedText(db)).toBe(beforeBusyPause);
    const busy = await send(stack, "POST", `${root}/archive`, { ...session, json: {} });
    expect(busy.status).toBe(409);
    expect(jsonOf(busy)).toEqual({ error: "busy", message: STUDIO_ARCHIVE_BUSY });
    await db.transaction(async (tx) => { tx.set(budgetPath, original); });
    const pause = await send(stack, "POST", `${root}/pause`, { ...session, json: {} });
    expect(pause.status).toBe(200);
    expect(jsonOf(pause)).toEqual({ productionId, paused: true, changed: true });
    const afterPause = storedText(db);
    const repeatedPause = await send(stack, "POST", `${root}/pause`, { ...session, json: {} });
    expect(repeatedPause.status).toBe(200);
    expect(jsonOf(repeatedPause)).toEqual({ productionId, paused: true, changed: false });
    expect(storedText(db)).toBe(afterPause);
    expect((await send(stack, "GET", root, { cookie: session.cookie })).status).toBe(200);
    expect((await send(stack, "GET", `${root}/resume`, { cookie: session.cookie })).status).toBe(200);
    const archived = await send(stack, "POST", `${root}/archive`, { ...session, json: {} });
    expect(archived.status).toBe(200);
    expect(jsonOf(archived)).toEqual({ productionId, archived: true });
    const beforeRestoreRefusal = storedText(db);
    const archivedPause = await send(withoutCutover, "POST", `${root}/pause`, { ...withoutCutoverSession, json: {} });
    expect(archivedPause.status).toBe(200);
    expect(jsonOf(archivedPause)).toEqual({ productionId, paused: true, changed: false });
    expect(storedText(db)).toBe(beforeRestoreRefusal);
    const restoreRefusal = await send(withoutCutover, "POST", `${root}/restore`, { ...withoutCutoverSession, json: {} });
    expect(restoreRefusal.status).toBe(409);
    expect(jsonOf(restoreRefusal)).toEqual({ error: "not_ready", message: STUDIO_RESTORE_NOT_READY });
    expect(STUDIO_RESTORE_NOT_READY).not.toBe(STUDIO_ARCHIVE_NOT_READY);
    expect(storedText(db)).toBe(beforeRestoreRefusal);
    const home = jsonOf(await send(stack, "GET", "/api/studio/home", { cookie: session.cookie })) as StudioHomeView;
    expect(home.archived).toBe(1);
    expect(home.items.some((item) => item.productionId === productionId)).toBe(false);
    const memberHome = jsonOf(await send(stack, "GET", "/api/studio/home", { cookie: member.cookie })) as Record<string, unknown>;
    expect(Object.hasOwn(memberHome, "archived")).toBe(false);
    const archivedView = await send(stack, "GET", "/api/studio/archived", { cookie: session.cookie });
    expect(archivedView.status).toBe(200);
    expect(jsonOf(archivedView)).toMatchObject({ items: [{ productionId, title: "Summer card", spend: JSON.parse(oldFrame.body).spend }] });
    const frame = await send(stack, "GET", root, { cookie: session.cookie });
    expect(frame.status).toBe(409);
    expect(jsonOf(frame)).toMatchObject({ error: "archived", productionId, title: "Summer card", spend: JSON.parse(oldFrame.body).spend });
    // Archiving ends the member's invitation, so their session is no longer admitted: it is signed out, not shown a hidden page.
    refused(await send(stack, "GET", root, { cookie: member.cookie }), 401, "unauthenticated");
    refused(await send(stack, "GET", root, { cookie: stranger.cookie }), 404, "not_found");
    refused(await send(stack, "POST", `${root}/stages/brief/calls`, { ...session, json: { viewDigest: "old", call: "accept" } }), 404, "not_found");
    refused(await send(stack, "POST", `${root}/changes`, { ...session, json: { stageId: "pages", artifactId: "script", baseRevision: 1, text: "Change" } }), 404, "not_found");
    expect((await db.get<Record<string, unknown>>(budgetPath))).toEqual(original);
    const restored = await send(stack, "POST", `${root}/restore`, { ...session, json: {} });
    expect(restored.status).toBe(200);
    expect(jsonOf(restored)).toEqual({ productionId, archived: false });
    expect((await send(stack, "GET", root, { cookie: session.cookie })).status).toBe(200);
  });

  test("an unparseable raw request target gets a controlled response and leaves the server running", async () => {
    const stack = await startChangeStack({ accounts: [LISTED] });
    started.push(stack);
    const log = spyOn(console, "log").mockImplementation(() => { });
    try {
      for (const accept of ["application/json", "text/html"]) {
        const raw = await rawMalformedRequest(stack.port, accept);
        const separator = raw.indexOf("\r\n\r\n");
        expect(separator).toBeGreaterThanOrEqual(0);
        if (separator < 0) throw new Error("the response has no header terminator");
        const headers = raw.slice(0, separator);
        const body = raw.slice(separator + 4);
        const expected = JSON.stringify({ error: "internal_error" });
        expect(headers).toMatch(/^HTTP\/1\.1 500 /);
        expect(headers.toLowerCase()).toContain("content-type: application/json; charset=utf-8");
        expect(headers.toLowerCase()).toContain("content-security-policy: default-src 'self'; frame-ancestors 'none'; base-uri 'none'");
        expect(headers.toLowerCase()).toContain("x-content-type-options: nosniff");
        expect(headers.toLowerCase()).toContain("referrer-policy: no-referrer");
        if (/^transfer-encoding:\s*chunked\s*$/im.test(headers)) {
          expect(body).toBe(`${Buffer.byteLength(expected).toString(16)}\r\n${expected}\r\n0\r\n\r\n`);
        } else {
          expect(body).toBe(expected);
          const length = /^content-length:\s*(\d+)\s*$/im.exec(headers);
          if (length !== null) expect(Number(length[1])).toBe(Buffer.byteLength(expected));
        }
        const health = await send(stack, "GET", "/health");
        expect(health.status).toBe(200);
        expect(jsonOf(health)).toEqual({ status: "ok" });
      }
      expect(log).toHaveBeenCalledTimes(2);
      for (const [line] of log.mock.calls) {
        expect(JSON.parse(String(line))).toMatchObject({ severity: "ERROR", event: "request_failed", method: "GET", route: "(outside a route)" });
      }
    } finally {
      log.mockRestore();
    }
  });

  test("home, frame and stages read real records with the same budget lines", async () => {
    const { db, stack, session, productionId } = await world("stage-routes-home");
    // A second production in the account is a real commission: an account holds one starter.
    const noLimit = await send(stack, "POST", "/api/studio/productions", { ...session, json: commissionBody("No limit card", "stage-routes-no-limit") });
    expect(noLimit.status).toBe(200);
    const noLimitId = textOf(noLimit, "productionId");
    await db.transaction(async (tx) => {
      tx.set(productionBudgetPath(session.accountId, productionId), { limitMicros: 50_000_000, spentMicros: 12_400_000, reservedMicros: 1_200_000, breached: false });
    });
    const homeReply = await send(stack, "GET", "/api/studio/home?tz=UTC", { cookie: session.cookie });
    expect(homeReply.status).toBe(200);
    const home = JSON.parse(homeReply.body) as StudioHomeView;
    expect(home.items.find((item) => item.productionId === productionId)).toMatchObject({
      title: "Summer card", waiting: { id: "brief" },
      spend: { line: "$12.40 spent of $50.00 · $1.20 reserved for work in progress" },
    });
    expect(home.items.find((item) => item.productionId === noLimitId)?.spend.line)
      .toBe("No spending limit set. Nothing can be spent until you set one.");
    const frameReply = await send(stack, "GET", `/api/studio/productions/${productionId}?tz=UTC`, { cookie: session.cookie });
    expect(frameReply.status).toBe(200);
    const frame = JSON.parse(frameReply.body) as StudioProductionFrameView;
    expect(frame).toMatchObject({ productionId, title: "Summer card", waiting: "brief", spend: { line: "$12.40 spent of $50.00 · $1.20 reserved for work in progress" } });
    const emptyFrame = await send(stack, "GET", `/api/studio/productions/${noLimitId}`, { cookie: session.cookie });
    expect((JSON.parse(emptyFrame.body) as StudioProductionFrameView).spend.line)
      .toBe("No spending limit set. Nothing can be spent until you set one.");
    const brief = await stageOf(stack, session, productionId, "brief");
    expect(brief).toMatchObject({ productionId, stage: { id: "brief" }, version: 1, status: { stamp: "waiting_human" }, call: { kind: "decide" } });
    expect((await stageOf(stack, session, productionId, "audience")).status).toMatchObject({ stamp: "pending", word: "Not started" });
    expect((await stageOf(stack, session, productionId, "brief", "bad zone")).viewDigest).toBe(brief.viewDigest);
  });

  test("every route needs a browser session; every write rejects a bearer, foreign origin and wrong CSRF before writing", async () => {
    const { db, stack, session, productionId } = await world("stage-routes-auth");
    const stage = stagePath(productionId, "brief");
    const writes = [
      { path: `${stage}/notes`, json: { viewDigest: STALE_VIEW_DIGEST, body: "Change this." } },
      { path: `${stage}/notes/note_missing/withdraw`, json: {} },
      { path: `${stage}/calls`, json: { viewDigest: STALE_VIEW_DIGEST, call: "accept" } },
      { path: `${stage}/calls/prepare`, json: { viewDigest: STALE_VIEW_DIGEST, call: "accept" } },
      { path: `${stage}/calls/record`, json: { challengeId: "challenge-missing", response: {} } },
    ];
    for (const path of ["/api/studio/home", `/api/studio/productions/${productionId}`, stage]) {
      refused(await send(stack, "GET", path), 401, "unauthenticated");
      refused(await send(stack, "GET", path, { cookie: session.cookie, authorization: "Bearer fake" }), 401, "bearer_refused");
    }
    const before = storedText(db);
    for (const input of writes) {
      refused(await send(stack, "POST", input.path, { json: input.json }), 401, "unauthenticated");
      refused(await send(stack, "POST", input.path, { ...session, authorization: "Bearer fake", json: input.json }), 401, "bearer_refused");
      refused(await send(stack, "POST", input.path, { ...session, origin: "https://elsewhere.example", json: input.json }), 403, "origin_refused");
      refused(await send(stack, "POST", input.path, { ...session, csrf: "wrong", json: input.json }), 403, "csrf_refused");
    }
    expect(storedText(db)).toBe(before);
    expect((await stageOf(stack, session, productionId, "brief")).notes).toEqual([]);
  });

  test("another account gets not_found on the frame and every stage route, and an unknown stage is refused before any store read", async () => {
    const { db, stack, session, productionId } = await world("stage-routes-isolation");
    const other = await signIn(stack, OTHER_LISTED);
    const stage = stagePath(productionId, "brief");
    for (const path of [`/api/studio/productions/${productionId}`, stage]) refused(await send(stack, "GET", path, { cookie: other.cookie }), 404, "not_found");
    for (const input of [
      { path: `${stage}/notes`, json: { viewDigest: STALE_VIEW_DIGEST, body: "Change this." } },
      { path: `${stage}/notes/note_missing/withdraw`, json: {} },
      { path: `${stage}/calls`, json: { viewDigest: STALE_VIEW_DIGEST, call: "accept" } },
      { path: `${stage}/calls/prepare`, json: { viewDigest: STALE_VIEW_DIGEST, call: "accept" } },
      { path: `${stage}/calls/record`, json: { challengeId: "challenge-missing", response: {} } },
    ]) refused(await send(stack, "POST", input.path, { ...other, json: input.json }), 404, "not_found");
    const spy = spyOn(db, "get");
    try {
      refused(await send(stack, "GET", stagePath(productionId, "not-a-stage"), { cookie: session.cookie }), 404, "not_found");
      const unknown = stagePath(productionId, "not-a-stage");
      for (const path of [`${unknown}/notes`, `${unknown}/notes/note_missing/withdraw`, `${unknown}/calls`, `${unknown}/calls/prepare`, `${unknown}/calls/record`]) {
        refused(await send(stack, "POST", path, { ...session, json: {} }), 404, "not_found");
      }
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    refused(await send(stack, "GET", "/api/studio/productions/a%2Fb/stages/brief", { cookie: session.cookie }), 404, "not_found");
    expect((await stageOf(stack, session, productionId, "brief")).notes).toEqual([]);
  });

  test("anchors not shown on a stage are refused without writing", async () => {
    const { db, stack, session, productionId } = await world("stage-routes-new-anchors");
    const view = await stageOf(stack, session, productionId, "brief");
    const before = storedText(db);
    const anchors = [
      { kind: "timeline", start: 154, duration: 64, rate: 30, track: "V1", trackLabel: "Picture", item: "SH072", itemLabel: "SH072" },
      {
        kind: "region", frame: 0, x: 0.1, y: 0.2, width: 0.3, height: 0.4,
        artifact: { artifactId: "shot-still/SH072", revision: 1, digest: `sha256:${"a".repeat(64)}` },
      },
    ];
    for (const anchor of anchors) {
      const reply = await send(stack, "POST", `${stagePath(productionId, "brief")}/notes`, {
        ...session,
        json: { viewDigest: view.viewDigest, body: "Change this.", anchor },
      });
      refused(reply, 400, "invalid_body");
      expect(storedText(db)).toBe(before);
    }
  });

  test("ordinary calls and notes enforce their binding, note requirement, withdrawal and waiting state", async () => {
    const { stack, session, productionId } = await world("stage-routes-notes");
    const base = stagePath(productionId, "pages");
    const first = await stageOf(stack, session, productionId, "pages");
    refused(await send(stack, "POST", `${base}/calls`, { ...session, json: { viewDigest: first.viewDigest, call: "send_back" } }), 400, "note_required");
    refused(await send(stack, "POST", `${base}/notes`, { ...session, json: { viewDigest: STALE_VIEW_DIGEST, body: "Change the scope." } }), 409, "view_changed");
    for (const body of ["", "x".repeat(2001), 4]) {
      refused(await send(stack, "POST", `${base}/notes`, { ...session, json: { viewDigest: first.viewDigest, body } }), 400, "invalid_body");
    }
    refused(await send(stack, "POST", `${base}/notes`, { ...session, json: { viewDigest: first.viewDigest, body: "Change the scope.", anchor: { kind: "time", ms: -1 } } }), 400, "invalid_body");
    refused(await send(stack, "POST", `${base}/notes`, { ...session, json: { viewDigest: first.viewDigest, body: "Change the scope.", anchor: { kind: "time", ms: 1000 } } }), 400, "invalid_body");
    refused(await send(stack, "POST", `${base}/notes`, { ...session, json: { viewDigest: first.viewDigest, body: "x".repeat(JSON_BODY_LIMIT) } }), 413, "payload_too_large");
    const anchor = { kind: "line", artifactId: "script", revision: 1, path: "/lines/0/text", range: { from: 0, to: 6 } };
    const pinned = await send(stack, "POST", `${base}/notes`, { ...session, json: { viewDigest: first.viewDigest, body: "Change the scope.", anchor, tz: "America/Denver" } });
    expect(pinned.status).toBe(200);
    const noteId = textOf(pinned, "noteId");
    refused(await send(stack, "POST", `${base}/calls`, { ...session, json: { viewDigest: first.viewDigest, call: "accept" } }), 409, "view_changed");
    const withNote = await stageOf(stack, session, productionId, "pages");
    expect(withNote.notes).toMatchObject([{ id: noteId, body: "Change the scope.", state: "open", anchor }]);
    expect(withNote.call).toMatchObject({ kind: "decide", accept: { enabled: false, why: "Each open note needs an answer, or withdraw it, before you accept." } });
    refused(await send(stack, "POST", `${base}/calls`, { ...session, json: { viewDigest: withNote.viewDigest, call: "accept", tz: "UTC" } }), 409, "notes_open");
    refused(await send(stack, "POST", `${base}/notes/note_missing/withdraw`, { ...session, json: {} }), 404, "not_found");
    const withdrawal = await send(stack, "POST", `${base}/notes/${noteId}/withdraw`, { ...session, json: {} });
    expect(jsonOf(withdrawal)).toEqual({ noteId });
    refused(await send(stack, "POST", `${base}/notes/${noteId}/withdraw`, { ...session, json: {} }), 409, "not_open");
    const fresh = await stageOf(stack, session, productionId, "pages");
    // A call that carries the price its page showed is refused as a price change when the stage no longer shows that price.
    refused(await send(stack, "POST", `${base}/calls`, { ...session, json: { viewDigest: fresh.viewDigest, startsDigest: STALE_VIEW_DIGEST, call: "accept" } }), 409, "price_changed");
    refused(await send(stack, "POST", `${base}/calls`, { ...session, json: { viewDigest: fresh.viewDigest, startsDigest: 4, call: "accept" } }), 400, "invalid_body");
    const accepted = await send(stack, "POST", `${base}/calls`, { ...session, json: { viewDigest: fresh.viewDigest, call: "accept", tz: "not valid" } });
    expect(accepted.status).toBe(200);
    expect(textOf(accepted, "callId")).toMatch(/^call_/);
    const after = await stageOf(stack, session, productionId, "pages");
    expect(after.call).toMatchObject({ kind: "made", outcome: "accepted", by: "you", passkey: false });
    expect(after.notes).toMatchObject([{ id: noteId, state: "withdrawn" }]);
    refused(await send(stack, "POST", `${base}/calls`, { ...session, json: { viewDigest: after.viewDigest, call: "accept" } }), 409, "not_waiting");
    refused(await send(stack, "POST", `${base}/notes`, { ...session, json: { viewDigest: after.viewDigest, body: "Another." } }), 409, "not_waiting");
    expect((await stageOf(stack, session, productionId, "pages", "bad zone")).status.line).toBe(after.status.line);
  });

  test("send back records its note, and a different note author cannot withdraw it", async () => {
    const { db, stack, session, productionId } = await world("stage-routes-send-back");
    const other = await signIn(stack, OTHER_LISTED);
    const base = stagePath(productionId, "brief");
    const initial = await stageOf(stack, session, productionId, "brief");
    const pin = await send(stack, "POST", `${base}/notes`, { ...session, json: { viewDigest: initial.viewDigest, body: "Make the scope narrower." } });
    const noteId = textOf(pin, "noteId");
    const path = studioStageNotePath({ accountId: session.accountId, productionId }, "brief", noteId);
    const note = await db.get<StageNote>(path);
    if (note === null) throw new Error("the pinned note is missing");
    await db.transaction(async (tx) => { tx.set(path, { ...note, author: { kind: "person", accountId: other.accountId } }); });
    refused(await send(stack, "POST", `${base}/notes/${noteId}/withdraw`, { ...session, json: {} }), 403, "not_author");
    await db.transaction(async (tx) => { tx.set(path, note); });
    const current = await stageOf(stack, session, productionId, "brief");
    const sent = await send(stack, "POST", `${base}/calls`, { ...session, json: { viewDigest: current.viewDigest, call: "send_back" } });
    expect(sent.status).toBe(200);
    expect(textOf(sent, "callId")).toMatch(/^call_/);
    const after = await stageOf(stack, session, productionId, "brief");
    // The send back queues the producer's revision. With no executor connected it is held, and the note stays shown as sent.
    expect(after.call).toMatchObject({ kind: "waiting", line: PRODUCER_HELD });
    expect(after.status).toMatchObject({ word: "Held" });
    expect(after.notes).toMatchObject([{ id: noteId, state: "sent" }]);
  });

  test("choose is refused like an unknown call without writing, including for a person who cannot decide", async () => {
    const { db, stack, session, productionId } = await acceptedWorld("stage-routes-choose");
    const other = await signIn(stack, OTHER_LISTED);
    const base = stagePath(productionId, "storyboard");
    const view = await greenlightOf(stack, session, productionId);
    const before = storedText(db);
    const unknown = await send(stack, "POST", `${base}/calls/prepare`, { ...session, json: { viewDigest: view.viewDigest, call: "unknown" } });
    refused(unknown, 400, "invalid_body");
    for (const body of [
      { viewDigest: view.viewDigest, call: "choose" },
      { viewDigest: view.viewDigest, call: "choose", choice: "still_frame" },
      { viewDigest: view.viewDigest, call: "accept", choice: "still_frame" },
      { viewDigest: view.viewDigest, call: "send_back", choice: null },
    ]) {
      const reply = await send(stack, "POST", `${base}/calls/prepare`, { ...session, json: body });
      expect(reply.status).toBe(unknown.status);
      expect(jsonOf(reply)).toEqual(jsonOf(unknown));
    }
    refused(await send(stack, "POST", `${base}/calls`, { ...session, json: { viewDigest: view.viewDigest, call: "choose", choice: "still_frame" } }), 400, "invalid_body");
    refused(await send(stack, "POST", `${base}/calls/prepare`, { ...other, json: { viewDigest: view.viewDigest, call: "choose", choice: "still_frame" } }), 404, "not_found");
    expect(storedText(db)).toBe(before);

    const address = { accountId: session.accountId, productionId };
    const policy = await readStudioPolicy(db, address);
    const revoked = {
      ...policy, memberships: policy.memberships.map((membership) =>
        membership.role === "owner" ? { ...membership, revokedAt: new Date().toISOString() } : membership)
    };
    await db.transaction(async (tx) => { tx.set(studioPolicyPath(session.accountId, productionId, policy.version), revoked as unknown as Json); });
    const revokedView = await greenlightOf(stack, session, productionId);
    const afterRevocation = storedText(db);
    refused(await prepareWith(stack, session, productionId, revokedView.viewDigest), 403, "not_eligible");
    refused(await send(stack, "POST", `${base}/calls/prepare`, { ...session, json: { viewDigest: revokedView.viewDigest, call: "choose", choice: "still_frame" } }), 400, "invalid_body");
    expect(storedText(db)).toBe(afterRevocation);
  });

  test("choice handler refusals use their 409 codes without exposing engine details", async () => {
    const { db, stack, session, productionId } = await acceptedWorld("stage-routes-choice-refusals");
    const view = await greenlightOf(stack, session, productionId);
    const handler = STUDIO_STAGE_MODULES.storyboard.decision!;
    const prepare = spyOn(handler, "prepare");
    const before = storedText(db);
    try {
      for (const code of ["choice_unavailable", "model_not_eligible"] as const) {
        prepare.mockImplementation(async () => { throw new StudioStageCallRefused(code, "private engine detail"); });
        refused(await prepareWith(stack, session, productionId, view.viewDigest), 409, code);
        expect(storedText(db)).toBe(before);
      }
    } finally {
      prepare.mockRestore();
    }
  });

  test("decision stages require a passkey and repeat the open-notes check at record", async () => {
    const { db, stack, session, productionId } = await acceptedWorld("stage-routes-decision");
    const base = stagePath(productionId, "storyboard");
    const brief = await stageOf(stack, session, productionId, "brief");
    refused(await send(stack, "POST", `${stagePath(productionId, "brief")}/calls/prepare`, { ...session, json: { viewDigest: brief.viewDigest, call: "accept" } }), 409, "not_a_decision");
    // No route removes an enrolled passkey. This writes the summary a passkey-less account stores, so the view asks for one.
    await db.transaction(async (tx) => { tx.set(passkeySummaryPath(session.accountId), { format: "studio-passkey-summary-v1", active: 0, complete: true }); });
    const withoutPasskey = await greenlightOf(stack, session, productionId);
    expect(withoutPasskey.call).toMatchObject({ kind: "decide", accept: { enabled: false, hasPasskey: false, passkey: true, why: "Add a passkey" } });
    const auth = await enrollPasskey(stack, session);
    const ready = await greenlightOf(stack, session, productionId);
    expect(ready.call).toMatchObject({ kind: "decide", accept: { enabled: true, hasPasskey: true, passkey: true } });
    refused(await send(stack, "POST", `${base}/calls`, { ...session, json: { viewDigest: ready.viewDigest, call: "accept" } }), 409, "passkey_required");
    refused(await prepareWith(stack, session, productionId, ready.viewDigest, "send_back"), 400, "note_required");
    const pinned = await send(stack, "POST", `${base}/notes`, { ...session, json: { viewDigest: ready.viewDigest, body: "Reconsider this." } });
    const noteId = textOf(pinned, "noteId");
    const noteView = await greenlightOf(stack, session, productionId);
    refused(await prepareWith(stack, session, productionId, noteView.viewDigest), 409, "notes_open");
    expect((await send(stack, "POST", `${base}/notes/${noteId}/withdraw`, { ...session, json: {} })).status).toBe(200);
    const withdrawn = await greenlightOf(stack, session, productionId);
    const prepared = preparedOf(await prepareWith(stack, session, productionId, withdrawn.viewDigest));
    const afterPrepare = await greenlightOf(stack, session, productionId);
    const added = await send(stack, "POST", `${base}/notes`, { ...session, json: { viewDigest: afterPrepare.viewDigest, body: "One more thing." } });
    const addedId = textOf(added, "noteId");
    const assertion = assertionFor(stack, auth, prepared.webAuthnChallenge);
    refused(await recordWith(stack, session, productionId, prepared.challengeId, assertion), 409, "notes_open");
    expect((await send(stack, "POST", `${base}/notes/${addedId}/withdraw`, { ...session, json: {} })).status).toBe(200);
    const recorded = await recordWith(stack, session, productionId, prepared.challengeId, assertion);
    expect(recorded.status).toBe(200);
    const decision = JSON.parse(recorded.body) as { callId: null; decisionIds: unknown[] };
    expect(decision.callId).toBeNull();
    expect(decision.decisionIds).toHaveLength(1);
    expect(typeof decision.decisionIds[0]).toBe("string");
    expect((await greenlightOf(stack, session, productionId)).call).toMatchObject({ kind: "made", outcome: "accepted", passkey: true });
    refused(await recordWith(stack, session, productionId, prepared.challengeId, assertion), 409, "challenge_consumed");
  });

  test("a decision send back joins the open notes in order and records a passkey rejection", async () => {
    const { db, stack, session, productionId, auth } = await acceptedWorld("stage-routes-reject");
    const base = stagePath(productionId, "storyboard");
    const address = { accountId: session.accountId, productionId };
    for (const [index, body] of ["First change.", "Second change."].entries()) {
      const id = `note_legacy_board_${index}`;
      const view = await greenlightOf(stack, session, productionId);
      const head = await readStageNotesHead(db, address, "storyboard");
      await db.transaction(async (tx) => {
        tx.create(studioStageNotePath(address, "storyboard", id), {
          schemaVersion: 1, id, productionId, stageId: "storyboard",
          madeOn: { version: view.version, bindingDigest: `sha256:${"a".repeat(64)}` }, anchor: { kind: "frame", frame: 0 },
          author: { kind: "person", accountId: session.accountId }, body, createdAt: new Date(Date.now() - 1000).toISOString()
        });
        tx.set(studioStageNotesHeadPath(address, "storyboard"), {
          format: STUDIO_STAGE_NOTE_HEAD_FORMAT, productionId,
          stageId: "storyboard", notes: [...(head?.notes ?? []), { id, answer: false, withdrawal: false }]
        });
      });
    }
    const shown = await greenlightOf(stack, session, productionId);
    const prepared = preparedOf(await prepareWith(stack, session, productionId, shown.viewDigest, "send_back"));
    const recorded = await recordWith(stack, session, productionId, prepared.challengeId, assertionFor(stack, auth, prepared.webAuthnChallenge));
    expect(recorded.status).toBe(200);
    const { callId, decisionIds } = JSON.parse(recorded.body) as { callId: null; decisionIds: string[] };
    expect(callId).toBeNull();
    expect(decisionIds).toHaveLength(1);
    const decision = await db.get(studioReviewDecisionPath(session.accountId, productionId, decisionIds[0]!));
    expect(decision).toMatchObject({ decision: "reject", reason: "First change.\n\nSecond change.", credentialId: auth.credentialId });
    const after = await greenlightOf(stack, session, productionId);
    // The rejection starts a storyboard study, and with no spending limit or study cap set it has no price to run under: the row says so, and Make again on it prices the study.
    expect(after.call).toMatchObject({ kind: "waiting", retry: true });
    expect(after.notes.map((note) => note.state)).toEqual(["sent", "sent"]);
  });

  test("an expired challenge is refused 410", async () => {
    const { db, stack, session, productionId, auth } = await acceptedWorld("stage-routes-expiry");
    const first = await greenlightOf(stack, session, productionId);
    const expired = preparedOf(await prepareWith(stack, session, productionId, first.viewDigest));
    const expiredPath = studioReviewChallengePath(session.accountId, productionId, expired.challengeId);
    const stored = await db.get<StudioReviewChallengeRecord>(expiredPath);
    if (stored === null) throw new Error("the challenge is missing");
    await db.transaction(async (tx) => { tx.set(expiredPath, { ...stored, expiresAt: "1970-01-01T00:00:00.000Z" }); });
    refused(await recordWith(stack, session, productionId, expired.challengeId, assertionFor(stack, auth, expired.webAuthnChallenge)), 410, "challenge_expired");
  });

  test("a superseded review is refused 409", async () => {
    const { db, stack, session, productionId, auth } = await acceptedWorld("stage-routes-superseded");
    const address = { accountId: session.accountId, productionId };

    const view = await greenlightOf(stack, session, productionId);
    const prepared = preparedOf(await prepareWith(stack, session, productionId, view.viewDigest));
    const challenge = await readStudioReviewChallenge(db, address, prepared.challengeId);
    if (challenge === null) throw new Error("the challenge is missing");
    const original = await readStudioReviewVersion(db, address, challenge.challenge.version);
    if (original === null) throw new Error("the review version is missing");
    await openStudioIntentReview(db, address, "board", {
      release: STUDIO_GATE_RELEASE(),
      eligibleReviewersByRole: original.version.eligibleReviewersByRole,
      viewingDigests: original.version.viewingDigests,
      workingDocumentsShown: original.version.workingDocumentsShown,
    });
    refused(await recordWith(stack, session, productionId, prepared.challengeId, assertionFor(stack, auth, prepared.webAuthnChallenge)), 409, "version_superseded");
  });
});
