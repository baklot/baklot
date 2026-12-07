import type { ControlMedium } from "../../../../core/src/studio/common.ts";
import { validateTimeline } from "../../../../core/src/studio/documents/timeline.ts";
import { validatePassage } from "../../../../core/src/studio/documents/passage.ts";
import type { StudioCheckArming, StudioCheckJudge, StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import type { ModelRef } from "../../../../core/src/provider-vocabulary.ts";
import type { StateDatabase, StateTransaction } from "../production-state.ts";
import { studioDigest, studioPassageSegments, type StudioBindingState, type StudioCheckRead, type StudioUnitRef } from "./contract.ts";
import { studioCheckCallHeadPath, studioCheckCallPath, studioCheckRunHeadPath, studioCheckRunPath } from "./control-sets.ts";
import { STUDIO_DEPENDENCY_GRAPH, STUDIO_DEPENDENCY_GRAPH_SHA256, type StudioEvidenceNode } from "./dependency-graph.ts";
import { studioArtifactCurrency } from "./graph.ts";
import type { StudioMediaSubjects } from "./instruments/media/port.ts";
import type { StudioInstrumentRegistry } from "./instruments/index.ts";

/** The identity fact added to the provider catalog by L-PROV P1. An absent fact is unknown. */
export type StudioJudgeCatalogOffer = ModelRef & {
 readonly identity?: { readonly value: { readonly id: string } } | { readonly unknown: true };
};

/** Confirmation snapshots keyed by instrument and medium, read together from the checks store. */
export type StudioConfirmedChecks = ReadonlyMap<string, unknown>;

export const STUDIO_UNCONFIRMED_CHECK = "This check does not decide yet: it has no confirmed examples. A person is the check here.";
export const STUDIO_UNCONFIRMED_READ = "This read does not decide yet: its model has not passed confirmed examples. A person is the check here.";
/** A required check with no confirmed examples and no committed controls holds its unit, and says so. */
export const STUDIO_HELD_CHECK = "A person is the check here: this check has no confirmed examples yet.";

const keyOf = (instrument: string, medium: ControlMedium): string => `${instrument}\u0000${medium}`;
const sameOffer = (a: ModelRef, b: ModelRef): boolean => a.provider === b.provider && a.model === b.model;
const identityOf = (offer: StudioJudgeCatalogOffer | undefined): string | undefined =>
 offer?.identity !== undefined && "value" in offer.identity ? offer.identity.value.id : undefined;
type CheckSnapshot = { readonly call: unknown; readonly callHead: unknown; readonly head: unknown; readonly run: unknown };
const objectOf = (value: unknown): Record<string, unknown> | null =>
 value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

async function checkSnapshot(reader: Pick<StateTransaction, "get">, instrument: string, medium: ControlMedium, release: StudioGateRelease): Promise<CheckSnapshot | null> {
 const entry = release.instruments[instrument];
 const armed = entry?.armed?.[medium];
 const manifestDigest = entry?.controls[medium];
 if (armed === undefined || manifestDigest === undefined) return null;
 const call = await reader.get<unknown>(studioCheckCallPath(instrument, medium, armed.confirmation.callId));
 if (call === null) return null;
 const record = objectOf(call);
 const callHead = await reader.get<unknown>(studioCheckCallHeadPath(instrument, medium, manifestDigest, armed.judge));
 const head = await reader.get<unknown>(studioCheckRunHeadPath(instrument, medium, manifestDigest, armed.judge));
 const runId = record?.runId;
 const run = typeof runId === "string" && runId.length > 0 ? await reader.get<unknown>(studioCheckRunPath(instrument, medium, runId)) : null;
 return { call, callHead, head, run };
}

/** The Accept inside one entry of a confirmation map from `loadStudioCheckCalls`, or null. Screens that show a call read it here. */
export function studioConfirmedCall(value: unknown): unknown {
 return objectOf(value)?.call ?? null;
}

/** Reads only confirmations named by this release, with their run head and immutable run in the same reader. */
export async function loadStudioCheckCalls(db: Pick<StateDatabase, "get">, release: StudioGateRelease, catalog: readonly StudioJudgeCatalogOffer[] = []): Promise<StudioConfirmedChecks> {
 const load = async (reader: Pick<StateTransaction, "get">): Promise<StudioConfirmedChecks> => {
  const calls = new Map<string, unknown>();
  await Promise.all(Object.entries(release.instruments).flatMap(([instrument, entry]) =>
   Object.entries(entry.armed ?? {}).map(async ([medium]) => {
    const snapshot = await checkSnapshot(reader, instrument, medium as ControlMedium, release);
    if (snapshot !== null) calls.set(keyOf(instrument, medium as ControlMedium), snapshot);
    const node = (STUDIO_DEPENDENCY_GRAPH().evidence as unknown as readonly StudioEvidenceNode[])
     .find((item) => item.instrument === instrument && item.media.includes(medium as ControlMedium));
    if (node !== undefined && studioCheckArming({ node, medium: medium as ControlMedium, release, confirmed: calls, catalog }) === null) {
     console.warn(`confirmation_missing: ${instrument} (${medium})`);
    }
   }),
  ));
  return calls;
 };
 const transactional = db as Pick<StateDatabase, "get"> & Partial<Pick<StateDatabase, "transaction">>;
 return typeof transactional.transaction === "function" ? transactional.transaction(load) : load(db);
}

/** Returns the confirmed arming only if the stored Accept and its full preimage match this release. */
export function studioCheckArming(input: {
 readonly node: StudioEvidenceNode;
 readonly medium: ControlMedium;
 readonly release: StudioGateRelease;
 readonly confirmed: StudioConfirmedChecks;
 readonly catalog?: readonly StudioJudgeCatalogOffer[];
}): StudioCheckArming | null {
 const { node, medium, release, confirmed, catalog = [] } = input;
 if (release.graphSha256 !== STUDIO_DEPENDENCY_GRAPH_SHA256() || !node.media.includes(medium)) return null;
 const entry = release.instruments[node.instrument];
 const armed = entry?.armed?.[medium];
 const manifestDigest = entry?.controls[medium];
 if (armed === undefined || manifestDigest === undefined) return null;
 if (node.authority === "agent" && armed.judge === null) return null;
 if (node.authority === "instrument" && entry?.implementationDigest === null) return null;
 if (armed.judge !== null && armed.judge.identity !== null) {
  const offered = catalog.find((offer) => sameOffer(offer, armed.judge!.model));
  if (identityOf(offered) !== armed.judge.identity) return null;
 }
 const snapshot = objectOf(confirmed.get(keyOf(node.instrument, medium)));
 const record = objectOf(snapshot?.call);
 const head = objectOf(snapshot?.head);
 const run = objectOf(snapshot?.run);
 if (record === null || head === null || run === null || objectOf(snapshot?.callHead)?.callId !== armed.confirmation.callId) return null;
 if (record.format !== "studio-check-call-v1" || record.call !== "accept" || record.callId !== armed.confirmation.callId
  || record.instrument !== node.instrument || record.medium !== medium || record.manifestDigest !== manifestDigest
  || record.recordDigest !== armed.confirmation.recordDigest || typeof record.runId !== "string" || !record.runId
  || typeof record.runDigest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(record.runDigest)
  || !Array.isArray(record.checks) || record.checks.length !== armed.checks.length
  || record.checks.some((check, index) => check !== armed.checks[index])) return null;
 // Accept was recorded only after validateRun met every control. Its digest binds the entire immutable run, so a
 // current head and the same run bytes preserve that validation without another manifest or database read.
 if (head.runId !== record.runId || head.runDigest !== record.runDigest
  || run.format !== "studio-check-run-v1" || run.instrument !== node.instrument || run.medium !== medium
  || run.manifestDigest !== manifestDigest || run.runId !== record.runId) return null;
 try {
  if (studioDigest(run) !== record.runDigest || studioDigest(run.checks) !== studioDigest(record.checks)
   || studioDigest(run.judge) !== studioDigest(record.judge)) return null;
  if (studioDigest(record.judge) !== studioDigest(armed.judge)) return null;
  const digest = studioDigest({
   schema: "studio-check-confirmation-v1", instrument: node.instrument, medium, manifestDigest,
   runId: record.runId, runDigest: record.runDigest, checks: armed.checks, judge: armed.judge
  });
  return digest === armed.confirmation.recordDigest ? armed : null;
 } catch {
  return null;
 }
}

/**
 * Reads the one confirmation call that arms this node for this medium through any reader, a transaction included, and
 * verifies it against the release as `studioCheckArming` does. Null when the release arms nothing or the store has no such call.
 */
export async function readStudioCheckArming(reader: Pick<StateTransaction, "get">, input: {
 readonly node: StudioEvidenceNode;
 readonly medium: ControlMedium;
 readonly release: StudioGateRelease;
 readonly catalog?: readonly StudioJudgeCatalogOffer[];
}): Promise<StudioCheckArming | null> {
 const armed = input.release.instruments[input.node.instrument]?.armed?.[input.medium];
 if (armed === undefined) return null;
 const snapshot = await checkSnapshot(reader, input.node.instrument, input.medium, input.release);
 return studioCheckArming({ ...input, confirmed: new Map([[keyOf(input.node.instrument, input.medium), snapshot]]) });
}

/** The eligible offers of the confirmed model; selection and pricing belong to the providers lane. */
export function studioJudgeOffers(judge: StudioCheckJudge, catalog: readonly StudioJudgeCatalogOffer[]): readonly ModelRef[] {
 if (judge.identity === null) return [judge.model];
 const confirmed = catalog.find((offer) => sameOffer(offer, judge.model));
 if (identityOf(confirmed) !== judge.identity) return [];
 return catalog.filter((offer) => identityOf(offer) === judge.identity).map(({ provider, model }) => ({ provider, model }));
}

/** True only for the confirmed instructions and an offer of the confirmed model. */
export function studioJudgeMatches(judge: StudioCheckJudge, read: StudioCheckRead | null, catalog: readonly StudioJudgeCatalogOffer[]): boolean {
 if (read === null || read.instructionsDigest !== judge.instructionsDigest) return false;
 return studioJudgeOffers(judge, catalog).some((offer) => sameOffer(offer, read.model));
}

/** A check may decide, report as advice, or hold its unit pending confirmation. */
export type StudioCheckStanding = { readonly decides: true } | { readonly decides: false; readonly line: string } | { readonly holds: string };

export function studioCheckStanding(input: {
 readonly node: StudioEvidenceNode;
 readonly medium: ControlMedium;
 readonly release: StudioGateRelease;
 readonly confirmed: StudioConfirmedChecks;
 readonly judgeModel: StudioCheckRead | null;
 readonly catalog?: readonly StudioJudgeCatalogOffer[];
 readonly check?: string;
 readonly judged?: boolean;
}): StudioCheckStanding {
 const { node, medium, release, confirmed, judgeModel, catalog = [], check, judged = node.authority === "agent" } = input;
 if (node.decides === "never") return { decides: false, line: "This check does not decide. A person is the check here." };
 const entry = release.instruments[node.instrument];
 // D3(c): a required tool check decides without a confirmation once the release carries committed controls for the subject's
 // medium, which CI proved able to fail, and implements the instrument. A confirmation the release records takes over from it.
 const exempt = node.authority === "instrument" && node.decides === "required" && node.media.includes(medium)
  && release.graphSha256 === STUDIO_DEPENDENCY_GRAPH_SHA256()
  && entry?.implementationDigest != null && entry.controls[medium] !== undefined && entry.armed?.[medium] === undefined;
 const arming = studioCheckArming({ node, medium, release, confirmed, catalog });
 if (!exempt && arming === null) {
  const reason = entry?.armed?.[medium] === undefined ? "unarmed" : "confirmation_missing";
  return node.decides === "required" ? { holds: reason } : { decides: false, line: STUDIO_UNCONFIRMED_CHECK };
 }
 if (arming !== null && check !== undefined && !arming.checks.includes(check)) return { decides: false, line: STUDIO_UNCONFIRMED_CHECK };
 if (judged && (arming?.judge == null || !studioJudgeMatches(arming.judge, judgeModel, catalog))) {
  return { decides: false, line: arming?.judge == null ? STUDIO_UNCONFIRMED_READ : `This read does not decide: only ${arming.judge.model.model} passed the confirmed examples for this check. A person is the check here.` };
 }
 return { decides: true };
}

/** Uses actual subjects or declared shot media; a cut needs its current timeline and every named shot. */
export function studioSubjectMedia(input: {
 readonly state: StudioBindingState; readonly unit: StudioUnitRef;
 readonly node: StudioEvidenceNode; readonly subjects?: StudioMediaSubjects
}): readonly ControlMedium[] | null {
 const { state, unit, node, subjects } = input;
 if (unit.kind === "cut" && node.media.length > 1) {
  if (!state.plan.ok || !studioArtifactCurrency(state, "cut-proxy").current
   || !studioArtifactCurrency(state, "edit-decision").current) return null;
  const timeline = validateTimeline(state.artifacts.get("timeline")?.content);
  if (!timeline.valid) return null;
  const ids: string[] = [];
  for (const item of timeline.value.items) {
   if (item.kind !== "passage") {
    ids.push(item.shotId);
    continue;
   }
   const passage = validatePassage(state.artifacts.get(`passage/${item.passageId}`)?.content);
   if (!passage.valid || passage.value.id !== item.passageId) return null;
   ids.push(...passage.value.segments);
  }
  const media = new Set<ControlMedium>();
  for (const id of ids) {
   const medium = state.plan.plan.shots.find((shot) => shot.id === id)?.measures?.medium;
   if (medium === undefined || !node.media.includes(medium)) return null;
   media.add(medium);
  }
  return media.size === 0 ? null : [...media];
 }
 if (subjects !== undefined && "subjects" in subjects) return subjects.subjects.map((subject) => subject.medium);
 if (node.media.length === 1) return node.media;
 if (unit.kind === "passage" || unit.kind === "bridge") {
  if (!state.plan.ok) return null;
  const ids = unit.kind === "passage"
   ? studioPassageSegments(state, unit.params["id"] ?? "")
   : [unit.params["from"] ?? "", unit.params["to"] ?? ""];
  if (ids === null || ids.length === 0) return null;
  const media = new Set<ControlMedium>();
  for (const id of ids) {
   const medium = state.plan.plan.shots.find((shot) => shot.id === id)?.measures?.medium;
   if (medium === undefined || !node.media.includes(medium)) return null;
   media.add(medium);
  }
  return [...media];
 }
 if (unit.kind === "shot" && state.plan.ok) {
  const medium = state.plan.plan.shots.find((shot) => shot.id === unit.params["shotId"])?.measures?.medium;
  if (medium !== undefined && node.media.includes(medium)) return [medium];
 }
 return null;
}

/** Classifies the whole node, keeping its free and model checks together. Unknown media are conservatively judged. */
export function studioInstrumentCost(input: {
 readonly node: StudioEvidenceNode; readonly state: StudioBindingState; readonly unit: StudioUnitRef;
 readonly release: StudioGateRelease | null; readonly registry: StudioInstrumentRegistry
}): "free" | "judged" {
 const { node, state, unit, release, registry } = input;
 const entry = registry[node.instrument];
 if (node.decides === "never" || entry?.kind !== "media" || entry.judged.length === 0 || release === null) return "free";
 let subjects: StudioMediaSubjects | undefined;
 try { subjects = entry.subject(state, unit); } catch { /* Unknown media must not cause a paid call during refresh. */ }
 const media = studioSubjectMedia({ state, unit, node, ...(subjects === undefined ? {} : { subjects }) }) ?? node.media;
 return media.some((medium) => {
  const armed = release.instruments[node.instrument]?.armed?.[medium];
  return armed?.judge != null && armed.checks.some((check) => entry.judged.includes(check));
 }) ? "judged" : "free";
}

/** An authority remains required when it has a required node or any confirmed when-armed node. */
export function studioAuthorityDecides(input: {
 readonly nodes: readonly StudioEvidenceNode[];
 readonly release: StudioGateRelease | null;
 readonly confirmed: StudioConfirmedChecks;
 readonly catalog: readonly StudioJudgeCatalogOffer[];
 readonly mediaOf?: (node: StudioEvidenceNode) => readonly ControlMedium[] | null;
}): boolean {
 const { nodes, release, confirmed, catalog, mediaOf } = input;
 if (nodes.length === 0) return true;
 return nodes.some((node) => {
  if (node.decides === "required") return true;
  if (node.decides !== "when_armed" || release === null) return false;
  const media = mediaOf?.(node) ?? (node.media.length === 1 ? node.media : []);
  return media.length > 0 && media.every((medium) => node.media.includes(medium)
   && studioCheckArming({ node, medium, release, confirmed, catalog }) !== null);
 });
}

/**
 * A required agent node holds until its actual medium has an accepted confirmation. A required instrument check the unit gives
 * nothing to measure (an empty subject list) holds nothing only when its registry entry declares that an empty list means the
 * check does not apply to the unit (a composite shot has no generated still). Every other one holds, as an input the unit lacks does.
 */
export function studioAuthorityUnarmed(input: {
 readonly nodes: readonly StudioEvidenceNode[];
 readonly release: StudioGateRelease | null;
 readonly confirmed: StudioConfirmedChecks;
 readonly catalog: readonly StudioJudgeCatalogOffer[];
 readonly mediaOf?: (node: StudioEvidenceNode) => readonly ControlMedium[] | null;
 /** The registry that says which media instruments an empty subject list excuses. Without one, none is excused. */
 readonly registry?: StudioInstrumentRegistry;
}): boolean {
 const { nodes, release, confirmed, catalog, mediaOf, registry } = input;
 return nodes.some((node) => {
  if (node.decides !== "required") return false;
  if (release === null) return true;
  const media = mediaOf?.(node) ?? node.media;
  if (media.length === 0) return node.authority !== "instrument" || !studioEmptyMeansNotApplicable(registry, node.instrument);
  return media.some((medium) => "holds" in studioCheckStanding({ node, medium, release, confirmed, catalog, judgeModel: null, judged: false }));
 });
}

/**
 * Whether an empty subject list means this instrument's check does not apply to the unit, which only the instrument's own registry
 * entry can say. The evaluated view (studioAuthorityUnarmed) and the gate executor (instrumentOutcome) both ask it, so a required
 * check with nothing to measure holds its unit in the view and records a hold in the run, never a pass that measured nothing.
 */
export function studioEmptyMeansNotApplicable(registry: StudioInstrumentRegistry | undefined, instrument: string): boolean {
 const entry = registry?.[instrument];
 return entry?.kind === "media" && entry.emptyMeansNotApplicable === true;
}
