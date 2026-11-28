import type { ControlMedium } from "../../../../core/src/studio/common.ts";
import type { StudioCheckJudge } from "../../../../core/src/studio/gate-release.ts";
import type { Json } from "../../../src/hosted/production-state.ts";
import { studioDigest } from "../../../src/hosted/studio/contract.ts";
import { studioCheckCallHeadPath, studioCheckRunHeadPath, studioCheckRunPath, type StudioCheckRun } from "../../../src/hosted/studio/control-sets.ts";

export interface FixtureCheckRun {
 readonly run: StudioCheckRun;
 readonly head: { readonly runId: string; readonly runDigest: string };
 readonly writes: readonly { readonly path: string; readonly value: Json }[];
 readonly withCall: (callId: string) => readonly { readonly path: string; readonly value: Json }[];
}

/** Synthetic confirmation fixtures also need the run and head bound by their Accept. */
export function fixtureCheckRun(instrument: string, medium: ControlMedium, manifestDigest: string, runId: string, checks: readonly string[], judge: StudioCheckJudge | null): FixtureCheckRun {
 const names = checks.length > 0 ? checks : ["read"];
 const run: StudioCheckRun = { format: "studio-check-run-v1", instrument, medium, manifestDigest, runId, checks: [...checks], judge,
  results: names.flatMap(check => [{ controlId: `${check}-good`, outcome: "pass" as const, reason: null }, { controlId: `${check}-bad`, outcome: "not_pass" as const, reason: "rejected" }]) };
 const head = { runId, runDigest: studioDigest(run) };
 const writes = [
  { path: studioCheckRunHeadPath(instrument, medium, manifestDigest, judge), value: head },
  { path: studioCheckRunPath(instrument, medium, runId), value: JSON.parse(JSON.stringify(run)) as Json },
 ];
 return { run, head, writes, withCall: callId => [...writes, { path: studioCheckCallHeadPath(instrument, medium, manifestDigest, judge), value: { callId } }] };
}
