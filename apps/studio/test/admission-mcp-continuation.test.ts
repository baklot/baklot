import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import type { StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { initialStudioOwnerRoster, STUDIO_OWNER_ROSTER_PATH } from "../../../packages/pipeline/src/hosted/studio/person-admission-state.ts";
import { changeStudioOwnerRoster } from "../../../packages/pipeline/src/hosted/studio/invitations.ts";
import { studioActJournalPath } from "../../../packages/pipeline/src/hosted/studio/act-journal-store.ts";
import { readStudioWorkFence } from "../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import { MemoryArtifacts } from "../../../packages/pipeline/test/studio/fixtures/produce-flow.ts";
import { startStudioLocalStack } from "../server/local-stack.ts";
import { ACCOUNT, connectAgent, fieldOf, form, json, member, parse, registeredClient, signIn, verifierOf } from "./agent-support.ts";
import { testBundleDirectory } from "./bundle.ts";
import { commissionBody, loopbackRequest, type LoopbackResponse } from "./support.ts";

const UID = "11111111-1111-4111-8111-111111111111";
const EMAIL = `${ACCOUNT}@example.test`;

/** Stop after the last successful grant check before journal delivery, not inside the database lock. */
class ContinuationRaceDatabase extends MemoryStateDatabase {
  armed = false;
  candidate = false;
  checks = 0;
  readonly entered = Promise.withResolvers<void>();
  readonly release = Promise.withResolvers<void>();

  override async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
    let candidate = false;
    let wrote = false;
    let tokenRead = false;
    const result = await super.transaction((tx) => body({
      get: (path) => { if (path.startsWith("studioAgentTokens/")) tokenRead = true; return tx.get(path); },
      create: (path, value) => { wrote = true; if (path.includes("/agentCandidates/")) candidate = true; tx.create(path, value); },
      set: (path, value) => { wrote = true; tx.set(path, value); },
      delete: (path) => { wrote = true; tx.delete(path); },
    }));
    if (this.armed && candidate) this.candidate = true;
    else if (this.armed && this.candidate && tokenRead && !wrote && ++this.checks === 2) {
      this.armed = false;
      this.entered.resolve();
      await this.release.promise;
    }
    return result;
  }
}

function resultOf(response: LoopbackResponse): Record<string, unknown> {
  expect(response.status).toBe(200);
  const result = member(parse(response), "result");
  const content = member(result, "content");
  if (!Array.isArray(content) || content.length === 0) throw new Error(`missing MCP result: ${response.body}`);
  return JSON.parse(fieldOf(content[0], "text")) as Record<string, unknown>;
}

async function setup() {
  const db = new ContinuationRaceDatabase();
  await db.transaction(async (tx) => { tx.create(STUDIO_OWNER_ROSTER_PATH, initialStudioOwnerRoster([EMAIL])); });
  const stack = await startStudioLocalStack({
    db, accounts: [EMAIL], testOnlyDatabaseUid: UID, bundleDir: await testBundleDirectory(),
    providerIo: () => ({
      content: new MemoryArtifacts(),
      sign: async () => { throw new Error("unexpected provider signing"); },
      fetch: async () => { throw new Error("unexpected provider fetch"); },
    }),
  });
  const session = await signIn(stack.deps, ACCOUNT);
  const created = await loopbackRequest(stack.port, { method: "POST", path: "/api/studio/productions", headers: {
    cookie: session.cookie, origin: stack.origin, "x-csrf-token": session.csrf, "content-type": "application/json",
  }, body: json(commissionBody("Admission continuation", "admission-continuation")) });
  if (created.status !== 200) throw new Error(`commission refused ${created.status}: ${created.body}`);
  const productionId = fieldOf(parse(created), "productionId");
  const clientId = await registeredClient(stack.port);
  const issued = await connectAgent(stack.port, stack.deps, session, clientId, verifierOf());
  const call = (name: string, args: unknown) => loopbackRequest(stack.port, { method: "POST", path: "/mcp", headers: {
    authorization: `Bearer ${issued.access}`, "content-type": "application/json",
    accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25",
  }, body: json({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
  const listed = resultOf(await call("studio_work_list", { productionId }));
  const items = listed["items"];
  if (!Array.isArray(items)) throw new Error(`work list unavailable: ${JSON.stringify(listed)}`);
  const make = items.find((item) => member(item, "stageId") === "brief" && member(item, "kind") === "make");
  if (make === undefined) throw new Error(`brief work unavailable: ${JSON.stringify(items)}`);
  const workId = fieldOf(make, "workId");
  const read = resultOf(await call("studio_work_read", { workId }));
  const challengeId = fieldOf(read, "challengeId");
  const brief = { schemaVersion: 1, title: "Admission continuation", purpose: "Explain the subject.", subject: "A short factual film.", reason: "The commission.", decision: "Approve the film.", scope: "One short film.", form: "film", story: "factual essay", container: "standalone" };
  const submit = () => call("studio_work_submit", {
    workId, challengeId,
    documents: [{ artifactId: "brief", operations: [{ op: "set", path: "", from: null, before: null, value: brief }] }],
    expectedEffects: ["The brief states the commission's own facts for the person to accept."], answers: [],
  });
  return { db, stack, clientId, issued, productionId, submit };
}

describe("connected result continuation", () => {
  test("an admitted agent submits a candidate and delivers its journal", async () => {
    const w = await setup();
    try {
      const submitted = resultOf(await w.submit());
      expect(submitted).toMatchObject({ result: "candidate" });
      const journal = await w.db.get(studioActJournalPath({ accountId: ACCOUNT, productionId: w.productionId }));
      expect(journal).toBeNull();
    } finally { await w.stack.close(); }
  });
  test.each(["revocation", "owner removal"] as const)("%s after the precheck stops the real journal continuation", async (cause) => {
    const w = await setup();
    w.db.armed = true;
    const pending = w.submit();
    try {
      await Promise.race([w.db.entered.promise, pending.then((response) => { throw new Error(`submission missed continuation barrier: ${response.status} ${response.body}`); })]);
      if (cause === "revocation") {
        const revoked = await loopbackRequest(w.stack.port, { method: "POST", path: "/oauth/revoke", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ token: w.issued.access, client_id: w.clientId }) });
        expect(revoked.status).toBe(200);
      } else {
        await changeStudioOwnerRoster(w.db, { expectedRevision: 1, owners: [] });
      }
      const path = studioActJournalPath({ accountId: ACCOUNT, productionId: w.productionId });
      const journal = await w.db.get(path);
      expect(journal).not.toBeNull();
      const entries = member(journal, "entries");
      if (entries === null || typeof entries !== "object" || Array.isArray(entries)) throw new Error("journal entries missing");
      const saved = Object.values(entries).find((entry) => member(member(entry, "act"), "kind") === "work_finished");
      if (saved === undefined) throw new Error("work-finished token missing");
      const fence = await readStudioWorkFence(w.db, { accountId: ACCOUNT, productionId: w.productionId });
      expect(fence.state).toBe("active");
      const work = w.stack.composition().work;
      if (work?.deliverJournalAct === undefined) throw new Error("scheduler has no journal delivery");
      const deliver = work.deliverJournalAct;
      const delivered: { readonly key: string; readonly tokenId: string; readonly epoch: string | null; readonly outcome: string }[] = [];
      work.deliverJournalAct = async (address, token, epoch) => {
        const outcome = await deliver(address, token, epoch);
        delivered.push({ ...token, epoch, outcome });
        return outcome;
      };
      const logs: string[] = [];
      const log = work.log;
      work.log = (line) => { logs.push(line); log(line); };
      w.db.release.resolve();
      const response = await pending;
      expect(response.status === 401 || response.body.includes("invalid_token")).toBe(true);
      expect(await w.db.get(path)).toEqual(journal);
      const repeated = await w.submit();
      expect(repeated.status === 401 || repeated.body.includes("invalid_token")).toBe(true);
      await w.stack.sweep();
      expect(delivered).toContainEqual({ key: fieldOf(saved, "key"), tokenId: fieldOf(saved, "tokenId"), epoch: fence.epoch, outcome: "delivered" });
      expect(logs.some((line) => line.includes("studio work failed"))).toBe(false);
      expect(await w.db.get(path)).toBeNull();
    } finally {
      w.db.release.resolve();
      await w.stack.close();
    }
  });
});
