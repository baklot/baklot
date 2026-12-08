import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { studioDigest } from "../../src/hosted/studio/contract.ts";
import { loadStudioCheckCalls, readStudioCheckArming, studioCheckArming, studioCheckStanding, STUDIO_UNCONFIRMED_CHECK } from "../../src/hosted/studio/control-standing.ts";
import { STUDIO_DEPENDENCY_GRAPH, STUDIO_DEPENDENCY_GRAPH_SHA256 } from "../../src/hosted/studio/dependency-graph.ts";
import { loadStudioCheckCandidate, prepareStudioCheckCall, readStudioCheckView, recordStudioCheckCall, studioCheckCallHeadPath, studioCheckCallPath, studioCheckRunHeadPath, studioCheckRunPath, type StudioCheckRun, type StudioCheckSources } from "../../src/hosted/studio/control-sets.ts";
import type { StudioGateRelease } from "../../../core/src/studio/gate-release.ts";

const instrument = "still-decode-dimensions";
const medium = "image" as const;
const actor = { kind: "person", accountId: "owner" } as const;
const content = new TextEncoder().encode("file");
const fileDigest = `sha256:${createHash("sha256").update(content).digest("hex")}`;
const provenance = { class: "recorded", decision: "accepted", decidedBy: "assistant", decidedAt: "2026-11-15T12:00:00Z", why: "Recorded", source: { path: "file", sha256: fileDigest, locator: "one" } };
const control = (id: string, expect: "pass" | "not_pass") => ({ id, label: id, check: "size", expect, ...(expect === "not_pass" ? { reason: "wrong_size" } : {}), subject: { kind: "still", media: [{ role: "still", sha256: fileDigest, mediaType: "image/png", bytes: content.length }] }, input: null, where: null, provenance });
function setup() {
 const db = new MemoryStateDatabase();
 const data = { manifest: { schemaVersion: 1, instrument, medium, kind: "measurement", controls: [control("good", "pass"), control("bad", "not_pass")], absent: [] }, missing: false, allowed: true };
 const sources: StudioCheckSources = { candidate: async () => new TextEncoder().encode(JSON.stringify(data.manifest)), file: async () => data.missing ? null : content, allowed: async () => data.allowed };
 const verifier = { verify: async () => ({ credentialId: "credential" }) };
 const options = { sources, verifier, clock: () => 1000 };
 return { db, data, sources, options };
}
async function run(s: ReturnType<typeof setup>, change: Partial<StudioCheckRun> = {}) {
 const candidate = await loadStudioCheckCandidate(s.sources, instrument, medium);
 const run: StudioCheckRun = { format: "studio-check-run-v1", instrument, medium, manifestDigest: candidate.manifestDigest, runId: "run-1", checks: ["size"], judge: null, results: [{ controlId: "good", outcome: "pass", reason: null }, { controlId: "bad", outcome: "not_pass", reason: "wrong_size" }], ...change };
 await s.db.transaction(async tx => { tx.set(studioCheckRunPath(instrument, medium, run.runId), run); tx.set(studioCheckRunHeadPath(instrument, medium, candidate.manifestDigest, run.judge), { runId: run.runId, runDigest: studioDigest(run) }); });
 return run;
}
async function prepare(s: ReturnType<typeof setup>) {
 const view = await readStudioCheckView(s.db, s.sources, instrument, medium, actor);
 return prepareStudioCheckCall(s.db, instrument, medium, { actor, viewDigest: view.viewDigest, call: "accept", note: null }, s.options);
}
const record = (s: ReturnType<typeof setup>, challengeId: string) => recordStudioCheckCall(s.db, instrument, medium, { actor, challengeId, response: "ok" }, s.options);

describe("check confirmation records", () => {
 test("candidate view exists before the first run", async () => {
  const s = setup();
  expect((await readStudioCheckView(s.db, s.sources, instrument, medium, actor)).viewDigest).toMatch(/^sha256:/);
  const measured = await run(s);
  expect((await readStudioCheckView(s.db, s.sources, instrument, medium, actor)).run).toEqual(measured);
 });
 test("revoked access prevents a prepared call", async () => {
  const s = setup(); await run(s); const p = await prepare(s); s.data.allowed = false;
  await expect(record(s, p.challengeId)).rejects.toMatchObject({ code: "not_found" });
 });
 test("a newer run invalidates a prepared call", async () => {
  const s = setup(); await run(s); const p = await prepare(s); await run(s, { runId: "run-2" });
  await expect(record(s, p.challengeId)).rejects.toMatchObject({ code: "view_changed" });
 });
 test("a run for another candidate does not supersede the shown candidate", async () => {
  const s = setup(); await run(s); const p = await prepare(s);
  s.data.manifest.controls[0]!.label = "another candidate";
  await run(s, { runId: "run-2" });
  s.data.manifest.controls[0]!.label = "good";
  expect((await record(s, p.challengeId)).call).toBe("accept");
 });
 test("changed run bytes cannot satisfy the shown digest", async () => {
  const s = setup(); const original = await run(s); const p = await prepare(s);
  await s.db.transaction(async tx => { tx.set(studioCheckRunPath(instrument, medium, original.runId), { ...original, checks: ["blank"] }); });
  await expect(record(s, p.challengeId)).rejects.toMatchObject({ code: "view_changed" });
 });
 test("invalid assertion and expired challenge write nothing", async () => {
  const s = setup(); await run(s); const p = await prepare(s);
  await expect(recordStudioCheckCall(s.db, instrument, medium, { actor, challengeId: p.challengeId, response: "bad" }, { ...s.options, verifier: { verify: async () => { throw new Error("bad assertion"); } } })).rejects.toMatchObject({ code: "invalid_assertion" });
  await expect(recordStudioCheckCall(s.db, instrument, medium, { actor, challengeId: p.challengeId, response: "ok" }, { ...s.options, clock: () => p.challenge.expiresAt })).rejects.toMatchObject({ code: "challenge_expired" });
  expect(await s.db.get(studioCheckCallPath(instrument, medium, `check-call-${studioDigest({ challengeId: p.challengeId })}`))).toBeNull();
 });
 test("missing files are absent and cannot be accepted", async () => {
  const s = setup(); await run(s); s.data.missing = true;
  expect((await loadStudioCheckCandidate(s.sources, instrument, medium)).files[0]?.present).toBe(false);
  const view = await readStudioCheckView(s.db, s.sources, instrument, medium, actor);
  await expect(prepareStudioCheckCall(s.db, instrument, medium, { actor, viewDigest: view.viewDigest, call: "accept", note: null }, s.options)).rejects.toMatchObject({ code: "files_missing" });
 });
 test("wrong run or wrong outcomes do not qualify", async () => {
  const s = setup(); await run(s, { instrument: "other" });
  await expect(prepare(s)).rejects.toMatchObject({ code: "view_changed" });
  await run(s, { results: [{ controlId: "good", outcome: "pass", reason: null }, { controlId: "bad", outcome: "pass", reason: null }] });
  await expect(prepare(s)).rejects.toMatchObject({ code: "run_not_met" });
 });
 test("wrong failure reason does not qualify", async () => {
  const s = setup(); await run(s, { results: [{ controlId: "good", outcome: "pass", reason: null }, { controlId: "bad", outcome: "not_pass", reason: "blank" }] });
  await expect(prepare(s)).rejects.toMatchObject({ code: "run_not_met" });
 });
 test("every claimed check has good and bad examples", async () => {
  const s = setup(); s.data.manifest.controls = [control("good", "pass")]; await run(s, { results: [{ controlId: "good", outcome: "pass", reason: null }] });
  await expect(prepare(s)).rejects.toMatchObject({ code: "run_not_met" });
  s.data.manifest.controls = [control("bad", "not_pass")]; await run(s, { results: [{ controlId: "bad", outcome: "not_pass", reason: "wrong_size" }] });
  await expect(prepare(s)).rejects.toMatchObject({ code: "run_not_met" });
 });
 test("send back requires a note", async () => {
  const s = setup();
  await expect(prepareStudioCheckCall(s.db, instrument, medium, { actor, viewDigest: "", call: "send_back", note: "  " }, s.options)).rejects.toMatchObject({ code: "note_required" });
 });
 test("a failed run can be sent back with a note", async () => {
  const s = setup(); await run(s, { results: [{ controlId: "good", outcome: "pass", reason: null }, { controlId: "bad", outcome: "pass", reason: null }] });
  const view = await readStudioCheckView(s.db, s.sources, instrument, medium, actor);
  const p = await prepareStudioCheckCall(s.db, instrument, medium, { actor, viewDigest: view.viewDigest, call: "send_back", note: "Wrong outcome" }, s.options);
  expect((await record(s, p.challengeId)).note).toBe("Wrong outcome");
 });
 test("stale manifest refuses after preparation", async () => {
  const s = setup(); await run(s); const p = await prepare(s); s.data.manifest.controls[0]!.label = "changed";
  await expect(record(s, p.challengeId)).rejects.toMatchObject({ code: "view_changed" });
 });
 test("one immutable call wins across tabs, replay is consumed", async () => {
  const s = setup(); await run(s); const first = await prepare(s); const second = await prepare(s);
  const calls = await Promise.allSettled([record(s, first.challengeId), record(s, second.challengeId)]);
  expect(calls.filter(x => x.status === "fulfilled")).toHaveLength(1);
  const won = calls.find(x => x.status === "fulfilled"); if (!won || won.status !== "fulfilled") throw new Error("no call");
  expect(won.value.goodCount).toBe(1); expect(won.value.badCount).toBe(1);
  await expect(record(s, won.value.challengeId)).rejects.toMatchObject({ code: "challenge_consumed" });
 });
 test("another call is explicit and preserves the first", async () => {
  const s = setup(); await run(s); const first = await prepare(s); const old = await record(s, first.challengeId);
  const view = await readStudioCheckView(s.db, s.sources, instrument, medium, actor);
  expect(view.latestCall?.callId).toBe(old.callId);
  const second = await prepareStudioCheckCall(s.db, instrument, medium, { actor, viewDigest: view.viewDigest, call: "send_back", note: "Reconsider" }, s.options);
  const next = await record(s, second.challengeId);
  expect((await readStudioCheckView(s.db, s.sources, instrument, medium, actor)).latestCall?.callId).toBe(next.callId);
  expect(await s.db.get(studioCheckCallPath(instrument, medium, old.callId))).toEqual(old);
 });
 test("running release loads matching accepted call and rejects mismatches, including legacy counts", async () => {
  const s = setup(); await run(s); const p = await prepare(s); const call = await record(s, p.challengeId);
  const release = { graphSha256: STUDIO_DEPENDENCY_GRAPH_SHA256(), instruments: { [instrument]: { implementationDigest: "sha256:" + "a".repeat(64), controls: { image: call.manifestDigest }, armed: { image: { checks: call.checks, judge: null, confirmation: { callId: call.callId, recordDigest: call.recordDigest } } } } } } as unknown as StudioGateRelease;
  const node = STUDIO_DEPENDENCY_GRAPH().evidence.find(n => n.instrument === instrument && n.media.includes(medium)); if (!node) throw new Error("missing node");
  const calls = await loadStudioCheckCalls(s.db, release); expect(calls.size).toBe(1);
  expect(studioCheckArming({ node, medium, release, confirmed: calls })).not.toBeNull();
  const releaseB = { ...release, instruments: { ...release.instruments, [instrument]: { ...release.instruments[instrument]!, controls: { image: `sha256:${"b".repeat(64)}` } } } };
  expect(studioCheckArming({ node, medium, release: releaseB, confirmed: calls })).toBeNull();
  const { goodCount: _good, badCount: _bad, ...legacy } = call;
  await s.db.transaction(async tx => { tx.set(studioCheckCallPath(instrument, medium, call.callId), legacy); });
  expect(studioCheckArming({ node, medium, release, confirmed: await loadStudioCheckCalls(s.db, release) })).not.toBeNull();
  await s.db.transaction(async tx => { tx.set(studioCheckCallPath(instrument, medium, call.callId), { ...legacy, runDigest: "sha256:" + "f".repeat(64) }); });
  expect(studioCheckArming({ node, medium, release, confirmed: await loadStudioCheckCalls(s.db, release) })).toBeNull();
 });
 test("a release stops arming an exported Accept when its run changes or no longer matches", async () => {
  for (const change of ["newer-passing", "newer-failing", "tampered-run", "missing-run", "missing-head", "wrong-head-digest", "missing-call-head", "wrong-call-head"] as const) {
   const s = setup(); const original = await run(s); const p = await prepare(s); const call = await record(s, p.challengeId);
   const release = { graphSha256: STUDIO_DEPENDENCY_GRAPH_SHA256(), instruments: { [instrument]: { implementationDigest: studioDigest("implementation"), controls: { image: call.manifestDigest }, armed: { image: { checks: call.checks, judge: null, confirmation: { callId: call.callId, recordDigest: call.recordDigest } } } } } } as unknown as StudioGateRelease;
   const found = STUDIO_DEPENDENCY_GRAPH().evidence.find(item => item.instrument === instrument && item.media.includes(medium));
   if (!found) throw new Error("missing node");
   const node = { ...found, decides: "required" as const };
   const arming = async () => readStudioCheckArming(s.db, { node, medium, release });
   expect(await arming()).not.toBeNull();
   if (change === "newer-passing" || change === "newer-failing") {
    await run(s, { runId: "run-2", ...(change === "newer-failing" ? { results: [{ controlId: "good", outcome: "pass" as const, reason: null }, { controlId: "bad", outcome: "pass" as const, reason: null }] } : {}) });
   } else {
    await s.db.transaction(async tx => {
     if (change === "tampered-run") tx.set(studioCheckRunPath(instrument, medium, original.runId), { ...original, results: [{ controlId: "good", outcome: "pass", reason: null }] });
     if (change === "missing-run") tx.delete(studioCheckRunPath(instrument, medium, original.runId));
     if (change === "missing-head") tx.delete(studioCheckRunHeadPath(instrument, medium, call.manifestDigest, null));
     if (change === "wrong-head-digest") tx.set(studioCheckRunHeadPath(instrument, medium, call.manifestDigest, null), { runId: original.runId, runDigest: studioDigest("other") });
     if (change === "missing-call-head") tx.delete(studioCheckCallHeadPath(instrument, medium, call.manifestDigest, null));
     if (change === "wrong-call-head") tx.set(studioCheckCallHeadPath(instrument, medium, call.manifestDigest, null), { callId: "other-call" });
    });
   }
   const confirmed = await loadStudioCheckCalls(s.db, release);
   expect(await arming(), change).toBeNull();
   expect(studioCheckArming({ node, medium, release, confirmed }), change).toBeNull();
   expect(studioCheckStanding({ node, medium, release, confirmed, judgeModel: null }), change).toEqual({ holds: "confirmation_missing" });
   expect(studioCheckStanding({ node: { ...node, decides: "when_armed" }, medium, release, confirmed, judgeModel: null }), change).toEqual({ decides: false, line: STUDIO_UNCONFIRMED_CHECK });
  }
 });

 test.each(["send_back", "accept"] as const)("a later %s on the same run disarms an exported Accept", async (nextCall) => {
  const s = setup(); await run(s); const accepted = await record(s, (await prepare(s)).challengeId);
  const armed = { checks: accepted.checks, judge: null, confirmation: { callId: accepted.callId, recordDigest: accepted.recordDigest } };
  const entry = { implementationDigest: studioDigest("implementation"), controls: { image: accepted.manifestDigest }, armed: { image: armed } };
  const release = { graphSha256: STUDIO_DEPENDENCY_GRAPH_SHA256(), instruments: { [instrument]: entry } } as unknown as StudioGateRelease;
  const found = STUDIO_DEPENDENCY_GRAPH().evidence.find(item => item.instrument === instrument && item.media.includes(medium));
  if (!found) throw new Error("missing node");
  const node = { ...found, decides: "required" as const };
  expect(await readStudioCheckArming(s.db, { node, medium, release })).not.toBeNull();
  const reads: string[] = [];
  await s.db.transaction(async tx => {
   const reader = { get: async <T>(path: string) => { reads.push(path); return tx.get<T>(path); } };
   expect(await readStudioCheckArming(reader, { node, medium, release })).not.toBeNull();
  });
  expect(reads).toEqual([studioCheckCallPath(instrument, medium, accepted.callId), studioCheckCallHeadPath(instrument, medium, accepted.manifestDigest, null), studioCheckRunHeadPath(instrument, medium, accepted.manifestDigest, null), studioCheckRunPath(instrument, medium, accepted.runId)]);
  const view = await readStudioCheckView(s.db, s.sources, instrument, medium, actor);
  const prepared = await prepareStudioCheckCall(s.db, instrument, medium, { actor, viewDigest: view.viewDigest, call: nextCall, note: nextCall === "send_back" ? "Reconsider" : null }, s.options);
  const latest = await record(s, prepared.challengeId);
  expect(latest.runId).toBe(accepted.runId);
  const confirmed = await loadStudioCheckCalls(s.db, release);
  expect(await readStudioCheckArming(s.db, { node, medium, release }), nextCall).toBeNull();
  expect(studioCheckStanding({ node, medium, release, confirmed, judgeModel: null }), nextCall).toEqual({ holds: "confirmation_missing" });
  expect(studioCheckStanding({ node: { ...node, decides: "when_armed" }, medium, release, confirmed, judgeModel: null }), nextCall).toEqual({ decides: false, line: STUDIO_UNCONFIRMED_CHECK });
  if (nextCall === "accept") {
   const currentRelease = { ...release, instruments: { ...release.instruments, [instrument]: { ...entry, armed: { image: { ...armed, checks: [...armed.checks], confirmation: { callId: latest.callId, recordDigest: latest.recordDigest } } } } } };
   expect(await readStudioCheckArming(s.db, { node, medium, release: currentRelease })).not.toBeNull();
  }
 });
});
