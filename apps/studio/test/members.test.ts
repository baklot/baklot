import { expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { operatorPasskeyOf, operatorProofRequest } from "../proof/operator-client.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import type { StateDatabase } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { studioInviteeIndexPath } from "../../../packages/pipeline/src/hosted/studio/invitations.ts";
import { studioDigest, studioReviewConsumedPath } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { STUDIO_STAGE_NOTE_HEAD_FORMAT } from "../../../packages/pipeline/src/hosted/studio/kind.ts";
import { studioStageNotePath, studioStageNotesHeadPath } from "../../../packages/pipeline/src/hosted/studio/stage-calls.ts";
import { readStudioConfig } from "../server/config.ts";
import { createVendorFetchGuard } from "../server/deps.ts";
import { createCapturedResend } from "../server/mail.ts";
import { csrfTokenFor, sessionCookieName } from "../server/session.ts";
import { withServer } from "./agent-support.ts";
import { MAIL_FROM, MAIL_KEY, sessionSetCookie, tokenOf } from "./sign-in-harness.ts";
import { commissionBody, loopbackRequest, testDeps } from "./support.ts";
import { studioRuntimeOf } from "../server/app.ts";
import { seedStarterFixture } from "../../../packages/pipeline/test/studio/fixtures/starter-production.ts";
import { acceptedProduction, assertionFor, greenlightOf, prepareWith, preparedOf, recordWith } from "./greenlight-support.ts";
import { enrollPasskey, LISTED, send, signIn, startChangeStack } from "./integration-change-support.ts";
import { SoftwareAuthenticator } from "./software-authenticator.ts";
import { studioStandingOf } from "../server/standing.ts";

test("standing follows the current invitee index and listed owners override it", async () => {
  const db = new MemoryStateDatabase();
  const config = readStudioConfig({ STUDIO_PUBLIC_ORIGIN: "http://localhost:4317", STUDIO_ACCOUNTS: "owner@example.com" });
  expect(await studioStandingOf(config, db, "other@example.com")).toBe("owner");
  await db.transaction(async (tx) => {
    tx.set(studioInviteeIndexPath("other@example.com"), {});
    tx.set(studioInviteeIndexPath("owner@example.com"), {});
  });
  expect(await studioStandingOf(config, db, " Other@Example.com ")).toBe("member");
  expect(await studioStandingOf(config, db, "owner@example.com")).toBe("owner");
});

test("real invited sessions are members and owner-only routes refuse them", async () => {
  const db = new MemoryStateDatabase();
  let beforeSecondTransaction: (() => Promise<void>) | null = null;
  let transactions = 0;
  const intercepted: StateDatabase = {
    get: db.get.bind(db), listActions: db.listActions.bind(db),
    transaction: async (body) => {
      if (beforeSecondTransaction !== null && ++transactions === 2) {
        const revoke = beforeSecondTransaction;
        beforeSecondTransaction = null;
        await revoke();
      }
      return db.transaction(body);
    },
  };
  const origin = "http://localhost:4317";
  const owner = "owner@example.com";
  const config = readStudioConfig({ STUDIO_PUBLIC_ORIGIN: origin, STUDIO_ACCOUNTS: `${owner},other-owner@example.com` });
  const mail = createCapturedResend();
  const vendor = createVendorFetchGuard([{ host: "api.resend.com", fetch: mail.mount.fetch }]);
  const deps = testDeps({ db: intercepted, config, vendorFetch: vendor.fetch, mail: { from: MAIL_FROM, apiKey: MAIL_KEY } });
  await withServer(deps, [], async (port) => {
    const request = async (method: "GET" | "POST", path: string, session?: { cookie: string; csrf: string }, value?: unknown) => {
      const body = value === undefined ? undefined : Buffer.from(JSON.stringify(value));
      return loopbackRequest(port, {
        method, path, headers: {
          ...(method === "POST" ? { origin } : {}),
          ...(session === undefined ? {} : { cookie: session.cookie, "x-csrf-token": session.csrf }),
          ...(body === undefined ? {} : { "content-type": "application/json", "content-length": String(body.length) }),
        }, body
      });
    };
    const login = async (email: string) => {
      expect((await request("POST", "/auth/code", undefined, { email })).status).toBe(202);
      let code: string | undefined;
      for (let attempt = 0; attempt < 100 && code === undefined; attempt++) {
        code = mail.messages().filter((item) => item.to === email && item.subject === "Your Baklot Studio sign-in code").at(-1)?.text.match(/\b\d{8}\b/)?.[0];
        if (code === undefined) {
          const { promise, resolve } = Promise.withResolvers<void>();
          setImmediate(resolve);
          await promise;
        }
      }
      if (code === undefined) throw new Error("sign-in code missing");
      const response = await request("POST", "/auth/verify", undefined, { email, code });
      expect(response.status).toBe(200);
      const cookie = sessionSetCookie(response);
      if (cookie === undefined) throw new Error("session cookie missing");
      const token = tokenOf(cookie);
      return { cookie: `${sessionCookieName(config)}=${token}`, csrf: csrfTokenFor(token), accountId: JSON.parse(response.body).accountId as string };
    };
    const ownerSession = await login(owner);
    expect(JSON.parse((await request("GET", "/auth/session", ownerSession)).body).standing).toBe("owner");
    // The member checks read the starter episode's stages, so the production is the starter, seeded into the same store.
    const productionId = await seedStarterFixture(studioRuntimeOf(testDeps({ db })), ownerSession.accountId, "Member review", "members-test");
    const otherOwner = await login("other-owner@example.com");
    const otherProduction = await request("POST", "/api/studio/productions", otherOwner, commissionBody("Another owner", "other-owner"));
    expect(otherProduction.status).toBe(200);
    const otherId = JSON.parse(otherProduction.body).productionId as string;
    const invitations = `/api/studio/productions/${productionId}/invitations`;
    for (const path of [invitations, `/api/studio/productions/${productionId}/notes-calls`,
      `/api/studio/productions/${productionId}/stages/storyboard/media/${"0".repeat(64)}`]) {
      const anonymous = await request("GET", path);
      expect(anonymous.status).toBe(401);
      expect(JSON.parse(anonymous.body)).toEqual({ error: "unauthenticated" });
    }
    const roles = ["approver", "screener", "delegate"] as const;
    for (const role of roles) {
      const email = `${role}@example.com`;
      const invitation = await request("POST", invitations, ownerSession, { email, role });
      expect(invitation.status).toBe(200);
      const member = await login(email);
      expect(JSON.parse((await request("GET", "/auth/session", member)).body).standing).toBe("member");
      for (const path of ["/account/keys", "/oauth/consent/example", invitations]) {
        const response = await request("GET", path, member);
        expect(response.status).toBe(403);
        expect(JSON.parse(response.body)).toEqual({ error: "not_an_owner" });
      }
      for (const path of ["/api/studio/account/providers", "/api/studio/account/limits"]) {
        const response = await request("GET", path, member);
        expect(response.status).toBe(404);
        expect(JSON.parse(response.body)).toEqual({ error: "not_found" });
      }
      for (const [path, body] of [
        ["/api/studio/productions", commissionBody("Forbidden", "forbidden")],
        [`/api/studio/productions/${productionId}/stages/storyboard/calls`, {}],
        [invitations, { email: "another@example.com", role: "delegate" }],
        [`${invitations}/${JSON.parse(invitation.body).invitationId}/withdraw`, {}],
      ] as const) {
        const response = await request("POST", path, member, body);
        expect(response.status).toBe(403);
        expect(JSON.parse(response.body)).toEqual({ error: "not_an_owner" });
      }
      const wrongCsrf = await loopbackRequest(port, {
        method: "POST", path: "/api/studio/productions",
        headers: { origin, cookie: member.cookie, "x-csrf-token": "wrong" }
      });
      expect(wrongCsrf.status).toBe(403);
      expect(JSON.parse(wrongCsrf.body)).toEqual({ error: "csrf_refused" });
      const wrongOrigin = await loopbackRequest(port, {
        method: "POST", path: "/api/studio/productions",
        headers: { origin: "https://elsewhere.example", cookie: member.cookie, "x-csrf-token": member.csrf }
      });
      expect(wrongOrigin.status).toBe(403);
      expect(JSON.parse(wrongOrigin.body)).toEqual({ error: "origin_refused" });
      const enrollment = await request("POST", "/account/passkeys/options", member, {});
      expect(enrollment.status).toBe(200);
      const ceremony = JSON.parse(enrollment.body) as { challengeId: string; options: { challenge: string } };
      const authenticator = new SoftwareAuthenticator();
      const response = authenticator.register({ challenge: ceremony.options.challenge, rpId: "localhost", origin });
      expect((await request("POST", "/account/passkeys/verify", member, { challengeId: ceremony.challengeId, response })).status).toBe(200);
      const home = await request("GET", "/api/studio/home", member);
      expect(home.status).toBe(200);
      expect(JSON.parse(home.body).canCreate).toBe(false);
      expect(JSON.parse(home.body).items).toHaveLength(1);
      expect(JSON.parse(home.body).items[0].spend).toBeUndefined();
      const foreign = await request("GET", `/api/studio/productions/${otherId}`, member);
      const absent = await request("GET", "/api/studio/productions/missing", member);
      expect(foreign.status).toBe(404);
      expect(foreign.body).toBe(absent.body);
      const frame = await request("GET", `/api/studio/productions/${productionId}`, member);
      expect(frame.status).toBe(200);
      const visible = (JSON.parse(frame.body).phases as { stages: { id: string }[] }[]).flatMap((phase) => phase.stages.map((stage) => stage.id));
      expect(visible).toContain(role === "screener" ? "screening" : "storyboard");
      if (role !== "delegate") {
        const hidden = role === "screener" ? "storyboard" : "screening";
        expect(visible).not.toContain(hidden);
        const refused = await request("GET", `/api/studio/productions/${productionId}/stages/${hidden}`, member);
        const missing = await request("GET", `/api/studio/productions/missing/stages/${hidden}`, member);
        expect(refused.status).toBe(404);
        expect(refused.body).toBe(missing.body);
      }
      if (role === "approver" || role === "delegate") {
        const address = { accountId: ownerSession.accountId, productionId };
        const noteId = `note_${role}`;
        const author = role === "approver" ? ownerSession.accountId : member.accountId;
        await db.transaction(async (tx) => {
          const headPath = studioStageNotesHeadPath(address, "storyboard");
          const head = await tx.get<{ notes: { id: string; answer: boolean; withdrawal: boolean }[] }>(headPath);
          tx.create(studioStageNotePath(address, "storyboard", noteId), {
            schemaVersion: 1, id: noteId, productionId, stageId: "storyboard",
            madeOn: { version: null, bindingDigest: studioDigest("note binding") }, anchor: null,
            author: { kind: "person", accountId: author }, body: "A note.", createdAt: new Date().toISOString(),
          });
          tx.set(headPath, {
            format: STUDIO_STAGE_NOTE_HEAD_FORMAT, productionId, stageId: "storyboard",
            notes: [...(head?.notes ?? []), { id: noteId, answer: false, withdrawal: false }]
          });
        });
        const reply = await request("POST", `/api/studio/productions/${productionId}/stages/storyboard/notes/${noteId}/withdraw`, member, {});
        expect(reply.status).toBe(role === "approver" ? 403 : 200);
        expect(JSON.parse(reply.body)).toEqual(role === "approver" ? { error: "not_author" } : { noteId });
      }
      const invitationPath = `${invitations}/${JSON.parse(invitation.body).invitationId}/withdraw`;
      let withdrawn;
      if (role === "delegate") {
        const address = { accountId: ownerSession.accountId, productionId };
        const noteId = "note_race";
        await db.transaction(async (tx) => {
          const headPath = studioStageNotesHeadPath(address, "storyboard");
          const head = await tx.get<{ notes: { id: string; answer: boolean; withdrawal: boolean }[] }>(headPath);
          tx.create(studioStageNotePath(address, "storyboard", noteId), {
            schemaVersion: 1, id: noteId, productionId, stageId: "storyboard",
            madeOn: { version: null, bindingDigest: studioDigest("note binding") }, anchor: null,
            author: { kind: "person", accountId: member.accountId }, body: "Racing note.", createdAt: new Date().toISOString(),
          });
          tx.set(headPath, {
            format: STUDIO_STAGE_NOTE_HEAD_FORMAT, productionId, stageId: "storyboard",
            notes: [...(head?.notes ?? []), { id: noteId, answer: false, withdrawal: false }]
          });
        });
        transactions = 0;
        beforeSecondTransaction = async () => {
          const result = await request("POST", invitationPath, ownerSession, {});
          expect(result.status).toBe(200);
        };
        const raced = await request("POST", `/api/studio/productions/${productionId}/stages/storyboard/notes/${noteId}/withdraw`, member, {});
        expect(raced.status).toBe(404);
        expect(JSON.parse(raced.body)).toEqual({ error: "not_found" });
        expect(beforeSecondTransaction).toBeNull();
        expect(await db.get(`${studioStageNotePath(address, "storyboard", noteId)}/withdrawal/current`)).toBeNull();
        withdrawn = { status: 200 };
      } else {
        withdrawn = await request("POST", invitationPath, ownerSession, {});
      }
      expect(withdrawn.status).toBe(200);
      // S-01: with the last invitation withdrawn the member holds no session: every request answers alike, so nothing tells a real production from a missing one.
      expect((await request("GET", "/auth/session", member)).status).toBe(401);
      expect((await request("GET", "/api/studio/home", member)).status).toBe(401);
      const inaccessible = await request("GET", `/api/studio/productions/${productionId}/stages/storyboard`, member);
      const missing = await request("GET", "/api/studio/productions/missing/stages/storyboard", member);
      expect(inaccessible.status).toBe(401);
      expect(inaccessible.body).toBe(missing.body);
    }
  });
});

test("an unlisted operator proof account owns its production and can manage invitations", async () => {
  const signing = generateKeyPairSync("ed25519");
  const credential = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const now = Date.now();
  const origin = "http://localhost:4317";
  const deps = testDeps({
    config: readStudioConfig({ STUDIO_PUBLIC_ORIGIN: origin, STUDIO_ACCOUNTS: "listed@example.com" }),
    clock: { now: () => now },
    proof: { accountEmail: "proof@example.com", operatorPublicKeyPem: signing.publicKey.export({ type: "spki", format: "pem" }).toString() },
  });
  await withServer(deps, [], async (port) => {
    const signed = operatorProofRequest({
      privateKey: signing.privateKey, timestamp: now, origin,
      passkey: operatorPasskeyOf({ credentialId: randomBytes(32).toString("base64url"), publicKey: credential.publicKey })
    });
    const issued = await loopbackRequest(port, { method: signed.method, path: signed.path, headers: signed.headers, body: Buffer.from(signed.body) });
    expect(issued.status).toBe(200);
    const { cookieName, cookieValue } = JSON.parse(issued.body) as { cookieName: string; cookieValue: string };
    const request = async (method: "GET" | "POST", path: string, input?: unknown) => {
      const body = input === undefined ? undefined : Buffer.from(JSON.stringify(input));
      return loopbackRequest(port, {
        method, path, headers: {
          cookie: `${cookieName}=${cookieValue}`, origin,
          "x-csrf-token": csrfTokenFor(cookieValue), ...(body === undefined ? {} : { "content-type": "application/json" })
        }, body
      });
    };
    expect(JSON.parse((await request("GET", "/auth/session")).body).standing).toBe("owner");
    const created = await request("POST", "/api/studio/productions", commissionBody("Proof owner", "proof-owner"));
    expect(created.status).toBe(200);
    const path = `/api/studio/productions/${JSON.parse(created.body).productionId}/invitations`;
    const invite = await request("POST", path, { email: "reviewer@example.com", role: "delegate" });
    expect(invite.status).toBe(200);
    expect((await request("GET", path)).status).toBe(200);
    expect((await request("POST", `${path}/${JSON.parse(invite.body).invitationId}/withdraw`, {})).status).toBe(200);
  });
});

test("an invited approver signs the member view and makes the greenlight call", async () => {
  const stack = await startChangeStack({ accounts: [LISTED] });
  try {
    const owner = await signIn(stack, LISTED);
    const ownerAuth = await enrollPasskey(stack, owner);
    const productionId = await acceptedProduction(stack, owner, ownerAuth, "member-greenlight");
    const invitations = `/api/studio/productions/${productionId}/invitations`;
    const revokedInvite = await send(stack, "POST", invitations, { ...owner, json: { email: "revoked@example.com", role: "approver" } });
    expect(revokedInvite.status).toBe(200);
    const revoked = await signIn(stack, "revoked@example.com");
    const revokedAuth = await enrollPasskey(stack, revoked);
    const revokedView = await greenlightOf(stack, revoked, productionId);
    const challenged = preparedOf(await prepareWith(stack, revoked, productionId, revokedView.viewDigest));
    const invitationId = JSON.parse(revokedInvite.body).invitationId as string;
    expect((await send(stack, "POST", `${invitations}/${invitationId}/withdraw`, { ...owner, json: {} })).status).toBe(200);
    const rejected = await recordWith(stack, revoked, productionId, challenged.challengeId,
      assertionFor(stack, revokedAuth, challenged.webAuthnChallenge));
    // S-01: the withdrawn approver's session is not honoured at all, so the record is refused before it reads anything.
    expect(rejected.status).toBe(401);
    expect(JSON.parse(rejected.body)).toEqual({ error: "unauthenticated" });
    expect(await stack.deps.db.get(studioReviewConsumedPath(owner.accountId, productionId, challenged.challengeId))).toBeNull();
    expect((await send(stack, "POST", invitations, { ...owner, json: { email: "approver@example.com", role: "approver" } })).status).toBe(200);
    const approver = await signIn(stack, "approver@example.com");
    const authenticator = await enrollPasskey(stack, approver);
    const ownerView = await greenlightOf(stack, owner, productionId);
    const memberView = await greenlightOf(stack, approver, productionId);
    expect(memberView.viewDigest).not.toBe(ownerView.viewDigest);
    const stale = await prepareWith(stack, approver, productionId, ownerView.viewDigest);
    expect(stale.status).toBe(409);
    expect(JSON.parse(stale.body)).toEqual({ error: "view_changed" });
    const prepared = preparedOf(await prepareWith(stack, approver, productionId, memberView.viewDigest));
    const recorded = await recordWith(stack, approver, productionId, prepared.challengeId,
      assertionFor(stack, authenticator, prepared.webAuthnChallenge));
    expect(recorded.status).toBe(200);
    expect(JSON.parse(recorded.body).decisionIds).toHaveLength(1);
    const after = await greenlightOf(stack, approver, productionId);
    expect(after.call).toMatchObject({ kind: "made", outcome: "accepted", by: "You" });
  } finally {
    await stack.close();
  }
}, 300_000);
