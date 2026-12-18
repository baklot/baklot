import { describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REVIEW_PROFILE_ID } from "../../../packages/bridge/src/review-profile.ts";
import { MemoryGcsStorageDriver } from "../../../packages/core/src/gcs-driver.ts";
import { validateReviewSource } from "../../../packages/core/src/studio/review-media.ts";
import type { StudioPolicySnapshot } from "../../../packages/core/src/studio/policy.ts";
import type { StageNote } from "../../../packages/core/src/studio/stage-note.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { hostedProductionPath, type Production } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { studioAccessOf, studioInvitationPath, studioInvitationWithdrawalPath, studioMemberIndexPath } from "../../../packages/pipeline/src/hosted/studio/access.ts";
import { studioCommissionPath } from "../../../packages/pipeline/src/hosted/studio/commission-store.ts";
import { studioDigest, studioHeadPath, studioPolicyPath } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { createStudioProduction, studioPinStageNote } from "../../../packages/pipeline/src/hosted/studio/front-door.ts";
import { planStudioInvitation } from "../../../packages/pipeline/src/hosted/studio/invitations.ts";
import { STUDIO_COMMISSION_FORMAT, STUDIO_STAGE_NOTE_HEAD_FORMAT } from "../../../packages/pipeline/src/hosted/studio/kind.ts";
import { readStudioReviewWorkIndex, STUDIO_REVIEW_WORK_MAX, writeStudioReviewWorkIndex } from "../../../packages/pipeline/src/hosted/studio/review-media-index.ts";
import { createStudioMediaStore, studioMediaRef } from "../../../packages/pipeline/src/hosted/studio/media-store.ts";
import { STUDIO_GATE_RELEASE } from "../../../packages/pipeline/src/hosted/studio/release-data.ts";
import { openStudioReviewVersion } from "../../../packages/pipeline/src/hosted/studio/review.ts";
import { recordStudioRights, studioRightsHistoryPath, studioRightsPath } from "../../../packages/pipeline/src/hosted/studio/rights-ledger.ts";
import { studioReviewTargetUrl } from "../../../packages/pipeline/src/hosted/studio/review-timeline.ts";
import { writeStudioNoteAnswer, writeStudioNoteWithdrawal } from "../../../packages/pipeline/src/hosted/studio/review-pages.ts";
import { studioResumeHoldPath } from "../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import { readScopedStudioStageView } from "../../../packages/pipeline/src/hosted/studio/scope.ts";
import { readStageNotesHead, studioStageNoteAnswerPath, studioStageNotePath, studioStageNotesHeadPath, type StageId } from "../../../packages/pipeline/src/hosted/studio/stage-calls.ts";
import { readStudioStageCallView, readStudioStageView, type StudioStageViewOptions } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { STUDIO_STAGE_MODULES } from "../../../packages/pipeline/src/hosted/studio/stages/index.ts";
import { studioRuntimeOf } from "../server/app.ts";
import { listAgentGrants } from "../server/oauth.ts";
import { studioReviewRoutes } from "../server/routes/review.ts";
import { signIn, withServer, type SignedIn } from "./agent-support.ts";
import { commissionBody, loopbackRequest, testDeps, type LoopbackResponse } from "./support.ts";
import { seedStarterFixture } from "../../../packages/pipeline/test/studio/fixtures/starter-production.ts";

const OWNER = "acct_review_owner";
const DELEGATE = "acct_review_delegate";
const APPROVER = "acct_review_approver";
const SCREENER = "acct_review_screener";
const OUTSIDER = "acct_review_outsider";
const EMAIL = (accountId: string) => `${accountId}@example.test`;
const PERSON = { kind: "person" as const, accountId: OWNER };
const NOW = Date.UTC(2026, 10, 16, 12);
const options: StudioStageViewOptions = { reads: { release: STUDIO_GATE_RELEASE(), agentGrants: [] }, hasPasskey: false, timeZone: "UTC" };

async function request(port: number, method: "GET" | "POST", path: string, session?: SignedIn, body?: unknown,
  headers: Record<string, string> = {}): Promise<LoopbackResponse> {
  const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  return loopbackRequest(port, {
    method, path, headers: {
      ...(session === undefined ? {} : { cookie: session.cookie, "x-csrf-token": session.csrf }),
      ...(method === "POST" ? { origin: "http://localhost:4317" } : {}),
      ...(bytes === undefined ? {} : { "content-type": "application/json", "content-length": String(bytes.length) }), ...headers,
    }, body: bytes
  });
}

function expectError(result: LoopbackResponse, status: number, error: string): void {
  expect(result.status).toBe(status);
  expect(JSON.parse(result.body)).toEqual({ error });
}

async function world() {
  const db = new MemoryStateDatabase();
  const deps = testDeps({ db, clock: { now: () => NOW } });
  const owner = await signIn(deps, OWNER);
  const rt = studioRuntimeOf(deps);
  const productionId = await seedStarterFixture(rt, OWNER, "Review test", "review-routes");
  const address = { accountId: OWNER, productionId };
  async function member(accountId: string, role: "delegate" | "approver" | "screener") {
    const session = await signIn(deps, accountId);
    const production = await db.get<Production>(hostedProductionPath(OWNER, productionId));
    if (production === null || typeof production.state !== "object" || production.state === null || Array.isArray(production.state)) throw new Error("production is missing");
    const version = production.state["policyVersion"];
    if (typeof version !== "number") throw new Error("policy version is missing");
    const policy = await db.get<StudioPolicySnapshot>(studioPolicyPath(OWNER, productionId, version));
    if (policy === null) throw new Error("policy is missing");
    const plan = planStudioInvitation({
      address, owner: PERSON, ownerEmail: EMAIL(OWNER), email: EMAIL(accountId), role,
      accountId, policy, invitationId: `inv_${accountId}`, invitations: [], createdAt: new Date(NOW).toISOString()
    });
    await db.transaction(async (tx) => {
      tx.set(studioPolicyPath(OWNER, productionId, version), { ...policy, memberships: plan.memberships });
      tx.create(studioInvitationPath(address, plan.invitation.id), plan.invitation);
      tx.create(studioMemberIndexPath(accountId), {
        format: "studio-member-v1", productions: [{
          ownerAccountId: OWNER,
          productionId, invitationId: plan.invitation.id, role
        }]
      });
    });
    return { session, invitation: plan.invitation, access: await studioAccessOf(db, { accountId, email: EMAIL(accountId) }, productionId) };
  }
  async function addNote(stageId: StageId, id: string, author = OWNER, body = "Review this.") {
    const head = await readStageNotesHead(db, address, stageId);
    const note: StageNote = {
      schemaVersion: 1, id, productionId, stageId,
      madeOn: { version: 1, bindingDigest: studioDigest({ artifacts: [], evidence: [] }) }, anchor: null,
      author: { kind: "person", accountId: author }, body, createdAt: new Date(NOW).toISOString()
    };
    await db.transaction(async (tx) => {
      tx.create(studioStageNotePath(address, stageId, id), note);
      tx.set(studioStageNotesHeadPath(address, stageId), {
        format: STUDIO_STAGE_NOTE_HEAD_FORMAT, productionId, stageId,
        notes: [...(head?.notes ?? []), { id, answer: false, withdrawal: false }]
      });
    });
  }
  return { db, deps, rt, owner, productionId, address, member, addNote };
}

const baseOf = (productionId: string, stage = "brief") => `/api/studio/productions/${productionId}/stages/${stage}`;

describe("review routes", () => {
  test("sessions, bearer tokens, CSRF and Origin guard every review route", async () => {
    const w = await world();
    await withServer(w.deps, [studioReviewRoutes(w.rt)], async (port) => {
      const base = baseOf(w.productionId);
      const reads = [`/api/studio/productions/${w.productionId}/notes-calls`, `/api/studio/productions/${w.productionId}/history`, `${base}/review-media/rm_${"a".repeat(40)}`];
      for (const path of reads) {
        expectError(await request(port, "GET", path), 401, "unauthenticated");
        expectError(await request(port, "GET", path, w.owner, undefined, { authorization: "Bearer fake" }), 401, "bearer_refused");
      }
      for (const [path, body] of [[`${base}/notes/note_missing/answer`, { viewDigest: "sha256:test", body: "Answer" }],
      [`${base}/review-media`, { viewDigest: "sha256:test" }]] as const) {
        expectError(await request(port, "POST", path, undefined, body), 401, "unauthenticated");
        expectError(await request(port, "POST", path, w.owner, body, { authorization: "Bearer fake" }), 401, "bearer_refused");
        expectError(await request(port, "POST", path, w.owner, body, { origin: "https://elsewhere.example" }), 403, "origin_refused");
        expectError(await request(port, "POST", path, w.owner, body, { "x-csrf-token": "wrong" }), 403, "csrf_refused");
      }
    });
  });

  test("an open pinned note holds a call until an answer, and every answer refusal is distinct", async () => {
    const w = await world();
    await withServer(w.deps, [studioReviewRoutes(w.rt)], async (port) => {
      const base = baseOf(w.productionId, "pages");
      const stage = async () => JSON.parse((await request(port, "GET", base, w.owner)).body) as { viewDigest: string; notes: readonly { id: string; state: string }[] };
      const initial = await stage();
      const created = await request(port, "POST", `${base}/notes`, w.owner,
        { viewDigest: initial.viewDigest, body: "Change the timing.", anchor: { kind: "line", artifactId: "script", revision: 1, path: "/lines/0/text", range: { from: 0, to: 6 } } });
      expect(created.status).toBe(200);
      const { noteId } = JSON.parse(created.body) as { noteId: string };
      const current = await stage();
      expectError(await request(port, "POST", `${base}/calls`, w.owner, { viewDigest: current.viewDigest, call: "accept" }), 409, "notes_open");
      expectError(await request(port, "POST", `${base}/notes/${noteId}/answer`, w.owner, { viewDigest: initial.viewDigest, body: "Done." }), 409, "view_changed");
      for (const body of ["", "x".repeat(2001), 3]) expectError(await request(port, "POST", `${base}/notes/${noteId}/answer`, w.owner,
        { viewDigest: current.viewDigest, body }), 400, "invalid_body");
      expectError(await request(port, "POST", `${base}/notes/note_missing/answer`, w.owner, { viewDigest: current.viewDigest, body: "Done." }), 404, "not_found");
      expectError(await request(port, "POST", `${baseOf(w.productionId, "brief")}/notes/${noteId}/answer`, w.owner,
        { viewDigest: current.viewDigest, body: "Done." }), 409, "view_changed");
      const answer = await request(port, "POST", `${base}/notes/${noteId}/answer`, w.owner, { viewDigest: current.viewDigest, body: "The timing is fixed." });
      expect(answer.status).toBe(200);
      expect(JSON.parse(answer.body)).toEqual({ noteId });
      const answered = await stage();
      expect(answered.notes.find((note) => note.id === noteId)?.state).toBe("answered");
      expectError(await request(port, "POST", `${base}/notes/${noteId}/answer`, w.owner, { viewDigest: answered.viewDigest, body: "Again." }), 409, "already_answered");
      const accepted = await request(port, "POST", `${base}/calls`, w.owner, { viewDigest: answered.viewDigest, call: "accept" });
      expect(accepted.status).toBe(200);
      const notes = await request(port, "GET", `/api/studio/productions/${w.productionId}/notes-calls?tz=UTC`, w.owner);
      expect(notes.status).toBe(200);
      const items = (JSON.parse(notes.body) as { items: { kind: string; text?: string; note?: { id: string } }[] }).items;
      expect(items.find((item) => item.note?.id === noteId)?.kind).toBe("note");
      expect(items.find((item) => item.kind === "call")?.text).toBe("Script: accepted, 16 November");
      const history = await request(port, "GET", `/api/studio/productions/${w.productionId}/history?tz=UTC`, w.owner);
      expect(history.status).toBe(200);
      expect((JSON.parse(history.body) as { groups: { stage: { id: string }; versions: { version: number; date: string }[] }[] }).groups.find((item) => item.stage.id === "brief")?.versions[0]).toMatchObject({ version: 1, date: "16 November" });
    });
  });

  test("withdrawn notes cannot be answered and note ids are bound to their stage and production", async () => {
    const w = await world();
    await withServer(w.deps, [studioReviewRoutes(w.rt)], async (port) => {
      const base = baseOf(w.productionId);
      const view = await readStudioStageView(w.rt, w.address, PERSON, "brief", options);
      const { noteId } = await studioPinStageNote(w.rt, w.address, { expectedEpoch: null, person: PERSON, stageId: "brief", viewDigest: view.viewDigest, body: "Please revise." }, options);
      const withdrawn = await request(port, "POST", `${base}/notes/${noteId}/withdraw`, w.owner, {});
      expect(withdrawn.status).toBe(200);
      const fresh = await readStudioStageView(w.rt, w.address, PERSON, "brief", options);
      expectError(await request(port, "POST", `${base}/notes/${noteId}/answer`, w.owner, { viewDigest: fresh.viewDigest, body: "Too late." }), 409, "not_open");
      const pages = await readStudioStageView(w.rt, w.address, PERSON, "pages", options);
      expectError(await request(port, "POST", `${baseOf(w.productionId, "pages")}/notes/${noteId}/answer`, w.owner,
        { viewDigest: pages.viewDigest, body: "Wrong stage." }), 404, "not_found");
      const other = await createStudioProduction(w.rt, { accountId: OWNER, person: PERSON, ...commissionBody("Other", "review-other") });
      const otherAddress = { accountId: OWNER, productionId: other.productionId };
      const otherView = await readStudioStageView(w.rt, otherAddress, PERSON, "brief", options);
      expectError(await request(port, "POST", `${baseOf(other.productionId)}/notes/${noteId}/answer`, w.owner,
        { viewDigest: otherView.viewDigest, body: "Wrong production." }), 404, "not_found");
      expect(await w.db.get(studioStageNoteAnswerPath(w.address, "brief", noteId))).toBeNull();
    });
  });

  test("a delegate answers within scope, an approver is limited to their own notes, and a screener sees screening alone", async () => {
    const w = await world();
    const delegate = await w.member(DELEGATE, "delegate");
    const approver = await w.member(APPROVER, "approver");
    const screener = await w.member(SCREENER, "screener");
    await w.addNote("brief", "note_delegate", OWNER, "Owner note");
    await w.addNote("storyboard", "note_other", OWNER, "Other note");
    await w.addNote("storyboard", "note_approver", APPROVER, "Approver note");
    await w.addNote("screening", "note_screening", SCREENER, "Screening note");
    await withServer(w.deps, [studioReviewRoutes(w.rt)], async (port) => {
      const ownerAgentGrants = (accountId: string) => listAgentGrants({ db: w.db }, accountId);
      const notesPath = `/api/studio/productions/${w.productionId}/notes-calls`;
      const screen = await request(port, "GET", notesPath, screener.session);
      expect(screen.status).toBe(200);
      const rows = (JSON.parse(screen.body) as { items: { stage: { id: string }; note?: { body: string } }[] }).items;
      expect(rows.map((item) => item.stage.id)).toEqual(["screening"]);
      expect(rows[0]?.note?.body).toBe("Screening note");
      for (const person of [screener, approver]) expectError(await request(port, "GET", `/api/studio/productions/${w.productionId}/history`, person.session), 404, "not_found");
      const delegateView = await readScopedStudioStageView(w.rt, delegate.access, "brief", options, ownerAgentGrants);
      const delegateAnswer = await request(port, "POST", `${baseOf(w.productionId)}/notes/note_delegate/answer`, delegate.session,
        { viewDigest: delegateView.viewDigest, body: "Handled." });
      expect(delegateAnswer.status).toBe(200);
      const approvalView = await readScopedStudioStageView(w.rt, approver.access, "storyboard", options, ownerAgentGrants);
      expectError(await request(port, "POST", `${baseOf(w.productionId, "storyboard")}/notes/note_other/answer`, approver.session,
        { viewDigest: approvalView.viewDigest, body: "No authority." }), 403, "not_allowed");
      expect((await request(port, "POST", `${baseOf(w.productionId, "storyboard")}/notes/note_approver/answer`, approver.session,
        { viewDigest: approvalView.viewDigest, body: "Answering my note." })).status).toBe(200);
      expectError(await request(port, "POST", `${baseOf(w.productionId)}/notes/note_delegate/answer`, screener.session,
        { viewDigest: delegateView.viewDigest, body: "Outside scope." }), 404, "not_found");
      const stranger = await signIn(w.deps, OUTSIDER);
      expectError(await request(port, "GET", notesPath, stranger), 404, "not_found");
    });
  });

  test("a member's stage and review routes use the production owner's agent grants", async () => {
    const w = await world();
    const approver = await w.member(APPROVER, "approver");
    const delegate = await w.member(DELEGATE, "delegate");
    await w.addNote("shot-review", "note_owner_grant", APPROVER, "Please check.");
    await w.db.transaction(async (tx) => {
      for (const [accountId, clientId] of [[OWNER, "owner-client"], [APPROVER, "member-client"], [DELEGATE, "delegate-client"]] as const) {
        const grantId = `grant-${clientId}`;
        tx.create(`studioAccountAgentGrants/${accountId}`, { format: "studio-agent-grant-index-v1", grantIds: [grantId] });
        tx.create(`studioAgentGrants/${grantId}`, {
          format: "studio-agent-grant-v1", grantId, clientId, clientName: clientId,
          accountId, scope: "studio:work", createdAt: NOW, revokedAt: null
        });
      }
    });
    const modules = STUDIO_STAGE_MODULES as { "shot-review": (typeof STUDIO_STAGE_MODULES)["shot-review"] };
    const previous = modules["shot-review"];
    const decision = STUDIO_STAGE_MODULES.storyboard.decision;
    if (decision === undefined) throw new Error("missing decision fixture");
    const seen: string[][] = [];
    modules["shot-review"] = {
      ...previous, decision: {
        ...decision, id: "escalation",
        async view(_rt, _address, _person, reads) {
          const clients = reads.agentGrants.map((grant) => grant.clientId);
          seen.push(clients);
          const ownerConnected = clients.includes("owner-client");
          return {
            ready: true, why: null, viewDigest: studioDigest({ ownerConnected }),
            current: ownerConnected ? { outcome: "accepted", by: "Owner", at: new Date(NOW).toISOString() } : null
          };
        },
      }
    };
    try {
      const wrongOwner = await readScopedStudioStageView(w.rt, approver.access, "shot-review", options,
        () => listAgentGrants({ db: w.db }, APPROVER));
      expect(wrongOwner.status.word).toBe("Not started");
      expect(seen.some((clients) => clients.includes("member-client"))).toBe(true);
      seen.length = 0;
      await withServer(w.deps, [studioReviewRoutes(w.rt)], async (port) => {
        const base = baseOf(w.productionId, "shot-review");
        const stage = await request(port, "GET", base, approver.session);
        expect(stage.status).toBe(200);
        const view = JSON.parse(stage.body) as { status: { word: string }; viewDigest: string };
        expect(view.status.word).toBe("Accepted");
        expect(seen.length).toBeGreaterThan(0);
        expect(seen.every((clients) => clients.includes("owner-client") && !clients.includes("member-client"))).toBe(true);
        seen.length = 0;
        const notes = await request(port, "GET", `/api/studio/productions/${w.productionId}/notes-calls`, approver.session);
        expect(notes.status).toBe(200);
        expect(JSON.parse(notes.body).items.some((item: { note?: { id: string } }) => item.note?.id === "note_owner_grant")).toBe(true);
        expect(seen.some((clients) => clients.includes("owner-client"))).toBe(true);
        const answer = await request(port, "POST", `${base}/notes/note_owner_grant/answer`, approver.session,
          { viewDigest: view.viewDigest, body: "Handled." });
        expect(answer.status).toBe(200);
        expect(JSON.parse(answer.body)).toEqual({ noteId: "note_owner_grant" });
        expect(seen.every((clients) => clients.includes("owner-client") && !clients.includes("member-client"))).toBe(true);
        seen.length = 0;
        const history = await request(port, "GET", `/api/studio/productions/${w.productionId}/history`, delegate.session);
        expect(history.status).toBe(200);
        expect(seen.length).toBeGreaterThan(0);
        expect(seen.every((clients) => clients.includes("owner-client") && !clients.includes("delegate-client"))).toBe(true);
      });
    } finally {
      modules["shot-review"] = previous;
    }
  });

  test("candidate notes are not shown or answerable by members without candidate access", async () => {
    const w = await world();
    const delegate = await w.member(DELEGATE, "delegate");
    await w.addNote("brief", "note_candidate_private", OWNER, "Private candidate feedback.");
    const digest = studioDigest("candidate");
    await w.db.transaction(async (tx) => {
      const path = studioStageNotePath(w.address, "brief", "note_candidate_private");
      const note = (await tx.get<StageNote>(path))!;
      tx.set(path, { ...note, madeOn: { version: null, bindingDigest: digest }, target: { kind: "candidate", candidateId: `cand_${"1".repeat(32)}`, digest } });
    });
    const memberView = await readScopedStudioStageView(w.rt, delegate.access, "brief", options, async () => []);
    expect(memberView.notes.map((note) => note.id)).not.toContain("note_candidate_private");
    const ownerCall = await readStudioStageCallView(w.rt, w.address, PERSON, "brief", options);
    await expect(w.db.transaction((tx) => writeStudioNoteAnswer(tx, delegate.access, {
      expectedEpoch: null, stageId: "brief", noteId: "note_candidate_private", body: "Answer.", at: new Date(NOW).toISOString(), view: ownerCall,
    }))).rejects.toMatchObject({ code: "not_found" });
    expect(await w.db.get(studioStageNoteAnswerPath(w.address, "brief", "note_candidate_private"))).toBeNull();
  });

  test("the answer and withdrawal transactions recheck revocation and only the author can withdraw", async () => {
    const w = await world();
    const delegate = await w.member(DELEGATE, "delegate");
    await w.addNote("brief", "note_owned", OWNER);
    await w.addNote("brief", "note_member", DELEGATE);
    await w.addNote("brief", "note_member_withdraw", DELEGATE);
    await expect(w.db.transaction((tx) => writeStudioNoteWithdrawal(tx, delegate.access, {
      expectedEpoch: null, stageId: "brief", noteId: "note_owned", at: new Date(NOW).toISOString(),
    }))).rejects.toMatchObject({ code: "not_author" });
    expect(await w.db.transaction((tx) => writeStudioNoteWithdrawal(tx, delegate.access, {
      expectedEpoch: null, stageId: "brief", noteId: "note_member_withdraw", at: new Date(NOW).toISOString(),
    }))).toEqual({ noteId: "note_member_withdraw" });
    const view = await readStudioStageCallView(w.rt, w.address, PERSON, "brief", options);
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const revocation = w.db.transaction(async (tx) => {
      await tx.get(studioInvitationWithdrawalPath(w.address, delegate.invitation.id));
      entered.resolve();
      await release.promise;
      tx.create(studioInvitationWithdrawalPath(w.address, delegate.invitation.id), { by: PERSON, at: new Date(NOW).toISOString() });
    });
    await entered.promise;
    const answer = w.db.transaction((tx) => writeStudioNoteAnswer(tx, delegate.access, {
      expectedEpoch: null, stageId: "brief", noteId: "note_owned", body: "Revoked.", at: new Date(NOW).toISOString(), view,
    }));
    release.resolve();
    await revocation;
    await expect(answer).rejects.toMatchObject({ code: "not_found" });
    await expect(w.db.transaction((tx) => writeStudioNoteWithdrawal(tx, delegate.access, {
      expectedEpoch: null, stageId: "brief", noteId: "note_member", at: new Date(NOW).toISOString(),
    }))).rejects.toMatchObject({ code: "not_found" });
    expect(await w.db.get(studioStageNoteAnswerPath(w.address, "brief", "note_owned"))).toBeNull();
    expect((await readStageNotesHead(w.db, w.address, "brief"))?.notes.find((item) => item.id === "note_member")?.withdrawal).toBe(false);
  });

  test("review media refuses a stale view, an absent source and unknown records", async () => {
    const w = await world();
    await withServer(w.deps, [studioReviewRoutes(w.rt)], async (port) => {
      const base = baseOf(w.productionId);
      const view = await readStudioStageView(w.rt, w.address, PERSON, "brief", options);
      expectError(await request(port, "POST", `${base}/review-media`, w.owner, { viewDigest: "" }), 400, "invalid_body");
      expectError(await request(port, "POST", `${base}/review-media`, w.owner, { viewDigest: view.viewDigest, extra: true }), 400, "invalid_body");
      expectError(await request(port, "POST", `${baseOf(w.productionId, "unknown-stage")}/review-media`, w.owner, { viewDigest: view.viewDigest }), 404, "not_found");
      expectError(await request(port, "POST", `${baseOf("no-such-production")}/review-media`, w.owner, { viewDigest: view.viewDigest }), 404, "not_found");
      expectError(await request(port, "POST", `${base}/review-media`, w.owner, { viewDigest: "old" }), 409, "view_changed");
      expectError(await request(port, "POST", `${base}/review-media`, w.owner, { viewDigest: view.viewDigest }), 409, "nothing_to_show");
      expectError(await request(port, "GET", `${base}/review-media/rm_${"a".repeat(40)}`, w.owner), 404, "not_found");
      expectError(await request(port, "GET", `${base}/review-media/invalid`, w.owner), 404, "not_found");
    });
  });
  test("review media starts once, polls its own record and refuses a foreign stage", async () => {
    const w = await world();
    const dir = await mkdtemp(join(tmpdir(), "studio-review-routes-"));
    const original = Object.getOwnPropertyDescriptor(STUDIO_STAGE_MODULES.brief, "reviewSource");
    const originalMade = Object.getOwnPropertyDescriptor(STUDIO_STAGE_MODULES.brief, "made");
    try {
      const fixture: unknown = JSON.parse(readFileSync(new URL("../../../contracts/studio/review-media/valid-source-cut.json", import.meta.url), "utf8"));
      const parsed = validateReviewSource(fixture);
      if (!parsed.valid) throw new Error("invalid review source fixture");
      const source = { ...parsed.value, productionId: w.productionId, stageId: "brief" as const, version: 1 };
      Object.defineProperty(STUDIO_STAGE_MODULES.brief, "reviewSource", {
        configurable: true, value: async (_rt: unknown, _address: unknown, version: number) =>
          version === 1 ? source : version === 2 ? { ...source, version } : null,
      });
      const starts: string[] = [];
      const media = {
        store: createStudioMediaStore({
          db: w.db, bucket: "route-fixture", driver: new MemoryGcsStorageDriver(), cacheDir: dir,
          probe: async () => ({ durationSeconds: 6 })
        }),
        tool: null, jobs: { async start(target: { readonly id: string }) { starts.push(target.id); return true; } },
        async notify() { },
      };
      const rt = { ...w.rt, media };
      await withServer(w.deps, [studioReviewRoutes(rt)], async (port) => {
        const base = baseOf(w.productionId);
        const view = await readStudioStageView(rt, w.address, PERSON, "brief", options);
        const full = Array.from({ length: STUDIO_REVIEW_WORK_MAX }, (_, i) => `rm_${(i + 1).toString(16).padStart(40, "0")}`);
        await w.db.transaction(async (tx) => { writeStudioReviewWorkIndex(tx, w.address, full); });
        expectError(await request(port, "POST", `${base}/review-media`, w.owner, { viewDigest: view.viewDigest }), 409, "review_work_full");
        expect(starts).toEqual([]);
        await w.db.transaction(async (tx) => { writeStudioReviewWorkIndex(tx, w.address, []); });
        const first = await request(port, "POST", `${base}/review-media`, w.owner, { viewDigest: view.viewDigest });
        expect(first.status).toBe(200);
        const opened = JSON.parse(first.body) as { ids: string[]; started: boolean };
        expect(opened.ids).toHaveLength(1);
        expect(opened.started).toBe(true);
        const replay = await request(port, "POST", `${base}/review-media`, w.owner, { viewDigest: view.viewDigest });
        expect(JSON.parse(replay.body)).toEqual({ ids: opened.ids, started: false });
        expect(starts).toEqual(opened.ids);
        const id = opened.ids[0]!;
        const poll = await request(port, "GET", `${base}/review-media/${id}`, w.owner);
        expect(poll.status).toBe(200);
        expect(JSON.parse(poll.body)).toEqual({ state: "queued", line: "Preparing this for review." });
        expectError(await request(port, "GET", `${baseOf(w.productionId, "pages")}/review-media/${id}`, w.owner), 404, "not_found");
        Object.defineProperty(STUDIO_STAGE_MODULES.brief, "made", {
          configurable: true, value: async () => ({
            kind: "player", madeBy: { maker: { kind: "system", label: "Studio" }, at: new Date(NOW).toISOString() },
            player: { stageId: "brief", title: "Brief", emphasize: [], shotDetails: false, pins: [], state: "missing", line: "", records: [], current: 2, focus: "review", range: null, timelines: [] }, blocks: [],
          }),
        });
        const playerView = await readStudioStageView(rt, w.address, PERSON, "brief", options);
        expect(playerView.version).toBe(1);
        const playerRequest = await request(port, "POST", `${base}/review-media`, w.owner, { viewDigest: playerView.viewDigest });
        expect(playerRequest.status).toBe(200);
        const playerOpened = JSON.parse(playerRequest.body) as { ids: string[]; started: boolean };
        expect(playerOpened.ids).toHaveLength(2);
        expect(playerOpened.started).toBe(true);
        const second = await request(port, "GET", `${base}/review-media/${playerOpened.ids[1]!}`, w.owner);
        expect(second.status).toBe(200);
        expect(JSON.parse(second.body)).toEqual({ state: "queued", line: "Preparing this for review." });
        const layer = { kind: "project" as const, projectId: "own" };
        const grant = { schemaVersion: 1 as const, useId: "review-guest-grant", kind: "consent" as const, subject: "review-guest",
          scope: "project" as const, scopeId: "own", evidenceDigest: `sha256:${"a".repeat(64)}`,
          terms: { commercialUse: "allowed" as const, territory: "worldwide" }, recordedBy: PERSON,
          recordedAt: new Date(NOW - 60_000).toISOString(), status: "active" as const, withdrawnAt: null, withdrawnBy: null, cites: null };
        await recordStudioRights(w.db, OWNER, layer, grant);
        await recordStudioRights(w.db, OWNER, { kind: "production", productionId: w.productionId }, {
          ...grant, useId: "consent-interview-1-guest", scope: "cue", scopeId: "interview", cites: grant.useId,
        });
        const production = await w.db.get<Production>(hostedProductionPath(OWNER, w.productionId));
        if (!production || !production.state || typeof production.state !== "object" || Array.isArray(production.state)) throw new Error("production missing");
        await w.db.transaction(async (tx) => {
          tx.set(hostedProductionPath(OWNER, w.productionId), { ...production, state: { ...production.state as Record<string, unknown>, engine: null } });
          tx.delete(studioHeadPath(OWNER, w.productionId));
          tx.set(studioCommissionPath(w.address), { format: STUDIO_COMMISSION_FORMAT, commission: {
            schemaVersion: 1, productionId: w.productionId, title: "Audio", form: "podcast", medium: "audio", story: "factual essay",
            container: "episode", ask: "Record a conversation.", createdAt: new Date(NOW).toISOString(), createdBy: PERSON,
          } });
        });
        expect((await request(port, "GET", `${base}/review-media/${id}`, w.owner)).status).toBe(200);
        const get = w.db.get.bind(w.db);
        let withdrawn = false;
        const read = spyOn(w.db, "get").mockImplementation(async <T>(path: string): Promise<T | null> => {
          const value = await get<T>(path);
          if (!withdrawn && path === `${hostedProductionPath(OWNER, w.productionId)}/reviewMedia/${id}`) {
            withdrawn = true;
            await w.db.transaction(async (tx) => {
              tx.create(studioRightsHistoryPath(OWNER, layer, grant.useId, 1), grant);
              tx.set(studioRightsPath(OWNER, layer, grant.useId), { ...grant, status: "withdrawn", withdrawnAt: new Date(NOW).toISOString(), withdrawnBy: PERSON });
            });
          }
          return value;
        });
        try {
          expect((await request(port, "GET", `${base}/review-media/${id}`, w.owner)).status).toBe(200);
          expect(withdrawn).toBe(true);
        } finally { read.mockRestore(); }
      });
    } finally {
      if (original === undefined) Reflect.deleteProperty(STUDIO_STAGE_MODULES.brief, "reviewSource");
      else Object.defineProperty(STUDIO_STAGE_MODULES.brief, "reviewSource", original);
      if (originalMade !== undefined) Object.defineProperty(STUDIO_STAGE_MODULES.brief, "made", originalMade);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a review source prepared before a hold cannot enqueue after Resume", async () => {
    const w = await world(), dir = await mkdtemp(join(tmpdir(), "review-route-epoch-"));
    const original = Object.getOwnPropertyDescriptor(STUDIO_STAGE_MODULES.brief, "reviewSource");
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    try {
      const fixture: unknown = JSON.parse(readFileSync(new URL("../../../contracts/studio/review-media/valid-source-cut.json", import.meta.url), "utf8"));
      const parsed = validateReviewSource(fixture);
      if (!parsed.valid) throw new Error("invalid review source fixture");
      const source = { ...parsed.value, productionId: w.productionId, stageId: "brief" as const, version: 1 };
      const driver = new MemoryGcsStorageDriver(), starts: string[] = [];
      const media = {
        store: createStudioMediaStore({ db: w.db, bucket: "route-fixture", driver, cacheDir: dir, clock: () => NOW, probe: async () => ({ durationSeconds: 6 }) }),
        tool: null, jobs: { async start(target: { readonly id: string }) { starts.push(target.id); return true; } }, async notify() { }
      };
      const rt = { ...w.rt, media };
      const view = await readStudioStageView(rt, w.address, PERSON, "brief", options);
      let blocked = true;
      Object.defineProperty(STUDIO_STAGE_MODULES.brief, "reviewSource", {
        configurable: true, value: async () => {
          if (blocked) { entered.resolve(); await release.promise; }
          return source;
        }
      });
      await withServer(w.deps, [studioReviewRoutes(rt)], async (port) => {
        const url = `${baseOf(w.productionId)}/review-media`;
        const old = request(port, "POST", url, w.owner, { viewDigest: view.viewDigest });
        await entered.promise;
        const holdId = "00000000-0000-4000-8000-000000000051";
        await w.db.transaction(async (tx) => {
          tx.set(studioResumeHoldPath(w.address), {
            format: "studio-resume-hold-v1", holdId, archivedAt: new Date(NOW).toISOString(), archivedBy: PERSON,
            source: { kind: "legacy_archive_entry" }, state: "released",
            release: { previewDigest: `sha256:${"0".repeat(64)}`, at: new Date(NOW).toISOString(), by: PERSON }, wake: "pending",
          });
        });
        blocked = false; release.resolve();
        const refused = await old;
        expect(refused.status).toBe(409);
        expect(JSON.parse(refused.body).error).toBe("production_changed");
        expect(starts).toEqual([]);
        expect(await readStudioReviewWorkIndex(w.db, w.address)).toEqual([]);
        expect(await driver.list("route-fixture", { prefix: "review-staging/", limit: 100 })).toEqual([]);
        const fresh = await request(port, "POST", url, w.owner, { viewDigest: view.viewDigest });
        expect(fresh.status).toBe(200);
        expect(starts).toHaveLength(1);
        expect(await readStudioReviewWorkIndex(w.db, w.address)).toHaveLength(1);
      });
    } finally {
      release.resolve();
      if (original === undefined) Reflect.deleteProperty(STUDIO_STAGE_MODULES.brief, "reviewSource");
      else Object.defineProperty(STUDIO_STAGE_MODULES.brief, "reviewSource", original);
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("a member requests only an eligible timeline and never starts a hidden previous version", async () => {
    const w = await world();
    const screener = await w.member(SCREENER, "screener");
    const dir = await mkdtemp(join(tmpdir(), "studio-member-review-media-"));
    const original = Object.getOwnPropertyDescriptor(STUDIO_STAGE_MODULES.screening, "reviewSource");
    const originalMade = Object.getOwnPropertyDescriptor(STUDIO_STAGE_MODULES.screening, "made");
    try {
      const fixture: unknown = JSON.parse(readFileSync(new URL("../../../contracts/studio/review-media/valid-source-cut.json", import.meta.url), "utf8"));
      const parsed = validateReviewSource(fixture);
      if (!parsed.valid) throw new Error("invalid review source fixture");
      const source = { ...parsed.value, productionId: w.productionId, stageId: "screening" as const, version: 2 };
      const sourceDigest = studioDigest(source);
      const id = `rm_${createHash("sha256").update(`${REVIEW_PROFILE_ID}\n${sourceDigest}`).digest("hex").slice(0, 40)}`;
      const timelineDigest = studioDigest("visible timeline"), videoDigest = studioDigest("visible video");
      const root = hostedProductionPath(OWNER, w.productionId);
      const state = {
        schemaVersion: 1, state: "finished", attempt: 1, runner: null, leaseUntil: null, updatedAt: new Date(NOW).toISOString(), failure: null,
        outputs: {
          rate: 30, frames: 30, timeline: { digest: timelineDigest, bytes: 100 },
          proxies: [{ key: "DEFAULT_MEDIA", digest: videoDigest, bytes: 100, mediaType: "video/mp4", frames: 30, width: 320, height: 180, audio: true, keyframeInterval: 15, bFrames: 0, moovFirst: true }],
          windows: [], tool: { name: "ffmpeg", version: "fixture" }, preview: null, strip: null
        },
      };
      await w.db.transaction(async (tx) => {
        tx.create(`${root}/reviewMedia/${id}`, { schemaVersion: 1, id, productionId: w.productionId, stageId: "screening", version: 2, sourceDigest, profile: REVIEW_PROFILE_ID, requestedAt: new Date(NOW).toISOString(), requestedBy: null });
        tx.create(`${root}/reviewMedia/${id}/state/current`, state);
        tx.create(studioStageNotePath(w.address, "screening", "note_hidden_v1"), {
          schemaVersion: 1, id: "note_hidden_v1", productionId: w.productionId, stageId: "screening",
          madeOn: { version: 1, bindingDigest: sourceDigest },
          anchor: { kind: "timeline", start: 12, duration: 2, rate: 24, track: "V1", trackLabel: "PRIVATE TRACK V1", item: "private", itemLabel: "PRIVATE SHOT V1" },
          author: PERSON, body: "PRIVATE HIDDEN VERSION ONE NOTE", createdAt: new Date(NOW).toISOString(),
        });
        tx.create(studioStageNotesHeadPath(w.address, "screening"), {
          format: STUDIO_STAGE_NOTE_HEAD_FORMAT, productionId: w.productionId, stageId: "screening",
          notes: [{ id: "note_hidden_v1", answer: false, withdrawal: false }],
        });
        tx.create(`${root}/reviewMediaIndex/screening/versions/${String(2).padStart(20, "0")}`, { schemaVersion: 1, id });
      });
      const binding = { artifactDigest: sourceDigest, inputDigest: sourceDigest, rubricDigest: sourceDigest, configDigest: sourceDigest, controlDigest: sourceDigest, implementationDigest: sourceDigest };
      await openStudioReviewVersion(w.db, w.address, {
        stage: "screening", subject: { kind: "production" }, binding,
        eligibleReviewersByRole: { screener: [{ kind: "person", accountId: SCREENER }] },
        viewingDigests: [timelineDigest, videoDigest].sort(), workingDocumentsShown: [], openedAtProductionRevision: 0
      }, { clock: () => NOW });
      const ref = (digest: string, kind: "timeline" | "video") => studioMediaRef({ productionId: w.productionId, stageId: "screening", artifactId: id, revision: 2, digest, kind });
      const target = studioReviewTargetUrl(videoDigest, "video/mp4");
      let current = 2;
      Object.defineProperty(STUDIO_STAGE_MODULES.screening, "made", {
        configurable: true, value: async () => ({
          kind: "player", madeBy: { maker: { kind: "system", label: "Studio" }, at: new Date(NOW).toISOString() },
          player: {
            stageId: "screening", title: "Screening", emphasize: [], shotDetails: false, pins: [], state: current === 2 ? "ready" : "missing", line: "", records: [], current, focus: "screening", range: null,
            timelines: [{ version: 2, label: "Current", otio: ref(timelineDigest, "timeline"), media: { [target]: ref(videoDigest, "video") } }]
          }, blocks: [],
        })
      });
      const calls: number[] = [], starts: string[] = [];
      Object.defineProperty(STUDIO_STAGE_MODULES.screening, "reviewSource", {
        configurable: true, value: async (_rt: unknown, _address: unknown, version: number) => {
          calls.push(version); return { ...source, version };
        }
      });
      const store = createStudioMediaStore({ db: w.db, bucket: "member-review-media", driver: new MemoryGcsStorageDriver(), cacheDir: dir, probe: async () => ({ durationSeconds: 6 }) });
      const rt = { ...w.rt, media: { store, tool: null, jobs: { async start(target: { readonly id: string }) { starts.push(target.id); return true; } }, async notify() { } } };
      await withServer(w.deps, [studioReviewRoutes(rt)], async (port) => {
        const view = await readScopedStudioStageView(rt, screener.access, "screening", options, async () => []);
        expect(view.made.kind).toBe("player");
        const hiddenAnswer = await request(port, "POST", `${baseOf(w.productionId, "screening")}/notes/note_hidden_v1/answer`,
          screener.session, { viewDigest: view.viewDigest, body: "Trying to answer." });
        expectError(hiddenAnswer, 404, "not_found");
        expect(await w.db.get(studioStageNoteAnswerPath(w.address, "screening", "note_hidden_v1"))).toBeNull();
        const response = await request(port, "POST", `${baseOf(w.productionId, "screening")}/review-media`, screener.session, { viewDigest: view.viewDigest });
        expect(response.status).toBe(200);
        expect(calls).toEqual([2]);
        expect(JSON.parse(response.body)).toEqual({ ids: [id], started: false });
        expect(starts).toEqual([]);
        expect(await w.db.get(`${root}/reviewMediaIndex/screening/versions/${String(1).padStart(20, "0")}`)).toBeNull();

        // A newer owner copy has no review media yet. The member still sees v2, but cannot write from the old page.
        current = 3;
        const moved = await readScopedStudioStageView(rt, screener.access, "screening", options, async () => []);
        expect(moved).toEqual({ ...view, viewDigest: moved.viewDigest });
        const notes = await readStageNotesHead(w.db, w.address, "screening");
        await expect(studioPinStageNote(rt, w.address, {
          person: screener.access.person, access: screener.access, ownerAgentGrants: async () => [],
          stageId: "screening", viewDigest: view.viewDigest, body: "This cut needs a trim.", expectedEpoch: null,
        }, options)).rejects.toMatchObject({ code: "view_changed" });
        expect(await readStageNotesHead(w.db, w.address, "screening")).toEqual(notes);
        expectError(await request(port, "POST", `${baseOf(w.productionId, "screening")}/review-media`, screener.session,
          { viewDigest: view.viewDigest }), 409, "view_changed");
        expect(calls).toEqual([2]);
        expect(starts).toEqual([]);
        current = 2;
        for (const path of [baseOf(w.productionId, "screening"), `/api/studio/productions/${w.productionId}/notes-calls`]) {
          const memberResponse = await request(port, "GET", path, screener.session);
          expect(memberResponse.status).toBe(200);
          expect(memberResponse.body).not.toContain("PRIVATE HIDDEN VERSION ONE NOTE");
          expect(memberResponse.body).not.toContain("PRIVATE TRACK V1");
          expect(memberResponse.body).not.toContain("note_hidden_v1");
        }
        const ownerNotes = await request(port, "GET", `/api/studio/productions/${w.productionId}/notes-calls`, w.owner);
        expect(ownerNotes.status).toBe(200);
        expect(ownerNotes.body).toContain("PRIVATE HIDDEN VERSION ONE NOTE");
        const outsider = await w.member(OUTSIDER, "screener");
        for (const path of [baseOf(w.productionId, "screening"), `/api/studio/productions/${w.productionId}/notes-calls`]) {
          const noEligible = await request(port, "GET", path, outsider.session);
          expect(noEligible.status).toBe(200);
          expect(noEligible.body).not.toContain("PRIVATE HIDDEN VERSION ONE NOTE");
          expect(noEligible.body).not.toContain("PRIVATE TRACK V1");
          expect(noEligible.body).not.toContain("note_hidden_v1");
        }
        const outsiderView = await readScopedStudioStageView(rt, outsider.access, "screening", options, async () => []);
        expect(outsiderView.made.kind).toBe("nothing");
        const previousCalls = [...calls];
        expectError(await request(port, "POST", `${baseOf(w.productionId, "screening")}/review-media`, outsider.session,
          { viewDigest: outsiderView.viewDigest }), 404, "not_found");
        expect(calls).toEqual(previousCalls);
        expect(starts).toEqual([]);
      });
    } finally {
      if (original === undefined) Reflect.deleteProperty(STUDIO_STAGE_MODULES.screening, "reviewSource");
      else Object.defineProperty(STUDIO_STAGE_MODULES.screening, "reviewSource", original);
      if (originalMade !== undefined) Object.defineProperty(STUDIO_STAGE_MODULES.screening, "made", originalMade);
      await rm(dir, { recursive: true, force: true });
    }
  });
});
