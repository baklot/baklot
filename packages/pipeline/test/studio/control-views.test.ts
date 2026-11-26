import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { ControlMedium } from "../../../core/src/studio/common.ts";
import type { StudioGateRelease } from "../../../core/src/studio/gate-release.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { studioDigest, type StudioPerson } from "../../src/hosted/studio/contract.ts";
import { loadStudioCheckCandidate, readStudioCheckView, studioCheckCallHeadPath, studioCheckCallPath, studioCheckRunHeadPath, studioCheckRunPath, type StudioCheckCandidate, type StudioCheckRun, type StudioCheckSources } from "../../src/hosted/studio/control-sets.ts";
import { studioChecksViewOf, studioCheckSetViewOf } from "../../src/hosted/studio/control-views.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";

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

/** A candidate set, read from the committed manifests unless the test supplies its own bytes, with no example files stored. */
interface CommittedFixture {
 readonly db: MemoryStateDatabase;
 readonly sources: StudioCheckSources;
 readonly actor: StudioPerson;
 readonly hasPasskey: boolean;
 readonly candidate: StudioCheckCandidate;
}

async function committedFixture(id: string, m: ControlMedium, bytes?: Uint8Array): Promise<CommittedFixture> {
 const db = new MemoryStateDatabase();
 const manifest = bytes ?? new Uint8Array(await readFile(new URL(`../../../../manifests/studio-controls/candidates/${id}.${m}.json`, import.meta.url)));
 const sources: StudioCheckSources = { candidate: async (instrumentId, mediumId) => instrumentId === id && mediumId === m ? manifest : null, file: async () => null, allowed: async () => true };
 return { db, sources, actor, hasPasskey: true, candidate: await loadStudioCheckCandidate(sources, id, m) };
}

/** Writes a complete run and the Accept that names it, as the Accept route does, and returns the release that arms the set. */
async function acceptedFixture(s: CommittedFixture): Promise<StudioGateRelease> {
 const { instrument: id, medium: m, controls } = s.candidate.manifest;
 const checks = [...new Set(controls.map(item => item.check))].sort();
 const run: StudioCheckRun = { format: "studio-check-run-v1", instrument: id, medium: m, manifestDigest: s.candidate.manifestDigest, runId: "accepted-run", checks, judge: null,
  results: controls.map(item => ({ controlId: item.id, outcome: item.expect, reason: item.reason ?? null })) };
 const runDigest = studioDigest(run);
 const recordDigest = studioDigest({ schema: "studio-check-confirmation-v1", instrument: id, medium: m, manifestDigest: run.manifestDigest, runId: run.runId, runDigest, checks, judge: null });
 const callId = `check-call-${studioDigest(id)}`;
 const call = { format: "studio-check-call-v1", callId, call: "accept", instrument: id, medium: m, manifestDigest: run.manifestDigest, runId: run.runId, runDigest, checks, judge: null, recordDigest, note: null, actor, credentialId: "credential", challengeId: "challenge", at: 1 };
 await s.db.transaction(async tx => {
  tx.set(studioCheckRunPath(id, m, run.runId), run);
  tx.set(studioCheckRunHeadPath(id, m, run.manifestDigest, null), { runId: run.runId, runDigest });
  tx.set(studioCheckCallPath(id, m, callId), call);
  tx.set(studioCheckCallHeadPath(id, m, run.manifestDigest, null), { callId });
 });
 return { ...STUDIO_GATE_RELEASE, instruments: { ...STUDIO_GATE_RELEASE.instruments, [id]: { implementationDigest: studioDigest("implementation"), controls: { [m]: run.manifestDigest }, armed: { [m]: { confirmation: { callId, recordDigest }, checks, judge: null } } } } };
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

 test("an armed set decides only its confirmed checks, names the rest for a person, and never claims the whole instrument", async () => {
  const s = await committedFixture("shot-inspection", "photoreal");
  const release = await acceptedFixture(s);
  const view = await studioCheckSetViewOf({ ...s, release, instrument: "shot-inspection", medium: "photoreal" });
  expect(view.coverage).toEqual({
   armed: [{ id: "continuity", label: "No jumps" }, { id: "motion", label: "Movement" }],
   needsPerson: [{ id: "camera", label: "Steady camera" }, { id: "text", label: "Text in the picture" }],
   needsPersonLine: "A person is the check here for: Steady camera, Text in the picture.",
  });
  expect(view.line).toBe("Accepted on 1 January 1970. Confirmed checks decide in the running release.");
  expect(view.checksLine).toBe("What it checks: No jumps, Movement. A person is the check here for: Steady camera, Text in the picture.");
  const list = await studioChecksViewOf({ ...s, release });
  const row = list.groups.flatMap(group => group.rows).find(item => item.instrument === "shot-inspection" && item.medium === "photoreal");
  expect(row?.line).toBe("Accepted on 1 January 1970. Confirmed checks decide in the running release.");
  expect(row?.sentence).toBe("No jumps, Movement. A person is the check here for: Steady camera, Text in the picture.");
 });

 test("a set that drops a committed check cannot be armed as it stands, before and after acceptance, in both views", async () => {
  const cases = [
   { id: "shot-inspection", medium: "photoreal" as const, missing: [{ id: "camera", label: "Steady camera" }] },
   { id: "container-facts-ffprobe", medium: "photoreal" as const, missing: [{ id: "sound", label: "Sound" }] },
   { id: "loudness-measured", medium: "audio" as const, missing: [{ id: "range", label: "How much it varies" }, { id: "true_peak", label: "Loudest peak" }] },
   { id: "still-decode-dimensions", medium: "image" as const, missing: [{ id: "size", label: "Size" }] },
  ];
  for (const item of cases) {
   const s = await committedFixture(item.id, item.medium);
   const before = await studioCheckSetViewOf({ ...s, instrument: item.id, medium: item.medium });
   expect(before.coverage, item.id).toBeNull();
   expect(before.promotion.promotable, item.id).toBe(false);
   expect(before.promotion.missing, item.id).toEqual(item.missing);
   expect(before.promotion.line, item.id).toContain("This set cannot be armed as it stands:");
   expect(before.promotion.line, item.id).toContain("Accepting it records your approval; it will not arm until those examples are added.");
   expect(before.actions.accept.disabledLine, item.id).toBe("Add the example files first.");
   await acceptedFixture(s);
   const after = await studioCheckSetViewOf({ ...s, instrument: item.id, medium: item.medium });
   expect(after.word, item.id).toBe("Accepted");
   expect(after.line, item.id).toContain("cannot be armed");
   expect(after.line, item.id).not.toContain("once the next release ships");
   const list = await studioChecksViewOf(s);
   const row = list.groups.flatMap(group => group.rows).find(candidate => candidate.instrument === item.id && candidate.medium === item.medium);
   expect(row?.line, item.id).toContain("cannot be armed");
   expect(row?.line, item.id).not.toContain("once the next release ships");
  }
 });

 test("an accepted set that covers the committed floor says it decides once the next release ships", async () => {
  const manifest = JSON.parse(await readFile(new URL("../../../../manifests/studio-controls/candidates/still-decode-dimensions.image.json", import.meta.url), "utf8")) as { controls: Record<string, unknown>[] };
  const shape = manifest.controls.filter(item => item.check === "shape");
  const pass = shape.find(item => item.expect === "pass");
  const fail = shape.find(item => item.expect === "not_pass");
  if (pass === undefined || fail === undefined) throw new Error("the still set has no shape examples to copy");
  manifest.controls.push({ ...pass, id: "size-good", label: "Size, as planned", check: "size" }, { ...fail, id: "size-bad", label: "Size, wrong", check: "size", reason: "wrong_size" });
  const s = await committedFixture("still-decode-dimensions", "image", new TextEncoder().encode(JSON.stringify(manifest)));
  const before = await studioCheckSetViewOf({ ...s, instrument: "still-decode-dimensions", medium: "image" });
  expect(before.promotion).toEqual({ promotable: true, missing: [], line: null });
  await acceptedFixture(s);
  const after = await studioCheckSetViewOf({ ...s, instrument: "still-decode-dimensions", medium: "image" });
  expect(after.word).toBe("Accepted");
  expect(after.line).toBe("Accepted on 1 January 1970. It decides once the next release ships.");
 });
});
