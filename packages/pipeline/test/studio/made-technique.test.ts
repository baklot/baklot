import { expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedOperationPath } from "../../src/hosted/operation-state.ts";
import { hostedActionPath } from "../../src/hosted/production-state.ts";
import { STUDIO_MEDIA_ACTION_KIND } from "../../src/hosted/studio/kind.ts";
import { studioPersistedTechnique } from "../../src/hosted/studio/made-technique.ts";

const address = { accountId: "account-one", productionId: "production-one" };

/** A revision's record of what ran: its operation, the action that asked for it, and what that action names. */
async function ran(technique: string | null, kind: string = STUDIO_MEDIA_ACTION_KIND): Promise<MemoryStateDatabase> {
  const db = new MemoryStateDatabase();
  await db.transaction(async (tx) => {
    tx.set(hostedOperationPath(address.accountId, "operation-one"), { productionId: address.productionId, parentActionId: "action-one" });
    tx.set(hostedActionPath(address.accountId, "action-one"), { id: "action-one", productionId: address.productionId, kind, payload: { technique } });
  });
  return db;
}

test("a revision is attributed to the technique its operation's action names", async () => {
  expect(await studioPersistedTechnique(await ran("sketch-each-shot"), address, { operationId: "operation-one" })).toEqual({ id: "sketch-each-shot", name: "Sketch each shot" });
});

test("a board study, which runs with no technique, is attributed to none", async () => {
  expect(await studioPersistedTechnique(await ran(null), address, { operationId: "operation-one" })).toBeNull();
});

test("what the record does not establish is not attributed: no operation, an unregistered name, another kind of action, another production", async () => {
  expect(await studioPersistedTechnique(await ran("sketch-each-shot"), address, {})).toBeNull();
  expect(await studioPersistedTechnique(await ran("sketch-each-shot"), address, { operationId: "operation-missing" })).toBeNull();
  expect(await studioPersistedTechnique(await ran("not-a-technique"), address, { operationId: "operation-one" })).toBeNull();
  expect(await studioPersistedTechnique(await ran("sketch-each-shot", "studio.other"), address, { operationId: "operation-one" })).toBeNull();
  expect(await studioPersistedTechnique(await ran("sketch-each-shot"), { ...address, productionId: "production-two" }, { operationId: "operation-one" })).toBeNull();
});
