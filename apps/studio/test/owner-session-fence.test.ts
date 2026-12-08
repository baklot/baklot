import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { changeStudioOwnerRoster } from "../../../packages/pipeline/src/hosted/studio/invitations.ts";
import { initialStudioOwnerRoster, STUDIO_OWNER_ROSTER_PATH } from "../../../packages/pipeline/src/hosted/studio/person-admission-state.ts";
import { loadSession, readOwnerSessionFrom, revokeSession } from "../server/session.ts";
import { ACCOUNT, OTHER_ACCOUNT, admitMember, signIn } from "./agent-support.ts";
import { testDeps } from "./support.ts";

const UID = "11111111-1111-4111-8111-111111111111";
const EMAIL = `${ACCOUNT}@example.test`;
const OTHER = `${OTHER_ACCOUNT}@example.test`;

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
