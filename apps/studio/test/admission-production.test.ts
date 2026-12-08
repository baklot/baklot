import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import taskFixture from "../../../contracts/studio/agent-task/valid-pages.json";
import { studioAgentTaskSchema } from "../../../packages/core/src/studio/agent-task.ts";
import { agentWorkAvailability } from "../../../packages/pipeline/src/hosted/studio/agent-availability.ts";
import type { StateDatabase, StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { StateValueIntegrityError } from "../../../packages/pipeline/src/hosted/state-values.ts";
import { seedStarterFixture } from "../../../packages/pipeline/test/studio/fixtures/starter-production.ts";
import { TEST_READINESS } from "../proof/archive-readiness-fixture.ts";
import { studioChangeSendIndexPath, studioChangeSendReadinessPath } from "../../../packages/pipeline/src/hosted/studio/change-send-index.ts";
import { studioChangeSendPath } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { isStudioProductionArchived, studioArchivedPath } from "../../../packages/pipeline/src/hosted/studio/production-listing.ts";
import { studioRuntimeOf } from "../server/app.ts";
import { readIdentity } from "../server/identity.ts";
import { loadSession, sessionPath } from "../server/session.ts";
import { AgentAccessLost, assertAgentAccessCurrent, consentView, decideConsent, revokeAgentGrant, tokenRequest, verifyAccessToken } from "../server/oauth.ts";
import { strictAdmissionDatabase } from "../../../packages/pipeline/src/hosted/studio/admission-reader.ts";
import { assertStudioAccessCurrent, studioAccessFrom, studioAccessOf, StudioAccessRefused } from "../../../packages/pipeline/src/hosted/studio/access.ts";
import { fenceStudioWorkDatabase } from "../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { studioRefreshFencedDatabase } from "../../../packages/pipeline/src/hosted/studio/work-index.ts";
import { changeStudioOwnerRoster } from "../../../packages/pipeline/src/hosted/studio/invitations.ts";
import { initialStudioOwnerRoster, nextStudioOwnerRoster, parseStudioOwnerRoster, STUDIO_OWNER_ROSTER_PATH } from "../../../packages/pipeline/src/hosted/studio/person-admission-state.ts";
import { studioStageNotesHeadPath } from "../../../packages/pipeline/src/hosted/studio/stage-calls.ts";
import { ACCOUNT, OTHER_ACCOUNT, authorizePath, CLIENT_REDIRECT, connectAgent, fieldOf, json, member, parse, registeredClient, requestIdOf, signIn, verifierOf, withServer, type SignedIn } from "./agent-support.ts";
import { commissionBody, loopbackRequest, testDeps, type LoopbackResponse } from "./support.ts";

const UID = "11111111-1111-4111-8111-111111111111";
const OWNER_EMAIL = `${ACCOUNT}@example.test`;
const OTHER_EMAIL = `${OTHER_ACCOUNT}@example.test`;

function request(port: number, session: SignedIn, method: "GET" | "POST", path: string, body?: unknown): Promise<LoopbackResponse> {
  return loopbackRequest(port, { method, path, headers: {
    cookie: session.cookie, ...(method === "POST" ? { origin: "http://localhost:4317", "x-csrf-token": session.csrf, "content-type": "application/json" } : {}),
  }, ...(body === undefined ? {} : { body: json(body) }) });
}

describe("owner admission on mounted production routes", () => {
  test("assistant availability follows the same current grant authority as bearer access", async () => {
    const db = new MemoryStateDatabase();
    const deps = testDeps({ db, databaseUid: UID });
    let owner = await signIn(deps, ACCOUNT);
    await db.transaction(async (tx) => { tx.create(STUDIO_OWNER_ROSTER_PATH, initialStudioOwnerRoster([OWNER_EMAIL])); });
    const rt = studioRuntimeOf(deps);
    const productionId = await seedStarterFixture(rt, ACCOUNT, "assistant-authority", "assistant-authority");
    const address = { accountId: ACCOUNT, productionId };
    const task = studioAgentTaskSchema.parse(taskFixture);
    const availability = (runtime = rt) => agentWorkAvailability(runtime, address, "pages", "make", { taskFor: (stage) => stage === "pages" ? task : null });
    await withServer(deps, [], async (port) => {
      const connect = async () => {
        const client = await registeredClient(port);
        const issued = await connectAgent(port, deps, owner, client, verifierOf());
        const agent = await verifyAccessToken(deps, issued.access);
        if (agent === null) throw new Error("fixture agent was not admitted");
        return agent;
      };
      const stagePath = `/api/studio/productions/${productionId}/stages/pages`;
      const initial = await request(port, owner, "GET", stagePath);
      expect(initial.status).toBe(200);
      expect((await request(port, owner, "POST", `${stagePath}/notes`, { viewDigest: fieldOf(parse(initial), "viewDigest"), body: "Revise this script." })).status).toBe(200);
      const annotated = await request(port, owner, "GET", stagePath);
      expect((await request(port, owner, "POST", `${stagePath}/calls`, { viewDigest: fieldOf(parse(annotated), "viewDigest"), call: "send_back" })).status).toBe(200);
      const first = await connect();
      expect((await availability()).state).toBe("ready");
      const connectedView = await request(port, owner, "GET", stagePath);
      expect(connectedView.status).toBe(200);
      expect(fieldOf(member(parse(connectedView), "call"), "line")).toContain("Waiting for ");
      await revokeAgentGrant(deps, ACCOUNT, first.grantId);
      expect((await availability()).state).toBe("needs_executor");
      const revokedView = await request(port, owner, "GET", stagePath);
      expect(revokedView.status).toBe(200);
      expect(fieldOf(member(parse(revokedView), "call"), "line")).toContain("Connect an assistant");
      await connect();
      expect((await availability()).state).toBe("ready");
      await changeStudioOwnerRoster(db, { expectedRevision: 1, owners: [] });
      await changeStudioOwnerRoster(db, { expectedRevision: 2, owners: [OWNER_EMAIL] });
      expect((await availability()).state).toBe("needs_executor");
      owner = await signIn(deps, ACCOUNT);
      const reenteredView = await request(port, owner, "GET", stagePath);
      expect(reenteredView.status).toBe(200);
      expect(fieldOf(member(parse(reenteredView), "call"), "line")).toContain("Connect an assistant");
      await connect();
      expect((await availability()).state).toBe("ready");
      expect((await availability(studioRuntimeOf({ ...deps, databaseUid: "22222222-2222-4222-8222-222222222222" }))).state).toBe("needs_executor");
    });
  });

  test("removing the last owner basis invalidates dormant sessions through readmission", async () => {
    const db = new MemoryStateDatabase();
    const deps = testDeps({ db, databaseUid: UID });
    const owner = await signIn(deps, ACCOUNT);
    await db.transaction(async (tx) => { tx.create(STUDIO_OWNER_ROSTER_PATH, initialStudioOwnerRoster([OWNER_EMAIL])); });
    await withServer(deps, [], async (port) => {
      expect((await request(port, owner, "GET", "/auth/session")).status).toBe(200);
      await changeStudioOwnerRoster(db, { expectedRevision: 1, owners: [] });
      expect((await db.get<{ admissionGeneration: number }>(`studioAccounts/${ACCOUNT}`))?.admissionGeneration).toBe(2);
      const unchanged = db.exportDocuments();
      await expect(changeStudioOwnerRoster(db, { expectedRevision: 1, owners: [OWNER_EMAIL] })).rejects.toThrow("studio owner roster changed");
      expect(db.exportDocuments()).toEqual(unchanged);
      await changeStudioOwnerRoster(db, { expectedRevision: 2, owners: [OWNER_EMAIL] });
      expect((await request(port, owner, "GET", "/auth/session")).status).toBe(401);
      const fresh = await signIn(deps, ACCOUNT);
      expect((await request(port, fresh, "GET", "/auth/session")).status).toBe(200);
    });
  });

  test("a session sees one owner-roster snapshot when removal races its read", async () => {
    const db = new MemoryStateDatabase();
    const deps = testDeps({ db, databaseUid: UID });
    const session = await signIn(deps, ACCOUNT);
    await db.transaction(async (tx) => { tx.create(STUDIO_OWNER_ROSTER_PATH, initialStudioOwnerRoster([OWNER_EMAIL])); });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let pause = true;
    const wrapped: StateDatabase = {
      get: db.get.bind(db), listActions: db.listActions.bind(db),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction((tx) => body({
        ...tx, get: async <V>(path: string) => {
          const value = await tx.get<V>(path);
          if (pause && path === STUDIO_OWNER_ROSTER_PATH) {
            pause = false;
            entered.resolve();
            await release.promise;
          }
          return value;
        },
      })),
    };
    const loading = loadSession({ ...deps, db: wrapped }, session.token, deps.clock.now());
    await entered.promise;
    const removal = db.transaction(async (tx) => {
      const roster = parseStudioOwnerRoster(await tx.get(STUDIO_OWNER_ROSTER_PATH));
      tx.set(STUDIO_OWNER_ROSTER_PATH, nextStudioOwnerRoster(roster, []));
    });
    release.resolve();
    expect((await loading)?.standing).toBe("owner");
    await removal;
    expect(await loadSession({ ...deps, db: wrapped }, session.token, deps.clock.now())).toBeNull();
  });

  test("an unavailable roster refuses a session without revoking it", async () => {
    const db = new MemoryStateDatabase();
    const deps = testDeps({ db, databaseUid: UID });
    const session = await signIn(deps, ACCOUNT);
    const before = await db.get(sessionPath(session.token));
    await withServer(deps, [], async (port) => {
      const refused = await request(port, session, "GET", "/auth/session");
      expect(refused.status).toBe(500);
      expect(await db.get(sessionPath(session.token))).toEqual(before);
    });
  });

  test("withdrawing the last invitation ends dormant sessions even after readmission", async () => {
    const db = new MemoryStateDatabase();
    const deps = testDeps({ db, databaseUid: UID });
    const firstOwner = await signIn(deps, ACCOUNT);
    const secondOwner = await signIn(deps, OTHER_ACCOUNT);
    await db.transaction(async (tx) => { tx.create(STUDIO_OWNER_ROSTER_PATH, initialStudioOwnerRoster([OWNER_EMAIL, OTHER_EMAIL])); });
    await withServer(deps, [], async (port) => {
      const make = async (session: SignedIn, token: string) => {
        const response = await request(port, session, "POST", "/api/studio/productions", commissionBody(token, token));
        expect(response.status).toBe(200);
        return fieldOf(parse(response), "productionId");
      };
      const first = await make(firstOwner, "member-first");
      const second = await make(secondOwner, "member-second");
      const email = "member@example.test";
      const invite = async (session: SignedIn, id: string) => {
        const response = await request(port, session, "POST", `/api/studio/productions/${id}/invitations`, { email, role: "approver" });
        expect(response.status).toBe(200);
        return fieldOf(parse(response), "invitationId");
      };
      const firstInvite = await invite(firstOwner, first);
      const secondInvite = await invite(secondOwner, second);
      const accountId = await readIdentity(db, email);
      if (accountId === null) throw new Error("invited account missing");
      const member = await signIn(deps, accountId, { listed: false });
      expect((await request(port, member, "GET", "/auth/session")).status).toBe(200);
      const withdraw = (session: SignedIn, id: string, invitationId: string) =>
        request(port, session, "POST", `/api/studio/productions/${id}/invitations/${invitationId}/withdraw`, {});
      expect((await withdraw(firstOwner, first, firstInvite)).status).toBe(200);
      expect((await request(port, member, "GET", "/auth/session")).status).toBe(200);
      expect((await db.get<{ admissionGeneration: number }>(`studioAccounts/${accountId}`))?.admissionGeneration).toBe(1);
      expect((await withdraw(secondOwner, second, secondInvite)).status).toBe(200);
      expect((await db.get<{ admissionGeneration: number }>(`studioAccounts/${accountId}`))?.admissionGeneration).toBe(2);
      await invite(firstOwner, first);
      expect((await request(port, member, "GET", "/auth/session")).status).toBe(401);
      const fresh = await signIn(deps, accountId, { listed: false });
      expect((await request(port, fresh, "GET", "/auth/session")).status).toBe(200);
    });
  });

  test("archiving the last invited production ends a dormant session after restore", async () => {
    const db = new MemoryStateDatabase();
    const deps = testDeps({ db, databaseUid: UID, testOnlySimulatedHoldWriterCutover: async () => true });
    const firstOwner = await signIn(deps, ACCOUNT);
    const secondOwner = await signIn(deps, OTHER_ACCOUNT);
    await db.transaction(async (tx) => { tx.create(STUDIO_OWNER_ROSTER_PATH, initialStudioOwnerRoster([OWNER_EMAIL, OTHER_EMAIL])); });
    await withServer(deps, [], async (port) => {
      const make = async (session: SignedIn, token: string) => {
        const response = await request(port, session, "POST", "/api/studio/productions", commissionBody(token, token));
        expect(response.status).toBe(200);
        return fieldOf(parse(response), "productionId");
      };
      const first = await make(firstOwner, "archive-first");
      const second = await make(secondOwner, "archive-second");
      const email = "archive-member@example.test";
      for (const [session, id] of [[firstOwner, first], [secondOwner, second]] as const) {
        const invited = await request(port, session, "POST", `/api/studio/productions/${id}/invitations`, { email, role: "approver" });
        expect(invited.status).toBe(200);
      }
      const accountId = await readIdentity(db, email);
      if (accountId === null) throw new Error("invited account missing");
      const member = await signIn(deps, accountId, { listed: false });
      expect((await request(port, member, "GET", "/auth/session")).status).toBe(200);
      await db.transaction(async (tx) => {
        tx.set(studioChangeSendReadinessPath({ accountId: ACCOUNT, productionId: first }), TEST_READINESS);
        tx.set(studioChangeSendReadinessPath({ accountId: OTHER_ACCOUNT, productionId: second }), TEST_READINESS);
      });
      const firstArchive = await request(port, firstOwner, "POST", `/api/studio/productions/${first}/archive`, {});
      if (firstArchive.status !== 200) throw new Error(`first archive refused: ${firstArchive.status} ${firstArchive.body}`);
      expect((await request(port, member, "GET", "/auth/session")).status).toBe(200);
      expect((await db.get<{ admissionGeneration: number }>(`studioAccounts/${accountId}`))?.admissionGeneration).toBe(1);
      const secondArchive = await request(port, secondOwner, "POST", `/api/studio/productions/${second}/archive`, {});
      if (secondArchive.status !== 200) throw new Error(`second archive refused: ${secondArchive.status} ${secondArchive.body}`);
      expect((await db.get<{ admissionGeneration: number }>(`studioAccounts/${accountId}`))?.admissionGeneration).toBe(2);
      expect((await request(port, firstOwner, "POST", `/api/studio/productions/${first}/restore`, {})).status).toBe(200);
      expect((await request(port, member, "GET", "/auth/session")).status).toBe(401);
      const fresh = await signIn(deps, accountId, { listed: false });
      expect((await request(port, fresh, "GET", "/auth/session")).status).toBe(200);
    });
  });

  test("archive batches stale sends without splitting admission loss from visibility", async () => {
    class ArchiveDatabase extends MemoryStateDatabase {
      archiveWrites: string[] = [];
      override async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
        const writes: string[] = [];
        const result = await super.transaction((tx) => body({
          ...tx,
          create: (path, value) => { writes.push(path); tx.create(path, value); },
          set: (path, value) => { writes.push(path); tx.set(path, value); },
          delete: (path) => { writes.push(path); tx.delete(path); },
        }));
        if (writes.includes(studioArchivedPath(ACCOUNT))) this.archiveWrites = writes;
        return result;
      }
    }
    const db = new ArchiveDatabase();
    const deps = testDeps({ db, databaseUid: UID, testOnlySimulatedHoldWriterCutover: async () => true });
    const owner = await signIn(deps, ACCOUNT);
    await db.transaction(async (tx) => { tx.create(STUDIO_OWNER_ROSTER_PATH, initialStudioOwnerRoster([OWNER_EMAIL])); });
    await withServer(deps, [], async (port) => {
      const created = await request(port, owner, "POST", "/api/studio/productions", commissionBody("Archive batch", "archive-batch"));
      expect(created.status).toBe(200);
      const productionId = fieldOf(parse(created), "productionId");
      const accounts: string[] = [];
      for (let index = 0; index < 20; index++) {
        const email = `archive-${index}@example.test`;
        const invited = await request(port, owner, "POST", `/api/studio/productions/${productionId}/invitations`, { email, role: "approver" });
        expect(invited.status).toBe(200);
        const accountId = await readIdentity(db, email);
        if (accountId === null) throw new Error("invited account missing");
        accounts.push(accountId);
      }
      const address = { accountId: ACCOUNT, productionId };
      const requestIds = Array.from({ length: 44 }, (_, index) => `req_archive_${index}`);
      await db.transaction(async (tx) => {
        tx.set(studioChangeSendReadinessPath(address), TEST_READINESS);
        tx.set(studioChangeSendIndexPath(address), { format: "studio-change-send-index-v1", requestIds });
        for (const id of requestIds) tx.set(studioChangeSendPath(ACCOUNT, productionId, id), { format: "studio-change-request-sent-v1", state: "sending", claimId: "expired", expiresAtMs: deps.clock.now() - 60_000 });
      });
      const archived = await request(port, owner, "POST", `/api/studio/productions/${productionId}/archive`, {});
      if (archived.status !== 200) throw new Error(`archive refused: ${archived.status} ${archived.body}`);
      expect(await isStudioProductionArchived(db, address)).toBe(true);
      for (const accountId of accounts) {
        expect((await db.get<{ admissionGeneration: number }>(`studioAccounts/${accountId}`))?.admissionGeneration).toBe(2);
        expect(db.archiveWrites).toContain(`studioAccounts/${accountId}`);
      }
    });
  });

  test("a former owner keeps an unrelated invitation but cannot read or write their former production", async () => {
    const db = new MemoryStateDatabase();
    const deps = testDeps({ db, databaseUid: UID });
    const owner = await signIn(deps, ACCOUNT);
    const other = await signIn(deps, OTHER_ACCOUNT);
    await db.transaction(async (tx) => {
      const first = await tx.get<Record<string, unknown>>(`studioAccounts/${ACCOUNT}`);
      const second = await tx.get<Record<string, unknown>>(`studioAccounts/${OTHER_ACCOUNT}`);
      if (first === null || second === null) throw new Error("fixture accounts missing");
      tx.set(`studioAccounts/${ACCOUNT}`, { ...first, admissionGeneration: 1 });
      tx.set(`studioAccounts/${OTHER_ACCOUNT}`, { ...second, admissionGeneration: 1 });
      tx.create(STUDIO_OWNER_ROSTER_PATH, initialStudioOwnerRoster([OWNER_EMAIL, OTHER_EMAIL]));
    });
    await withServer(deps, [], async (port) => {
      const make = async (session: SignedIn, token: string) => {
        const response = await request(port, session, "POST", "/api/studio/productions", commissionBody(token, token));
        expect(response.status).toBe(200);
        return fieldOf(parse(response), "productionId");
      };
      const ownId = await seedStarterFixture(studioRuntimeOf(deps), ACCOUNT, "own-film", "own-film");
      const invitedId = await make(other, "invited-film");
      const invitation = await request(port, other, "POST", `/api/studio/productions/${invitedId}/invitations`, { email: OWNER_EMAIL, role: "approver" });
      expect(invitation.status).toBe(200);
      const clientId = await registeredClient(port);
      const connected = await connectAgent(port, deps, owner, clientId, verifierOf());
      const agentOf = async (id: string) => {
        const response = await request(port, owner, "GET", "/api/studio/account/agents");
        expect(response.status).toBe(200);
        const rows = member(parse(response), "agents");
        if (!Array.isArray(rows)) throw new Error("connected agents missing");
        const row: unknown = rows.find((candidate: unknown) => member(candidate, "clientId") === id);
        if (row === undefined) throw new Error("agent absent from connected view");
        return row;
      };
      expect(fieldOf(await agentOf(clientId), "status")).toBe("connected");
      const authenticated = await verifyAccessToken(deps, connected.access);
      expect(authenticated).not.toBeNull();
      if (authenticated === null) throw new Error("agent was not admitted");
      await db.transaction((tx) => assertAgentAccessCurrent(tx, authenticated, deps.clock.now()));
      const spare = await signIn(deps, ACCOUNT);
      expect((await request(port, spare, "POST", "/auth/sign-out", {})).status).toBe(200);
      expect(await verifyAccessToken(deps, connected.access)).not.toBeNull();
      const pendingClient = await registeredClient(port);
      const verifier = verifierOf();
      const authorize = await request(port, owner, "GET", authorizePath(pendingClient, verifier));
      const requestId = requestIdOf(authorize.headers.location);
      const consent = await request(port, owner, "POST", `/oauth/consent/${requestId}`, { decision: "allow" });
      const code = new URL(fieldOf(parse(consent), "redirect")).searchParams.get("code");
      if (code === null) throw new Error("no authorization code");
      const exchange = new URLSearchParams({ grant_type: "authorization_code", code, client_id: pendingClient, redirect_uri: CLIENT_REDIRECT, code_verifier: verifier });
      const refresh = new URLSearchParams({ grant_type: "refresh_token", refresh_token: connected.refresh, client_id: clientId });
      const unapprovedClient = await registeredClient(port);
      const unapproved = await request(port, owner, "GET", authorizePath(unapprovedClient, verifierOf()));
      const unapprovedId = requestIdOf(unapproved.headers.location);
      const brokenDb = MemoryStateDatabase.fromDocuments(db.exportDocuments());
      await brokenDb.transaction(async (tx) => { tx.delete(STUDIO_OWNER_ROSTER_PATH); });
      const unchanged = brokenDb.exportDocuments();
      await expect(verifyAccessToken({ ...deps, db: brokenDb }, connected.access)).rejects.toBeInstanceOf(StateValueIntegrityError);
      expect(brokenDb.exportDocuments()).toEqual(unchanged);
      const ownRoot = `/api/studio/productions/${ownId}`;
      expect((await request(port, owner, "GET", ownRoot)).status).toBe(200);
      const stage = await request(port, owner, "GET", `${ownRoot}/stages/pages`);
      expect(stage.status).toBe(200);
      const viewDigest = fieldOf(parse(stage), "viewDigest");
      const saved = await request(port, owner, "POST", `${ownRoot}/stages/pages/notes`, { viewDigest, body: "Keep this note." });
      if (saved.status !== 200) throw new Error(`note refused: ${saved.status} ${saved.body}; stage ${stage.body}`);
      const address = { accountId: ACCOUNT, productionId: ownId };
      const oldAccess = await studioAccessOf(strictAdmissionDatabase(db), { accountId: ACCOUNT, email: OWNER_EMAIL }, ownId);
      const savedHead = await db.get(studioStageNotesHeadPath(address, "pages"));
      expect(savedHead).not.toBeNull();
      await changeStudioOwnerRoster(db, { expectedRevision: 1, owners: [OTHER_EMAIL] });
      expect((await db.get<{ admissionGeneration: number }>(`studioAccounts/${ACCOUNT}`))?.admissionGeneration).toBe(1);
      const strict = strictAdmissionDatabase(db);
      const workFence = (await fenceStudioWorkDatabase(strict, address)).db;
      const refreshFence = studioRefreshFencedDatabase(strict, async () => true);
      for (const reader of [strict, workFence, refreshFence]) {
        await expect(studioAccessFrom(reader, { accountId: ACCOUNT, email: OWNER_EMAIL }, ownId)).rejects.toBeInstanceOf(StudioAccessRefused);
      }
      expect((await request(port, owner, "GET", ownRoot)).status).toBe(404);
      expect(await verifyAccessToken(deps, connected.access)).toBeNull();
      await expect(consentView(deps, unapprovedId, ACCOUNT)).rejects.toMatchObject({ code: "not_found" });
      await expect(decideConsent(deps, unapprovedId, ACCOUNT, "allow")).rejects.toMatchObject({ code: "access_denied" });
      await expect(db.transaction((tx) => assertAgentAccessCurrent(tx, authenticated, deps.clock.now()))).rejects.toBeInstanceOf(AgentAccessLost);
      const tokensBefore = [...db.exportDocuments().keys()].filter((path) => path.startsWith("studioAgentTokens/")).length;
      await expect(tokenRequest(deps, exchange)).rejects.toMatchObject({ code: "invalid_grant" });
      await expect(tokenRequest(deps, refresh)).rejects.toMatchObject({ code: "invalid_grant" });
      expect([...db.exportDocuments().keys()].filter((path) => path.startsWith("studioAgentTokens/"))).toHaveLength(tokensBefore);
      expect((await request(port, owner, "GET", `/api/studio/productions/${invitedId}`)).status).toBe(200);
      const denied = await request(port, owner, "POST", `${ownRoot}/stages/pages/notes`, { viewDigest, body: "Must not be saved." });
      expect(denied.status).toBe(404);
      expect(await db.get(studioStageNotesHeadPath(address, "pages"))).toEqual(savedHead);
      await expect(db.transaction((tx) => assertStudioAccessCurrent(tx, oldAccess))).rejects.toBeInstanceOf(StudioAccessRefused);
      await changeStudioOwnerRoster(db, { expectedRevision: 2, owners: [OWNER_EMAIL, OTHER_EMAIL] });
      await expect(db.transaction((tx) => assertStudioAccessCurrent(tx, oldAccess))).rejects.toBeInstanceOf(StudioAccessRefused);
      expect(await verifyAccessToken(deps, connected.access)).toBeNull();
      await expect(tokenRequest(deps, refresh)).rejects.toMatchObject({ code: "invalid_grant" });
      expect((await request(port, owner, "GET", ownRoot)).status).toBe(200);
      const staleAgent = await agentOf(clientId);
      expect(fieldOf(staleAgent, "status")).toBe("reconnect_required");
      const reapprovedClient = await registeredClient(port);
      const reapproved = await connectAgent(port, deps, owner, reapprovedClient, verifierOf());
      expect(await verifyAccessToken(deps, reapproved.access)).not.toBeNull();
      expect(fieldOf(await agentOf(reapprovedClient), "status")).toBe("connected");
      const revoke = member(staleAgent, "revoke");
      if (revoke === null || revoke === undefined) throw new Error("stale grant cannot be revoked");
      expect((await request(port, owner, "POST", fieldOf(revoke, "path"), {})).status).toBe(200);
      expect(fieldOf(await agentOf(clientId), "status")).toBe("revoked");
      // Model the generation that a coordinated admission-loss writer will commit; that writer is not exercised here.
      await db.transaction(async (tx) => {
        const account = await tx.get<Record<string, unknown>>(`studioAccounts/${ACCOUNT}`);
        if (account === null) throw new Error("fixture account missing");
        tx.set(`studioAccounts/${ACCOUNT}`, { ...account, admissionGeneration: 2 });
      });
      expect((await request(port, owner, "GET", "/auth/session")).status).toBe(401);
      expect(await verifyAccessToken(deps, reapproved.access)).toBeNull();
      const fresh = await signIn(deps, ACCOUNT);
      expect((await request(port, fresh, "GET", "/auth/session")).status).toBe(200);
    });
  });
});
