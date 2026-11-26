import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { studioDigest } from "../../src/hosted/studio/contract.ts";
import { readStudioCheckView, studioCheckRunHeadPath, studioCheckRunPath, type StudioCheckRun, type StudioCheckSources } from "../../src/hosted/studio/control-sets.ts";
import { studioChecksViewOf, studioCheckSetViewOf } from "../../src/hosted/studio/control-views.ts";

const instrument = "still-decode-dimensions";
const medium = "image" as const;
const actor = { kind: "person", accountId: "owner" } as const;
const content = new TextEncoder().encode("test file");
const digest = `sha256:${createHash("sha256").update(content).digest("hex")}`;
const provenance = { class: "recorded", decision: "accepted", decidedBy: "jason@waldrip.net", decidedAt: "2026-11-12T12:00:00Z", why: "wrong size", source: { path: "record", sha256: digest, locator: "one" } };
const control = (id: string, expect: "pass" | "not_pass") => ({ id, label: id, check: "size", expect, ...(expect === "not_pass" ? { reason: "wrong_size" } : {}), subject: { kind: "still", media: [{ role: "still", sha256: digest, mediaType: "image/png", bytes: content.length }] }, input: null, where: null, provenance });
function fixture() {
 const db = new MemoryStateDatabase();
 let present = true;
 const manifest = { schemaVersion: 1, instrument, medium, kind: "measurement", controls: [control("good", "pass"), control("bad", "not_pass")], absent: [] };
 const sources: StudioCheckSources = { candidate: async (id, m) => id === instrument && m === medium ? new TextEncoder().encode(JSON.stringify(manifest)) : null, file: async () => present ? content : null, allowed: async () => true };
 return { db, sources, actor, hasPasskey: true, missing: () => { present = false; } };
}

describe("checks views", () => {
 test("lists every non-human graph row, links only candidates, and accounts for files", async () => {
  const s = fixture();
  const view = await studioChecksViewOf(s);
  expect(view.groups.map(group => group.name)).toEqual(["Documents", "Stills", "Picture", "Sound"]);
  const rows = view.groups.flatMap(group => group.rows);
  const row = rows.find(item => item.instrument === instrument && item.medium === medium);
  expect(row?.href).toBe(`/account/checks/${instrument}/${medium}`);
  expect(rows.some(item => item.href === null)).toBe(true);
  expect(view.files).toHaveLength(1);
  expect(view.files[0]?.present).toBe(true);
 });

 test("requires missing files before accepting and shows recorded attribution", async () => {
  const s = fixture(); s.missing();
  const view = await studioCheckSetViewOf({ ...s, instrument, medium });
  expect(view.actions.accept.enabled).toBe(false);
  expect(view.actions.accept.disabledLine).toBe("Add the example files first.");
  expect(view.good[0]?.decidedLine).toBe("Decided by Jason Waldrip on 12 November 2026.");
 });

 test("a current run appears in progress and disables another run or acceptance", async () => {
  const s = fixture(); const before = await readStudioCheckView(s.db, s.sources, instrument, medium, actor);
  await s.db.transaction(async tx => tx.set(`studioChecks/${instrument}~${medium}/progress/current`, { format: "studio-check-progress-v1", id: "run", manifestDigest: before.candidate.manifestDigest, expiresAt: Date.now() + 60_000 }));
  const view = await studioCheckSetViewOf({ ...s, instrument, medium });
  expect(view.word).toBe("In progress");
  expect(view.line).toBe("Running on the examples.");
  expect(view.actions.run.enabled).toBe(false);
  expect(view.actions.accept.enabled).toBe(false);
 });

 test("binds a complete run and distinguishes a failed reason from the expected reason", async () => {
  const s = fixture(); const before = await readStudioCheckView(s.db, s.sources, instrument, medium, actor);
  const run: StudioCheckRun = { format: "studio-check-run-v1", instrument, medium, manifestDigest: before.candidate.manifestDigest, runId: "run-1", checks: ["size"], judge: null, results: [{ controlId: "good", outcome: "pass", reason: null }, { controlId: "bad", outcome: "not_pass", reason: "blank" }] };
  await s.db.transaction(async tx => { tx.create(studioCheckRunPath(instrument, medium, run.runId), run); tx.create(studioCheckRunHeadPath(instrument, medium, run.manifestDigest, null), { runId: run.runId, runDigest: studioDigest(run) }); });
  const view = await studioCheckSetViewOf({ ...s, instrument, medium });
  expect(view.viewDigest).not.toBe(before.viewDigest);
  expect(view.bad[0]?.result?.asExpected).toBe(false);
  expect(view.actions.accept.disabledLine).toBe("Every example must come out as expected before you accept.");
 });
});
