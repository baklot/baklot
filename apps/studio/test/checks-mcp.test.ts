import { expect, test } from "bun:test";
import { checkConfirmationSchema } from "../../../packages/core/src/studio/check-confirmation.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { studioDigest } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { loadStudioCheckCandidate, studioCheckCallHeadPath, studioCheckCallPath, studioCheckRunHeadPath, studioCheckRunPath, type StudioCheckCall, type StudioCheckRun, type StudioCheckSources } from "../../../packages/pipeline/src/hosted/studio/control-sets.ts";
import { MCP_CHECKS_TOOLS } from "../server/checks-mcp.ts";

const instrument = "still-decode-dimensions";
const medium = "image" as const;
const actor = { kind: "person", accountId: "owner" } as const;
const agent = { principal: { kind: "agent", onBehalfOf: "owner", clientId: "agent" }, fence: async () => {} } as const;
const other = { ...agent, principal: { ...agent.principal, onBehalfOf: "other" } };
const provenance = { class: "recorded", decision: "accepted", decidedBy: "assistant", decidedAt: "2026-11-12T12:00:00Z", why: "example", source: { path: "record", sha256: `sha256:${"a".repeat(64)}`, locator: "one" } };
const manifest = { schemaVersion: 1, instrument, medium, kind: "measurement", controls: [{ id: "good", label: "good", check: "size", expect: "pass", subject: { kind: "still", media: [] }, input: null, where: null, provenance }], absent: [] };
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
 const run: StudioCheckRun = { format: "studio-check-run-v1", instrument, medium, manifestDigest: candidate.manifestDigest, runId: "run-1", checks: ["size"], judge: null, results: [{ controlId: "good", outcome: "pass", reason: null }] };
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
 await db.transaction(async tx => tx.set(studioCheckRunPath(instrument, medium, run.runId), { ...run, checks: ["blank"] }));
 const changed = await MCP_CHECKS_TOOLS.call(db, sources, agent, "studio_checks_confirmations", {});
 const changedContent = changed.content[0]; if (!changedContent || changedContent.type !== "text") throw new Error("missing response");
 expect(JSON.parse(changedContent.text)).toMatchObject({ sets: [{ confirmation: null }] });
});
