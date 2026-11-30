import { validateStageCall } from "../../../../../core/src/studio/stage-call.ts";
import { StateConflict } from "../../production-state.ts";
import { assertStateMutationBudget } from "../../state-values.ts";
import { readAgentWork, readStageAgentState } from "../agent-records.ts";
import { deliverStudioJournalAct } from "../act-journal.ts";
import { prepareStudioActJournal, readStudioActJournal } from "../act-journal-store.ts";
import { readStudioArtifact } from "../artifact-store.ts";
import { prepareStudioDecisionConsent, withStudioConsentClearance, writeStudioDecision } from "../audio/consent-fence.ts";
import { studioDecisionConsentError } from "../stage-calls.ts";
import { readStudioCallBudget, studioCallBudgetId } from "../call-budget.ts";
import { studioDigest, type StudioRuntime } from "../contract.ts";
import type { StudioAddress } from "../controller-core.ts";
import { STUDIO_STAGE_CALL_HEAD_FORMAT } from "../kind.ts";
import { assertStudioWorkActive } from "../resume-hold.ts";
import { readStageBinding, readStageCalls, readStageCallsHead, readStageNotes, readStageSourceFence, stageCallState, studioStageCallPath, studioStageCallsHeadPath } from "../stage-calls.ts";
import { loadStudioStageRegistry } from "../stage-registry.ts";

/** Complete each person's accepted editorial candidate as a stage call on its current inputs. */
export async function recordAcceptedEditorialCalls(rt: StudioRuntime, address: StudioAddress, expectedEpoch: string | null): Promise<void> {
  const journal = await readStudioActJournal(rt.db, address);
  const stages = ["cut", "sound-edit", "picture", "mix", "titles-captions"] as const;
  const entries = Object.values(journal?.entries ?? {}).filter((entry) => {
    const act = entry.act;
    return act.kind === "version" && stages.some((stage) => stage === act.stageId);
  });
  for (const entry of entries) {
    if ((entry.authorizedEpoch ?? null) !== expectedEpoch) continue;
    const act = entry.act;
    if (act.kind !== "version" || !stages.some((stage) => stage === act.stageId)) continue;
    const stageId = act.stageId;
    const state = await readStageAgentState(rt.db, address, stageId);
    const candidate = state.candidate;
    if (!candidate || candidate.state !== "accepted") continue;
    const first = candidate.documents[0];
    if (!first || first.artifactId !== act.artifactId || (first.base?.revision ?? 0) + 1 !== act.revision) continue;
    const required = stageId === "cut" ? ["timeline", "sound-edit"] : stageId === "sound-edit" ? ["sound-edit"]
      : stageId === "picture" ? ["picture-treatment"] : stageId === "mix" ? ["mix"] : ["titles"];
    if (!required.every((id) => candidate.documents.some((doc) => doc.artifactId === id))) continue;
    const decision = stageId === "cut" || stageId === "sound-edit" ? await readStudioArtifact(rt.db, { ...address, artifactId: "edit-decision" }) : null;
    if ((stageId === "cut" || stageId === "sound-edit") && !decision) throw new StateConflict("the accepted cut is waiting for its edit decision");
    const inputs = decision?.revision.inputs ?? [];
    const docs = await Promise.all(candidate.documents.map((doc) => readStudioArtifact(rt.db, { ...address, artifactId: doc.artifactId, revision: (doc.base?.revision ?? 0) + 1 })));
    if (docs.some((doc, index) => {
      const candidateDoc = candidate.documents[index]!;
      return !doc || doc.pointer.revision !== doc.revision.revision || doc.revision.digest !== candidateDoc.content.digest
        || doc.revision.origin !== "agent_proposal" || doc.revision.proposalId !== candidate.candidateId
        || doc.revision.author.kind !== "person" || doc.revision.author.accountId !== address.accountId;
    })) continue;
    if (decision && docs.some((doc) => !inputs.some((input) => input.artifactId === doc!.revision.artifactId && input.revision === doc!.revision.revision && input.digest === doc!.revision.digest))) {
      throw new StateConflict("the accepted cut is waiting for its edit decision");
    }
    const author = docs[0]!.revision.author;
    if (author.kind !== "person" || docs.some((doc) => doc!.revision.author.kind !== "person" || doc!.revision.author.accountId !== author.accountId)) continue;
    const work = await readAgentWork(rt.db, address, candidate.workId);
    if (!work || work.stageId !== stageId) continue;
    const binding = await readStageBinding(rt.db, address, loadStudioStageRegistry().byId[stageId], rt.release ?? undefined);
    const callId = `call_${studioDigest({ stageId, candidateId: candidate.candidateId }).slice(7, 39)}`;
    const call = validateStageCall({
      schemaVersion: 1, id: callId, productionId: address.productionId, stageId, call: "accept",
      binding: binding.binding, version: decision?.revision.revision ?? docs[0]!.revision.revision, noteIds: [], actor: author, createdAt: docs[0]!.revision.createdAt
    });
    if (!call.valid) throw new StateConflict("the accepted candidate cannot form a stage call");
    const refs = [...docs.map((doc) => doc!.revision), ...(decision ? [decision.revision] : [])]
      .map(({ artifactId, revision, digest }) => ({ artifactId, revision, digest }));
    const consentFence = await prepareStudioDecisionConsent(rt, address, { refs });
    const token = await rt.db.transaction((tx) => withStudioConsentClearance(tx, address, new Date((rt.clock ?? Date.now)()).toISOString(), consentFence, async (clearance) => {
      await assertStudioWorkActive(tx, address, expectedEpoch);
      const currentJournal = await readStudioActJournal(tx, address);
      if (currentJournal?.entries[entry.key]?.tokenId !== entry.tokenId) return null;
      const fence = await readStageSourceFence(tx, address, binding.source.series?.id ?? null);
      if (studioDigest(fence) !== studioDigest(binding.source)) throw new StateConflict("the accepted candidate binding moved");
      const current = await readStageAgentState(tx, address, stageId);
      if (studioDigest(current.candidate) !== studioDigest(candidate)) throw new StateConflict("the accepted candidate moved");
      const currentWork = await readAgentWork(tx, address, work.workId);
      if (!currentWork || studioDigest(currentWork) !== studioDigest(work)) throw new StateConflict("the candidate work moved");
      if (work.notesStageId !== null) {
        const notes = await readStageNotes(tx, address, work.notesStageId);
        if (work.noteIds.some((id) => !notes.some((note) => note.note.id === id && (note.answer !== null || note.withdrawal !== null)))) return null;
      }
      const head = await readStageCallsHead(tx, address, stageId);
      const calls = await readStageCalls(tx, address, stageId, head);
      if (stageCallState(calls, binding.binding.digest) !== null || await tx.get(studioStageCallPath(address, stageId, callId)) !== null) return null;
      const budget = await readStudioCallBudget(tx, address, studioCallBudgetId("stage_call", callId));
      if (budget === null || budget.ceilingMicros === null) {
        const nextHead = { format: STUDIO_STAGE_CALL_HEAD_FORMAT, productionId: address.productionId, stageId, callIds: [...(head?.callIds ?? []), callId] };
        assertStateMutationBudget([call.value, nextHead]);
        writeStudioDecision(tx, address, clearance, () => {
          tx.create(studioStageCallPath(address, stageId, callId), call.value);
          tx.set(studioStageCallsHeadPath(address, stageId), nextHead);
        });
        return null;
      }
      const nextHead = { format: STUDIO_STAGE_CALL_HEAD_FORMAT, productionId: address.productionId, stageId, callIds: [...(head?.callIds ?? []), callId] };
      const nextJournal = await prepareStudioActJournal(tx, address, (rt.clock ?? Date.now)(), expectedEpoch);
      const nextToken = nextJournal.append({ kind: "stage_call", stageId, callId });
      assertStateMutationBudget([call.value, nextHead, ...nextJournal.mutationDocuments()]);
      writeStudioDecision(tx, address, clearance, () => {
        tx.create(studioStageCallPath(address, stageId, callId), call.value);
        tx.set(studioStageCallsHeadPath(address, stageId), nextHead);
        nextJournal.write();
      });
      writeStudioDecision(tx, address, () => { tx.set(studioStageCallsHeadPath(address, stageId), nextHead); });
      tx.set(studioStageCallsHeadPath(address, stageId), nextHead);
      return nextToken;
    })).catch(studioDecisionConsentError);
    if (token) await deliverStudioJournalAct(rt, address, token, expectedEpoch);
  }
}
