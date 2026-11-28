import { expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../packages/pipeline/src/hosted/memory-state.ts";
import { assistantGrantReport } from "./assistant-grants.ts";

const owner = "owner@example.com";
test("counts only this owner's unrevoked studio work grants", async () => {
  const db = new MemoryStateDatabase();
  await db.transaction(async (tx) => {
    tx.set(`studioAccountAgentGrants/${owner}`, { grantIds: ["one", "revoked", "other-scope", "other-owner"] });
    const put = (id: string, accountId: string, scope: string, revokedAt: number | null, clientName: string) => tx.set(`studioAgentGrants/${id}`, { grantId: id, clientId: id, accountId, scope, revokedAt, clientName, createdAt: 1 });
    put("one", owner, "studio:work", null, "Assistant");
    put("revoked", owner, "studio:work", 5, "Revoked");
    put("other-scope", owner, "studio:read", null, "Reader");
    put("other-owner", "other@example.com", "studio:work", null, "Other");
  });
  expect(await assistantGrantReport(db, owner)).toEqual({ line: "STUDIO ASSISTANTS owner@example.com: 1 active studio:work grants (Assistant)", ok: true });
  expect(await assistantGrantReport(db, "nobody@example.com")).toEqual({ line: "STUDIO ASSISTANTS nobody@example.com: 0 active studio:work grants ()", ok: false });
});
