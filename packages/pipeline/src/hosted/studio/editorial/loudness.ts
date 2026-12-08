import { STUDIO_LOUDNESS_STANDARDS } from "../../../../../core/src/studio/loudness-standards.ts";
import type { StudioPolicySnapshot } from "../../../../../core/src/studio/policy.ts";
import { StateConflict, type StateDatabase, type StateTransaction } from "../../production-state.ts";
import { assertStudioAccessCurrent, type StudioAccess } from "../access.ts";
import { studioArtifactPointerPath, studioDigest, type StudioPerson, type StudioRuntime } from "../contract.ts";
import type { StudioAddress } from "../controller-core.ts";
import { amendStudioPolicy, readStudioPolicy } from "../production.ts";
import { assertStudioWorkActive } from "../resume-hold.ts";
import { readStageCallsHead, readStageNotesHead, readStageSourceFence, stageCallFence, type StudioStageCallView } from "../stage-calls.ts";
import { STUDIO_GATE_RELEASE } from "../release-data.ts";
import { readStudioStageCallView } from "../stage-view.ts";
import { deliverStudioJournalAct } from "../act-journal.ts";
import { prepareStudioActJournal, type StudioActToken } from "../act-journal-store.ts";

export type LoudnessRefusalCode = "not_an_owner" | "view_changed" | "loudness_fixed" | "invalid_standard" | "policy_busy";
export class StudioLoudnessRefused extends Error {
  constructor(readonly code: LoudnessRefusalCode) { super(code); this.name = "StudioLoudnessRefused"; }
}

export function mixMatchesPolicy(mix: { readonly standard: string; readonly program: { readonly targetLufs: number; readonly toleranceLu: number; readonly maxTruePeakDbfs: number; readonly maxLoudnessRangeLu: number | null } }, policy: StudioPolicySnapshot): boolean {
  const chosen = policy.programLoudness;
  return chosen !== undefined && mix.standard === chosen.standard
    && mix.program.targetLufs === chosen.targetLufs && mix.program.toleranceLu === chosen.toleranceLu
    && mix.program.maxTruePeakDbfs === chosen.maxTruePeakDbfs && mix.program.maxLoudnessRangeLu === chosen.maxLoudnessRangeLu;
}

/** The same stage projection and the absence of a mix must hold in the policy commit transaction. */
async function assertChoiceFence(tx: Pick<StateTransaction, "get">, address: StudioAddress, view: StudioStageCallView, epoch: string | null, access?: StudioAccess): Promise<void> {
  await assertStudioWorkActive(tx, address, epoch);
  if (access !== undefined) await assertStudioAccessCurrent(tx, access);
  const [mix, calls, notes, source] = await Promise.all([
    tx.get(studioArtifactPointerPath(address.accountId, address.productionId, "mix")),
    readStageCallsHead(tx, address, "mix"), readStageNotesHead(tx, address, "mix"),
    readStageSourceFence(tx, address, view.fence.source.series?.id ?? null),
  ]);
  if (mix !== null) throw new StudioLoudnessRefused("loudness_fixed");
  if (studioDigest(stageCallFence(view.binding, calls, notes, source)) !== studioDigest(view.fence)) throw new StudioLoudnessRefused("view_changed");
}

/** A person's selected standard is policy, not a renderer default. */
export async function chooseProgramLoudness(rt: StudioRuntime, address: StudioAddress, input: {
  readonly person: StudioPerson; readonly viewDigest: string; readonly standard: string;
  readonly view?: StudioStageCallView; readonly access?: StudioAccess;
}): Promise<{ readonly policyVersion: number }> {
  if (input.person.kind !== "person" || input.person.accountId !== address.accountId || (input.access && input.access.viewer.kind !== "owner")) throw new StudioLoudnessRefused("not_an_owner");
  const standard = STUDIO_LOUDNESS_STANDARDS.standards.find((entry) => entry.id === input.standard);
  if (standard === undefined) throw new StudioLoudnessRefused("invalid_standard");
  const epoch = (await assertStudioWorkActive(rt.db, address)).epoch;
  const view = input.view ?? await readStudioStageCallView(rt, address, input.person, "mix", {
    reads: { release: rt.release ?? STUDIO_GATE_RELEASE(), agentGrants: [] }, hasPasskey: true, timeZone: "UTC",
  });
  if (view.stageId !== "mix" || view.viewDigest !== input.viewDigest) throw new StudioLoudnessRefused("view_changed");
  const current = await readStudioPolicy(rt.db, address);
  const now = new Date((rt.clock ?? Date.now)()).toISOString();
  const next: StudioPolicySnapshot = {
    ...current, version: current.version + 1, createdAt: now, createdBy: input.person,
    programLoudness: { standard: standard.id, targetLufs: standard.targetLufs, toleranceLu: standard.toleranceLu,
      maxTruePeakDbfs: standard.maxTruePeakDbfs, maxLoudnessRangeLu: standard.maxLoudnessRangeLu, chosenBy: input.person, chosenAt: now },
  };
  let token: StudioActToken | undefined;
  const db: StateDatabase = {
    get: rt.db.get.bind(rt.db), listActions: rt.db.listActions.bind(rt.db),
    transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => rt.db.transaction(async (tx) => {
      await assertChoiceFence(tx, address, view, epoch, input.access);
      const journal = await prepareStudioActJournal(tx, address, (rt.clock ?? Date.now)(), epoch);
      token = journal.append({ kind: "make_ready", stageId: "mix", cause: "policy" });
      const result = await body(tx);
      journal.write();
      return result;
    }),
  };
  try {
    const result = await amendStudioPolicy(db, { ...address, expectedVersion: current.version, policy: next }, rt.clock ? { clock: rt.clock } : {});
    if (token !== undefined) {
      try { await deliverStudioJournalAct(rt, address, token, epoch); }
      catch (error) { console.error("Studio policy continuation failed", error instanceof Error ? error.name : typeof error); }
    }
    return { policyVersion: result.policy.version };
  } catch (error) {
    if (error instanceof StateConflict) {
      // A stale view and a racing mix are more specific than an action holding the policy boundary.
      await rt.db.transaction((tx) => assertChoiceFence(tx, address, view, epoch, input.access));
      throw new StudioLoudnessRefused("policy_busy");
    }
    throw error;
  }
}
