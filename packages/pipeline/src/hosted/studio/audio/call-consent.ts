import type { ArtifactRef } from "../../../../../core/src/studio/common.ts";
import type { StateDatabase, StateTransaction } from "../../production-state.ts";
import { readStudioCommission } from "../commission-store.ts";
import type { StudioBindingState } from "../contract.ts";
import { loadStudioBindingState } from "../controller.ts";
import type { StudioAddress } from "../controller-core.ts";
import { StudioStageCallRefused, type StageId } from "../stage-calls.ts";
import { captureStudioAudioConsent, studioAudioReviewConsent } from "./consent.ts";
import { lockedCutRecordings } from "./cut-recordings.ts";
import { studioRecordingLineage } from "../editorial/audio-lineage.ts";
import { validateRecordingSet } from "../../../../../core/src/studio/documents/recording-set.ts";

/** The stage view's own line for material whose recording consent is not on record. */
const CALL_CONSENT_HOLD = "The recording cannot be played because consent is unavailable.";

/** The bound artifacts that are made from recordings and name them in their lineage: the program, its proxy, and the captions. The Recording call binds every take that was ever added, withdrawn ones included, so raw takes and transcripts are named only through the recording set the call is about. */
function recordingDerived(artifact: ArtifactRef): boolean {
 return artifact.artifactId === "program-mix" || artifact.artifactId === "cut-proxy" || artifact.artifactId === "captions";
}

/**
 * The recordings a call itself names. The Recording call names the files of its recording set. A call on finished material (Mix, Chapters, Final
 * checks) is made from the cut that is already accepted, whose sound edit and program name the recordings. Cut and Sound edit accept a new document over the old cut, which still names
 * the withdrawn take after a replacement, so neither the live cut nor the live edit says anything about them.
 */
function recordingsOfBinding(state: StudioBindingState, stageId: StageId, bound: readonly ArtifactRef[]): ArtifactRef[] {
 const live = (id: string) => {
  const held = state.artifacts.get(id), ref = bound.find((item) => item.artifactId === id);
  return held !== undefined && ref !== undefined && ref.revision === held.revision && ref.digest === held.digest ? held : null;
 };
 if (stageId === "voice") {
  const set = live("recording-set");
  const checked = set === null ? null : validateRecordingSet(set.content);
  return studioRecordingLineage(checked?.valid ? checked.value.items.flatMap((item) => item.file === null ? [] : [item.file]) : []);
 }
 // Mix makes the program: the program on record is the one it replaces, so only the cut's own placements count for it.
 if (stageId === "mix") return lockedCutRecordings(state).filter((ref) => ref.artifactId !== "program-mix");
 if (stageId === "titles-captions" || stageId === "qc") return lockedCutRecordings(state);
 return [];
}

/**
 * A call that accepts recording-derived material is recorded only while every recording that material is made from still has consent.
 * The refs are the recordings in the cut (or the current takes before a cut exists) and the recording-derived artifacts the call binds.
 * The returned guard reads the rights again inside the transaction that records the call, so a withdrawal between the view and the
 * commit refuses the call instead of recording an acceptance on material that is already held. Null for a picture production.
 */
export async function studioAudioCallConsentGuard(
 rt: { readonly db: StateDatabase; readonly clock?: () => number; readonly release?: Parameters<typeof loadStudioBindingState>[2] },
 address: StudioAddress, stageId: StageId, binding: { readonly artifacts: readonly ArtifactRef[] },
): Promise<((reader: Pick<StateTransaction, "get">) => Promise<void>) | null> {
 if ((await readStudioCommission(rt.db, address))?.medium !== "audio") return null;
 const state: StudioBindingState = await loadStudioBindingState(rt.db, address, rt.release ?? null);
 const refs = new Map<string, ArtifactRef>();
 for (const ref of [...recordingsOfBinding(state, stageId, binding.artifacts), ...binding.artifacts.filter(recordingDerived)]) {
  refs.set(`${ref.artifactId}@${ref.revision}:${ref.digest}`, { artifactId: ref.artifactId, revision: ref.revision, digest: ref.digest });
 }
 if (refs.size === 0) return null;
 const scope = { refs: [...refs.values()], digests: [] as string[] };
 const snapshot = await captureStudioAudioConsent(rt.db, address, scope);
 const check = async (reader: Pick<StateTransaction, "get">): Promise<void> => {
  const held = await studioAudioReviewConsent(reader, address, new Date((rt.clock ?? Date.now)()).toISOString(), snapshot, scope);
  if (!held.covered) throw new StudioStageCallRefused("not_ready", CALL_CONSENT_HOLD, CALL_CONSENT_HOLD);
 };
 await check(rt.db);
 return check;
}
