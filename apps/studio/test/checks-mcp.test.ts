import { expect, test } from "bun:test";
import { checkConfirmationSchema } from "../../../packages/core/src/studio/check-confirmation.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import type { StateDatabase, StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { studioDigest } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { loadStudioCheckCandidate, prepareStudioCheckCall, readStudioCheckView, recordStudioCheckCall, studioCheckCallHeadPath, studioCheckCallPath, studioCheckRunHeadPath, studioCheckRunPath, type StudioCheckCall, type StudioCheckRun, type StudioCheckSources } from "../../../packages/pipeline/src/hosted/studio/control-sets.ts";
import { runStudioCheckSet } from "../../../packages/pipeline/src/hosted/studio/control-runs.ts";
import { studioCheckSetViewOf } from "../../../packages/pipeline/src/hosted/studio/control-views.ts";
import type { StudioMeasurePort } from "../../../packages/pipeline/src/hosted/studio/instruments/media/port.ts";
import { MCP_CHECKS_TOOLS } from "../server/checks-mcp.ts";

const instrument = "still-decode-dimensions";
const medium = "image" as const;
const actor = { kind: "person", accountId: "owner" } as const;
const agent = { principal: { kind: "agent", onBehalfOf: "owner", clientId: "agent" }, fence: async () => {} } as const;
const other = { ...agent, principal: { ...agent.principal, onBehalfOf: "other" } };
const provenance = { class: "recorded", decision: "accepted", decidedBy: "assistant", decidedAt: "2026-11-12T12:00:00Z", why: "example", source: { path: "record", sha256: `sha256:${"a".repeat(64)}`, locator: "one" } };
const manifest = { schemaVersion: 1, instrument, medium, kind: "measurement", controls: [{ id: "good", label: "good", check: "size", expect: "pass", subject: { kind: "still", media: [] }, input: { bad: false }, where: null, provenance }, { id: "bad", label: "bad", check: "size", expect: "not_pass", reason: "wrong_size", subject: { kind: "still", media: [] }, input: { bad: true }, where: null, provenance }], absent: [] };
const sources: StudioCheckSources = { candidate: async (id, m) => id === instrument && m === medium ? new TextEncoder().encode(JSON.stringify(manifest)) : null, file: async () => null, allowed: async person => person.accountId === "owner" };

test("the confirmations tool is hidden and uncallable outside the confirmer account", async () => {
 const db = new MemoryStateDatabase();
 expect(await MCP_CHECKS_TOOLS.visible(db, sources, agent)).toBe(true);
 expect(await MCP_CHECKS_TOOLS.visible(db, sources, other)).toBe(false);
 const denied = await MCP_CHECKS_TOOLS.call(db, sources, other, "studio_checks_confirmations", {});
 expect(denied.isError).toBe(true);
 expect(denied.content[0]).toMatchObject({ type: "text", text: '{"error":"unknown_tool"}' });
});

test("the confirmer sees the current call and run digests", async () => {
 const db = new MemoryStateDatabase();
 const candidate = await loadStudioCheckCandidate(sources, instrument, medium);
 const run: StudioCheckRun = { format: "studio-check-run-v1", instrument, medium, manifestDigest: candidate.manifestDigest, runId: "run-1", checks: ["size"], judge: null, results: [{ controlId: "good", outcome: "pass", reason: null }, { controlId: "bad", outcome: "not_pass", reason: "wrong_size" }] };
 const recordDigest = studioDigest({ schema: "studio-check-confirmation-v1", instrument, medium, manifestDigest: candidate.manifestDigest, runId: run.runId, runDigest: studioDigest(run), checks: ["size"], judge: null });
 const call: StudioCheckCall = { format: "studio-check-call-v1", callId: `check-call-sha256:${"b".repeat(64)}`, call: "accept", instrument, medium, manifestDigest: candidate.manifestDigest, runId: run.runId, runDigest: studioDigest(run), checks: ["size"], judge: null, recordDigest, note: null, actor, credentialId: "credential", challengeId: "challenge", at: 1 };
 await db.transaction(async tx => { tx.create("studioAccounts/owner", { format: "studio-account-v1", email: "owner@example.test", createdAt: 1 }); tx.create(studioCheckRunPath(instrument, medium, run.runId), run); tx.create(studioCheckRunHeadPath(instrument, medium, run.manifestDigest, null), { runId: run.runId, runDigest: studioDigest(run) }); tx.create(studioCheckCallPath(instrument, medium, call.callId), call); tx.create(studioCheckCallHeadPath(instrument, medium, run.manifestDigest, null), { callId: call.callId }); });
 const result = await MCP_CHECKS_TOOLS.call(db, sources, agent, "studio_checks_confirmations", {});
 expect(result.isError).toBeUndefined();
 const content = result.content[0]; if (!content || content.type !== "text") throw new Error("missing response");
 expect(JSON.parse(content.text)).toMatchObject({ sets: [{ instrument, medium, manifestDigest: candidate.manifestDigest, runId: run.runId, runDigest: studioDigest(run), callId: call.callId, recordDigest: call.recordDigest }] });
 const response = JSON.parse(content.text) as { sets: { confirmation: unknown }[] };
 const confirmation = checkConfirmationSchema.parse(response.sets[0]?.confirmation);
 expect(confirmation.confirmedBy).toBe("owner@example.test");
 let transactions = 0;
 const racedDb: StateDatabase = {
  get: path => db.get(path), listActions: (account, production) => db.listActions(account, production),
  transaction: async <T>(body: (tx: StateTransaction) => Promise<T>) => {
   if (++transactions === 3) {
    const failed = { ...run, runId: "run-2", results: [{ controlId: "good", outcome: "pass" as const, reason: null }, { controlId: "bad", outcome: "pass" as const, reason: null }] };
    await db.transaction(async tx => { tx.create(studioCheckRunPath(instrument, medium, failed.runId), failed); tx.set(studioCheckRunHeadPath(instrument, medium, run.manifestDigest, null), { runId: failed.runId, runDigest: studioDigest(failed) }); });
   }
   return db.transaction(body);
  },
 };
 const raced = await MCP_CHECKS_TOOLS.call(racedDb, sources, agent, "studio_checks_confirmations", {});
 const racedContent = raced.content[0]; if (!racedContent || racedContent.type !== "text") throw new Error("missing response");
 expect(JSON.parse(racedContent.text)).toMatchObject({ sets: [{ confirmation: null, call: null, callId: null, recordDigest: null }] });
 await db.transaction(async tx => tx.set(studioCheckRunPath(instrument, medium, run.runId), { ...run, checks: ["blank"] }));
 const changed = await MCP_CHECKS_TOOLS.call(db, sources, agent, "studio_checks_confirmations", {});
 const changedContent = changed.content[0]; if (!changedContent || changedContent.type !== "text") throw new Error("missing response");
 expect(JSON.parse(changedContent.text)).toMatchObject({ sets: [{ confirmation: null }] });
});

test("a failing rerun removes the previous Accept from the view and MCP export", async () => {
 const db = new MemoryStateDatabase();
 await db.transaction(async tx => tx.create("studioAccounts/owner", { format: "studio-account-v1", email: "owner@example.test", createdAt: 1 }));
 let failBad = true;
 const measure: StudioMeasurePort = { async measure(request) { const bad = typeof request.subject.input === "object" && request.subject.input !== null && !Array.isArray(request.subject.input) && request.subject.input.bad === true; return { checks: [{ check: "size", result: bad && failBad ? "fail" : "pass", reasons: bad && failBad ? ["wrong_size"] : [], measured: { command: [], input: [], sha256: `sha256:${"a".repeat(64)}`, values: {}, ran: "2026-11-12T00:00:00Z", tool: "test", toolVersion: "1", read: null } }] }; } };
 const before = await readStudioCheckView(db, sources, instrument, medium, actor);
 await runStudioCheckSet({ db, sources, actor, instrument, medium, measure, viewDigest: before.viewDigest });
 const first = await readStudioCheckView(db, sources, instrument, medium, actor);
 const prepared = await prepareStudioCheckCall(db, instrument, medium, { actor, viewDigest: first.viewDigest, call: "accept", note: null }, { sources, clock: () => 1000 });
 await recordStudioCheckCall(db, instrument, medium, { actor, challengeId: prepared.challengeId, response: {} }, { sources, clock: () => 1000, verifier: { verify: async () => ({ credentialId: "test" }) } });
 const accepted = await readStudioCheckView(db, sources, instrument, medium, actor);
 expect((await studioCheckSetViewOf({ db, sources, actor, instrument, medium, hasPasskey: true })).word).toBe("Accepted");
 failBad = false;
 await runStudioCheckSet({ db, sources, actor, instrument, medium, measure, viewDigest: accepted.viewDigest });
 expect(await db.get(studioCheckCallHeadPath(instrument, medium, accepted.candidate.manifestDigest, null))).toBeNull();
 const oldCall = accepted.latestCall;
 expect(oldCall).not.toBeNull();
 if (oldCall === null) throw new Error("missing accepted call");
 await db.transaction(async tx => tx.set(studioCheckCallHeadPath(instrument, medium, accepted.candidate.manifestDigest, null), { callId: oldCall.callId }));
 expect((await studioCheckSetViewOf({ db, sources, actor, instrument, medium, hasPasskey: true })).word).toBe("Failed");
 const exported = await MCP_CHECKS_TOOLS.call(db, sources, agent, "studio_checks_confirmations", {});
 const content = exported.content[0]; if (!content || content.type !== "text") throw new Error("missing response");
 expect(JSON.parse(content.text)).toMatchObject({ sets: [{ instrument, medium, confirmation: null }] });
 const stale = await readStudioCheckView(db, sources, instrument, medium, actor);
 failBad = true;
 const repaired = await runStudioCheckSet({ db, sources, actor, instrument, medium, measure, viewDigest: stale.viewDigest });
 expect(repaired.runId).not.toBe(oldCall.runId);
});
