import type { ProductionPlanAudioV1 } from "../../../../../core/src/production-plan-audio-v1.ts";
import type { ArtifactRef } from "../../../../../core/src/studio/common.ts";
import type { RightsRecord } from "../../../../../core/src/studio/rights.ts";
import type { StateDatabase, StateTransaction } from "../../production-state.ts";
import { studioArtifactFence } from "../artifact-store.ts";
import { readStudioCommission } from "../commission-store.ts";
import { studioArtifactIndexPath, type StudioArtifactIndex } from "../contract.ts";
import { loadStudioBindingState } from "../controller.ts";
import { STUDIO_ARTIFACT_INDEX_FORMAT } from "../kind.ts";
import type { StudioAddress } from "../controller-core.ts";
import { ledgerRights } from "../production-rights.ts";
import { studioLiveRightsUses, studioRightsCover } from "../rights-ledger.ts";
import { studioAudioPlanOf } from "./plan.ts";

export type StudioRecordingConsent = { readonly covered: true } | {
 readonly covered: false; readonly reason: "rights_missing" | "rights_withdrawn"; readonly withdrawnAt: string | null;
};
const MISSING: StudioRecordingConsent = { covered: false, reason: "rights_missing", withdrawnAt: null };

/** Every speaker in the current plan needs the exact use recorded for this file. */
export function studioRecordingConsent(records: readonly RightsRecord[], recordingId: string, file: ArtifactRef, at: string, plan: ProductionPlanAudioV1 | null): StudioRecordingConsent {
 const prefix = `recording/${recordingId}/`;
 const ordinal = file.artifactId.startsWith(prefix) ? file.artifactId.slice(prefix.length) : "";
 const recording = plan?.recordings.find((item) => item.id === recordingId);
 if (!/^[1-9][0-9]*$/.test(ordinal) || !plan || !recording || recording.speakerIds.length === 0) return MISSING;
 const originals: RightsRecord[] = [];
 let missing: StudioRecordingConsent | null = null;
 for (const speakerId of recording.speakerIds) {
  const speaker = plan.cast.find((member) => member.id === speakerId);
  if (!speaker || speaker.role !== "known_person") { missing = MISSING; continue; }
  const id = `consent-${recordingId}-${ordinal}-${speakerId}`;
  const uses = records.filter((record) => record.useId === id && record.kind === "consent" && record.subject === speaker.personId && record.cites !== null && record.scope === "cue" && record.scopeId === recordingId);
  if (uses.length !== 1) { missing = MISSING; continue; }
  originals.push(uses[0]!);
 }
 for (const original of originals) {
  let use = original;
  const seen = new Set([use.useId]);
  while (true) {
   const replacements = records.filter((entry) => entry.replaces === use.useId);
   if (replacements.length === 0) break;
   if (replacements.length !== 1) return MISSING;
   const next = replacements[0]!;
   if (seen.has(next.useId) || next.kind !== use.kind || next.subject !== use.subject || next.scope !== use.scope || next.scopeId !== use.scopeId || next.cites === null) return MISSING;
   seen.add(next.useId); use = next;
  }
  const coverage = studioRightsCover(records, { kind: "consent", subject: use.subject, at, cites: use.cites, terms: use.terms, scope: "cue", scopeId: recordingId });
  if (!coverage.covered) {
   const grant = records.find((entry) => entry.cites === null && entry.useId === use.cites && entry.kind === "consent" && entry.subject === use.subject);
   const hold: StudioRecordingConsent = { covered: false, reason: coverage.reason, withdrawnAt: grant?.withdrawnAt ?? null };
   if (coverage.reason === "rights_withdrawn") return hold;
   missing ??= hold;
  }
 }
 return missing ?? { covered: true };
}

export type StudioAudioConsentSnapshot = { readonly medium: "picture" } | { readonly medium: "audio"; readonly plan: ProductionPlanAudioV1 | null; readonly fence: string };

/** Hydrate the current plan outside transactions; the consuming transaction checks its complete input fence. */
export async function captureStudioAudioConsent(db: StateDatabase, address: StudioAddress): Promise<StudioAudioConsentSnapshot> {
 if ((await readStudioCommission(db, address))?.medium !== "audio") return { medium: "picture" };
 const fence = await studioArtifactFence(db, address);
 const state = await loadStudioBindingState(db, address);
 return { medium: "audio", plan: studioAudioPlanOf(state), fence };
}

/** A review or playback must not expose any production recording whose current cited use is held. */
export async function studioAudioConsentHold(reader: Pick<StateTransaction, "get">, address: StudioAddress, at: string, plan: ProductionPlanAudioV1 | null): Promise<StudioRecordingConsent> {
 const records = await ledgerRights(reader, address);
 const index = await reader.get<StudioArtifactIndex>(studioArtifactIndexPath(address.accountId, address.productionId, "recording"));
 if (index !== null) {
  if (index.format !== STUDIO_ARTIFACT_INDEX_FORMAT || index.type !== "recording" || !index.entries || typeof index.entries !== "object" || Array.isArray(index.entries)) return MISSING;
  for (const [artifactId, entry] of Object.entries(index.entries)) {
   const match = /^recording\/([A-Za-z0-9][A-Za-z0-9._-]*)\/[1-9][0-9]*$/.exec(artifactId);
   if (!match || !entry || !Number.isSafeInteger(entry.revision) || entry.revision < 1 || !/^sha256:[a-f0-9]{64}$/.test(entry.digest)) return MISSING;
   const coverage = studioRecordingConsent(records, match[1]!, { artifactId, revision: entry.revision, digest: entry.digest }, at, plan);
   if (!coverage.covered) return coverage;
  }
 }
 for (const use of studioLiveRightsUses(records)) {
  if (use.kind !== "consent") continue;
  const coverage = studioRightsCover(records, { kind: use.kind, subject: use.subject, at, cites: use.cites, terms: use.terms, scope: use.scope, scopeId: use.scopeId });
  if (!coverage.covered) {
   const grant = records.find((entry) => entry.cites === null && entry.useId === use.cites && entry.kind === use.kind && entry.subject === use.subject);
   return { covered: false, reason: coverage.reason, withdrawnAt: grant?.withdrawnAt ?? null };
  }
 }
 return { covered: true };
}

/** Picture productions do not acquire an audio recording consent gate. */
export async function studioAudioReviewConsent(reader: Pick<StateTransaction, "get">, address: StudioAddress, at: string, snapshot: StudioAudioConsentSnapshot): Promise<StudioRecordingConsent> {
 const commission = await readStudioCommission(reader, address);
 if (commission?.medium !== "audio") return { covered: true };
 if (snapshot.medium !== "audio" || await studioArtifactFence(reader, address) !== snapshot.fence) return MISSING;
 return studioAudioConsentHold(reader, address, at, snapshot.plan);
}
