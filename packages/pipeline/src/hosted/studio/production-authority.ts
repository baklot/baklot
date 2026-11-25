/**
 * What a person's act covers (L-PROD). A step that ended held or unsent is retried only by an act whose call or decision names that
 * shot and that kind of spend: the same words the page showed before the passkey (Sources, Accept starts the takes; Sources, Send
 * back starts the sent-back stills; a Takes or Shot review send back starts the noted takes; a model chosen on an escalation starts
 * that shot's still or take). Accepting Takes reads takes and starts no video. Finished work, an agent request and a call on any
 * other stage cover nothing.
 *
 * Read from the durable call, its notes and the recorded decisions, so the driver (which queues the retry) and admission (which
 * spends on it) ask the same question of the same records.
 */
import { studioAnchorShot } from "./anchors.ts";
import { readStudioEscalationApplied } from "./applied-escalations.ts";
import type { StudioGenerationAuthority } from "./contract.ts";
import type { StudioAddress, StudioReader } from "./controller-core.ts";
import type { StudioReviewState } from "./review.ts";
import { readStageCalls, readStageNotes } from "./stage-calls.ts";
import type { StageId } from "./stage-view.ts";

export const coverageKey = (shotId: string, kind: "still" | "take"): string => `${shotId}:${kind}`;

/** The `<shot>:<still|take>` keys the act covers. */
export async function studioActCoverage(db: StudioReader, address: StudioAddress, review: StudioReviewState, shotIds: readonly string[], act: StudioGenerationAuthority): Promise<ReadonlySet<string>> {
  const covered = new Set<string>();
  if (act.kind === "decision") {
    const ids = new Set(act.decisionIds);
    for (const record of review.versions) {
      for (const decision of record.decisions) {
        if (!ids.has(decision.id) || decision.subject.kind !== "shot") continue;
        const shotId = decision.subject.shotId;
        if (decision.stage === "still") covered.add(coverageKey(shotId, decision.decision === "reject" ? "still" : "take"));
        else if (decision.stage === "take" && decision.decision === "reject") covered.add(coverageKey(shotId, "take"));
        else if (decision.stage === "escalation" && decision.outcome?.kind === "execute_substitution" && "model" in decision.outcome) {
          const applied = await readStudioEscalationApplied(db, address, decision.id);
          if (applied !== null) covered.add(coverageKey(shotId, applied.context));
        }
      }
    }
    return covered;
  }
  if (act.kind !== "stage_call") return covered;
  const stageId = act.stageId as StageId;
  const call = (await readStageCalls(db, address, stageId)).find((item) => item.id === act.callId);
  if (call === undefined) return covered;
  const noted = new Set<string>();
  if (call.call === "send_back") {
    const sent = new Set(call.noteIds);
    for (const record of await readStageNotes(db, address, stageId)) {
      const shotId = record.note.anchor === null ? null : studioAnchorShot(record.note.anchor);
      if (sent.has(record.note.id) && shotId !== null) noted.add(shotId);
    }
  }
  if (stageId === "sources") {
    // Accept starts a take for every shot; Send back starts a new still for each noted shot and takes for the rest.
    for (const shotId of shotIds) covered.add(coverageKey(shotId, noted.has(shotId) ? "still" : "take"));
  } else if (stageId === "takes" || stageId === "shot-review") {
    for (const shotId of noted) covered.add(coverageKey(shotId, "take"));
  }
  return covered;
}
