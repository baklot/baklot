import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import type { StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { changeStudioOwnerRoster } from "../../../packages/pipeline/src/hosted/studio/invitations.ts";
import { initialStudioOwnerRoster, STUDIO_OWNER_ROSTER_PATH } from "../../../packages/pipeline/src/hosted/studio/person-admission-state.ts";
import { loadSession, readOwnerSessionFrom, revokeSession } from "../server/session.ts";
import { ACCOUNT, OTHER_ACCOUNT, admitMember, json, signIn, withServer } from "./agent-support.ts";
import { loopbackRequest, testDeps } from "./support.ts";

const UID = "11111111-1111-4111-8111-111111111111";
const EMAIL = `${ACCOUNT}@example.test`;
const OTHER = `${OTHER_ACCOUNT}@example.test`;

class OwnerRouteRace extends MemoryStateDatabase {
  armed = false;
  readonly entered = Promise.withResolvers<void>();
  readonly release = Promise.withResolvers<void>();
  override async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
    let readSession = false;
    const result = await super.transaction((tx) => body({
      ...tx, get: (path) => { if (path.startsWith("studioSessions/")) readSession = true; return tx.get(path); },
    }));
    if (this.armed && readSession) { this.armed = false; this.entered.resolve(); await this.release.promise; }
    return result;
  }
}

describe("owner session transaction fence", () => {
  test("keeps an invited owner's session but refuses the earlier owner term after removal and re-add", async () => {
    const db = new MemoryStateDatabase();
    const deps = testDeps({ db, databaseUid: UID });
    const owner = await signIn(deps, ACCOUNT);
    await signIn(deps, OTHER_ACCOUNT);
    await db.transaction(async (tx) => { tx.create(STUDIO_OWNER_ROSTER_PATH, initialStudioOwnerRoster([EMAIL, OTHER])); });
    await admitMember(db, { accountId: OTHER_ACCOUNT, productionId: "membership" }, { ownerEmail: OTHER, accountId: ACCOUNT, email: EMAIL });
    const binding = await loadSession(deps, owner.token, deps.clock.now());
    if (binding === null) throw new Error("owner session missing");
    expect(await db.transaction((tx) => readOwnerSessionFrom(deps, tx, binding, { fresh: true }))).toBe(true);
    await changeStudioOwnerRoster(db, { expectedRevision: 1, owners: [OTHER] });
    expect((await loadSession(deps, owner.token, deps.clock.now()))?.standing).toBe("member");
    expect(await db.transaction((tx) => readOwnerSessionFrom(deps, tx, binding))).toBe(false);
    await changeStudioOwnerRoster(db, { expectedRevision: 2, owners: [EMAIL, OTHER] });
    expect((await loadSession(deps, owner.token, deps.clock.now()))?.standing).toBe("owner");
    expect(await db.transaction((tx) => readOwnerSessionFrom(deps, tx, binding))).toBe(false);
    const renewed = await loadSession(deps, owner.token, deps.clock.now());
    if (renewed === null) throw new Error("readmitted session missing");
    expect(await db.transaction((tx) => readOwnerSessionFrom(deps, tx, renewed))).toBe(true);
    await revokeSession(deps, owner.token, deps.clock.now());
    expect(await db.transaction((tx) => readOwnerSessionFrom(deps, tx, renewed))).toBe(false);
  });

  test("limits keep the term observed at route authentication through removal and re-add", async () => {
    const db = new OwnerRouteRace();
    const deps = testDeps({ db, databaseUid: UID });
    const owner = await signIn(deps, ACCOUNT);
    await signIn(deps, OTHER_ACCOUNT);
    await db.transaction(async (tx) => { tx.create(STUDIO_OWNER_ROSTER_PATH, initialStudioOwnerRoster([EMAIL, OTHER])); });
    await admitMember(db, { accountId: OTHER_ACCOUNT, productionId: "membership" }, { ownerEmail: OTHER, accountId: ACCOUNT, email: EMAIL });
    await withServer(deps, [], async (port) => {
      const prepare = () => loopbackRequest(port, { method: "POST", path: "/account/limits/options", headers: {
        cookie: owner.cookie, origin: deps.config.publicOrigin, "x-csrf-token": owner.csrf, "content-type": "application/json",
      }, body: json({ productionId: null, stageBudgets: {}, caps: { "change-interpretation": 1000 } }) });
      db.armed = true;
      const pending = prepare();
      try {
        await Promise.race([db.entered.promise, pending.then((response) => { throw new Error(`request missed session barrier: ${response.status}`); })]);
        await changeStudioOwnerRoster(db, { expectedRevision: 1, owners: [OTHER] });
        await changeStudioOwnerRoster(db, { expectedRevision: 2, owners: [EMAIL, OTHER] });
        db.release.resolve();
        expect((await pending).status).toBe(404);
        expect((await prepare()).status).toBe(200);
      } finally { db.release.resolve(); }
    });
  });

  test("legacy mode keeps the pre-activation owner path", async () => {
    const deps = testDeps();
    const owner = await signIn(deps, ACCOUNT);
    const binding = await loadSession(deps, owner.token, deps.clock.now());
    if (binding === null) throw new Error("legacy owner session missing");
    expect(await deps.db.transaction((tx) => readOwnerSessionFrom(deps, tx, binding))).toBe(true);
    await revokeSession(deps, owner.token, deps.clock.now());
    expect(await deps.db.transaction((tx) => readOwnerSessionFrom(deps, tx, binding))).toBe(false);
  });
});
