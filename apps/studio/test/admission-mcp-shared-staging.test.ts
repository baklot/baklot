import { expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import type { StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { readStudioAssetState } from "../../../packages/pipeline/src/hosted/studio/shared-change.ts";
import { askStudioSharedChange } from "../../../packages/pipeline/src/hosted/studio/shared-work.ts";
import { initialStudioOwnerRoster, STUDIO_OWNER_ROSTER_PATH } from "../../../packages/pipeline/src/hosted/studio/person-admission-state.ts";
import { STUDIO_STARTER } from "../../../packages/pipeline/src/hosted/studio/starter.ts";
import { seedStarterFixture } from "../../../packages/pipeline/test/studio/fixtures/starter-production.ts";
import { studioRuntimeOf } from "../server/app.ts";
import { ACCOUNT, connectAgent, fieldOf, form, json, member, parse, registeredClient, signIn, verifierOf, withServer } from "./agent-support.ts";
import { loopbackRequest, testDeps, type LoopbackResponse } from "./support.ts";

const UID = "11111111-1111-4111-8111-111111111111";
const EMAIL = `${ACCOUNT}@example.test`;
const asset = { projectId: STUDIO_STARTER.series.seriesId, type: "canon", key: "style" } as const;

class StagingRace extends MemoryStateDatabase {
  armed = false;
  readonly entered = Promise.withResolvers<void>();
  readonly release = Promise.withResolvers<void>();
  private readonly barrier = new Error("pause staging");
  override async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
    try {
      return await super.transaction((tx) => body({
        ...tx,
        create: (path, value) => {
          if (this.armed && path.includes("/stateValues/") && path.includes("/pages/")) {
            this.armed = false;
            throw this.barrier;
          }
          tx.create(path, value);
        },
      }));
    } catch (error) {
      if (error !== this.barrier) throw error;
      this.entered.resolve();
      await this.release.promise;
      return super.transaction(body);
    }
  }
}

function resultOf(response: LoopbackResponse): { readonly isError: boolean; readonly payload: Record<string, unknown> } {
  if (response.status !== 200) throw new Error(`MCP request refused: ${response.status} ${response.body}`);
  const result = member(parse(response), "result");
  const content = member(result, "content");
  if (!Array.isArray(content) || content.length === 0) throw new Error(`missing MCP result: ${response.body}`);
  return { isError: member(result, "isError") === true, payload: JSON.parse(fieldOf(content[0], "text")) as Record<string, unknown> };
}

test.each(["direct", "named work"] as const)("mounted shared proposal %s is fenced at staging", async (branch) => {
  for (const revokeBeforeStaging of [false, true]) {
    const db = new StagingRace();
    const deps = testDeps({ db, databaseUid: UID });
    const owner = await signIn(deps, ACCOUNT);
    await db.transaction(async (tx) => { tx.create(STUDIO_OWNER_ROSTER_PATH, initialStudioOwnerRoster([EMAIL])); });
    const rt = studioRuntimeOf(deps);
    await seedStarterFixture(rt, ACCOUNT, `Shared ${branch}`, `shared-${branch}`);
    let workId: string | undefined;
    let noteId: string | undefined;
    if (branch === "named work") {
      const state = await readStudioAssetState(db, ACCOUNT, asset);
      const asked = await askStudioSharedChange(rt, ACCOUNT, { kind: "person", accountId: ACCOUNT }, { asset, viewDigest: state.viewDigest, body: "Add a visual motif." });
      if (asked.work?.kind !== "queued") throw new Error("shared work was not queued");
      workId = asked.work.work.workId;
      noteId = asked.noteId;
    }
    await withServer(deps, [], async (port) => {
      const client = await registeredClient(port);
      const issued = await connectAgent(port, deps, owner, client, verifierOf());
      const call = (name: string, args: unknown) => loopbackRequest(port, { method: "POST", path: "/mcp", headers: {
        authorization: `Bearer ${issued.access}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25",
      }, body: json({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
      const read = resultOf(await call("studio_read_shared_asset", asset));
      if (read.isError) throw new Error(`cannot read fixture asset: ${JSON.stringify(read.payload)}`);
      const document = read.payload.document;
      if (document === null || typeof document !== "object" || Array.isArray(document) || !Array.isArray(Reflect.get(document, "entries"))) throw new Error("invalid fixture canon");
      const content = { ...document, entries: [...Reflect.get(document, "entries"), { key: "style:admission-test", domain: "style", body: { description: "A fictional motif." } }] };
      const args = { ...asset, baseRevision: read.payload.version, content, summary: "Add a motif.", answers: noteId === undefined ? [] : [{ noteId, body: "Added the motif." }], ...(workId === undefined ? {} : { workId }) };
      const before = new Set(db.exportDocuments().keys());
      const beforeState = await readStudioAssetState(db, ACCOUNT, asset);
      db.armed = revokeBeforeStaging;
      const pending = call("studio_propose_shared_change", args);
      try {
        if (revokeBeforeStaging) {
          await Promise.race([db.entered.promise, pending.then((response) => { throw new Error(`staging barrier missed: ${response.status} ${response.body}`); })]);
          const revoked = await loopbackRequest(port, { method: "POST", path: "/oauth/revoke", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ token: issued.access, client_id: client }) });
          expect(revoked.status).toBe(200);
          db.release.resolve();
        }
        const result = resultOf(await pending);
        if (revokeBeforeStaging) {
          expect(result.isError).toBe(true);
          expect(result.payload).toEqual({ error: "invalid_token" });
          expect([...db.exportDocuments().keys()].filter((path) => !before.has(path) && path.includes("/stateValues/"))).toEqual([]);
          expect(await readStudioAssetState(db, ACCOUNT, asset)).toEqual(beforeState);
        } else {
          expect(result.isError).toBe(false);
          expect(typeof result.payload.proposalId).toBe("string");
        }
      } finally { db.release.resolve(); }
    });
  }
});
