import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { seedStarterFixture } from "../../../packages/pipeline/test/studio/fixtures/starter-production.ts";
import { studioRuntimeOf } from "../server/app.ts";
import { sessionPath } from "../server/session.ts";
import { strictAdmissionDatabase } from "../../../packages/pipeline/src/hosted/studio/admission-reader.ts";
import { assertStudioAccessCurrent, studioAccessOf, StudioAccessRefused } from "../../../packages/pipeline/src/hosted/studio/access.ts";
import { initialStudioOwnerRoster, nextStudioOwnerRoster, parseStudioOwnerRoster, STUDIO_OWNER_ROSTER_PATH } from "../../../packages/pipeline/src/hosted/studio/person-admission-state.ts";
import { studioStageNotesHeadPath } from "../../../packages/pipeline/src/hosted/studio/stage-calls.ts";
import { ACCOUNT, OTHER_ACCOUNT, fieldOf, json, parse, signIn, withServer, type SignedIn } from "./agent-support.ts";
import { commissionBody, loopbackRequest, testDeps, type LoopbackResponse } from "./support.ts";

const UID = "11111111-1111-4111-8111-111111111111";
const OWNER_EMAIL = `${ACCOUNT}@example.test`;
const OTHER_EMAIL = `${OTHER_ACCOUNT}@example.test`;

function request(port: number, session: SignedIn, method: "GET" | "POST", path: string, body?: unknown): Promise<LoopbackResponse> {
  return loopbackRequest(port, { method, path, headers: {
    cookie: session.cookie, ...(method === "POST" ? { origin: "http://localhost:4317", "x-csrf-token": session.csrf, "content-type": "application/json" } : {}),
  }, ...(body === undefined ? {} : { body: json(body) }) });
}

describe("owner admission on mounted production routes", () => {
  test("an unavailable roster refuses a session without revoking it", async () => {
    const db = new MemoryStateDatabase();
    const deps = testDeps({ db, databaseUid: UID });
    const session = await signIn(deps, ACCOUNT);
    const before = await db.get(sessionPath(session.token));
    await withServer(deps, [], async (port) => {
      const refused = await request(port, session, "GET", "/auth/session");
      expect(refused.status).toBe(500);
      expect(await db.get(sessionPath(session.token))).toEqual(before);
    });
  });

  test("a former owner keeps an unrelated invitation but cannot read or write their former production", async () => {
    const db = new MemoryStateDatabase();
    const deps = testDeps({ db, databaseUid: UID });
    const owner = await signIn(deps, ACCOUNT);
    const other = await signIn(deps, OTHER_ACCOUNT);
    await db.transaction(async (tx) => {
      const first = await tx.get<Record<string, unknown>>(`studioAccounts/${ACCOUNT}`);
      const second = await tx.get<Record<string, unknown>>(`studioAccounts/${OTHER_ACCOUNT}`);
      if (first === null || second === null) throw new Error("fixture accounts missing");
      tx.set(`studioAccounts/${ACCOUNT}`, { ...first, admissionGeneration: 1 });
      tx.set(`studioAccounts/${OTHER_ACCOUNT}`, { ...second, admissionGeneration: 1 });
      tx.create(STUDIO_OWNER_ROSTER_PATH, initialStudioOwnerRoster([OWNER_EMAIL, OTHER_EMAIL]));
    });
    await withServer(deps, [], async (port) => {
      const make = async (session: SignedIn, token: string) => {
        const response = await request(port, session, "POST", "/api/studio/productions", commissionBody(token, token));
        expect(response.status).toBe(200);
        return fieldOf(parse(response), "productionId");
      };
      const ownId = await seedStarterFixture(studioRuntimeOf(deps), ACCOUNT, "own-film", "own-film");
      const invitedId = await make(other, "invited-film");
      const invitation = await request(port, other, "POST", `/api/studio/productions/${invitedId}/invitations`, { email: OWNER_EMAIL, role: "approver" });
      expect(invitation.status).toBe(200);
      const ownRoot = `/api/studio/productions/${ownId}`;
      expect((await request(port, owner, "GET", ownRoot)).status).toBe(200);
      const stage = await request(port, owner, "GET", `${ownRoot}/stages/pages`);
      expect(stage.status).toBe(200);
      const viewDigest = fieldOf(parse(stage), "viewDigest");
      const saved = await request(port, owner, "POST", `${ownRoot}/stages/pages/notes`, { viewDigest, body: "Keep this note." });
      if (saved.status !== 200) throw new Error(`note refused: ${saved.status} ${saved.body}; stage ${stage.body}`);
      const address = { accountId: ACCOUNT, productionId: ownId };
      const oldAccess = await studioAccessOf(strictAdmissionDatabase(db), { accountId: ACCOUNT, email: OWNER_EMAIL }, ownId);
      const savedHead = await db.get(studioStageNotesHeadPath(address, "pages"));
      expect(savedHead).not.toBeNull();
      await db.transaction(async (tx) => {
        const roster = parseStudioOwnerRoster(await tx.get(STUDIO_OWNER_ROSTER_PATH));
        tx.set(STUDIO_OWNER_ROSTER_PATH, nextStudioOwnerRoster(roster, [OTHER_EMAIL]));
      });
      expect((await request(port, owner, "GET", ownRoot)).status).toBe(404);
      expect((await request(port, owner, "GET", `/api/studio/productions/${invitedId}`)).status).toBe(200);
      const denied = await request(port, owner, "POST", `${ownRoot}/stages/pages/notes`, { viewDigest, body: "Must not be saved." });
      expect(denied.status).toBe(404);
      expect(await db.get(studioStageNotesHeadPath(address, "pages"))).toEqual(savedHead);
      await expect(db.transaction((tx) => assertStudioAccessCurrent(tx, oldAccess))).rejects.toBeInstanceOf(StudioAccessRefused);
      await db.transaction(async (tx) => {
        const roster = parseStudioOwnerRoster(await tx.get(STUDIO_OWNER_ROSTER_PATH));
        tx.set(STUDIO_OWNER_ROSTER_PATH, nextStudioOwnerRoster(roster, [OWNER_EMAIL, OTHER_EMAIL]));
      });
      await expect(db.transaction((tx) => assertStudioAccessCurrent(tx, oldAccess))).rejects.toBeInstanceOf(StudioAccessRefused);
      expect((await request(port, owner, "GET", ownRoot)).status).toBe(200);
    });
  });
});
