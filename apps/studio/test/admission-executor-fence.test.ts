import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import type { StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { agentExecutorPath } from "../../../packages/pipeline/src/hosted/studio/agent-records.ts";
import { initialStudioOwnerRoster, STUDIO_OWNER_ROSTER_PATH } from "../../../packages/pipeline/src/hosted/studio/person-admission-state.ts";
import { changeStudioOwnerRoster } from "../../../packages/pipeline/src/hosted/studio/invitations.ts";
import { ACCOUNT, json, signIn, withServer } from "./agent-support.ts";
import { loopbackRequest, testDeps } from "./support.ts";

const UID = "11111111-1111-4111-8111-111111111111";
const EMAIL = `${ACCOUNT}@example.test`;

class ExecutorRaceDatabase extends MemoryStateDatabase {
  armed = false;
  readonly entered = Promise.withResolvers<void>();
  readonly release = Promise.withResolvers<void>();
  override async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
    let session = false;
    const value = await super.transaction((tx) => body({
      ...tx,
      get: (path) => { if (path.startsWith("studioSessions/")) session = true; return tx.get(path); },
    }));
    if (this.armed && session) { this.armed = false; this.entered.resolve(); await this.release.promise; }
    return value;
  }
}

describe("executor owner transaction fence", () => {
  test("a current owner changes the executor; a removed owner cannot commit a racing change", async () => {
    const db = new ExecutorRaceDatabase();
    const deps = testDeps({ db, databaseUid: UID });
    const session = await signIn(deps, ACCOUNT);
    await db.transaction(async (tx) => { tx.create(STUDIO_OWNER_ROSTER_PATH, initialStudioOwnerRoster([EMAIL])); });
    await withServer(deps, [], async (port) => {
      const send = (executor: string, expectedRevision: number) => loopbackRequest(port, { method: "POST", path: "/account/agents/executor", headers: {
        cookie: session.cookie, origin: deps.config.publicOrigin, "x-csrf-token": session.csrf, "content-type": "application/json",
      }, body: json({ executor, expectedRevision }) });
      expect((await send("studio", 0)).status).toBe(200);
      const saved = await db.get(agentExecutorPath(ACCOUNT));
      db.armed = true;
      const pending = send("assistant", 1);
      try {
        await Promise.race([db.entered.promise, pending.then((response) => { throw new Error(`request missed session barrier: ${response.status}`); })]);
        await changeStudioOwnerRoster(db, { expectedRevision: 1, owners: [] });
        db.release.resolve();
        expect((await pending).status).toBe(403);
        expect(await db.get(agentExecutorPath(ACCOUNT))).toEqual(saved);
      } finally { db.release.resolve(); }
    });
  });
});
