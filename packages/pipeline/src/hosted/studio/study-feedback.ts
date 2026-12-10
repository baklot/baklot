import type { CreativeStation } from "../../../../core/src/studio/common.ts";
import { studioAnchorShot } from "./anchors.ts";
import { studioDigest } from "./contract.ts";
import type { StudioRuntime } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { assertStageNotesCanSendBack, noteStates, readStageBinding, readStageNotes, readStageNoteSends, StudioStageCallRefused, type StudioNoteSend } from "./stage-calls.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";
import { loadStudioStageRegistry } from "./stage-registry.ts";

/**
 * The send-back notes a study answers, read the way the study planner reads them. Light on purpose (records and notes
 * only): the stage pages and the preview of what a call starts use it without reaching the generation engine.
 */
export interface StudioSentFeedback {
  readonly id: string;
  readonly at: string;
  /** Stable across the preview and the signed decision; binds precisely the notes sent for this shot. */
  readonly contentDigest: string;
  readonly bodies: readonly string[];
}

/** The latest send-back affecting this shot; unanchored notes affect the whole board. `assumed` adds sends that have not happened yet. */
export async function sentFeedback(rt: StudioRuntime, address: StudioAddress, stageId: CreativeStation, shotId: string | null, assumed: readonly StudioNoteSend[] = []): Promise<StudioSentFeedback | null> {
  const [notes, sends] = await Promise.all([readStageNotes(rt.db, address, stageId), readStageNoteSends(rt.db, address, stageId)]);
  const ordered = [...sends, ...assumed].sort((a, b) => a.at.localeCompare(b.at));
  for (let index = ordered.length - 1; index >= 0; index--) {
    const send = ordered[index]!;
    const previous = ordered.slice(0, index).findLast((item) => item.kind === "decision");
    const matches = notes.filter(({ note, answer, withdrawal }) => {
      if (answer !== null || withdrawal !== null || note.target !== undefined) return false;
      if (shotId !== null && note.anchor !== null && studioAnchorShot(note.anchor) !== shotId) return false;
      if (send.kind === "stage_call") return send.noteIds.includes(note.id);
      return Date.parse(note.createdAt) < Date.parse(send.at) && (previous === undefined || Date.parse(note.createdAt) >= Date.parse(previous.at)) && (send.shotId == null || send.shotId === shotId);
    });
    if (matches.length > 0) return {
      id: send.kind === "stage_call" ? send.callId : send.decisionId,
      at: send.at,
      contentDigest: studioDigest(matches.map(({ note }) => ({ id: note.id, anchor: note.anchor, body: note.body }))),
      bodies: matches.map(({ note }) => note.body),
    };
  }
  return null;
}
/** Whether a study made at `madeAt` was sent back afterwards: its replacement, not the study, is what the stage now stands on. */
export async function studioStudySentBackSince(rt: StudioRuntime, address: StudioAddress, stageId: CreativeStation, madeAt: string): Promise<boolean> {
  const feedback = await sentFeedback(rt, address, stageId, null);
  return feedback !== null && Date.parse(feedback.at) >= Date.parse(madeAt);
}

/**
 * The send the owner's Send back would make, so a study can be priced before it is made. An ordinary stage sends the
 * notes still open on its binding; a decision stage's rejection sends every open note at the moment it is recorded. When
 * the call could not be made (no open note) nothing is sent.
 */
export async function studioAssumedSend(rt: StudioRuntime, address: StudioAddress, stageId: "proof-of-concept" | "storyboard", callId: string, at: string): Promise<readonly StudioNoteSend[]> {
  const definition = loadStudioStageRegistry().byId[stageId];
  if (definition.decision !== null) return [{ kind: "decision", decisionId: callId, at }];
  const { binding } = await readStageBinding(rt.db, address, definition, rt.release ?? STUDIO_GATE_RELEASE());
  const open = noteStates(await readStageNotes(rt.db, address, stageId), await readStageNoteSends(rt.db, address, stageId));
  try {
    return [{ kind: "stage_call", callId, noteIds: assertStageNotesCanSendBack(open, binding.digest), at }];
  } catch (error) {
    if (error instanceof StudioStageCallRefused) return [];
    throw error;
  }
}
