/**
 * What a person's act covers (L-PROD). A step that ended held or unsent is retried only by an act whose call or decision names that
 * shot and that kind of spend: the same words the page showed before the passkey (Sources, Accept starts the takes; Sources, Send
 * back starts the sent-back stills; a Takes or Shot review send back starts the noted takes; a model chosen on an escalation starts
 * that shot's still or take). Accepting Takes reads takes and starts no video. Finished work, an agent request and a call on any
 * other stage cover nothing.
 *
 * Read from the durable call, its notes and the recorded decisions, so the driver (which queues the retry) and admission (which
 * spends on it) ask the same question of the same records. Admission is on a technique's import closure, which the release data
 * digests and may not reach (gate-release.ts), so this module reads the records by their paths and imports neither the stage
 * calls nor the anchors module; `production-review.test.ts` pins its paths and its shot rule to those modules'.
 */
import type { CreativeStation } from "../../../../core/src/studio/common.ts";
import type { StageNoteAnchor } from "../../../../core/src/studio/stage-note.ts";
import { hostedProductionPath } from "../production-state.ts";
import { readStudioEscalationApplied } from "./applied-escalations.ts";
import type { StudioGenerationAuthority } from "./contract.ts";
import type { StudioAddress, StudioReader } from "./controller-core.ts";
import type { StudioReviewState } from "./review.ts";

export const coverageKey = (shotId: string, kind: "still" | "take"): string => `${shotId}:${kind}`;

const CALL_ID = /^call_[A-Za-z0-9_-]{1,123}$/;
const NOTE_ID = /^note_[A-Za-z0-9_-]{1,123}$/;

/** Where a stage's calls and notes are kept (stage-calls.ts: studioStageCallPath, studioStageNotePath). */
export const studioActPaths = {
  call: (address: StudioAddress, stageId: string, callId: string): string => `${hostedProductionPath(address.accountId, address.productionId)}/stageCalls/${stageId}/records/${callId}`,
  note: (address: StudioAddress, stageId: string, noteId: string): string => `${hostedProductionPath(address.accountId, address.productionId)}/stageNotes/${stageId}/records/${noteId}`,
} as const;

/** The shot a note is pinned to (anchors.ts: studioAnchorShot). */
export function studioActAnchorShot(anchor: StageNoteAnchor): string | null {
  switch (anchor.kind) {
    case "timeline": return anchor.item;
    case "frame": case "time": return anchor.sourceShotId ?? null;
    case "region": return anchor.artifact?.artifactId.split("/")[1] ?? null;
    case "object": return anchor.objectId;
    case "line": return null;
  }
}

interface RecordedCall { readonly id?: unknown; readonly stageId?: unknown; readonly call?: unknown; readonly noteIds?: unknown }
interface RecordedNote { readonly id?: unknown; readonly anchor?: StageNoteAnchor | null }

/** The `<shot>:<still|take>` keys the act covers. A record that is missing or does not read as written covers nothing. */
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
  if (act.kind !== "stage_call" || !CALL_ID.test(act.callId)) return covered;
  const stageId = act.stageId as CreativeStation;
  const call = await db.get<RecordedCall>(studioActPaths.call(address, stageId, act.callId));
  if (call === null || call.id !== act.callId || call.stageId !== stageId || (call.call !== "accept" && call.call !== "send_back")) return covered;
  const noted = new Set<string>();
  if (call.call === "send_back" && Array.isArray(call.noteIds)) {
    for (const noteId of call.noteIds) {
      if (typeof noteId !== "string" || !NOTE_ID.test(noteId)) continue;
      const note = await db.get<RecordedNote>(studioActPaths.note(address, stageId, noteId));
      const shotId = note === null || note.id !== noteId || note.anchor == null ? null : studioActAnchorShot(note.anchor);
      if (shotId !== null) noted.add(shotId);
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
