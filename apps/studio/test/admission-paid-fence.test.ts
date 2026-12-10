import { expect, test } from "bun:test";
import { BudgetRepository, productionBudgetPath } from "../../../packages/pipeline/src/hosted/budget-state.ts";
import type { StateDatabase, StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { quoteStudioChange, sendStudioChange } from "../../../packages/pipeline/src/hosted/studio/change-quote.ts";
import { studioChangeSendReadinessPath } from "../../../packages/pipeline/src/hosted/studio/change-send-index.ts";
import { changeStudioOwnerRoster } from "../../../packages/pipeline/src/hosted/studio/invitations.ts";
import { initialStudioOwnerRoster, STUDIO_OWNER_ROSTER_PATH } from "../../../packages/pipeline/src/hosted/studio/person-admission-state.ts";
import { runtimeOver } from "../../../packages/pipeline/test/studio/fixtures/change-harness.ts";
import { ADDRESS, NOW_MS, fakesWith, interpreterFor, requestCounts, seed, storedOperations } from "../../../packages/pipeline/test/studio/fixtures/interpretation-harness.ts";
import { seedStarterFixture } from "../../../packages/pipeline/test/studio/fixtures/starter-production.ts";
import { loadSession, readOwnerSessionFrom, revokeSession } from "../server/session.ts";
import { signIn } from "./agent-support.ts";
import { testDeps } from "./support.ts";

const UID = "11111111-1111-4111-8111-111111111111";

test.each(["authorized", "sign-out", "owner removal"] as const)("%s at paid permit consumption preserves the session boundary", async (cause) => {
  const db = await seed({ keys: ["openai", "gemini"] });
  const fakes = fakesWith();
  const clock = () => NOW_MS;
  const deps = testDeps({ db, databaseUid: UID, clock: { now: clock } });
  const owner = await signIn(deps, ADDRESS.accountId);
  const email = `${ADDRESS.accountId.toLowerCase()}@example.test`;
  await db.transaction(async (tx) => { tx.create(STUDIO_OWNER_ROSTER_PATH, initialStudioOwnerRoster([email])); });
  const binding = await loadSession(deps, owner.token, clock());
  if (binding === null) throw new Error("owner session missing");
  const actor = { kind: "person" as const, accountId: ADDRESS.accountId };
  const setup = runtimeOver(db, interpreterFor(db, fakes), clock);
  const productionId = await seedStarterFixture(setup, actor.accountId, "Paid session fence", `paid-session-${cause}`);
  const address = { accountId: actor.accountId, productionId };
  await new BudgetRepository(db, actor.accountId).createStationBudget(productionId, "pages", 1_000_000);
  await db.transaction(async (tx) => {
    tx.set(productionBudgetPath(actor.accountId, productionId), { limitMicros: 1_000_000, reservedMicros: 0, spentMicros: 0, breached: false, revision: 1 });
    tx.set(studioChangeSendReadinessPath(address), {
      format: "studio-change-send-readiness-v2", sourceRevision: "a".repeat(40),
      verifiedAt: new Date(NOW_MS).toISOString(), coverage: { changeSends: true, reviewMedia: true },
      evidence: { kind: "legacy_inventory", writerDrain: "test-only-drain", inventory: "test-only-inventory" },
    });
  });
  const quoted = await quoteStudioChange(setup, address, { person: actor, stageId: "pages", artifactId: "script", baseRevision: 1,
    text: 'Replace "Morning reaches the harbor" with "Morning arrives at the harbor"' });
  if (quoted.kind !== "quoted") throw new Error("expected a quote");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let stopped = false;
  const paused: StateDatabase = {
    get: (path) => db.get(path), listActions: (accountKey, id) => db.listActions(accountKey, id),
    transaction: async (body) => {
      let permit = false;
      const value = await db.transaction((tx) => body({
        get: (path) => tx.get(path),
        create: (path, record) => { tx.create(path, record); },
        set: (path, record) => {
          if (path.includes("/operations/") && typeof record === "object" && record !== null
            && Reflect.get(record, "state") === "dispatching" && Reflect.get(record, "dispatchConsumed") === false) permit = true;
          tx.set(path, record);
        },
        delete: (path) => tx.delete(path),
      }));
      if (permit && !stopped) { stopped = true; entered.resolve(); await release.promise; }
      return value;
    },
  };
  const rt = runtimeOver(paused, interpreterFor(paused, fakes), clock);
  const authorize = async (tx: StateTransaction) => {
    if (!await readOwnerSessionFrom(deps, tx, binding, { fresh: true })) throw new Error("owner authority lost");
  };
  const pending = sendStudioChange(rt, address, { person: actor, requestId: quoted.requestId, authorize });
  try {
    await Promise.race([entered.promise, pending.then(() => { throw new Error("paid permit barrier was not reached"); })]);
    if (cause === "sign-out") await revokeSession(deps, owner.token, clock());
    else if (cause === "owner removal") await changeStudioOwnerRoster(db, { expectedRevision: 1, owners: [] });
    release.resolve();
    await pending;
    expect(requestCounts(fakes).paid).toBe(cause === "authorized" ? 1 : 0);
    expect(storedOperations(db)).toHaveLength(1);
    expect(storedOperations(db)[0]?.dispatchConsumed === true).toBe(cause === "authorized");
  } finally { release.resolve(); }
});
