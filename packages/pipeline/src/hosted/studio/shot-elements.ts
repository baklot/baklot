import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020";
import type { ValidateFunction } from "ajv";
import type { OperationClass } from "../../../../core/src/operation-classes.ts";
import type { ShotContract } from "../../../../core/src/studio/documents/shot-contract.ts";
import { studioShotElementSchema, type StudioShotElement } from "../../../../core/src/studio/shot-element.ts";
import type { StudioPolicySnapshot } from "../../../../core/src/studio/policy.ts";
import { loadProviderCatalog } from "../provider-catalog.ts";
import { StateConflict, type Json, type StateDatabase } from "../production-state.ts";
import { studioClassReadiness } from "./class-readiness.ts";
import { studioDigest, STUDIO_VIDEO_ATTEMPT_BUDGET, type StudioRuntime } from "./contract.ts";
import type { StudioAddress, StudioReader } from "./controller-core.ts";
import type { StudioCeilingItem } from "./ceiling-types.ts";
import { STUDIO_INSTRUMENTS } from "./instruments/index.ts";
import { studioPriceFence } from "./price-fence.ts";
import { readStudioPolicy } from "./production.ts";
import { studioClassCeiling } from "./spend.ts";
import { loadStudioTechniqueRegistry } from "./techniques.ts";
import { loadStudioToolRegistry } from "./tools.ts";

const directory = fileURLToPath(new URL("../../../../../contracts/studio/", import.meta.url));
export interface StudioShotElementRegistry {
 readonly elements: readonly StudioShotElement[];
 readonly byId: Readonly<Record<string, StudioShotElement>>;
 readonly params: Readonly<Record<string, ValidateFunction>>;
 readonly digest: string;
}

/** Load a registry with its parameter schemas; reject dangling references before it can be offered. */
export function readStudioShotElementRegistry(root: string = directory): StudioShotElementRegistry {
 const elements: StudioShotElement[] = [];
 const byId: Record<string, StudioShotElement> = Object.create(null);
 const params: Record<string, ValidateFunction> = Object.create(null);
 const ajv = new Ajv2020({ strict: true, allErrors: true });
 const tools = loadStudioToolRegistry();
 for (const file of readdirSync(join(root, "shot-elements")).filter((name) => name.endsWith(".json")).sort()) {
  const value = JSON.parse(readFileSync(join(root, "shot-elements", file), "utf8")) as unknown;
  const parsed = studioShotElementSchema.safeParse(value);
  if (!parsed.success) throw new Error(`${file}: ${JSON.stringify(parsed.error.issues)}`);
  const element = parsed.data;
  if (file !== `${element.id}.json` || Object.hasOwn(byId, element.id)) throw new Error(`${file}: element id does not match its unique file name`);
  if (element.fixed !== (element.id === "sketch" || element.id === "still")) throw new Error(`${file}: only sketch and still are fixed`);
  if ((element.form === "modifier") !== (element.modifies !== null)) throw new Error(`${file}: modifiers must name the element they modify`);
  if ((element.status === "built") !== (element.blockedBy.length === 0)) throw new Error(`${file}: availability and blocking reasons disagree`);
  for (const work of element.work) if (work.tool !== null && !Object.hasOwn(tools.byId, work.tool)) throw new Error(`${file}: unknown tool ${work.tool}`);
  for (const item of element.licence.tools) if (!Object.hasOwn(tools.byId, item.tool)) throw new Error(`${file}: unknown tool ${item.tool}`);
  if (element.makes !== null && !element.makes.idPattern.startsWith(`${element.makes.artifactType}/`)) throw new Error(`${file}: artifact pattern has the wrong type`);
  if (element.data.kind === "params") {
   if (element.data.schema !== `contracts/studio/shot-element-params/${element.id}.schema.json`) throw new Error(`${file}: parameter schema does not match element id`);
   const schema = JSON.parse(readFileSync(join(root, "shot-element-params", `${element.id}.schema.json`), "utf8")) as object;
   params[element.id] = ajv.compile(schema);
  }
  byId[element.id] = element;
  elements.push(element);
 }
 if (!byId.sketch || !byId.still) throw new Error("the shot registry must include sketch and still");
 for (const element of elements) {
  for (const ref of [...element.requires.elements, ...(element.modifies === null ? [] : [element.modifies])]) {
   if (!Object.hasOwn(byId, ref) || ref === element.id) throw new Error(`${element.id}: unknown or self-referential element ${ref}`);
  }
  for (const check of element.checks) {
   const checker = check.checkedBy;
   if (checker.kind === "instrument" && !Object.hasOwn(STUDIO_INSTRUMENTS(), checker.id)) throw new Error(`${element.id}: unknown instrument ${checker.id}`);
   if (checker.kind === "agent" && !loadStudioTechniqueRegistry().roles.includes(checker.role)) throw new Error(`${element.id}: unknown agent role ${checker.role}`);
   if (checker.kind === "measurement" && !Object.hasOwn(tools.commandsById, `${checker.tool}/${checker.command}`)) throw new Error(`${element.id}: unknown measurement ${checker.tool}/${checker.command}`);
  }
 }
 const schemas = Object.fromEntries(Object.entries(params).map(([id, validate]) => [id, validate.schema]));
 return { elements, byId, params, digest: studioDigest({ elements, schemas }) };
}
let cached: StudioShotElementRegistry | undefined;
export function loadStudioShotElementRegistry(): StudioShotElementRegistry { return (cached ??= readStudioShotElementRegistry()); }

export type StudioShotOfferReason = "route_held" | "capability_unknown" | "capability_missing" | "licence_unknown" | "licence_prohibited" | "territory" | "real_people_unknown" | "implementation_missing" | "cap_unset" | "owner_decision";
export type StudioShotOfferElement =
 | { readonly id: string; readonly available: true; readonly forecast: { readonly kind: "free" | "priced"; readonly maximumMicros: number; readonly line: string } }
 | { readonly id: string; readonly available: false; readonly reason: StudioShotOfferReason; readonly line: string };
export interface StudioShotElementOffer { readonly digest: string; readonly elements: readonly StudioShotOfferElement[] }

function databaseOver(rt: StudioRuntime, reader: StudioReader): StateDatabase {
 if (reader === rt.db) return rt.db;
 return { get: reader.get.bind(reader), transaction: async (body) => body(reader as Parameters<Parameters<StateDatabase["transaction"]>[0]>[0]), listActions: async () => { throw new StateConflict("action listing is unavailable in an offer snapshot"); } };
}

function catalogFor(rt: StudioRuntime) {
 const loaded = loadProviderCatalog();
 if (rt.catalog === undefined) return loaded;
 const entries = rt.catalog;
 return { revision: loaded.revision, entries,
  entry: (provider: string, model: string) => entries.find((entry) => entry.provider === provider && entry.model === model),
  forClass: (operationClass: OperationClass) => entries.filter((entry) => entry.operationClasses.includes(operationClass)) };
}

/** Resolve the same registry, route holds, caps and price settings for the agent and the owner's candidate. */
export async function studioShotElementOffer(rt: StudioRuntime, address: StudioAddress, reader: StudioReader = rt.db): Promise<StudioShotElementOffer> {
 if (reader === rt.db) return rt.db.transaction((tx) => studioShotElementOffer(rt, address, tx));
 const db = databaseOver(rt, reader);
 const registry = loadStudioShotElementRegistry();
 const policy = await readStudioPolicy(db, address);
 const priceFence = await studioPriceFence(reader, address);
 const techniques = loadStudioTechniqueRegistry();
 const catalog = catalogFor(rt);
 const lines: StudioShotOfferElement[] = [];
 for (const element of registry.elements) {
  if (element.status !== "built") {
   const block = element.blockedBy[0]!;
   lines.push({ id: element.id, available: false, reason: block.kind === "owner_decision" ? "owner_decision" : block.kind === "capability" ? "capability_unknown" : block.kind === "licence" ? "licence_unknown" : block.kind === "route" || block.kind === "hold" ? "route_held" : "implementation_missing", line: block.line });
   continue;
  }
  const asks = [...element.requires.asks, ...(element.ask === null ? [] : [element.ask])];
  if (asks.some((ask) => !techniques.techniques.some((technique) => technique.implementation?.asks.includes(ask)))) {
   lines.push({ id: element.id, available: false, reason: "implementation_missing", line: "The required technique is not available." }); continue;
  }
  const work = element.work.filter((item): item is typeof item & { operationClass: OperationClass } => item.operationClass !== null);
  let refused: Extract<StudioShotOfferElement, { available: false }> | null = null;
  for (const operationClass of new Set([...work.map((item) => item.operationClass), ...element.requires.capabilities.map((item) => item.operationClass)])) {
   const ready = await studioClassReadiness(db, address.accountId, operationClass, { commercial: policy.nonCommercial !== true, pin: null, draft: "any", catalog, now: (rt.clock ?? Date.now)() });
   if (ready.kind !== "ready") {
    refused = { id: element.id, available: false, reason: ready.kind === "no_cap" ? "cap_unset" : ready.kind === "not_cleared" ? "licence_unknown" : "route_held", line: ready.kind === "no_cap" ? "Set a spending cap before choosing this element." : "No eligible route is available for this element." }; break;
   }
   const eligible = ready.candidates.filter(({ provider, model }) => rt.shotRouteHold !== undefined && !rt.shotRouteHold(provider, operationClass, model));
   if (eligible.length === 0) { refused = { id: element.id, available: false, reason: "route_held", line: "The provider result route has not been verified." }; break; }
   const needed = element.requires.capabilities.filter((item) => item.operationClass === operationClass);
   if (!eligible.some(({ provider, model }) => needed.every(({ capability }) => { const fact = catalog.entry(provider, model)?.capabilities[capability]; return fact !== undefined && "value" in fact && fact.value === true; }))) {
    refused = { id: element.id, available: false, reason: "capability_unknown", line: "The required model capability is not established for an eligible route." }; break;
   }
  }
  if (refused !== null) { lines.push(refused); continue; }
  const items: StudioCeilingItem[] = work.map((item) => ({ stageId: item.stage, operationClass: item.operationClass, quantity: 1, attempts: item.attempts === "still-budget" ? policy.stillAttemptBudget : item.attempts === "video-budget" ? STUDIO_VIDEO_ATTEMPT_BUDGET : item.attempts }));
  if (items.length === 0) { lines.push({ id: element.id, available: true, forecast: { kind: "free", maximumMicros: 0, line: "No separate paid operation." } }); continue; }
  const ceiling = await studioClassCeiling({ ...rt, db }, address, items);
  if (ceiling.kind !== "priced") { lines.push({ id: element.id, available: false, reason: "route_held", line: "A bounded price is not available for this work." }); continue; }
  lines.push({ id: element.id, available: true, forecast: { kind: "priced", maximumMicros: ceiling.maximumMicros, line: "Forecast per shot; the starting act confirms its own price." } });
 }
 const byId = new Map(lines.map((line) => [line.id, line]));
 const resolved = new Map<string, StudioShotOfferElement>();
 const resolve = (id: string, stack: ReadonlySet<string>): StudioShotOfferElement => {
  const prior = resolved.get(id);
  if (prior) return prior;
  const line = byId.get(id);
  const element = registry.byId[id];
  if (!line || !element || stack.has(id)) return { id, available: false, reason: "implementation_missing", line: "The element dependencies are unavailable." };
  if (!line.available) return line;
  const next = new Set(stack).add(id);
  for (const required of [...element.requires.elements, ...(element.modifies === null ? [] : [element.modifies])]) {
   const dependency = resolve(required, next);
   if (!dependency.available) {
    const blocked: StudioShotOfferElement = { id, available: false, reason: dependency.reason, line: `${element.name} requires ${registry.byId[required]!.name}: ${dependency.line}` };
    resolved.set(id, blocked);
    return blocked;
   }
  }
  resolved.set(id, line);
  return line;
 };
 const elements = lines.map(({ id }) => resolve(id, new Set()));
 return { digest: studioDigest({ registry: registry.digest, policy, priceFence, catalog: catalog.entries, elements }), elements };
}

/** The exact offer and parameter schemas an authoring or Change interpreter receives. */
export async function studioShotElementContext(rt: StudioRuntime, address: StudioAddress, reader: StudioReader = rt.db): Promise<{ readonly digest: string; readonly value: Json }> {
 const offer = await studioShotElementOffer(rt, address, reader);
 const registry = loadStudioShotElementRegistry();
 const value = {
  digest: offer.digest,
  elements: registry.elements.map((element) => ({
   id: element.id, name: element.name, sentence: element.sentence, fixed: element.fixed, pick: element.pick,
   parameters: registry.params[element.id]?.schema ?? null,
   offer: offer.elements.find((item) => item.id === element.id),
  })),
 };
 return { digest: offer.digest, value: value as Json };
}

export type StudioShotStartItem = StudioCeilingItem & { readonly element: string };

/** The one enumerator for per-shot forecast items and the acts that start those items. */
export function studioShotElementStartItems(shot: ShotContract, registry: StudioShotElementRegistry, policy: Pick<StudioPolicySnapshot, "stillAttemptBudget">, fps: number, options: { readonly stillAttemptsRemaining?: number; readonly takeAttempts?: number } = {}): readonly StudioShotStartItem[] {
 const stillAttempts = options.stillAttemptsRemaining ?? policy.stillAttemptBudget;
 const takeAttempts = options.takeAttempts ?? STUDIO_VIDEO_ATTEMPT_BUDGET;
 if (!Number.isSafeInteger(fps) || fps < 1 || !Number.isSafeInteger(policy.stillAttemptBudget) || policy.stillAttemptBudget < 1
  || !Number.isSafeInteger(stillAttempts) || stillAttempts < 0 || !Number.isSafeInteger(takeAttempts) || takeAttempts < 1) throw new StateConflict("invalid shot forecast policy");
 const selected = new Set(["sketch", "still", ...(shot.design?.elements.map((item) => item.element) ?? [])]);
 const items = registry.elements.filter((element) => selected.has(element.id)).flatMap((element) => element.work.flatMap((work) => {
  if (work.operationClass === null || (work.attempts === "still-budget" && stillAttempts === 0) || (element.id === "still" && shot.performance.source.kind !== "generated") || (element.id === "sketch" && shot.prohibitions.some((item) => item.kind === "generated_imagery"))) return [];
  return [{ element: element.id, stageId: work.stage, operationClass: work.operationClass, subject: shot.id,
   quantity: work.quantity === "one" ? 1 : Math.ceil((shot.targetFrames + 2 * shot.handleFrames) / fps),
   attempts: work.attempts === "still-budget" ? stillAttempts : work.attempts === "video-budget" ? takeAttempts : work.attempts }];
 }));
 if (shot.performance.source.kind === "generated") items.push({ element: "take", stageId: "takes", operationClass: "shot-video", subject: shot.id, quantity: Math.ceil((shot.targetFrames + 2 * shot.handleFrames) / fps), attempts: takeAttempts });
 return items;
}

export type StudioShotForecastRow = {
 readonly element: string;
 readonly items: readonly StudioCeilingItem[];
 readonly price: { readonly kind: "free" } | { readonly kind: "priced"; readonly maximumMicros: number; readonly withinLimits: boolean } | { readonly kind: "held"; readonly line: string };
};
export interface StudioShotForecast {
 readonly offerDigest: string;
 readonly rows: readonly StudioShotForecastRow[];
 /** Null means a complete finite forecast could not be established, not that its cost is zero. */
 readonly maximumMicros: number | null;
 readonly digest: string;
}

/** Price future stages without authorizing them; each later act confirms only its own work. */
export async function studioShotForecast(rt: StudioRuntime, address: StudioAddress, shot: ShotContract, fps: number, productionProhibitions: readonly { readonly kind: string }[] = [], reader: StudioReader = rt.db): Promise<StudioShotForecast> {
 if (reader === rt.db) return rt.db.transaction((tx) => studioShotForecast(rt, address, shot, fps, productionProhibitions, tx));
 const db = databaseOver(rt, reader);
 const snapshot = { ...rt, db };
 const [offer, policy] = await Promise.all([studioShotElementOffer(rt, address, reader), readStudioPolicy(db, address)]);
 const registry = loadStudioShotElementRegistry();
 const all = studioShotElementStartItems(shot, registry, policy, fps);
 const ids = ["sketch", "still", ...(shot.design?.elements.map((item) => item.element) ?? []), "take"];
 const rows: StudioShotForecastRow[] = [];
 for (const element of ids) {
  const items = all.filter((item) => item.element === element).map(({ element: _element, ...item }) => item);
  if (element === "sketch" && [...shot.prohibitions, ...productionProhibitions].some((item) => item.kind === "generated_imagery")) {
   rows.push({ element, items: [], price: { kind: "held", line: "A generated sketch is prohibited for this shot." } }); continue;
  }
  const entry = offer.elements.find((item) => item.id === element);
  if (entry && !entry.available && !(element === "still" && items.length === 0)) { rows.push({ element, items, price: { kind: "held", line: entry.line } }); continue; }
  if (items.length === 0) { rows.push({ element, items, price: { kind: "free" } }); continue; }
  if (element === "take") {
   const ready = await studioClassReadiness(db, address.accountId, "shot-video", { commercial: policy.nonCommercial !== true, pin: null, draft: "any", catalog: catalogFor(rt), now: (rt.clock ?? Date.now)() });
   if (ready.kind !== "ready" || !ready.candidates.some(({ provider, model }) => rt.shotRouteHold !== undefined && !rt.shotRouteHold(provider, "shot-video", model))) {
    rows.push({ element, items, price: { kind: "held", line: "No verified take route and spending cap are available." } }); continue;
   }
  }
  const ceiling = await studioClassCeiling(snapshot, address, items);
  rows.push({ element, items, price: ceiling.kind === "priced" ? ceiling : { kind: "held", line: "A bounded price is not available for this work." } });
 }
 const paid = rows.flatMap((row) => row.items);
 const total = rows.some((row) => row.price.kind === "held") ? null : paid.length === 0 ? 0 : await studioClassCeiling(snapshot, address, paid).then((value) => value.kind === "priced" ? value.maximumMicros : null);
 const value = { offerDigest: offer.digest, rows, maximumMicros: total };
 return { ...value, digest: studioDigest(value) };
}

export interface StudioShotDesignForecast {
 readonly shots: readonly { readonly shotId: string; readonly forecast: StudioShotForecast }[];
 readonly maximumMicros: number | null;
 readonly digest: string;
}

/** A candidate-wide maximum uses one budget snapshot, rather than summing per-shot remaining budgets. */
export async function studioShotDesignForecast(rt: StudioRuntime, address: StudioAddress, shots: readonly ShotContract[], fps: number, prohibitions: readonly { readonly kind: string }[] = [], reader: StudioReader = rt.db): Promise<StudioShotDesignForecast> {
 if (reader === rt.db) return rt.db.transaction((tx) => studioShotDesignForecast(rt, address, shots, fps, prohibitions, tx));
 const forecast = await Promise.all(shots.map(async (shot) => ({ shotId: shot.id, forecast: await studioShotForecast(rt, address, shot, fps, prohibitions, reader) })));
 const items = forecast.flatMap(({ forecast: row }) => row.rows.flatMap((phase) => phase.items));
 const held = forecast.some(({ forecast: row }) => row.maximumMicros === null);
 const total = held ? null : items.length === 0 ? 0 : await studioClassCeiling({ ...rt, db: databaseOver(rt, reader) }, address, items).then((value) => value.kind === "priced" ? value.maximumMicros : null);
 const value = { shots: forecast, maximumMicros: total };
 return { ...value, digest: studioDigest(value) };
}

export interface StudioShotDesignFailure { readonly field: string; readonly reason: string; readonly line: string }
/** Validate authored choices against the current offer, source and declared parameter schema. */
export function checkShotDesign(shot: ShotContract, registry: StudioShotElementRegistry, offer: StudioShotElementOffer, productionProhibitions: readonly { readonly kind: string }[] = []): readonly StudioShotDesignFailure[] {
 const failures: StudioShotDesignFailure[] = [];
 const chosen = new Set(shot.design?.elements.map((item) => item.element) ?? []);
 for (const [index, choice] of (shot.design?.elements ?? []).entries()) {
  const field = `design.elements.${index}`;
  const element = registry.byId[choice.element];
  const line = (reason: string, message: string) => failures.push({ field, reason, line: message });
  if (!element) { line("unknown_element", "This shot element is not in the registry."); continue; }
  if (element.fixed) { line("fixed_element", "Sketch and Still are already included for every shot."); continue; }
  const offered = offer.elements.find((item) => item.id === element.id);
  if (!offered || !offered.available) { line(offered?.reason ?? "unavailable", offered?.line ?? "This element is not available."); continue; }
  if (!element.requires.sources.includes(shot.performance.source.kind)) line("source", "This element cannot be used with this shot's source.");
  for (const required of element.requires.elements) if (!chosen.has(required) && !registry.byId[required]?.fixed) line("missing_element", `This element also needs ${required}.`);
  if (element.data.kind === "params" && (!registry.params[element.id] || !registry.params[element.id]!(choice.params))) line("params", "The element's settings are missing or invalid.");
  if (element.data.kind !== "params" && choice.params !== undefined) line("params", "This element does not accept settings.");
  if (element.id === "floor-plan" && registry.params[element.id]?.(choice.params)) {
   const floor = choice.params as { subjects: { id: string; path?: { atFrame: number }[] }[]; axis: { a: string; b: string } | null };
   const ids = new Set(floor.subjects.map((subject) => subject.id));
   if (ids.size !== floor.subjects.length) line("subjects", "Floor plan subject identifiers must be unique.");
   if (floor.axis !== null && (floor.axis.a === floor.axis.b || !ids.has(floor.axis.a) || !ids.has(floor.axis.b))) line("axis", "The axis must connect two different subjects on this floor plan.");
   if (floor.subjects.some((subject) => subject.path?.some((point) => point.atFrame >= shot.targetFrames))) line("path", "Floor plan marks must fall within the shot.");
  }
  if (element.data.kind === "contract") for (const pointer of element.data.pointers) {
   const value = pointer.slice(1).split("/").reduce<unknown>((item, part) => item !== null && typeof item === "object" ? (item as Record<string, unknown>)[part.replace(/~1/g, "/").replace(/~0/g, "~")] : undefined, shot);
   if (value === undefined || value === null) line("contract_field", `This element needs ${pointer}.`);
  }
  if (element.id === "overlay" && ![...shot.prohibitions, ...productionProhibitions].some((item) => item.kind === "text")) line("text_prohibition", "Keep generated text out of the picture before adding an overlay.");
  if (element.id === "end-frame" && (shot.performance.source.kind !== "generated" || shot.requirements.startFrame !== "required")) line("start_frame", "An end frame needs a generated shot with an approved start frame.");
  if (element.id === "own-footage") line("rights", "Clip rights and intake must be verified before this element is available.");
 }
 if ([...shot.prohibitions, ...productionProhibitions].some((item) => item.kind === "generated_imagery") && !shot.visualStudy) failures.push({ field: "visualStudy", reason: "words_required", line: "Describe the shot in words when generated imagery is prohibited." });
 return failures;
}
