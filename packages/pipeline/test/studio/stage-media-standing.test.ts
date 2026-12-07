import { studioGateControlsDir } from '../../src/hosted/studio/pack/load.ts';
import { fixedAgentReadiness } from "./fixtures/readiness-port.ts";
import { expect, test } from "bun:test";
import { createIsProvenFromRegistry, loadControlsRegistry } from "../../../core/src/measurability.ts";
import type { StudioGateRelease } from "../../../core/src/studio/gate-release.ts";
import type { StateDatabase } from "../../src/hosted/production-state.ts";
import { enqueueStudioGateAction, finishStudioGateAction } from "../../src/hosted/studio/controller.ts";
import { shotUnit, studioDigest, type StudioInstrumentCheck, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { readStudioStageView } from "../../src/hosted/studio/stage-view.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import { ADDRESS, OPTIONS, clock, claimAction, generate, judgeStillGate, lockIntent, reviewStills, runtimeOf, seedWorld } from "./fixtures/produce-flow.ts";
import { fixtureCheckRun } from "./fixtures/check-run.ts";
const person = { kind: "person" as const, accountId: ADDRESS.accountId };
const proof = { command: ["fixture-measure"], input: ["take revision 1"], sha256: studioDigest("take"), values: {},
 ran: "2026-11-16T00:00:00.000Z", tool: "fixture", toolVersion: "1", read: null };

async function recordCheck(db: StateDatabase, release: StudioGateRelease, check: StudioInstrumentCheck): Promise<void> {
 const action = await enqueueStudioGateAction(db, ADDRESS, { unit: shotUnit("SH02"), gate: "technical", authority: "instrument" }, { ...OPTIONS, release });
 const lease = await claimAction(db, action.action.id, action.production.revision);
 await finishStudioGateAction(db, ADDRESS, { lease, expectedRevision: action.production.revision,
  outcome: { result: "pass", evidenceId: action.action.id, instrumentAvailable: true, detail: "fixture measurement", checks: [check] } }, OPTIONS);
}

test("a media check reports its actual medium, and only that medium's verified examples can make it decide", async () => {
 const { db, release } = await seedWorld();
 await db.transaction(async (tx) => { tx.set(studioTitlePath(ADDRESS.accountId, ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: "Picture test" }); });
 await lockIntent(db, release);
 const runtime = runtimeOf(release, async (run) => run());
 await generate(db, runtime, "SH02", "shot-still");
 await judgeStillGate(db, runtime, release, "SH02");
 await reviewStills(db, release, ["SH02"], { SH02: "approve" });
 await generate(db, runtime, "SH02", "take");
 const check: StudioInstrumentCheck = { instrument: "fixture-technical", check: "motion", medium: "document", result: "fail", reasons: [], measured: proof, decides: false };
 await recordCheck(db, release, check);
 const rt: StudioRuntime = { db, agentReadiness: fixedAgentReadiness(), interpreter: null, isProven: createIsProvenFromRegistry(loadControlsRegistry(studioGateControlsDir())), clock, leaseMs: 60_000, maxClockSkewMs: 1_000 };
 const read = async (active: StudioGateRelease) => (await readStudioStageView(rt, ADDRESS, person, "shot-review",
  { reads: { release: active, agentGrants: [] }, hasPasskey: false, timeZone: "UTC" })).tools.find((row) => row.detail.record.instrument === "fixture-technical" && row.detail.record.check === "motion");
 const unarmed = await read(release);
 expect(unarmed?.status).toBe("pending");
 expect(unarmed?.value).toBe("Did not pass. This check does not decide yet: it has no confirmed examples. A person is the check here.");

 const instrument = "fixture-technical";
 const medium = "document";
 const entry = release.instruments[instrument]!;
 const manifestDigest = entry.controls[medium]!;
const runId = "media-run";
const checks = ["motion"];
const judge = null;
const run = fixtureCheckRun(instrument, medium, manifestDigest, runId, checks, judge);
const runDigest = run.head.runDigest;
const recordDigest = studioDigest({ schema: "studio-check-confirmation-v1", instrument, medium, manifestDigest, runId, runDigest, checks, judge });
const callId = `check-call-${studioDigest("media-call")}`;
const armed: StudioGateRelease = { ...release, instruments: { ...release.instruments, [instrument]: { ...entry,
  armed: { [medium]: { confirmation: { callId, recordDigest }, checks, judge } } } } };
await db.transaction(async (tx) => { tx.set(`studioChecks/${instrument}~${medium}/calls/${Buffer.from(callId).toString("base64url")}`,
  { format: "studio-check-call-v1", callId, call: "accept", instrument, medium, manifestDigest, runId, runDigest, checks, judge, recordDigest,
   actor: person, credentialId: "fixture", challengeId: "fixture", at: clock() });
  for (const item of run.withCall(callId)) tx.set(item.path, item.value); });
 const { decides: _advice, ...measured } = check;
 await recordCheck(db, armed, { ...measured, result: "pass" });
 const confirmed = await read(armed);
 expect(confirmed?.status).toBe("passed");
 expect(confirmed?.detail.confirmations?.[0]?.medium).toBe("document");
}, 300_000);
