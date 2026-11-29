import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { writeImportedProduction, type ImportedProductionInput, type ImportedRecordInput } from "../../../packages/pipeline/src/hosted/studio/imported.ts";
import { seedStarterFixture } from "../../../packages/pipeline/test/studio/fixtures/starter-production.ts";
import { createStudioRequestListener, studioRuntimeOf } from "../server/app.ts";
import { signIn } from "./agent-support.ts";
import { closeServer, listenLoopback, loopbackRequest, testDeps } from "./support.ts";

/**
 * An account that holds an imported production reads its account-wide pages as one that holds none does. The pages that read across
 * every production of an account (home, New production, Archived, Tools, Providers, Agents, Limits) were written for studio
 * productions; an import sits in the same account listing, and a page that asks every listed production for what only a studio
 * production has answers for the whole account with the first that has none. CI found it as the Limits page answering "Not found" for
 * a production that exists, in the lane run that follows the one that writes an import into the owner's account.
 */

const ACCOUNT = "acct-imported-pages";
const db = new MemoryStateDatabase();
const deps = testDeps({ db });
let server: Server;
let port = 0;
let cookie = "";
let studioId = "";
let importedId = "";

const sha = (character: string): string => character.repeat(64);
const record: ImportedRecordInput = {
  name: "Brief", sha256: sha("a"), views: [
    { stageId: "brief", blocks: [] },
    { stageId: "pages", blocks: [{ type: "heading", text: "As it was spoken: imported-recording" }, { type: "read", text: "An imported transcript." }] },
  ], kind: "document", source: "manifests/Brief.json", recordedAt: "2026-10-02T09:00:00.000Z",
  mediaType: "application/json", bytes: null, size: 20, content: { text: "Brief as it was kept." }, durationSeconds: null,
  summary: "Brief kept from the repository.", acceptance: null, checks: [], costMicros: null,
};
const state: ImportedProductionInput["state"] = {
  hostedAdmission: "imported-v1", stateFormat: "imported-state-v1",
  import: {
    source: { kind: "repository", path: "docs/plans/account-pages", revision: "a".repeat(40) }, sourceDigest: `sha256:${sha("e")}`,
    importedAt: "2026-11-14T10:00:00.000Z", importedBy: { kind: "system", component: "import" }, importId: "imp-account-pages", costMicros: null, costs: [],
  },
  form: "film", story: "scripted fiction", medium: "picture", recordedAs: "A pilot",
};

const get = (path: string) => loopbackRequest(port, { method: "GET", path, headers: { cookie } });
const body = (reply: { readonly body: string }): Record<string, unknown> => JSON.parse(reply.body) as Record<string, unknown>;

beforeAll(async () => {
  server = createServer(createStudioRequestListener(deps));
  port = await listenLoopback(server);
  cookie = (await signIn(deps, ACCOUNT)).cookie;
  studioId = await seedStarterFixture(studioRuntimeOf(deps), ACCOUNT, "Beside the import", "account-pages-starter");
  // Written last, so it is the newest in the account's listing: the first a page that takes the first listed production meets.
  importedId = (await writeImportedProduction(db, { owner: { kind: "person", accountId: ACCOUNT }, title: "The import", state, records: [record], media: null }, { clock: () => Date.now(), dryRun: false })).productionId;
});

afterAll(async () => {
  await closeServer(server);
});

describe("an account that holds an imported production", () => {
  test("reads every account-wide page", async () => {
    const pages = ["/api/studio/home?tz=UTC", "/api/studio/new", "/api/studio/archived", "/api/studio/tools", "/api/studio/account/providers", "/api/studio/account/agents"];
    for (const path of pages) {
      const reply = await get(path);
      expect([path, reply.status]).toEqual([path, 200]);
    }
    // Its home lists both, the import as the import it is.
    const items = body(await get("/api/studio/home?tz=UTC"))["items"] as readonly { readonly productionId: string }[];
    expect(items.map((item) => item.productionId).sort()).toEqual([importedId, studioId].sort());
  });

  test("reads imported transcript text without treating it as a live recording", async () => {
    const reply = await get(`/api/studio/productions/${importedId}/stages/pages`);
    expect(reply.status).toBe(200);
    expect(body(reply)).toMatchObject({
      imported: true,
      made: { kind: "document", blocks: [
        { type: "heading", text: "As it was spoken: imported-recording" },
        { type: "read", text: "An imported transcript." },
        expect.objectContaining({ type: "records" }),
      ] },
    });
  });

  test("has limits for the productions that have them: the import is not listed, is not the one named when none is asked for, and is not found by name", async () => {
    const named = await get(`/api/studio/account/limits?productionId=${studioId}`);
    expect(named.status).toBe(200);
    const view = body(named);
    expect((view["productions"] as readonly { readonly id: string }[]).map((item) => item.id)).toEqual([studioId]);
    expect(view["productionId"]).toBe(studioId);
    // With none asked for, the page names the first production that has limits, though the import is the newest listed.
    const unnamed = await get("/api/studio/account/limits");
    expect(unnamed.status).toBe(200);
    expect(body(unnamed)["productionId"]).toBe(studioId);
    // An import has no limits to set: asked for by name it is not found, as a production of another account is.
    const asked = await get(`/api/studio/account/limits?productionId=${importedId}`);
    expect([asked.status, body(asked)]).toEqual([404, { error: "not_found" }]);
    const other = await get("/api/studio/account/limits?productionId=not-a-production");
    expect([other.status, body(other)]).toEqual([404, { error: "not_found" }]);
  });
});
