import { randomBytes } from "node:crypto";
import type { Principal } from "../../../../core/src/studio/common.ts";
import { STUDIO_OWN_CLIENT_ID, validateStudioScopes, type StudioScopes } from "../../../../core/src/studio/scopes.ts";
import { encodeFirestoreDocument, FirestoreDocumentBudgetExceeded } from "../firestore-codec.ts";
import { hostedAccountKey, type StateDatabase } from "../production-state.ts";
import { StateValueIntegrityError } from "../state-values.ts";
import { iso, nowOf, type StudioAddress, type StudioClockOptions } from "./controller-core.ts";

export { STUDIO_OWN_CLIENT_ID } from "../../../../core/src/studio/scopes.ts";
export type StudioSeriesKind = "series" | "campaign";
export type StudioPlacementEntry = StudioScopes["placements"][number];
export interface StudioPlacementView {
 readonly clientId: string;
 readonly clientName: string;
 readonly seriesId: string | null;
 readonly seriesKind: StudioSeriesKind | null;
 readonly seriesTitle: string | null;
}
export type StudioScopeChoice = {
 readonly client: { readonly clientId: string } | { readonly newClient: { readonly name: string } };
 readonly part: null | { readonly seriesId: string } | { readonly newSeries: { readonly kind: StudioSeriesKind; readonly title: string } };
};
export type StudioScopeChoices = {
 readonly clients: readonly { readonly clientId: string; readonly name: string }[];
 readonly series: readonly { readonly seriesId: string; readonly clientId: string; readonly kind: StudioSeriesKind; readonly title: string }[];
};

type ScopeRefusalCode = "name_empty" | "name_too_long" | "name_taken" | "title_taken" | "unknown_client" | "unknown_series" | "too_many" | "form_not_allowed" | "already_placed" | "invalid_choice";
export class StudioScopeRefused extends Error {
 constructor(readonly code: ScopeRefusalCode, message: string) {
  super(message);
  this.name = "StudioScopeRefused";
 }
}
export class StudioScopeUnplaced extends Error {
 constructor() {
  super("This production has no placement.");
  this.name = "StudioScopeUnplaced";
 }
}

export function studioScopesPath(accountId: string): string {
 return `hostedAccounts/${hostedAccountKey(accountId)}/studioScopes/index`;
}

function checkedScopes(value: unknown): StudioScopes {
 const result = validateStudioScopes(value);
 if (!result.valid) throw new StateValueIntegrityError(`invalid studio scopes: ${JSON.stringify(result.failures)}`);
 return result.value;
}

function assertScopesFit(scopes: StudioScopes, message: string): void {
 try {
  encodeFirestoreDocument(scopes);
 } catch (error) {
  if (error instanceof FirestoreDocumentBudgetExceeded) throw new StudioScopeRefused("too_many", message);
  throw error;
 }
}

export async function readStudioScopes(db: StateDatabase, accountId: string): Promise<StudioScopes> {
 const value = await db.get<unknown>(studioScopesPath(accountId));
 return value === null ? { schemaVersion: 1, clients: [], series: [], placements: [] } : checkedScopes(value);
}

export function studioPlacementOf(scopes: StudioScopes, productionId: string): StudioPlacementEntry | null {
 return scopes.placements.find((placement) => placement.productionId === productionId) ?? null;
}

export function studioClientName(scopes: StudioScopes, clientId: string): string {
 if (clientId === STUDIO_OWN_CLIENT_ID) return "Your own work";
 const client = scopes.clients.find((entry) => entry.clientId === clientId);
 if (!client) throw new StateValueIntegrityError("studio scopes name an unknown client");
 return client.name;
}

export async function readStudioPlacement(db: StateDatabase, address: StudioAddress): Promise<StudioPlacementView | null> {
 const scopes = await readStudioScopes(db, address.accountId);
 const placement = studioPlacementOf(scopes, address.productionId);
 if (placement === null) return null;
 const series = scopes.series.find((entry) => entry.seriesId === placement.seriesId);
 return {
  clientId: placement.clientId,
  clientName: studioClientName(scopes, placement.clientId),
  seriesId: placement.seriesId,
  seriesKind: series?.kind ?? null,
  seriesTitle: series?.title ?? null,
 };
}

export function studioScopeUsers(scopes: StudioScopes, layer: { kind: "client"; clientId: string } | { kind: "series"; seriesId: string }): readonly StudioPlacementEntry[] {
 return scopes.placements.filter((placement) => layer.kind === "client" ? placement.clientId === layer.clientId : placement.seriesId === layer.seriesId);
}

export function readStudioScopeChoices(scopes: StudioScopes): StudioScopeChoices {
 return {
  clients: [{ clientId: STUDIO_OWN_CLIENT_ID, name: "Your own work" }, ...scopes.clients.map(({ clientId, name }) => ({ clientId, name }))],
  series: scopes.series.map(({ seriesId, clientId, kind, title }) => ({ seriesId, clientId, kind, title })),
 };
}

function object(value: unknown): value is Record<string, unknown> {
 return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseStudioScopeChoice(body: unknown): StudioScopeChoice {
 if (!object(body) || !object(body.client) || !Object.hasOwn(body, "part")) throw new StudioScopeRefused("invalid_choice", "Choose a client and where the production belongs.");
 const client = body.client;
 let parsedClient: StudioScopeChoice["client"];
 if (Object.keys(client).length === 1 && typeof client.clientId === "string") parsedClient = { clientId: client.clientId };
 else if (Object.keys(client).length === 1 && object(client.newClient) && Object.keys(client.newClient).length === 1 && typeof client.newClient.name === "string") parsedClient = { newClient: { name: client.newClient.name } };
 else throw new StudioScopeRefused("invalid_choice", "Choose a client and where the production belongs.");
 if (body.part === null) return { client: parsedClient, part: null };
 if (!object(body.part)) throw new StudioScopeRefused("invalid_choice", "Choose a client and where the production belongs.");
 const part = body.part;
 if (Object.keys(part).length === 1 && typeof part.seriesId === "string") return { client: parsedClient, part: { seriesId: part.seriesId } };
 if (Object.keys(part).length === 1 && object(part.newSeries) && Object.keys(part.newSeries).length === 2 && (part.newSeries.kind === "series" || part.newSeries.kind === "campaign") && typeof part.newSeries.title === "string") {
  return { client: parsedClient, part: { newSeries: { kind: part.newSeries.kind, title: part.newSeries.title } } };
 }
 throw new StudioScopeRefused("invalid_choice", "Choose a client and where the production belongs.");
}

export function studioPlacementAllowed(form: "film" | "episodic" | "commercial" | "podcast", part: StudioSeriesKind | null): string | null {
 if (form === "episodic" && part !== "series") return "An episode belongs to a series. Choose one, or start a new series.";
 if (form === "podcast" && part !== "series") return "A podcast episode belongs to a series. Choose one, or start a new series.";
 if (form === "commercial" && part === "series") return "A commercial sits on its own or in a campaign.";
 if (form === "film" && part === "campaign") return "A film sits on its own or in a series.";
 return null;
}

function mintScopeId(prefix: "c_" | "s_"): string {
 const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
 let bits = 0;
 let value = 0;
 let id = prefix;
 for (const byte of randomBytes(17)) {
  value = (value << 8) | byte;
  bits += 8;
  while (bits >= 5 && id.length < 28) {
   bits -= 5;
   id += alphabet[(value >>> bits) & 31];
  }
 }
 return id;
}

/** Adds a series to an already validated scopes document. The caller persists it in its transaction. */
export function studioAddSeries(scopes: StudioScopes, series: StudioScopes["series"][number]): StudioScopes {
 const title = series.title.trim();
 if (!title) throw new StudioScopeRefused("name_empty", "Give it a name.");
 if ([...title].length > 120) throw new StudioScopeRefused("name_too_long", `A ${series.kind} title is at most 120 characters.`);
 if (series.clientId !== STUDIO_OWN_CLIENT_ID && !scopes.clients.some((client) => client.clientId === series.clientId)) throw new StudioScopeRefused("unknown_client", "Choose an existing client.");
 if (scopes.series.some((item) => item.clientId === series.clientId && item.title.toLowerCase() === title.toLowerCase())) throw new StudioScopeRefused("title_taken", "This client already has a series or campaign with this name.");
 if (scopes.series.length >= 500) throw new StudioScopeRefused("too_many", "This studio holds as many series and campaigns as it can.");
 if (scopes.series.some((item) => item.seriesId === series.seriesId)) throw new StudioScopeRefused("invalid_choice", "Choose a different series id.");
 const result = checkedScopes({ ...scopes, series: [...scopes.series, { ...series, title }] });
 assertScopesFit(result, "This studio holds as many series and campaigns as it can.");
 return result;
}

type PlacementOptions = StudioClockOptions & { readonly seedSeries?: { readonly seriesId: string; readonly title: string; readonly plannedEpisodes: number } };

/** Calculates a placement without writing; callers fence the stored document before committing it. */
export function calculateStudioPlacement(stored: unknown, address: StudioAddress, by: Principal, choice: StudioScopeChoice, form: "film" | "episodic" | "commercial" | "podcast" | null, options: PlacementOptions = {}): { readonly scopes: StudioScopes; readonly placement: StudioPlacementEntry; readonly changed: boolean } {
 const parsed = parseStudioScopeChoice(choice);
 if (form !== null && form !== "film" && form !== "episodic" && form !== "commercial" && form !== "podcast") throw new StudioScopeRefused("invalid_choice", "Choose a production form.");
 let scopes: StudioScopes = stored === null ? { schemaVersion: 1, clients: [], series: [], placements: [] } : checkedScopes(stored);
  const existing = studioPlacementOf(scopes, address.productionId);
  if (existing !== null) {
   const sameClient = "clientId" in parsed.client
    ? existing.clientId === parsed.client.clientId
    : existing.clientId !== STUDIO_OWN_CLIENT_ID && studioClientName(scopes, existing.clientId).toLowerCase() === parsed.client.newClient.name.trim().toLowerCase();
   const currentSeries = scopes.series.find((item) => item.seriesId === existing.seriesId);
   const samePart = parsed.part === null ? existing.seriesId === null
    : "seriesId" in parsed.part ? existing.seriesId === parsed.part.seriesId
     : currentSeries !== undefined && currentSeries.kind === parsed.part.newSeries.kind && currentSeries.title.toLowerCase() === parsed.part.newSeries.title.trim().toLowerCase();
   if (sameClient && samePart) return { scopes, placement: existing, changed: false };
   throw new StudioScopeRefused("already_placed", "This production already belongs to a client and cannot be moved.");
  }
  const at = iso(nowOf(options));
  let clientId: string;
  if ("clientId" in parsed.client) {
   clientId = parsed.client.clientId;
   if (clientId !== STUDIO_OWN_CLIENT_ID && !scopes.clients.some((client) => client.clientId === clientId)) throw new StudioScopeRefused("unknown_client", "Choose an existing client.");
  } else {
   const name = parsed.client.newClient.name.trim();
   if (!name) throw new StudioScopeRefused("name_empty", "Give the client a name.");
   if ([...name].length > 120) throw new StudioScopeRefused("name_too_long", "A client's name is at most 120 characters.");
   if (scopes.clients.some((client) => client.name.toLowerCase() === name.toLowerCase())) throw new StudioScopeRefused("name_taken", "A client with this name already exists.");
   if (scopes.clients.length >= 200) throw new StudioScopeRefused("too_many", "This studio holds as many clients as it can.");
   do { clientId = mintScopeId("c_"); } while (scopes.clients.some((client) => client.clientId === clientId));
   scopes = { ...scopes, clients: [...scopes.clients, { clientId, name, createdAt: at, createdBy: by }] };
   assertScopesFit(scopes, "This studio holds as many clients as it can.");
  }
  let seriesId: string | null = null;
  let kind: StudioSeriesKind | null = null;
  if (parsed.part !== null && "seriesId" in parsed.part) {
   const selectedSeriesId = parsed.part.seriesId;
   let series = scopes.series.find((item) => item.seriesId === selectedSeriesId && item.clientId === clientId);
   if (!series && options.seedSeries?.seriesId === selectedSeriesId && clientId === STUDIO_OWN_CLIENT_ID && !scopes.series.some((item) => item.seriesId === selectedSeriesId)) {
    scopes = studioAddSeries(scopes, { ...options.seedSeries, kind: "series", clientId, createdAt: at, createdBy: by });
    series = scopes.series.find((item) => item.seriesId === selectedSeriesId);
   }
   if (!series) throw new StudioScopeRefused("unknown_series", "Choose a series or campaign for this client.");
   seriesId = series.seriesId;
   kind = series.kind;
  } else if (parsed.part !== null) {
   kind = parsed.part.newSeries.kind;
  }
  if (form !== null) {
   const refusal = studioPlacementAllowed(form, kind);
   if (refusal !== null) throw new StudioScopeRefused("form_not_allowed", refusal);
  }
  if (parsed.part !== null && "newSeries" in parsed.part) {
   do { seriesId = mintScopeId("s_"); } while (scopes.series.some((series) => series.seriesId === seriesId));
   scopes = studioAddSeries(scopes, { seriesId, kind: parsed.part.newSeries.kind, clientId, title: parsed.part.newSeries.title, plannedEpisodes: null, createdAt: at, createdBy: by });
  }
  if (scopes.placements.length >= 2000) throw new StudioScopeRefused("too_many", "This studio holds as many productions as it can place.");
  const placement: StudioPlacementEntry = { productionId: address.productionId, clientId, seriesId, placedAt: at, placedBy: by };
  const placements = [...scopes.placements, placement].sort((a, b) => a.productionId < b.productionId ? -1 : a.productionId > b.productionId ? 1 : 0);
  const result = checkedScopes({ ...scopes, placements });
  // With short principal metadata and no clients or series, the codec fits 754 nine-character ids, 442
  // 500-character ASCII ids, or 142 fully escaped 500-character ids. Other content reduces these limits.
  assertScopesFit(result, "This studio holds as many productions as it can place.");
  return { scopes: result, placement, changed: true };
}

/** Places once. A transaction retry checks the current placement again before creating anything. */
export async function placeStudioProduction(db: StateDatabase, address: StudioAddress, by: Principal, choice: StudioScopeChoice, form: "film" | "episodic" | "commercial" | "podcast" | null, options: PlacementOptions = {}): Promise<StudioPlacementEntry> {
 const path = studioScopesPath(address.accountId);
 return db.transaction(async (tx) => {
  const stored = await tx.get<unknown>(path);
  const result = calculateStudioPlacement(stored, address, by, choice, form, options);
  if (result.changed) {
   if (stored === null) tx.create(path, result.scopes); else tx.set(path, result.scopes);
  }
  return result.placement;
 });
}
