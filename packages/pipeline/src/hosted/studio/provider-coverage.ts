import { STUDIO_KINDS, type StudioKindId } from "../../../../core/src/kinds-of-work.ts";
import { OPERATION_CLASSES, type OperationClass } from "../../../../core/src/operation-classes.ts";
import type { CatalogEntry } from "../../../../core/src/provider-catalog-entry.ts";
import { studioRouteFor } from "../../../../core/src/provider-endpoints.ts";
import { PROVIDER_RECORDS, type StudioCategoryId } from "../../../../core/src/provider-records.ts";
import { selectProvider, type CandidateResult, type CredentialState } from "../../../../core/src/provider-selection.ts";
import { loadProviderCatalog, type ProviderCatalog } from "../provider-catalog.ts";
import type { StateDatabase } from "../production-state.ts";
import { capIn } from "./admission.ts";
import { selectionCredentials, studioCredentialStandings, type StudioCredentialStanding } from "./credential-standing.ts";
import type { StudioProviderStandingNote, StudioRouteHold } from "./route-hold.ts";
import { studioRequestShape } from "./request-shape.ts";
import type { StudioUse } from "./provider-use.ts";

/** Ordered from the least to the most usable. Credit is reserved for PR-2 and is unreachable in this view. */
export const STUDIO_CELL_STATES = ["not_offered", "listed", "not_capable", "held", "non_commercial_only", "needs_key", "key_failing", "out_of_credit", "ready"] as const;
export type StudioCapabilityState = typeof STUDIO_CELL_STATES[number];

const CELL_TEXT: Readonly<Record<StudioCapabilityState, string>> = {
 not_offered: "Does not offer this",
 listed: "Listed. The studio cannot use it yet.",
 not_capable: "Its models are not confirmed to do this the way the studio asks",
 held: "The studio holds this route",
 non_commercial_only: "Non-commercial work only: its terms are not confirmed for commercial use",
 needs_key: "Needs your key",
 key_failing: "Your key was refused",
 out_of_credit: "Out of credit",
 ready: "Ready",
};

export interface StudioClassCapability {
 readonly operationClass: OperationClass;
 readonly label: string;
 readonly state: StudioCapabilityState;
 readonly text: string;
 readonly requestDependent: boolean;
}
export interface StudioCapabilityCell {
 readonly kind: StudioKindId;
 readonly state: StudioCapabilityState;
 readonly text: string;
 readonly detail: string | null;
 readonly requestDependent: boolean;
 readonly requestNote: string | null;
 readonly classes: readonly StudioClassCapability[];
}
export interface StudioCapabilityMatrix {
 readonly use: StudioUse;
 readonly useLabel: string;
 readonly requestNote: string;
 readonly columns: readonly { readonly id: StudioKindId; readonly label: string; readonly category: StudioCategoryId }[];
 readonly rows: readonly { readonly provider: string; readonly name: string; readonly path: string; readonly cells: readonly StudioCapabilityCell[] }[];
}
export interface StudioCoverageKind {
 readonly id: StudioKindId;
 readonly label: string;
 readonly state: StudioCapabilityState;
 readonly ready: boolean;
 readonly fixable: boolean;
 readonly reason: string;
 readonly path: string | null;
 readonly linkText: string | null;
 readonly missingCaps: readonly { readonly operationClass: OperationClass; readonly label: string }[];
}
export interface StudioCoverage {
 readonly headline: string;
 readonly ready: number;
 readonly total: number;
 readonly kinds: readonly StudioCoverageKind[];
}
export interface StudioCoverageOptions {
 readonly use: StudioUse;
 readonly now: number;
 readonly catalog?: ProviderCatalog;
 readonly holdOf: (provider: string, operationClass: OperationClass) => StudioRouteHold | null;
 readonly standingOf: Readonly<Record<string, StudioProviderStandingNote>>;
}

const rank = (state: StudioCapabilityState): number => STUDIO_CELL_STATES.indexOf(state);
const credentialBlocked = (item: CandidateResult): boolean => item.excluded === undefined || item.excluded.step === 6;

/** Run the admission selector with synthetic quotes, stopping before pricing and account budgets. */
function classSelection(accountId: string, operationClass: OperationClass, catalog: ProviderCatalog, entries: readonly CatalogEntry[], credentials: readonly CredentialState[], commercial: boolean, now: number): readonly CandidateResult[] {
 if (entries.length === 0) return [];
 const candidates = entries.map(({ provider, model }) => ({ provider, model }));
 const selected = selectProvider({
  accountId, candidates,
  rule: { mode: "cheapest_eligible", permitted: candidates, fallback: false, estimates: false },
  requirements: { generatorProhibited: false, capabilities: OPERATION_CLASSES[operationClass].requiredCapabilities, limits: {}, commercialUse: commercial },
  catalog: { kind: "consulted", revision: catalog.revision, entries, nowDate: new Date(now).toISOString().slice(0, 10) }, credentials,
  quotes: candidates.map((item, index) => ({ ...item, ref: `coverage-${index}`, accountId, maximumMicroUsd: 1, source: "provider_facts", current: true })),
  maxOperationMicroUsd: Number.MAX_SAFE_INTEGER, budgets: { kind: "not_consulted" },
 });
 if (selected.status === "refused") throw new Error(`provider coverage selection refused: ${selected.detail}`);
 return selected.considered;
}

function classCell(operationClass: OperationClass, state: StudioCapabilityState, text = CELL_TEXT[state], requestDependent = false): StudioClassCapability {
 return { operationClass, label: OPERATION_CLASSES[operationClass].job, state, text, requestDependent };
}

/** The matrix uses the same catalog, request-shape and selector eligibility as readiness, before price and caps. */
export async function studioCapabilityMatrix(db: StateDatabase, accountId: string, options: StudioCoverageOptions): Promise<StudioCapabilityMatrix> {
 const catalog = options.catalog ?? loadProviderCatalog();
 const providers = Object.keys(PROVIDER_RECORDS);
 const standings = await studioCredentialStandings(db, accountId, providers);
 const credentials = selectionCredentials(standings);
 const standingByProvider = new Map(standings.map((standing) => [standing.provider, standing]));
 const byClass = new Map<OperationClass, { readonly all: readonly CatalogEntry[]; readonly allowed: readonly CatalogEntry[]; readonly requested: readonly CandidateResult[]; readonly nonCommercial: readonly CandidateResult[] }>();
 for (const kind of STUDIO_KINDS) for (const operationClass of kind.classes) {
  const all = catalog.forClass(operationClass);
  const allowed = all.filter((entry) => {
   if (studioRouteFor(entry.provider, operationClass) === null) return false;
   const shape = studioRequestShape(entry);
   return shape.usable || shape.reason === "depends_on_request";
  });
  const requested = classSelection(accountId, operationClass, catalog, allowed, credentials, options.use === "commercial", options.now);
  const nonCommercial = options.use === "non_commercial" ? requested : classSelection(accountId, operationClass, catalog, allowed, credentials, false, options.now);
  byClass.set(operationClass, { all, allowed, requested, nonCommercial });
 }
 const rows = providers.map((provider) => {
  const standing: StudioCredentialStanding = standingByProvider.get(provider)!;
  const cells = STUDIO_KINDS.map((kind): StudioCapabilityCell => {
   const offered = kind.classes.some((cls) => byClass.get(cls)!.all.some((entry) => entry.provider === provider));
   const classes = kind.classes.map((cls): StudioClassCapability => {
    if (!offered) return classCell(cls, "not_offered");
    const data = byClass.get(cls)!;
    if (!data.all.some((entry) => entry.provider === provider)) return classCell(cls, "not_capable");
    const note = options.standingOf[provider];
    if (note !== undefined) return classCell(cls, "listed", `${CELL_TEXT.listed} ${note.reason}`);
    const capable = data.nonCommercial.filter((candidate) => candidate.provider === provider && credentialBlocked(candidate));
    if (capable.length === 0) return classCell(cls, "not_capable");
    const dependent = data.allowed.some((entry) => entry.provider === provider && capable.some((candidate) => candidate.model === entry.model) && !studioRequestShape(entry).usable);
    const hold = options.holdOf(provider, cls);
    if (hold !== null) return classCell(cls, "held", `${CELL_TEXT.held}: ${hold.reason}.`, dependent);
    const relevant = data.requested.filter((candidate) => candidate.provider === provider);
    if (relevant.some((candidate) => candidate.excluded === undefined)) {
     const text = standing.probe === "unprobed" ? "Ready. Key not checked." : standing.probe === "unreachable" ? "Ready. The key test did not get an answer." : CELL_TEXT.ready;
     return classCell(cls, "ready", text, dependent);
    }
    if (relevant.some((candidate) => candidate.excluded?.code === "credential_failing")) return classCell(cls, "key_failing", CELL_TEXT.key_failing, dependent);
    if (relevant.some((candidate) => candidate.excluded?.code === "credential_missing" || candidate.excluded?.code === "credential_revoked")) return classCell(cls, "needs_key", CELL_TEXT.needs_key, dependent);
    const licenceBlocks = relevant.filter((candidate) => (candidate.excluded?.code === "licence_unknown" || candidate.excluded?.code === "licence_prohibited") && capable.some((item) => item.model === candidate.model));
    if (licenceBlocks.length > 0) return classCell(cls, "non_commercial_only", licenceBlocks.some((candidate) => candidate.excluded?.code === "licence_unknown") ? CELL_TEXT.non_commercial_only : "Non-commercial work only: its terms prohibit commercial use", dependent);
    return classCell(cls, "not_capable");
   });
   const worst = classes.reduce((a, b) => rank(a.state) <= rank(b.state) ? a : b);
   const different = classes.filter((item) => item.state !== worst.state || item.text !== worst.text);
   const requestDependent = classes.some((item) => item.requestDependent);
   return { kind: kind.id, state: worst.state, text: worst.text, detail: different.length === 0 ? null : classes.map((item) => `${item.label}: ${item.text}${item.text.endsWith(".") ? "" : "."}`).join(" "), requestDependent, requestNote: requestDependent ? "The model must be able to represent the request." : null, classes };
  });
  return { provider, name: PROVIDER_RECORDS[provider]!.name, path: `/account/providers/${encodeURIComponent(provider)}`, cells };
 });
 return { use: options.use, useLabel: options.use === "commercial" ? "Commercial work" : "Non-commercial work", requestNote: "Some models depend on the request. The studio checks the request when the work runs.", columns: STUDIO_KINDS.map(({ id, label, category }) => ({ id, label, category })), rows };
}

/** The best complete provider cell wins for each kind; every class also needs its own making cap. */
export async function studioCoverage(db: StateDatabase, accountId: string, options: StudioCoverageOptions & { readonly matrix?: StudioCapabilityMatrix }): Promise<StudioCoverage> {
 const matrix = options.matrix ?? await studioCapabilityMatrix(db, accountId, options);
 const caps = new Map(await Promise.all(STUDIO_KINDS.flatMap((kind) => kind.classes).map(async (cls) => [cls, await capIn(db, accountId, cls)] as const)));
 const kinds = STUDIO_KINDS.map((kind): StudioCoverageKind => {
  const best = matrix.rows.map((row) => row.cells.find((cell) => cell.kind === kind.id)!).reduce((a, b) => rank(a.state) >= rank(b.state) ? a : b);
  const missingCaps = kind.classes.filter((cls) => caps.get(cls)!.kind === "unset").map((operationClass) => ({ operationClass, label: OPERATION_CLASSES[operationClass].job }));
  if (best.state === "ready" && missingCaps.length === 0) return { id: kind.id, label: kind.label, state: best.state, ready: true, fixable: false, reason: "Ready", path: null, linkText: null, missingCaps };
  if (best.state === "ready") return { id: kind.id, label: kind.label, state: best.state, ready: false, fixable: true, reason: "Set the making cap", path: "/account/limits", linkText: "Set the making cap", missingCaps };
  if (best.state === "needs_key" || best.state === "key_failing" || best.state === "out_of_credit") return { id: kind.id, label: kind.label, state: best.state, ready: false, fixable: true, reason: best.text, path: "/account/setup", linkText: "Set up providers", missingCaps };
  return { id: kind.id, label: kind.label, state: best.state, ready: false, fixable: false, reason: `The studio cannot make this yet: ${best.text}`, path: null, linkText: null, missingCaps };
 });
 const ready = kinds.filter((kind) => kind.ready).length;
 return { headline: `The studio can make ${ready} of ${kinds.length} kinds of work.`, ready, total: kinds.length, kinds };
}
