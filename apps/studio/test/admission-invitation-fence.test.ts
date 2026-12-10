import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { changeStudioOwnerRoster } from "../../../packages/pipeline/src/hosted/studio/invitations.ts";
import { initialStudioOwnerRoster, STUDIO_OWNER_ROSTER_PATH } from "../../../packages/pipeline/src/hosted/studio/person-admission-state.ts";
import { identityPath, resolveAccount } from "../server/identity.ts";
import { loadSession, readOwnerSessionFrom, revokeSession } from "../server/session.ts";
import { ACCOUNT, fieldOf, json, parse, signIn, withServer } from "./agent-support.ts";
import { commissionBody, loopbackRequest, testDeps } from "./support.ts";

const UID = "11111111-1111-4111-8111-111111111111";
const EMAIL = `${ACCOUNT}@example.test`;
const INVITEE = "candidate@example.test";

/** Pauses after policy amendment has listed outstanding actions, before its commit starts. */
class InvitationRaceDatabase extends MemoryStateDatabase {
  armed = false;
  readonly entered = Promise.withResolvers<void>();
  readonly release = Promise.withResolvers<void>();
  override async listActions(account: string, production?: string) {
    const actions = await super.listActions(account, production);
    if (this.armed) { this.armed = false; this.entered.resolve(); await this.release.promise; }
    return actions;
  }
}

describe("invitation owner transaction fence", () => {
  test.each(["invite", "withdraw"] as const)("%s refuses after owner removal between preflight and commit", async (operation) => {
    const db = new InvitationRaceDatabase();
    const deps = testDeps({ db, databaseUid: UID });
    const owner = await signIn(deps, ACCOUNT);
    await db.transaction(async (tx) => { tx.create(STUDIO_OWNER_ROSTER_PATH, initialStudioOwnerRoster([EMAIL])); });
    await withServer(deps, [], async (port) => {
      const request = (path: string, body: unknown) => loopbackRequest(port, { method: "POST", path, headers: {
        cookie: owner.cookie, origin: deps.config.publicOrigin, "x-csrf-token": owner.csrf, "content-type": "application/json",
      }, body: json(body) });
      const created = await request("/api/studio/productions", commissionBody("Admission", `admission-${operation}`));
      expect(created.status).toBe(200);
      const productionId = fieldOf(parse(created), "productionId");
      const root = `/api/studio/productions/${productionId}/invitations`;
      let path = root;
      let body: unknown = { email: INVITEE, role: "approver" };
      if (operation === "withdraw") {
        const invited = await request(root, body);
        expect(invited.status).toBe(200);
        path = `${root}/${fieldOf(parse(invited), "invitationId")}/withdraw`;
        body = {};
      }
      db.armed = true;
      const pending = request(path, body);
      try {
        await Promise.race([db.entered.promise, pending.then((response) => { throw new Error(`request missed amendment barrier: ${response.status}`); })]);
        await changeStudioOwnerRoster(db, { expectedRevision: 1, owners: [] });
        const before = db.exportDocuments();
        db.release.resolve();
        expect((await pending).status).toBe(404);
        expect(db.exportDocuments()).toEqual(before);
        if (operation === "invite") expect(await db.get(identityPath(INVITEE))).not.toBeNull();
      } finally { db.release.resolve(); }
    });
  });

  test("revocation blocks new identity mint", async () => {
    const db = new MemoryStateDatabase();
    const deps = testDeps({ db, databaseUid: UID });
    const owner = await signIn(deps, ACCOUNT);
    await db.transaction(async (tx) => { tx.create(STUDIO_OWNER_ROSTER_PATH, initialStudioOwnerRoster([EMAIL])); });
    const session = await loadSession(deps, owner.token, deps.clock.now());
    if (session === null) throw new Error("owner session missing");
    await revokeSession(deps, owner.token, deps.clock.now());
    await expect(resolveAccount(db, INVITEE, deps.clock.now(), async (tx) => {
      if (!await readOwnerSessionFrom(deps, tx, session, { fresh: true })) throw new Error("authority lost");
    })).rejects.toThrow("authority lost");
    expect(await db.get(identityPath(INVITEE))).toBeNull();
  });
});