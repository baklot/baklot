import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { hostedAccountKey } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { writeImportedProduction, type ImportedProductionInput, type ImportedRecordInput } from "../../../packages/pipeline/src/hosted/studio/imported.ts";
import { studioChangeSendReadinessPath } from "../../../packages/pipeline/src/hosted/studio/change-send-index.ts";
import { studioArchivedPath } from "../../../packages/pipeline/src/hosted/studio/production-listing.ts";
import { studioResumeHoldPath } from "../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import { fenceStudioWorkDatabase } from "../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { seedStarterFixture } from "../../../packages/pipeline/test/studio/fixtures/starter-production.ts";
import { createStudioRequestListener, studioRuntimeOf } from "../server/app.ts";
import { signIn } from "./agent-support.ts";
import { closeServer, listenLoopback, loopbackRequest, testDeps } from "./support.ts";

/**
 * An owner can take an imported production off their list, and put it back, through the routes the Productions page calls. An import
 * has no work to hold, so Archive only hides it: it needs no readiness receipt, no writer cutover and leaves no hold behind.
 */

const ACCOUNT = "acct-imported-archive";
const origin = "http://localhost:4317";
const db = new MemoryStateDatabase();
// No writer cutover is attested and no readiness receipt exists: a studio production could not be archived here.
const deps = testDeps({ db });
let server: Server;
let port = 0;
let session: { readonly cookie: string; readonly csrf: string };
let importedId = "";
let studioId = "";

const sha = (character: string): string => character.repeat(64);
const record: ImportedRecordInput = {
  name: "Brief", sha256: sha("a"), views: [{ stageId: "brief", blocks: [] }], kind: "document", source: "manifests/Brief.json", recordedAt: "2026-10-02T09:00:00.000Z",
  mediaType: "application/json", bytes: null, size: 20, content: { text: "Brief as it was kept." }, durationSeconds: null,
  summary: "Brief kept from the repository.", acceptance: null, checks: [], costMicros: 1_500_000,
};
const state: ImportedProductionInput["state"] = {
  hostedAdmission: "imported-v1", stateFormat: "imported-state-v1",
  import: {
    source: { kind: "repository", path: "docs/plans/archive-routes", revision: "a".repeat(40) }, sourceDigest: `sha256:${sha("e")}`,
    importedAt: "2026-11-14T10:00:00.000Z", importedBy: { kind: "system", component: "import" }, importId: "imp-archive-routes", costMicros: 1_500_000, costs: [{ where: "the record", micros: 1_500_000 }],
  },
  form: "film", story: "scripted fiction", medium: "picture", recordedAs: "A pilot",
};

async function send(method: string, path: string, body?: unknown) {
  const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  return loopbackRequest(port, {
    method, path, body: bytes, headers: {
      origin, cookie: session.cookie, "x-csrf-token": session.csrf,
      ...(bytes === undefined ? {} : { "content-type": "application/json", "content-length": String(bytes.length) }),
    },
  });
}
const json = (reply: { readonly body: string }): Record<string, unknown> => JSON.parse(reply.body) as Record<string, unknown>;
const listed = async (): Promise<string[]> => ((json(await send("GET", "/api/studio/home?tz=UTC"))["items"] as readonly { readonly productionId: string }[]).map((item) => item.productionId));
const archivedItems = async (): Promise<readonly { readonly productionId: string; readonly title: string; readonly spend: { readonly line: string } }[]> =>
  json(await send("GET", "/api/studio/archived"))["items"] as readonly { readonly productionId: string; readonly title: string; readonly spend: { readonly line: string } }[];

beforeAll(async () => {
  server = createServer(createStudioRequestListener(deps));
  port = await listenLoopback(server);
  session = await signIn(deps, ACCOUNT);
  studioId = await seedStarterFixture(studioRuntimeOf(deps), ACCOUNT, "Beside the import", "archive-starter");
  importedId = (await writeImportedProduction(db, { owner: { kind: "person", accountId: ACCOUNT }, title: "The import", state, records: [record], media: null }, { clock: () => Date.now(), dryRun: false })).productionId;
});

afterAll(async () => {
  await closeServer(server);
});

describe("an owner archives and restores an imported production", () => {
  test("Archive takes the row off the active list and Restore brings it back", async () => {
    expect((await listed()).sort()).toEqual([importedId, studioId].sort());
    const archived = await send("POST", `/api/studio/productions/${importedId}/archive`, {});
    expect([archived.status, json(archived)]).toEqual([200, { productionId: importedId, archived: true }]);
    expect(await listed()).toEqual([studioId]);
    // The Archived page names it with the title and the cost it was imported with, though an import has no budget.
    expect(await archivedItems()).toMatchObject([{ productionId: importedId, title: "The import", spend: { line: "$1.50 spent on record. Imported productions cannot spend." } }]);
    // An archived production is not found at its own address, as any archived production is not.
    expect((await send("GET", `/api/studio/productions/${importedId}/stages/brief`)).status).toBe(404);

    const restored = await send("POST", `/api/studio/productions/${importedId}/restore`, {});
    expect([restored.status, json(restored)]).toEqual([200, { productionId: importedId, archived: false }]);
    expect((await listed()).sort()).toEqual([importedId, studioId].sort());
    expect(await archivedItems()).toEqual([]);
    expect((await send("GET", `/api/studio/productions/${importedId}/stages/brief`)).status).toBe(200);
  });

  test("it leaves no hold, no readiness receipt and no act behind, and the import can be written again", async () => {
    const address = { accountId: ACCOUNT, productionId: importedId };
    expect((await send("POST", `/api/studio/productions/${importedId}/archive`, {})).status).toBe(200);
    // Archive again, and Restore twice: each answers without changing anything the second time.
    expect((await send("POST", `/api/studio/productions/${importedId}/archive`, {})).status).toBe(200);
    // While it is archived a re-import is refused as for any archived production; Restore leaves no hold, so the fence is open again at once.
    await expect(fenceStudioWorkDatabase(db, address)).rejects.toThrow("production_archived");
    expect((await send("POST", `/api/studio/productions/${importedId}/restore`, {})).status).toBe(200);
    expect((await send("POST", `/api/studio/productions/${importedId}/restore`, {})).status).toBe(200);
    expect((await fenceStudioWorkDatabase(db, address)).epoch).toBeNull();
    expect(await db.get(studioResumeHoldPath(address))).toBeNull();
    expect(await db.get(studioChangeSendReadinessPath(address))).toBeNull();
    expect(await db.get(studioArchivedPath(ACCOUNT))).toMatchObject({ productions: [] });
    expect(await db.listActions(hostedAccountKey(ACCOUNT), importedId)).toEqual([]);
    const planned = await writeImportedProduction(db, { owner: { kind: "person", accountId: ACCOUNT }, title: "The import", state, records: [record], media: null }, { clock: () => Date.now(), dryRun: true });
    expect(planned.outcome).toBe("planned");
  });

  test("another account's session cannot archive it, and a studio production still needs its own readiness", async () => {
    const stranger = await signIn(deps, "acct-imported-archive-other");
    const reply = await loopbackRequest(port, { method: "POST", path: `/api/studio/productions/${importedId}/archive`, body: Buffer.from("{}"), headers: { origin, cookie: stranger.cookie, "x-csrf-token": stranger.csrf, "content-type": "application/json", "content-length": "2" } });
    expect(reply.status).toBe(404);
    expect(await listed()).toContain(importedId);
    // The studio production is archived only once its writers are attested and it has its receipt, which this store has not: unchanged.
    const refused = await send("POST", `/api/studio/productions/${studioId}/archive`, {});
    expect([refused.status, json(refused)["error"]]).toEqual([409, "not_ready"]);
  });
});
