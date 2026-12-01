import { describe, expect, spyOn, test } from "bun:test";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { hostedProductionPath, ProductionRepository, type StateDatabase, type StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { studioPolicyPath, type StudioRuntime } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { studioInvitationAdmits, studioInvitationIndexPath, studioInviteeIndexPath, withdrawStudioInvitation } from "../../../packages/pipeline/src/hosted/studio/invitations.ts";
import { studioStarterPolicy } from "../../../packages/pipeline/src/hosted/studio/starter.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../../packages/pipeline/src/hosted/studio/title.ts";
import { studioRuntimeOf } from "../server/app.ts";
import { readStudioConfig } from "../server/config.ts";
import { createVendorFetchGuard, type StudioServerDeps, type VendorFetchGuard } from "../server/deps.ts";
import { identityPath, resolveAccount } from "../server/identity.ts";
import { invitationMail, reviewReadyMail } from "../server/invitation-mail.ts";
import { createCapturedResend, type CapturedResend } from "../server/mail.ts";
import { authRoutes } from "../server/routes/auth.ts";
import { studioInvitationRoutes } from "../server/routes/invitations.ts";
import { csrfTokenFor, openSession, sessionCookieName } from "../server/session.ts";
import { requestSignInCode, verifySignInCode } from "../server/sign-in.ts";
import { studioStandingOf } from "../server/standing.ts";
import { withServer } from "./agent-support.ts";
import { MAIL_FROM, MAIL_KEY, sessionSetCookie, tokenOf } from "./sign-in-harness.ts";
import { commissionBody, loopbackRequest, testDeps, type LoopbackResponse } from "./support.ts";

const ORIGIN = "http://localhost:4317";
const OWNER = "owner@example.com";
const OTHER_OWNER = "other@example.com";
const INVITEE = "reviewer@example.com";
const TITLE = "The <first> & \"last\" cut";
const START = Date.UTC(2026, 10, 16, 12);

type Session = { cookie: string; csrf: string; accountId: string };

interface World {
  db: MemoryStateDatabase;
  deps: StudioServerDeps;
  rt: StudioRuntime;
  resend: CapturedResend;
  guard: VendorFetchGuard;
  admissionWhenSent: boolean[];
  advance(ms: number): void;
  failMail(): void;
  stallMail(): void;
  releaseMail(): void;
}

function world(): World {
  const db = new MemoryStateDatabase();
  const resend = createCapturedResend();
  const admissionWhenSent: boolean[] = [];
  let now = START;
  let failInvitation = false;
  let stallInvitation = false;
  const stalled = Promise.withResolvers<Response>();
  const guard = createVendorFetchGuard([{
    host: "api.resend.com",
    fetch: async (input, init) => {
      const body = JSON.parse(String(init?.body)) as { subject: string; to: string[] };
      if (body.subject.includes(" invited you to review ")) {
        admissionWhenSent.push(await studioInvitationAdmits(db, body.to[0]!));
        if (stallInvitation) return stalled.promise;
        if (failInvitation) return Response.json({ name: "domain_not_verified" }, { status: 422 });
      }
      return resend.mount.fetch(input, init);
    },
  }]);
  const config = readStudioConfig({ STUDIO_PUBLIC_ORIGIN: ORIGIN, STUDIO_ACCOUNTS: `${OWNER},${OTHER_OWNER}` });
  const deps = testDeps({ db, config, clock: { now: () => now }, vendorFetch: guard.fetch, mail: { from: MAIL_FROM, apiKey: MAIL_KEY } });
  const rt = studioRuntimeOf(deps);
  return {
    db, deps, rt, resend, guard, admissionWhenSent, advance: (ms: number) => { now += ms; },
    failMail: () => { failInvitation = true; }, stallMail: () => { stallInvitation = true; },
    releaseMail: () => { stalled.resolve(Response.json({ id: "released-test-mail" })); }
  };
}

async function request(port: number, method: "GET" | "POST", path: string, session?: Session, json?: unknown,
  extra: Record<string, string> = {}): Promise<LoopbackResponse> {
  const body = json === undefined ? undefined : Buffer.from(JSON.stringify(json));
  return loopbackRequest(port, {
    method, path, headers: {
      ...(method === "POST" ? { origin: ORIGIN } : {}),
      ...(session === undefined ? {} : { cookie: session.cookie, "x-csrf-token": session.csrf }),
      ...(body === undefined ? {} : { "content-type": "application/json", "content-length": String(body.length) }),
      ...extra,
    }, body
  });
}

function parsed(res: LoopbackResponse): Record<string, unknown> {
  return JSON.parse(res.body) as Record<string, unknown>;
}

function field(res: LoopbackResponse, name: string): string {
  const value = parsed(res)[name];
  if (typeof value !== "string") throw new Error(`missing ${name} from ${res.status}: ${res.body}`);
  return value;
}

function errorIs(res: LoopbackResponse, status: number, error: string): void {
  expect(res.status).toBe(status);
  expect(parsed(res)).toEqual({ error });
}

async function eventually(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (condition()) return;
    const turn = Promise.withResolvers<void>();
    setImmediate(turn.resolve);
    await turn.promise;
  }
  throw new Error("expected asynchronous work did not finish");
}

async function codeRequest(port: number, email: string): Promise<LoopbackResponse> {
  return request(port, "POST", "/auth/code", undefined, { email });
}

async function capturedCode(w: World, email: string): Promise<string> {
  await eventually(() => w.resend.messages().some((message) => message.to === email && message.subject === "Your Baklot Studio sign-in code"));
  const mail = w.resend.messages().filter((message) => message.to === email && message.subject === "Your Baklot Studio sign-in code").at(-1);
  const code = mail?.text.match(/\b\d{8}\b/)?.[0];
  if (code === undefined) throw new Error(`no captured code for ${email}`);
  return code;
}

async function verify(port: number, email: string, code: string): Promise<LoopbackResponse> {
  return request(port, "POST", "/auth/verify", undefined, { email, code });
}

async function signedIn(w: World, port: number, email: string): Promise<Session> {
  expect((await codeRequest(port, email)).status).toBe(202);
  const result = await verify(port, email, await capturedCode(w, email));
  expect(result.status).toBe(200);
  const setCookie = sessionSetCookie(result);
  if (setCookie === undefined) throw new Error("session cookie missing");
  const token = tokenOf(setCookie);
  return { cookie: `${sessionCookieName(w.deps.config)}=${token}`, csrf: csrfTokenFor(token), accountId: field(result, "accountId") };
}

async function production(port: number, owner: Session): Promise<string> {
  const response = await request(port, "POST", "/api/studio/productions", owner, commissionBody(TITLE, "invitation-test"));
  expect(response.status).toBe(200);
  return field(response, "productionId");
}

const invitationsPath = (id: string) => `/api/studio/productions/${id}/invitations`;
const withdrawPath = (id: string, invitation: string) => `${invitationsPath(id)}/${invitation}/withdraw`;

async function invite(port: number, owner: Session, id: string, email = INVITEE, role = "approver"): Promise<LoopbackResponse> {
  return request(port, "POST", invitationsPath(id), owner, { email, role });
}

describe("studio invitations", () => {
  test("the invitation commits before mail and the code signs into its minted account", async () => {
    const w = world();
    await withServer(w.deps, [studioInvitationRoutes(w.rt)], async (port) => {
      const owner = await signedIn(w, port, OWNER);
      const id = await production(port, owner);
      const empty = await request(port, "GET", invitationsPath(id), owner);
      expect(parsed(empty)).toEqual({ items: [] });
      const unknown = await codeRequest(port, "uninvited@example.com");
      expect(unknown.status).toBe(202);
      expect(parsed(unknown)).toEqual({ status: "sent" });
      expect(w.resend.messages().filter((mail) => mail.to === "uninvited@example.com")).toHaveLength(0);

      const created = await invite(port, owner, id, " Reviewer@Example.COM ");
      expect(created.status).toBe(200);
      const invitationId = field(created, "invitationId");
      await eventually(() => w.resend.messages().some((item) => item.to === INVITEE));
      expect(w.admissionWhenSent).toEqual([true]);
      const mail = w.resend.messages().find((item) => item.to === INVITEE);
      const url = `${ORIGIN}/signin?next=/studio/${id}`;
      expect(mail?.from).toBe(MAIL_FROM);
      expect(mail?.subject).toBe(`${OWNER} invited you to review ${TITLE}`);
      expect(mail?.text).toContain(`Sign in: ${url}`);
      expect(mail?.html).toContain(`href="${url}"`);
      expect(mail?.inline).toHaveLength(2);
      const listed = await request(port, "GET", invitationsPath(id), owner);
      expect(parsed(listed)).toEqual({ items: [{ id: invitationId, email: INVITEE, role: "approver", createdAt: new Date(START).toISOString(), withdrawn: false }] });

      const issued = await codeRequest(port, INVITEE);
      expect(issued.status).toBe(unknown.status);
      expect(issued.body).toBe(unknown.body);
      const identity = await w.db.get<{ accountId: string }>(identityPath(INVITEE));
      if (identity === null) throw new Error("invitation did not mint an identity");
      const member = await verify(port, INVITEE, await capturedCode(w, INVITEE));
      expect(member.status).toBe(200);
      expect(field(member, "accountId")).toBe(identity.accountId);
      expect(sessionSetCookie(member)).toBeDefined();
      expect(w.guard.refused()).toBe(0);
    });
  });

  test("withdrawal invalidates an outstanding code and stops later code delivery", async () => {
    const w = world();
    await withServer(w.deps, [studioInvitationRoutes(w.rt)], async (port) => {
      const owner = await signedIn(w, port, OWNER);
      const id = await production(port, owner);
      const invitationId = field(await invite(port, owner, id), "invitationId");
      expect((await codeRequest(port, INVITEE)).status).toBe(202);
      const code = await capturedCode(w, INVITEE);
      const withdrawn = await request(port, "POST", withdrawPath(id, invitationId), owner, {});
      expect(withdrawn.status).toBe(200);
      expect(parsed(withdrawn)).toEqual({ invitationId });
      expect(await studioInvitationAdmits(w.db, INVITEE)).toBe(false);
      const oldCode = await verify(port, INVITEE, code);
      errorIs(oldCode, 400, "invalid_or_expired_code");
      expect(sessionSetCookie(oldCode)).toBeUndefined();
      const before = w.resend.messages().length;
      w.advance(61_000);
      const after = await codeRequest(port, INVITEE);
      expect(after.status).toBe(202);
      expect(parsed(after)).toEqual({ status: "sent" });
      expect(w.resend.messages()).toHaveLength(before);
      const items = parsed(await request(port, "GET", invitationsPath(id), owner))["items"] as { withdrawn: boolean }[];
      expect(items[0]?.withdrawn).toBe(true);
      errorIs(await request(port, "POST", withdrawPath(id, invitationId), owner, {}), 404, "not_found");
    });
  });


  test("unlisted code responses do not wait for invitation-dependent reads", async () => {
    const w = world();
    await withServer(w.deps, [studioInvitationRoutes(w.rt)], async (port) => {
      const owner = await signedIn(w, port, OWNER);
      const id = await production(port, owner);
      const removed = "withdrawn@example.com";
      expect((await invite(port, owner, id)).status).toBe(200);
      const withdrawnId = field(await invite(port, owner, id, removed), "invitationId");
      expect((await request(port, "POST", withdrawPath(id, withdrawnId), owner, {})).status).toBe(200);
      let reads = 0, completed = 0;
      const counted: StateDatabase = {
        get: async <T>(path: string) => { reads++; return w.db.get<T>(path); },
        listActions: w.db.listActions.bind(w.db),
        transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => w.db.transaction((tx) => body({
          ...tx,
          get: async <V>(path: string) => { reads++; return tx.get<V>(path); },
          delete: () => { throw new Error("unexpected delete"); },
        } as StateTransaction & { delete(path: string): void })).then((result) => { completed++; return result; }),
      };
      const deps = { ...w.deps, db: counted };
      const outcomes = [];
      const readsBeforeAnswer = [];
      for (const email of ["never@example.com", INVITEE, removed]) {
        const before = reads;
        outcomes.push(await requestSignInCode(deps, email, `client-${email}`));
        readsBeforeAnswer.push(reads - before);
      }
      expect(outcomes).toEqual([{ kind: "sent" }, { kind: "sent" }, { kind: "sent" }]);
      expect(readsBeforeAnswer).toEqual([0, 0, 0]);
      await eventually(() => completed >= 3 && w.resend.messages().some((mail) =>
        mail.to === INVITEE && mail.subject === "Your Baklot Studio sign-in code"));
      expect(w.resend.messages().filter((mail) => mail.subject === "Your Baklot Studio sign-in code")
        .map((mail) => mail.to).sort()).toEqual([INVITEE, OWNER].sort());
      const route = authRoutes.find((item) => item.method === "POST" && item.path === "/auth/code");
      if (route === undefined) throw new Error("code route missing");
      let baseline = 0, responseReads = -1;
      const observed = [{
        ...route, handle: (ctx: Parameters<typeof route.handle>[0]) => route.handle({
          ...ctx,
          json: (status, value, headers) => { responseReads = reads - baseline; ctx.json(status, value, headers); },
        })
      }];
      await withServer({ ...w.deps, db: counted }, [observed], async (httpPort) => {
        for (const email of ["never@example.com", INVITEE, removed]) {
          baseline = reads;
          const transactionsBefore = completed;
          const response = await codeRequest(httpPort, email);
          expect(response.status).toBe(202);
          expect(parsed(response)).toEqual({ status: "sent" });
          expect(responseReads).toBe(0);
          await eventually(() => completed > transactionsBefore);
        }
      });
    });
  });

  test("a stalled invitation mail does not hold the owner's response or roll back its grant", async () => {
    const w = world();
    await withServer(w.deps, [studioInvitationRoutes(w.rt)], async (port) => {
      const owner = await signedIn(w, port, OWNER);
      const id = await production(port, owner);
      w.stallMail();
      const pending = invite(port, owner, id).catch(() => null);
      // A real socket needs a deadline to distinguish a response from a vendor that has not resolved.
      const deadline = Promise.withResolvers<null>();
      const timer = setTimeout(() => deadline.resolve(null), 2000);
      const result = await Promise.race([pending, deadline.promise]);
      clearTimeout(timer);
      w.releaseMail();
      await pending;
      expect(result?.status).toBe(200);
      expect(await studioInvitationAdmits(w.db, INVITEE)).toBe(true);
      const items = parsed(await request(port, "GET", invitationsPath(id), owner))["items"] as unknown[];
      expect(items).toHaveLength(1);
    });
  });

  test("a verification racing withdrawal cannot create a session after withdrawal commits", async () => {
    for (const winner of ["withdrawal", "verification"] as const) {
      const w = world();
      await withServer(w.deps, [studioInvitationRoutes(w.rt)], async (port) => {
        const owner = await signedIn(w, port, OWNER);
        const id = await production(port, owner);
        const invitationId = field(await invite(port, owner, id), "invitationId");
        expect((await codeRequest(port, INVITEE)).status).toBe(202);
        const code = await capturedCode(w, INVITEE);
        const address = { accountId: owner.accountId, productionId: id };
        const person = { kind: "person" as const, accountId: owner.accountId };
        const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
        let withdrew = false, sessionCommittedBeforeWithdrawal = false;
        const interleaved: StateDatabase = {
          get: w.db.get.bind(w.db), listActions: w.db.listActions.bind(w.db),
          transaction: async <T>(body: (tx: StateTransaction) => Promise<T>) => {
            let admissionRead = false, sessionCreated = false, withdrawalCreated = false;
            const result = await w.db.transaction(async (tx) => {
              const value = await body({
                ...tx,
                get: async <V>(path: string) => {
                  if (path === studioInviteeIndexPath(INVITEE)) admissionRead = true;
                  return tx.get<V>(path);
                },
                create: <V>(path: string, value: V) => {
                  if (path.startsWith("studioSessions/")) sessionCreated = true;
                  if (path.endsWith(`/invitations/${invitationId}/withdrawal/current`)) withdrawalCreated = true;
                  tx.create(path, value);
                },
                delete: () => { throw new Error("unexpected delete"); },
              } as StateTransaction & { delete(path: string): void });
              if (winner === "withdrawal" && withdrawalCreated) {
                entered.resolve();
                await release.promise;
              }
              return value;
            });
            if (sessionCreated) sessionCommittedBeforeWithdrawal = !withdrew;
            if (winner === "verification" && admissionRead) {
              entered.resolve();
              await release.promise;
            }
            return result;
          },
        };
        const verification = () => verifySignInCode(
          { ...w.deps, db: winner === "verification" ? interleaved : w.db }, INVITEE, code, "race-client");
        const withdrawal = async () => {
          await withdrawStudioInvitation({ ...w.rt, db: winner === "withdrawal" ? interleaved : w.db },
            address, { by: person, invitationId });
          withdrew = true;
        };
        if (winner === "withdrawal") {
          const withdrawing = withdrawal();
          await entered.promise;
          const verifying = verification();
          release.resolve();
          await withdrawing;
          expect((await verifying).kind).toBe("refused");
        } else {
          const verifying = verification();
          await entered.promise;
          await withdrawal();
          release.resolve();
          const result = await verifying;
          if (result.kind === "signed_in") {
            expect(sessionCommittedBeforeWithdrawal).toBe(true);
            const session = {
              accountId: result.accountId, cookie: `${sessionCookieName(w.deps.config)}=${result.token}`,
              csrf: csrfTokenFor(result.token)
            };
            // S-01: a session minted before the withdrawal committed is not honoured once the invitation is gone.
            errorIs(await request(port, "GET", `/api/studio/productions/${id}/stages/storyboard`, session), 401, "unauthenticated");
          } else {
            expect(result.kind).toBe("refused");
          }
        }
      });
    }
  });
  test("an invited code refuses a missing or mismatched minted identity", async () => {
    const w = world();
    await withServer(w.deps, [studioInvitationRoutes(w.rt)], async (port) => {
      const owner = await signedIn(w, port, OWNER);
      const id = await production(port, owner);
      for (const [email, condition] of [["missing@example.com", "missing"], ["mismatch@example.com", "mismatched"]] as const) {
        expect((await invite(port, owner, id, email)).status).toBe(200);
        expect((await codeRequest(port, email)).status).toBe(202);
        const code = await capturedCode(w, email);
        const path = identityPath(email);
        const identity = await w.db.get<{ format: string; accountId: string; email: string; createdAt: number }>(path);
        if (identity === null) throw new Error("invitation did not mint an identity");
        await w.db.transaction(async (tx) => {
          if (condition === "missing") tx.set(path, null);
          else tx.set(path, { ...identity, accountId: owner.accountId });
        });
        const result = await verify(port, email, code);
        errorIs(result, 400, "invalid_or_expired_code");
        expect(sessionSetCookie(result)).toBeUndefined();
        if (condition === "missing") expect(await w.db.get(path)).toBeNull();
      }
    });
  });

  test("mail refusal is logged after commit and does not undo or fail the invitation", async () => {
    const w = world();
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); });
    try {
      await withServer(w.deps, [studioInvitationRoutes(w.rt)], async (port) => {
        const owner = await signedIn(w, port, OWNER);
        const id = await production(port, owner);
        w.failMail();
        const result = await invite(port, owner, id);
        expect(result.status).toBe(200);
        const invitationId = field(result, "invitationId");
        await eventually(() => lines.some((line) => line.includes("invitation_mail_refused")));
        expect(w.admissionWhenSent).toEqual([true]);
        expect(await studioInvitationAdmits(w.db, INVITEE)).toBe(true);
        const items = parsed(await request(port, "GET", invitationsPath(id), owner))["items"] as { id: string; email: string; role: string; createdAt: string; withdrawn: boolean }[];
        expect(items).toHaveLength(1);
        expect(items[0]).toEqual({ id: invitationId, email: INVITEE, role: "approver", createdAt: new Date(START).toISOString(), withdrawn: false });
        expect(w.resend.messages().filter((mail) => mail.to === INVITEE)).toHaveLength(0);
        expect(lines.some((line) => line.includes("invitation_mail_refused") && line.includes("domain_not_verified"))).toBe(true);
        expect(lines.every((line) => !line.includes(INVITEE))).toBe(true);
      });
    } finally { log.mockRestore(); }
  });

  test("each route requires a session and refuses bearer, CSRF, foreign Origin, strangers and members", async () => {
    const w = world();
    await withServer(w.deps, [studioInvitationRoutes(w.rt)], async (port) => {
      const owner = await signedIn(w, port, OWNER);
      const stranger = await signedIn(w, port, OTHER_OWNER);
      const id = await production(port, owner);
      const invitationId = field(await invite(port, owner, id), "invitationId");
      const member = await signedIn(w, port, INVITEE);
      const routes = [
        { method: "GET" as const, path: invitationsPath(id), body: undefined },
        { method: "POST" as const, path: invitationsPath(id), body: { email: "new@example.com", role: "delegate" } },
        { method: "POST" as const, path: withdrawPath(id, invitationId), body: {} },
      ];
      for (const route of routes) {
        errorIs(await request(port, route.method, route.path, undefined, route.body), 401, "unauthenticated");
        errorIs(await request(port, route.method, route.path, owner, route.body, { authorization: "Bearer test" }), 401, "bearer_refused");
        errorIs(await request(port, route.method, route.path, member, route.body), 403, "not_an_owner");
        const strangerResult = await request(port, route.method, route.path, stranger, route.body);
        const missingResult = await request(port, route.method, route.path.replace(id, "studio-missing"), owner, route.body);
        errorIs(strangerResult, 404, "not_found");
        expect(strangerResult.status).toBe(missingResult.status);
        expect(strangerResult.body).toBe(missingResult.body);
        if (route.method === "POST") {
          errorIs(await request(port, route.method, route.path, owner, route.body, { origin: "https://elsewhere.example" }), 403, "origin_refused");
          errorIs(await request(port, route.method, route.path, owner, route.body, { "x-csrf-token": "bad" }), 403, "csrf_refused");
          const body = Buffer.from(JSON.stringify(route.body));
          errorIs(await loopbackRequest(port, {
            method: "POST", path: route.path,
            headers: { origin: ORIGIN, cookie: owner.cookie, "content-type": "application/json" }, body
          }), 403, "csrf_refused");
        }
      }
      const items = parsed(await request(port, "GET", invitationsPath(id), owner))["items"] as unknown[];
      expect(items).toHaveLength(1);
    });
  });

  test("invalid, duplicate, conflicting and bounded invitations are refused without sending mail", async () => {
    const w = world();
    await withServer(w.deps, [studioInvitationRoutes(w.rt)], async (port) => {
      const owner = await signedIn(w, port, OWNER);
      const id = await production(port, owner);
      const path = invitationsPath(id);
      errorIs(await invite(port, owner, id, "bad"), 400, "invalid_email");
      errorIs(await invite(port, owner, id, OWNER), 400, "own_address");
      errorIs(await invite(port, owner, id, INVITEE, "owner"), 400, "invalid_role");
      errorIs(await request(port, "POST", path, owner, { email: INVITEE, role: "approver", accountId: "other" }), 400, "invalid_body");
      errorIs(await request(port, "POST", path, owner, { role: "delegate" }), 400, "invalid_email");
      const invitationId = field(await invite(port, owner, id), "invitationId");
      await eventually(() => w.resend.messages().some((mail) => mail.to === INVITEE));
      errorIs(await request(port, "POST", withdrawPath(id, invitationId), owner, { unexpected: true }), 400, "invalid_body");
      const sent = w.resend.messages().length;
      errorIs(await invite(port, owner, id), 409, "already_member");
      errorIs(await invite(port, owner, id, INVITEE, "screener"), 409, "screener_conflict");
      errorIs(await request(port, "POST", withdrawPath(id, "inv_missing"), owner, {}), 404, "not_found");
      errorIs(await request(port, "POST", withdrawPath(id, "not-an-invitation"), owner, {}), 404, "not_found");
      expect(w.resend.messages()).toHaveLength(sent);
      for (let index = 1; index < 20; index++) {
        const result = await invite(port, owner, id, `reviewer${index}@example.com`, "delegate");
        expect(result.status).toBe(200);
      }
      await eventually(() => w.resend.messages().filter((mail) => mail.subject.includes(" invited you to review ")).length === 20);
      const atLimit = w.resend.messages().length;
      errorIs(await invite(port, owner, id, "one-too-many@example.com"), 409, "too_many_invitations");
      expect(w.resend.messages()).toHaveLength(atLimit);
      expect(await w.db.get(identityPath("one-too-many@example.com"))).toBeNull();
    });
  });

  test("running work maps both membership mutations to policy_busy without changing invitations", async () => {
    const w = world();
    const ownerId = await resolveAccount(w.db, OWNER, START);
    const person = { kind: "person" as const, accountId: ownerId };
    const id = "studio-busy";
    await w.db.transaction(async (tx) => {
      tx.create(hostedProductionPath(ownerId, id), {
        id, revision: 0, status: "active", updatedAtMs: START,
        state: { hostedAdmission: "studio-v1", stateFormat: "studio-state-v1", policyVersion: 1 }
      });
      tx.create(studioPolicyPath(ownerId, id, 1), studioStarterPolicy(id, person, new Date(START).toISOString()));
      tx.create(studioTitlePath(ownerId, id), { format: STUDIO_TITLE_FORMAT, title: TITLE });
    });
    const token = await w.db.transaction(async (tx) => openSession(tx, { accountId: ownerId, email: OWNER, origin: "email_code", now: START, fresh: true }));
    const session = { accountId: ownerId, cookie: `${sessionCookieName(w.deps.config)}=${token}`, csrf: csrfTokenFor(token) };
    await withServer(w.deps, [studioInvitationRoutes(w.rt)], async (port) => {
      const invitationId = field(await invite(port, session, id), "invitationId");
      const repo = new ProductionRepository(w.db, ownerId, { maxClockSkewMs: 1000, clock: () => START });
      const action = await repo.enqueue({
        productionId: id, expectedRevision: 1, nextStatus: "active",
        nextState: { hostedAdmission: "studio-v1", stateFormat: "studio-state-v1", policyVersion: 2 },
        action: { id: "membership-running", kind: "gate", paid: false, payload: {} }
      });
      expect(await repo.claim(id, action.action.id, action.production.revision, "runner", "claim", 60_000)).not.toBeNull();
      errorIs(await invite(port, session, id, "other-reviewer@example.com"), 409, "policy_busy");
      errorIs(await request(port, "POST", withdrawPath(id, invitationId), session, {}), 409, "policy_busy");
      expect(await w.db.get(studioInvitationIndexPath({ accountId: ownerId, productionId: id }))).toEqual({ ids: [invitationId] });
      expect(await studioInvitationAdmits(w.db, INVITEE)).toBe(true);
      expect(w.resend.messages().filter((mail) => mail.subject.includes(" invited you to review "))).toHaveLength(1);
    });
  });

  test("mail uses the approved identity, escapes inserted values and keeps both inline images", async () => {
    const url = 'https://studio.example/signin?next=/studio/a&x="quoted"';
    for (const [role, action] of [["approver", "make the calls on"], ["screener", "screen"], ["delegate", "answer notes on"]] as const) {
      const mail = invitationMail({ ownerEmail: "owner@example.com", title: TITLE, role, signInUrl: url });
      expect(mail.subject).toBe(`owner@example.com invited you to review ${TITLE}`);
      expect(mail.text).toContain(`invited you to ${action} ${TITLE} in Baklot Studio.`);
      expect(mail.text).toContain("Sign in with this email address. Baklot Studio sends you a one-time code. Before you make a call you add a passkey. If you were not expecting this, you can ignore this email.");
      expect(mail.html).toContain("&lt;first&gt; &amp; &quot;last&quot;");
      expect(mail.html).toContain('href="https://studio.example/signin?next=/studio/a&amp;x=&quot;quoted&quot;"');
      expect(mail.html).toContain(">Sign in</a>");
      expect(mail.inline).toHaveLength(2);
    }
    const ready = reviewReadyMail({ ownerEmail: OWNER, title: TITLE, stageLabel: "Cut review", stageUrl: url });
    expect(ready.subject).toBe(`Cut review of ${TITLE} is ready for your call`);
    expect(ready.text).toContain(`${OWNER} asked for your call on Cut review of ${TITLE}.`);
    expect(ready.text).toContain("You make the call with your passkey.");
    expect(ready.html).toContain(">Open it</a>");
    expect(ready.html).toContain("&lt;first&gt; &amp; &quot;last&quot;");
    expect(ready.inline).toHaveLength(2);
    const config = readStudioConfig({ STUDIO_PUBLIC_ORIGIN: ORIGIN, STUDIO_ACCOUNTS: OWNER });
    const db = new MemoryStateDatabase();
    await db.transaction(async (tx) => { tx.create(studioInviteeIndexPath(INVITEE), { format: "studio-invitee-v1", entries: [] }); });
    expect(await studioStandingOf(config, db, " OWNER@EXAMPLE.COM ")).toBe("owner");
    expect(await studioStandingOf(config, db, INVITEE)).toBe("member");
    expect(await studioStandingOf(config, db, "unlisted@example.com")).toBe("owner");
  });
});
