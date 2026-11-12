import { createHash } from "node:crypto";
import type { ModelRef } from "../../../../core/src/provider-vocabulary.ts";
import type { ChangeRequest } from "../../../../core/src/studio/change-proposal.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../../src/hosted/studio/artifact-store.ts";
import { BudgetRepository, accountBudgetPath, productionBudgetPath, stationBudgetPath } from "../../../src/hosted/budget-state.ts";
import { hostedCredentialDocumentId } from "../../../src/hosted/credential-identity.ts";
import { MemoryStateDatabase } from "../../../src/hosted/memory-state.ts";
import { operationClassSettingsPath } from "../../../src/hosted/operation-class-settings.ts";
import type { ProviderOperation } from "../../../src/hosted/operation-state.ts";
import { hostedAccountKey, type Action, type Json, type StateDatabase } from "../../../src/hosted/production-state.ts";
import { commissionStudioProduction } from "../../../src/hosted/studio/production.ts";
import { INTERPRETATION_CLASS, PAGES_STATION } from "../../../src/hosted/studio/interpretation-availability.ts";
import { createHostedChangeInterpreter, type InterpretationCountOutcome, type InterpretationSendOutcome, type InterpretationWireRequest, type PreparedInterpretationCall, type StudioTextPort } from "../../../src/hosted/studio/interpretation.ts";
import { studioDigest, type StudioChangeContext } from "../../../src/hosted/studio/contract.ts";
import { lookupTextModelFacts, type TextProvider } from "../../../../providers/src/text-model-facts.ts";
import { countTextInput, prepareTextRequest, sendTextRequest, type PreparedTextRequest } from "../../../../providers/src/text-interpretation.ts";
import { createGeminiWireFake, GEMINI_FAKE_API_KEY, type GeminiWireFake } from "../../../../providers/test/wire-fakes/gemini.ts";
import { createOpenAIWireFake, OPENAI_FAKE_API_KEY, type OpenAIWireFake } from "../../../../providers/test/wire-fakes/openai.ts";
import { literalReplaceAnswer, type TextAnswer } from "../../../../providers/test/wire-fakes/text-scenarios.ts";
import { F3_ACCOUNT_ID, F3_PRODUCTION_ID, f3Policy } from "./produce-production.ts";

/** The clock every interpretation test runs under: 2026-11-12, the date the sourced facts were captured. */
export const NOW_MS = Date.parse("2026-11-12T12:00:00Z");
export const TODAY = "2026-11-12";
export const ADDRESS = { accountId: F3_ACCOUNT_ID, productionId: F3_PRODUCTION_ID };

/** One cheap and one dear model of each provider, each with sourced text facts. */
export const MODELS = {
  openaiCheap: { provider: "openai", model: "gpt-5.4-mini-2026-03-17" },
  openaiDear: { provider: "openai", model: "gpt-5.6-terra" },
  geminiCheap: { provider: "gemini", model: "gemini-2.5-flash-lite" },
  geminiDear: { provider: "gemini", model: "gemini-3.8-flash" },
} as const satisfies Record<string, ModelRef>;

export const ALL_MODELS: readonly ModelRef[] = [MODELS.openaiCheap, MODELS.openaiDear, MODELS.geminiCheap, MODELS.geminiDear];

/** A class cap of 100,000 micro-USD, the value Q3 sets for the proof account. */
export const CAP_MICROS = 100_000;

export const BUDGET = (limitMicros: number, extra: { breached?: boolean; spentMicros?: number } = {}) => ({
  limitMicros,
  reservedMicros: 0,
  spentMicros: extra.spentMicros ?? 0,
  breached: extra.breached ?? false,
  revision: 1,
});

export interface RoutingRule {
  readonly mode: "cheapest_eligible" | "pinned";
  readonly pin?: ModelRef;
  readonly permitted?: readonly ModelRef[];
}

export function routingRecord(rule: RoutingRule) {
  return {
    schemaVersion: 1,
    scope: { kind: "class", operationClass: INTERPRETATION_CLASS },
    rules: { permitted: rule.permitted ?? ALL_MODELS, mode: rule.mode, fallback: false, estimates: false, ...(rule.pin === undefined ? {} : { pin: rule.pin }) },
  };
}

export interface SeedOptions {
  /** The class routing record. Null commissions no routing record. */
  readonly routing?: RoutingRule | null;
  /** The class cap in micro-USD. Null sets no cap. */
  readonly cap?: number | null;
  readonly keys?: readonly ("openai" | "gemini")[];
  readonly budgets?: { readonly account?: number | null; readonly production?: number | null; readonly station?: number | null; readonly stationBreached?: boolean; readonly accountBreached?: boolean };
}

/** The commissioned studio production with the settings a Change needs, each optional so a test can leave one out. */
export async function seed(options: SeedOptions = {}): Promise<MemoryStateDatabase> {
  const db = new MemoryStateDatabase();
  const routing: RoutingRule | null = options.routing === undefined ? { mode: "cheapest_eligible" } : options.routing;
  await commissionStudioProduction(
    db,
    { accountId: ADDRESS.accountId, productionId: ADDRESS.productionId, budgetLimitMicros: 0, policy: f3Policy(), ...(routing === null ? {} : { classRouting: [routingRecord(routing)], allowNonCheapest: routing.mode !== "cheapest_eligible" }) },
    { clock: () => NOW_MS },
  );
  const cap = options.cap === undefined ? CAP_MICROS : options.cap;
  const budgets = options.budgets ?? {};
  const accountLimit = budgets.account === undefined ? 1_000_000 : budgets.account;
  const productionLimit = budgets.production === undefined ? 1_000_000 : budgets.production;
  const stationLimit = budgets.station === undefined ? 1_000_000 : budgets.station;
  const writes: { path: string; value: Json; create: boolean }[] = [];
  if (cap !== null) writes.push({ path: operationClassSettingsPath(ADDRESS.accountId), value: { schemaVersion: 1, revision: 1, classes: { [INTERPRETATION_CLASS]: { maxOperationMicroUsd: cap } } }, create: true });
  for (const provider of options.keys ?? []) writes.push({ path: `providerCredentials/${hostedCredentialDocumentId(ADDRESS.accountId, provider)}`, value: { schema: 1, revision: 1, state: "active" }, create: true });
  if (accountLimit !== null) writes.push({ path: accountBudgetPath(ADDRESS.accountId), value: BUDGET(accountLimit, { breached: budgets.accountBreached ?? false }), create: true });
  if (productionLimit !== null) writes.push({ path: productionBudgetPath(ADDRESS.accountId, ADDRESS.productionId), value: BUDGET(productionLimit), create: false });
  if (stationLimit !== null) writes.push({ path: stationBudgetPath(ADDRESS.accountId, ADDRESS.productionId, PAGES_STATION), value: BUDGET(stationLimit, { breached: budgets.stationBreached ?? false }), create: true });
  await db.transaction(async (tx) => {
    for (const write of writes) {
      if (write.create) tx.create(write.path, write.value);
      else tx.set(write.path, write.value);
    }
  });
  return db;
}

/** The budgets of the account, the production and the pages station, as storage holds them. */
export async function budgetsOf(db: StateDatabase) {
  const repo = new BudgetRepository(db, ADDRESS.accountId);
  return {
    account: await repo.getAccountBudget(),
    production: await repo.getProductionBudget(ADDRESS.productionId),
    station: await repo.getStationBudget(ADDRESS.productionId, PAGES_STATION),
  };
}

/** The text fakes, one per vendor, both giving the same answer scenario. */
export interface Fakes {
  readonly openai: OpenAIWireFake;
  readonly gemini: GeminiWireFake;
}

export function fakesWith(answer: TextAnswer = literalReplaceAnswer): Fakes {
  return { openai: createOpenAIWireFake({ answer }), gemini: createGeminiWireFake({ answer }) };
}

/** The count requests the fakes served, and the metered requests they accepted. */
export function requestCounts(fakes: Fakes): { readonly counts: number; readonly paid: number } {
  const counts = [...fakes.openai.requests, ...fakes.gemini.requests].filter((request) => request.url.endsWith("/input_tokens") || request.url.endsWith(":countTokens")).length;
  return { counts, paid: fakes.openai.generations.length + fakes.gemini.generations.length };
}

/** Each count the port made, by model, and an optional rewrite of a send's receipt before the interpreter reads it (test only). */
export interface CountLog {
  readonly counts: { readonly model: string; readonly inputTokens: number }[];
  receipt?: (receipt: Uint8Array, provider: string) => Uint8Array;
}

export function newLog(): CountLog {
  return { counts: [] };
}

function fetchOf(fakes: Fakes, provider: string) {
  return provider === "openai" ? fakes.openai.fetch : fakes.gemini.fetch;
}

function textFactsOf(provider: string, model: string) {
  const result = lookupTextModelFacts(provider as TextProvider, model);
  if (!result.ok) throw new Error(result.reason);
  return result.facts;
}

/** The process's text port, built over the providers transports and the wire fakes. */
export function providerPort(fakes: Fakes, log: CountLog): StudioTextPort {
  return {
    factsOf(provider, model) {
      const result = lookupTextModelFacts(provider as TextProvider, model);
      return result.ok ? result.facts : null;
    },
    prepare(model: ModelRef, request: InterpretationWireRequest): PreparedInterpretationCall {
      const prepared = prepareTextRequest(textFactsOf(model.provider, model.model), request);
      return {
        transport: { endpointId: prepared.endpointId, url: prepared.url, method: prepared.method, bodyDigest: prepared.bodyDigest },
        parameters: { outputCap: prepared.parameters.outputCap, thinkingDisabled: prepared.parameters.thinkingDisabled, instructionsDigest: prepared.instructionsDigest, schemaDigest: prepared.schemaDigest },
        handle: prepared,
      };
    },
    async count(call, options): Promise<InterpretationCountOutcome> {
      const prepared = call.handle as PreparedTextRequest;
      const result = await countTextInput(prepared, { resolveCredential: options.resolveCredential, authorize: options.authorize, fetchImpl: fetchOf(fakes, prepared.provider) });
      if (!result.ok) return { ok: false, status: result.status };
      log.counts.push({ model: prepared.model, inputTokens: result.evidence.inputTokens });
      return { ok: true, inputTokens: result.evidence.inputTokens, evidenceDigest: result.evidence.evidenceDigest };
    },
    async send(call, options): Promise<InterpretationSendOutcome> {
      const prepared = call.handle as PreparedTextRequest;
      const result = await sendTextRequest(prepared, { apiKey: options.apiKey, fetchImpl: fetchOf(fakes, prepared.provider) });
      if (!result.ok) return { ok: false, status: result.status };
      const receipt = log.receipt === undefined ? result.response.receipt : log.receipt(result.response.receipt, prepared.provider);
      return { ok: true, providerResponseId: result.response.providerResponseId, answer: result.response.answer, receipt, model: result.response.model };
    },
  };
}

/** The saved key of each vendor, as the process's vault would return it. */
export async function testKeys(_accountId: string, provider: string): Promise<string | null> {
  return provider === "openai" ? OPENAI_FAKE_API_KEY : provider === "gemini" ? GEMINI_FAKE_API_KEY : null;
}

export interface InterpreterOptions {
  readonly log?: CountLog;
  readonly wrap?: (port: StudioTextPort) => StudioTextPort;
}

/** The interpreter the change pipeline is built over: the provider port, the test keys and the fixed clock. */
export function interpreterFor(db: StateDatabase, fakes: Fakes, options: InterpreterOptions = {}) {
  const port = providerPort(fakes, options.log ?? newLog());
  return createHostedChangeInterpreter({ db, text: options.wrap === undefined ? port : options.wrap(port), keys: testKeys, clock: () => NOW_MS });
}

/** A valid change request on the script of the production, changing one word. */
export function changeRequest(requestId = "req-0001", text = 'Replace "zorbling" with "zebra" on a script line.', artifactId = "script"): ChangeRequest {
  const baseDigest = `sha256:${createHash("sha256").update(`script-${requestId}`).digest("hex")}`;
  return {
    schemaVersion: 1,
    requestId,
    productionId: ADDRESS.productionId,
    target: { artifactId, baseRevision: 1, baseDigest },
    text,
    author: { kind: "person", accountId: ADDRESS.accountId },
    createdAt: new Date(NOW_MS).toISOString(),
  } as unknown as ChangeRequest;
}

/** The context of one request: one editable line that carries the word the request changes. */
export function changeContext(value = "The zorbling fox runs."): StudioChangeContext {
  const digest = `sha256:${createHash("sha256").update(value).digest("hex")}`;
  return { items: [{ kind: "editable", id: "/lines/0/text", digest, value: value as unknown as Json }], digest: `sha256:${createHash("sha256").update(`context:${value}`).digest("hex")}` };
}

/** A person who asks for a change, in the shape the change pipeline passes. */
export const PERSON = { kind: "person", accountId: ADDRESS.accountId } as never;

/** Every operation the production stores, read from the document store. */
export function storedOperations(db: MemoryStateDatabase): ProviderOperation[] {
  return storedValues<ProviderOperation>(db, "/operations/");
}

/** Every action the production stores, finished ones included, read from the document store. */
export async function storedActions(db: MemoryStateDatabase): Promise<Action[]> {
  return storedValues<Action>(db, "/actions/").filter((action) => action.productionId === ADDRESS.productionId && action.kind !== undefined && action.status !== undefined && action.id !== undefined && action.fingerprint !== undefined);
}

function storedValues<T>(db: MemoryStateDatabase, marker: string): T[] {
  const documents: unknown = Reflect.get(db, "documents");
  if (!(documents instanceof Map)) throw new Error("no document map");
  return [...documents.entries()].filter(([path]) => String(path).includes(marker)).map(([, value]) => value as T);
}

/** The text of every stored record, for the checks that no key, prompt or answer was written. */
export function storedText(db: MemoryStateDatabase): string {
  const documents: unknown = Reflect.get(db, "documents");
  if (!(documents instanceof Map)) throw new Error("no document map");
  return JSON.stringify([...documents.entries()]);
}

/** The class routing artifact the commission writes: a Change request may name it as its target, and this moves it. */
export const ROUTING_TARGET = "routing/class/change-interpretation";

/** Writes a new revision of the routing artifact, so a target read before the move sees a different pointer. */
export async function moveTarget(db: StateDatabase): Promise<void> {
  const current = await readStudioArtifact(db, { accountId: ADDRESS.accountId, productionId: ADDRESS.productionId, artifactId: ROUTING_TARGET });
  if (current === null) throw new Error("the commission wrote no class routing artifact");
  const content = routingRecord({ mode: "cheapest_eligible", permitted: [MODELS.openaiCheap] }) as unknown as Json;
  await writeStudioArtifact(
    db,
    {
      accountId: ADDRESS.accountId,
      productionId: ADDRESS.productionId,
      artifactId: ROUTING_TARGET,
      type: "routing",
      baseRevision: current.pointer.revision,
      content,
      digest: studioDigest(content),
      inputDigest: studioDigest({ moved: content }),
      author: PERSON as never,
      origin: "human_edit",
      summary: "the target moved during the count",
    },
    { clock: () => NOW_MS },
  );
}

/** Rewrites a receipt's usage in place: the test-only way to give settlement a usage the rater does not know or a larger one. */
export function withUsage(receipt: Uint8Array, provider: string, edit: (usage: Record<string, unknown>) => void): Uint8Array {
  const root = JSON.parse(new TextDecoder().decode(receipt)) as Record<string, unknown>;
  const key = provider === "openai" ? "usage" : "usageMetadata";
  const usage = root[key] as Record<string, unknown>;
  edit(usage);
  return new TextEncoder().encode(JSON.stringify(root));
}

/** Rewrites a receipt's model version: the test-only way to make Gemini answer as another model. */
export function withModelVersion(receipt: Uint8Array, version: string): Uint8Array {
  const root = JSON.parse(new TextDecoder().decode(receipt)) as Record<string, unknown>;
  root["modelVersion"] = version;
  return new TextEncoder().encode(JSON.stringify(root));
}

/** The amount a metered list-price settlement charges: its provisional micro-USD, which budgets spend (actualMicros stays null). */
export function meteredMicrosOf(operation: ProviderOperation): number {
  const accounting = operation.accounting;
  if (accounting === undefined || accounting.basis !== "metered_list_price") throw new Error(`operation ${operation.id} is not metered`);
  return accounting.provisionalMicros;
}
