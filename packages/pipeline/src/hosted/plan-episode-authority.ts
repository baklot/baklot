import { z } from "zod";
import { hostedSeriesSchema, resolvePlanEpisodeScope, type PlanEpisodeScope } from "./plan-episode.ts";
import { hostedContentDigest } from "./intent.ts";
import { hostedProductionPath, StateConflict, type Json, type Production, type StateDatabase, type StateTransaction } from "./production-state.ts";
import { loadJsonValue, publishJsonValue, stateScopePath, verifyPublishedJsonValue, type JsonValueRef, type StateScope } from "./state-values.ts";

const id = z.string().min(1).max(500);
export const hostedEpisodeAdmissionSchema = z.discriminatedUnion("kind", [
 z.object({ kind: z.literal("standalone") }).strict(),
 z.object({ kind: z.literal("series"), seriesId: id, episodeId: id, trace: z.unknown().refine((value) => value !== undefined, "explicit trace or null required") }).strict(),
]);
export type HostedEpisodeAdmission = z.infer<typeof hostedEpisodeAdmissionSchema>;
export type HostedEpisodeAdmissionValue =
 | { schemaVersion: 1; kind: "standalone"; owner: string; productionId: string }
 | { schemaVersion: 1; kind: "series"; owner: string; productionId: string; seriesId: string; episodeId: string; trace: Json; seriesVersion: number; seriesDigest: string; seriesRef: JsonValueRef };
export interface HostedSeriesHead { schemaVersion: 1; accountId: string; seriesId: string; version: number; seriesDigest: string; seriesRef: JsonValueRef }
export interface PreparedHostedEpisodeAdmission { readonly accountId: string; readonly productionId: string; readonly ref: JsonValueRef; readonly value: HostedEpisodeAdmissionValue }
const prepared = new WeakMap<PreparedHostedEpisodeAdmission, { seriesHead: HostedSeriesHead | null }>();
function seriesScope(accountId: string, seriesId: string): StateScope { return { kind: "series", accountId, seriesId }; }
function seriesHeadPath(accountId: string, seriesId: string): string { return `${stateScopePath(seriesScope(accountId, seriesId))}/head/current`; }
function same(a: unknown, b: unknown): boolean { return hostedContentDigest(a) === hostedContentDigest(b); }
function validateSeries(value: unknown) {
 const parsed = hostedSeriesSchema.parse(value);
 if (new Set(parsed.episodes.map((e) => e.id)).size !== parsed.episodes.length || new Set(parsed.canonKeys).size !== parsed.canonKeys.length) throw new StateConflict("duplicate series identity");
 if (parsed.intro) {
  const intro = parsed.intro, elements = new Map(intro.elements.map((e) => [e.key, e]));
  if (elements.size !== intro.elements.length || new Set(intro.hintSlots.map((s) => s.id)).size !== intro.hintSlots.length || intro.states.length !== parsed.episodes.length) throw new StateConflict("invalid series intro structure");
  const added = new Set<string>();
  for (const [index, state] of intro.states.entries()) {
   if (state.episodeId !== parsed.episodes[index]?.id) throw new StateConflict("series intro episode order mismatch");
   for (const key of state.adds) { if (elements.get(key)?.role !== "progression" || added.has(key)) throw new StateConflict("invalid series intro progression"); added.add(key); }
  }
  for (const item of intro.elements) if (item.role === "progression" && !added.has(item.key)) throw new StateConflict("series intro progression incomplete");
 }
 return parsed;
}
/** Authenticated account owners publish a new immutable series snapshot under CAS.
 * This changes only series metadata, not existing productions or previous snapshots. */
export async function publishHostedSeriesSnapshot(input: { db: StateDatabase; actor: string; accountId: string; seriesId: string; expectedVersion: number; series: unknown }): Promise<HostedSeriesHead> {
 if (!input.actor || input.actor !== input.accountId || !id.safeParse(input.seriesId).success || !Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0) throw new StateConflict("series owner or version invalid");
 const value = validateSeries(input.series), scope = seriesScope(input.accountId, input.seriesId);
 const ref = await publishJsonValue(input.db, scope, "series-snapshot", value as unknown as Json);
 const next: HostedSeriesHead = { schemaVersion: 1, accountId: input.accountId, seriesId: input.seriesId, version: input.expectedVersion + 1, seriesDigest: hostedContentDigest(value), seriesRef: ref };
 return input.db.transaction(async (tx) => {
  const path = seriesHeadPath(input.accountId, input.seriesId), current = await tx.get<HostedSeriesHead>(path);
  if ((current?.version ?? 0) !== input.expectedVersion || (current && (current.accountId !== input.accountId || current.seriesId !== input.seriesId))) throw new StateConflict("series version conflict");
  await verifyPublishedJsonValue(tx, scope, ref);
  tx.set(path, next);
  return next;
 });
}
/** Publish an inert production-scoped declaration. Call the verifier within the
 * same admission transaction, before writing the production or bootstrap action. */
export async function prepareHostedEpisodeAdmission(input: { db: StateDatabase; actor: string; accountId: string; productionId: string; declaration: unknown }): Promise<PreparedHostedEpisodeAdmission> {
 if (!input.actor || input.actor !== input.accountId || !id.safeParse(input.productionId).success) throw new StateConflict("episode owner unavailable");
 const declaration = hostedEpisodeAdmissionSchema.parse(input.declaration);
 let seriesHead: HostedSeriesHead | null = null;
 let value: HostedEpisodeAdmissionValue;
 if (declaration.kind === "standalone") value = { schemaVersion: 1, kind: "standalone", owner: input.accountId, productionId: input.productionId };
 else {
  seriesHead = await input.db.get<HostedSeriesHead>(seriesHeadPath(input.accountId, declaration.seriesId));
  if (!seriesHead || seriesHead.schemaVersion !== 1 || seriesHead.accountId !== input.accountId || seriesHead.seriesId !== declaration.seriesId || !Number.isSafeInteger(seriesHead.version) || seriesHead.version < 1 || seriesHead.seriesRef.kind !== "series-snapshot") throw new StateConflict("owned series snapshot unavailable");
  const series = validateSeries(await loadJsonValue(input.db, seriesScope(input.accountId, declaration.seriesId), seriesHead.seriesRef));
  if (hostedContentDigest(series) !== seriesHead.seriesDigest || !series.episodes.some((episode) => episode.id === declaration.episodeId)) throw new StateConflict("series membership unavailable");
  value = { schemaVersion: 1, kind: "series", owner: input.accountId, productionId: input.productionId, seriesId: declaration.seriesId, episodeId: declaration.episodeId, trace: declaration.trace as Json, seriesVersion: seriesHead.version, seriesDigest: seriesHead.seriesDigest, seriesRef: seriesHead.seriesRef };
 }
 const ref = await publishJsonValue(input.db, { kind: "production", accountId: input.accountId, productionId: input.productionId }, "episode-scope", value as unknown as Json);
 Object.freeze(ref);
 if (seriesHead) { Object.freeze(seriesHead.seriesRef); Object.freeze(seriesHead); }
 Object.freeze(value);
 const result: PreparedHostedEpisodeAdmission = Object.freeze({ accountId: input.accountId, productionId: input.productionId, ref, value });
 prepared.set(result, { seriesHead });
 return result;
}
/** The object is process-bound; clients cannot supply a preconstructed ref or claim. */
export async function verifyPreparedHostedEpisodeAdmissionInTransaction(tx: StateTransaction, input: PreparedHostedEpisodeAdmission): Promise<void> {
 const authority = prepared.get(input);
 if (!authority || input.value.owner !== input.accountId || input.value.productionId !== input.productionId || input.ref.kind !== "episode-scope" || input.ref.digest !== hostedContentDigest(input.value)) throw new StateConflict("episode declaration was not prepared");
 await verifyPublishedJsonValue(tx, { kind: "production", accountId: input.accountId, productionId: input.productionId }, input.ref);
 if (input.value.kind === "series") {
  const current = await tx.get<HostedSeriesHead>(seriesHeadPath(input.accountId, input.value.seriesId));
  if (!authority.seriesHead || !current || !same(current, authority.seriesHead) || current.version !== input.value.seriesVersion || current.seriesDigest !== input.value.seriesDigest || !same(current.seriesRef, input.value.seriesRef)) throw new StateConflict("series authority changed before admission");
  await verifyPublishedJsonValue(tx, seriesScope(input.accountId, input.value.seriesId), input.value.seriesRef);
 }
}

const valueRefSchema = z.object({ format: z.literal("json-pages-v1"), kind: z.literal("series-snapshot"), digest: z.string().regex(/^sha256:[a-f0-9]{64}$/), bytes: z.number().int().safe().positive(), pageCount: z.number().int().safe().positive() }).strict();
const admittedValueSchema = z.discriminatedUnion("kind", [
 z.object({ schemaVersion: z.literal(1), kind: z.literal("standalone"), owner: id, productionId: id }).strict(),
 z.object({ schemaVersion: z.literal(1), kind: z.literal("series"), owner: id, productionId: id, seriesId: id, episodeId: id, trace: z.unknown().refine((v) => v !== undefined), seriesVersion: z.number().int().safe().positive(), seriesDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/), seriesRef: valueRefSchema }).strict(),
]);
export interface PreparedHostedEpisodeScope { readonly accountId: string; readonly productionId: string; readonly planDigest: string; readonly admissionRef: JsonValueRef; readonly scope: PlanEpisodeScope }
const resolvedScopes = new WeakMap<PreparedHostedEpisodeScope, { value: HostedEpisodeAdmissionValue }>();
/** Load the admission-pinned series snapshot outside transactions. Intro proofs
 * are accepted only from server-owned resolvers, and must be rechecked at commit. */
export async function prepareHostedEpisodeScope(input: {
 db: StateDatabase; accountId: string; productionId: string; admissionRef: JsonValueRef; plan: unknown;
 canCompose(shotId: string, receiptDigest: string): boolean;
 verifyFactualTextHint?(hint: { text: string; narrationCueId: string; claimIds: readonly string[] }): boolean;
}): Promise<PreparedHostedEpisodeScope> {
 if (input.admissionRef.kind !== "episode-scope") throw new StateConflict("episode scope ref invalid");
 const raw = await loadJsonValue(input.db, { kind: "production", accountId: input.accountId, productionId: input.productionId }, input.admissionRef);
 const parsed = admittedValueSchema.safeParse(raw);
 if (!parsed.success || parsed.data.owner !== input.accountId || parsed.data.productionId !== input.productionId || hostedContentDigest(raw) !== input.admissionRef.digest) throw new StateConflict("admitted episode scope invalid");
 const value = parsed.data as HostedEpisodeAdmissionValue;
 let resolved;
 if (value.kind === "standalone") resolved = resolvePlanEpisodeScope({ plan: input.plan, membership: { kind: "standalone" }, canCompose: input.canCompose });
 else {
  const series = await loadJsonValue(input.db, seriesScope(input.accountId, value.seriesId), value.seriesRef);
  resolved = resolvePlanEpisodeScope({ plan: input.plan, membership: { kind: "series", episodeId: value.episodeId, seriesDigest: value.seriesDigest, series, trace: value.trace }, canCompose: input.canCompose, ...(input.verifyFactualTextHint ? { verifyFactualTextHint: input.verifyFactualTextHint } : {}) });
 }
 if (!resolved.ok) throw new StateConflict(`episode scope held: ${resolved.reasons.join("; ")}`);
 Object.freeze(resolved.scope);
 const result: PreparedHostedEpisodeScope = Object.freeze({ accountId: input.accountId, productionId: input.productionId, planDigest: hostedContentDigest(input.plan), admissionRef: input.admissionRef, scope: resolved.scope });
 resolvedScopes.set(result, { value });
 return result;
}
/** Committers also recheck any composition/claim dependencies in their own
 * authority callback before accepting this prepared scope. */
export async function verifyPreparedHostedEpisodeScopeInTransaction(tx: StateTransaction, scope: PreparedHostedEpisodeScope): Promise<void> {
 const saved = resolvedScopes.get(scope);
 if (!saved) throw new StateConflict("episode scope was not prepared");
 const production = await tx.get<Production>(hostedProductionPath(scope.accountId, scope.productionId));
 if (!production || !production.state || typeof production.state !== "object" || Array.isArray(production.state) || production.state.planDigest !== scope.planDigest || !same(production.state.episodeScopeRef, scope.admissionRef)) throw new StateConflict("admitted episode scope changed");
 await verifyPublishedJsonValue(tx, { kind: "production", accountId: scope.accountId, productionId: scope.productionId }, scope.admissionRef);
 if (saved.value.kind === "series") await verifyPublishedJsonValue(tx, seriesScope(scope.accountId, saved.value.seriesId), saved.value.seriesRef);
}
