import { loadStudioPack } from "./pack/load.ts";
import { type AffiliateLink } from "../../../../core/src/affiliate-links.ts";
import { STUDIO_KINDS, type StudioKindId } from "../../../../core/src/kinds-of-work.ts";
import { STUDIO_KEY_PROVIDERS } from "../../../../core/src/provider-endpoints.ts";
import { probeDestinationOf } from "../../../../core/src/provider-probes.ts";

import { hostedAccountKey, StateConflict, type StateDatabase } from "../production-state.ts";
import { studioCapabilityMatrix, studioCoverage, studioKindWords, studioWordList, type StudioCapabilityMatrix, type StudioCapabilityRow, type StudioCapabilityState, type StudioCoverage, type StudioCoverageOptions } from "./provider-coverage.ts";
import { studioMoney } from "./stage-view.ts";

export type StudioReferencePrice = (provider: string, kind: StudioKindId) => number | null;
export interface StudioCoverCandidate { readonly provider: string; readonly covers: readonly StudioKindId[] }
export interface StudioSetupView {
 readonly title: string;
 readonly headline: string;
 readonly coverage: StudioCoverage;
 /** All providers that accept keys, including those not needed for the suggested steps. */
 readonly keyProviders: readonly Pick<StudioCapabilityRow, "provider" | "name" | "path" | "key">[];
 readonly steps: readonly {
  readonly provider: string; readonly name: string; readonly title: string;
  /** Each kind this step adds, with the provider's own cell state for it. */
  readonly covers: readonly { readonly id: StudioKindId; readonly label: string; readonly reference: string; readonly state: StudioCapabilityState; /** The provider's own cell words for this kind, as the matrix says them. */ readonly text: string }[];
  /** The kinds it adds, as words for a sentence: "speech and music." */
  readonly adds: string;
  readonly signUp: null | { readonly href: string; readonly question: string; readonly text: string; readonly disclosure: string | null; readonly attribution: string | null };
  readonly signUpNotice: string | null;
  readonly keysPage: null | { readonly href: string; readonly text: string };
  readonly keysNotice: string | null;
  readonly saveKey: { readonly path: string; readonly label: string; readonly text: string; readonly notice: string };
  readonly testable: boolean; readonly testNotice: string;
  readonly skipText: string;
  /** What skipping this provider does. */
  readonly skipLine: string;
 }[];
 readonly limits: null | { readonly title: string; readonly classes: readonly { readonly operationClass: string; readonly label: string }[]; readonly path: string; readonly text: string };
 /** Where the making caps stand for what the studio can make and what these steps add. */
 readonly limitsLine: string;
 readonly skipped: readonly { readonly provider: string; readonly name: string; readonly text: string; readonly resumeText: string }[];
 /** The skipped providers in one line, or null when none is skipped. */
 readonly skippedLine: string | null;
 readonly uncovered: readonly { readonly id: StudioKindId; readonly label: string; readonly reason: string }[];
}
export interface StudioSetupOptions extends StudioCoverageOptions {
 readonly matrix?: StudioCapabilityMatrix;
 readonly coverage?: StudioCoverage;
 readonly priceOf: StudioReferencePrice;
 readonly affiliates?: Readonly<Record<string, AffiliateLink | null>>;
}

const byteCompare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

interface CoverScore { readonly unknown: number; readonly sum: number; readonly ids: readonly string[] }
function scoreCover(selected: readonly StudioCoverCandidate[], universe: readonly StudioKindId[], priceOf: StudioReferencePrice): CoverScore {
 let unknown = 0;
 let sum = 0;
 for (const kind of universe) {
  const prices = selected.filter((candidate) => candidate.covers.includes(kind)).map((candidate) => priceOf(candidate.provider, kind));
  for (const price of prices) if (price !== null && (!Number.isSafeInteger(price) || price < 0)) throw new Error("invalid reference price");
  // If any competing quote is unknown, the cheapest of those offers is unknown too.
  if (prices.length === 0 || prices.some((price) => price === null)) {
   unknown++;
  } else {
   sum += Math.min(...prices as number[]);
  }
  if (!Number.isSafeInteger(sum)) throw new Error("reference price total is too large");
 }
 return { unknown, sum, ids: selected.map((candidate) => candidate.provider).sort(byteCompare) };
}
function compareScore(a: CoverScore, b: CoverScore): number {
 return a.unknown - b.unknown || a.sum - b.sum || byteCompare(a.ids.join("\0"), b.ids.join("\0"));
}

/** Minimal set cover with deterministic price and provider-id tie breaks. Larger registries use greedy coverage. */
export function studioSmallestCover(universe: readonly StudioKindId[], candidates: readonly StudioCoverCandidate[], priceOf: StudioReferencePrice): readonly string[] {
 const remaining = [...new Set(universe)];
 const rows = candidates.filter((candidate) => candidate.covers.some((kind) => remaining.includes(kind))).slice().sort((a, b) => byteCompare(a.provider, b.provider));
 if (remaining.length === 0) return [];
 if (remaining.some((kind) => !rows.some((candidate) => candidate.covers.includes(kind)))) throw new Error("provider set cannot cover the requested kinds");
 if (rows.length > 16) {
  const chosen: StudioCoverCandidate[] = [];
  const missing = new Set(remaining);
  while (missing.size > 0) {
   const choices = rows.filter((row) => !chosen.includes(row) && row.covers.some((kind) => missing.has(kind)));
   choices.sort((a, b) => {
    const ac = a.covers.filter((kind) => missing.has(kind));
    const bc = b.covers.filter((kind) => missing.has(kind));
    return bc.length - ac.length || compareScore(scoreCover([a], ac, priceOf), scoreCover([b], bc, priceOf));
   });
   const next = choices[0]!;
   chosen.push(next);
   for (const kind of next.covers) missing.delete(kind);
  }
  return chosen.map((row) => row.provider).sort(byteCompare);
 }
 for (let size = 1; size <= rows.length; size++) {
  let best: CoverScore | null = null;
  const selected: StudioCoverCandidate[] = [];
  const search = (start: number): void => {
   if (selected.length === size) {
    if (remaining.some((kind) => !selected.some((row) => row.covers.includes(kind)))) return;
    const score = scoreCover(selected, remaining, priceOf);
    if (best === null || compareScore(score, best) < 0) best = score;
    return;
   }
   for (let index = start; index <= rows.length - (size - selected.length); index++) {
    selected.push(rows[index]!);
    search(index + 1);
    selected.pop();
   }
  };
  search(0);
  if (best !== null) return (best as CoverScore).ids;
 }
 throw new Error("provider set cannot cover the requested kinds");
}

/** Firestore document paths need collection/document pairs. */
export function studioSetupPath(accountId: string): string {
 return `hostedAccounts/${hostedAccountKey(accountId)}/settings/studioSetup`;
}
function skippedFrom(value: unknown): readonly string[] {
 if (value === null) return [];
 if (typeof value !== "object" || value === null || Array.isArray(value) || Object.keys(value).some((key) => key !== "skipped") || !("skipped" in value) || !Array.isArray(value.skipped) || value.skipped.some((provider: unknown) => typeof provider !== "string" || !Object.hasOwn(loadStudioPack().code.providerData.records, provider) || !STUDIO_KEY_PROVIDERS.includes(provider)) || new Set(value.skipped).size !== value.skipped.length) throw new StateConflict("invalid studio setup record");
 return value.skipped as string[];
}

/** Store one owner's explicit skip or resume. Repeating the same act makes no change. */
export async function studioSetupSkip(db: StateDatabase, accountId: string, provider: string, skipped: boolean): Promise<void> {
 if (!Object.hasOwn(loadStudioPack().code.providerData.records, provider) || !STUDIO_KEY_PROVIDERS.includes(provider) || typeof skipped !== "boolean") throw new Error("invalid studio setup provider");
 await db.transaction(async (tx) => {
  const path = studioSetupPath(accountId);
  const current = skippedFrom(await tx.get<unknown>(path));
  if (current.includes(provider) === skipped) return;
  const next = skipped ? [...current, provider].sort(byteCompare) : current.filter((item) => item !== provider);
  tx.set(path, { skipped: next });
 });
}

/** Derive setup from current keys, limits and stored skips. No provider API is called. */
/** The headline says only what the steps do: it never promises coverage a skip has taken away. */
export function studioSetupHeadline(steps: number, wanted: number, uncovered: readonly string[]): string {
 const left = uncovered.length === 0 ? "" : ` ${studioWordList(uncovered.map((label) => studioKindWords(label)))} stay${uncovered.length === 1 ? "s" : ""} uncovered while the providers you skipped are left out.`;
 if (steps === 0) return wanted > 0 ? "Providers you skipped are needed to cover some kinds." : "No provider keys need to be added for the available kinds.";
 return `Set up ${steps} provider${steps === 1 ? "" : "s"} to cover ${uncovered.length === 0 ? "the available kinds" : "what they can"}.${left}`;
}

export async function studioSetupView(db: StateDatabase, accountId: string, options: StudioSetupOptions): Promise<StudioSetupView> {
 const matrix = options.matrix ?? await studioCapabilityMatrix(db, accountId, options);
 const coverage = options.coverage ?? await studioCoverage(db, accountId, { ...options, matrix });
 const skipped = skippedFrom(await db.get<unknown>(studioSetupPath(accountId)));
 const wanted = coverage.kinds.filter((kind) => kind.fixable && kind.state !== "ready").map((kind) => kind.id);
 const candidates = matrix.rows.filter((row) => !skipped.includes(row.provider)).map((row): StudioCoverCandidate => ({
  provider: row.provider,
  covers: row.cells.filter((cell) => wanted.includes(cell.kind) && (cell.state === "needs_key" || cell.state === "key_failing" || cell.state === "out_of_credit")).map((cell) => cell.kind),
 })).filter((candidate) => candidate.covers.length > 0);
 const universe = wanted.filter((kind) => candidates.some((candidate) => candidate.covers.includes(kind)));
 const chosen = studioSmallestCover(universe, candidates, options.priceOf);
 const chosenRows = candidates.filter((candidate) => chosen.includes(candidate.provider)).sort((a, b) => b.covers.length - a.covers.length || byteCompare(a.provider, b.provider));
 const steps = chosenRows.map((row) => {
  const record = loadStudioPack().code.providerData.records[row.provider]!;
  const affiliate = (options.affiliates ?? loadStudioPack().code.providerData.affiliates)[row.provider];
  const href = affiliate?.link ?? ("value" in record.signUp ? record.signUp.value : null);
  const keyHref = "value" in record.keysPage ? record.keysPage.value : null;
  const testable = probeDestinationOf(row.provider) !== null;
  const cells = matrix.rows.find((item) => item.provider === row.provider)!.cells;
  const covers = row.covers.map((id) => {
   const price = options.priceOf(row.provider, id);
   if (price !== null && (!Number.isSafeInteger(price) || price < 0)) throw new Error("invalid reference price");
   return { id, label: STUDIO_KINDS.find((kind) => kind.id === id)!.label, reference: price === null ? "Reference price unknown" : `Reference price: ${studioMoney(price)}`, state: cells.find((cell) => cell.kind === id)!.state, text: cells.find((cell) => cell.kind === id)!.short };
  });
  const adds = studioWordList(covers.map((cover) => studioKindWords(cover.label)));
  return {
   provider: row.provider, name: record.name, title: `Set up ${record.name}`, covers, adds: `${adds}.`,
   signUp: href === null ? null : { href, question: `No ${record.name} account yet?`, text: `Sign up for ${record.name}`, disclosure: affiliate == null ? null : "Baklot may earn a referral fee if you sign up through this link. It never changes which model the studio picks.", attribution: affiliate?.attribution ?? null },
   signUpNotice: href === null ? `A sign-up link for ${record.name} is not confirmed.` : null,
   keysPage: keyHref === null ? null : { href: keyHref, text: `Get a key from ${record.name}` },
   keysNotice: keyHref === null ? `A key page for ${record.name} is not confirmed.` : null,
   saveKey: { path: `/account/providers/${encodeURIComponent(row.provider)}`, label: `${record.name} key`, text: `Save your ${record.name} key`, notice: "Saving a key requires your passkey." },
   testable, testNotice: testable ? "The studio can test this key for free." : "No documented free key test is available. The studio checks it when it uses it.", skipText: `Skip ${record.name}`,
   skipLine: `If you skip ${record.name}, the studio looks for the fewest other providers that add ${adds}.`,
  };
 });
 const limitKinds = coverage.kinds.filter((kind) => (kind.state === "ready" || chosenRows.some((row) => row.covers.includes(kind.id))) && (kind.missingCaps.length > 0 || kind.insufficientCaps.length > 0));
 const limits = limitKinds.length === 0 ? null : { title: "Set the making caps", classes: limitKinds.flatMap((kind) => [...kind.missingCaps, ...kind.insufficientCaps.map(({ operationClass, label }) => ({ operationClass, label }))]), path: "/account/limits", text: "Set the making caps" };
 const limitsLine = limitKinds.some((kind) => kind.insufficientCaps.length > 0) ? `Check the making caps for ${studioWordList(limitKinds.map((kind) => studioKindWords(kind.label)))} before spending.`
  : limitKinds.length > 0 ? `Nothing is spent on ${studioWordList(limitKinds.map((kind) => studioKindWords(kind.label)))} until each has a making cap.`
   : coverage.ready > 0 ? "Every kind of work the studio can make has a making cap." : "Each kind of work you add needs a making cap before anything is spent on it.";
 const skippedNames = skipped.map((provider) => loadStudioPack().code.providerData.records[provider]!.name);
 return {
  title: "Set up providers", headline: studioSetupHeadline(chosenRows.length, wanted.length, wanted.filter((id) => !universe.includes(id)).map((id) => STUDIO_KINDS.find((kind) => kind.id === id)!.label)), coverage, steps, limits, limitsLine,
  keyProviders: matrix.rows.filter((row) => row.routed).map(({ provider, name, path, key }) => ({ provider, name, path, key })),
  skipped: skipped.map((provider) => ({ provider, name: loadStudioPack().code.providerData.records[provider]!.name, text: `${loadStudioPack().code.providerData.records[provider]!.name} is skipped.`, resumeText: `Include ${loadStudioPack().code.providerData.records[provider]!.name}` })),
  skippedLine: skippedNames.length === 0 ? null : `Skipped: ${studioWordList(skippedNames)}.`,
  uncovered: wanted.filter((id) => !universe.includes(id)).map((id) => ({ id, label: STUDIO_KINDS.find((kind) => kind.id === id)!.label, reason: "Every provider that could cover this is skipped." })),
 };
}
