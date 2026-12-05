import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { MODEL_CAPABILITIES, validateCatalogEntry, type CatalogEntry } from "../../../core/src/provider-catalog-entry.ts";
import type { OperationClass } from "../../../core/src/operation-classes.ts";
import { categoryOfClass } from "../../../core/src/provider-records.ts";
import { hostedContentDigest } from "./intent.ts";
import { packRoot } from "./studio/pack-link.ts";

/**
 * Every entry is checked against the E0 mirror, every revision is recomputed, and every fact with a value has
 * exactly one derivation. Nothing here defaults a fact: a fact that is not sourced is unknown.
 */

/** Every fact a catalog entry carries, as a JSON pointer inside the entry. Equal to FACT_POINTERS in the house catalog generator (packs/house/catalog/build/generate.ts). */
export const KNOWN_FACT_POINTERS: readonly string[] = [
  "/identity",
  "/quoteRate",
  ...MODEL_CAPABILITIES.map((capability) => `/capabilities/${capability}`),
  "/limits/durationSeconds",
  "/limits/aspectRatios",
  "/limits/resolutions",
  "/limits/inputBytes",
  "/limits/promptChars",
  "/outputHosts",
  "/rate/requestsPerMinute",
  "/rate/concurrentJobs",
  "/region",
  "/licence/commercialUse",
  "/licence/inputTraining",
  "/deprecation",
  "/listPrice",
  "/language/protocols",
  "/language/inputModalities",
  "/language/outputModalities",
  "/language/contextTokens",
  "/language/inputTokens",
  "/language/outputTokens",
  "/language/rateCard",
  "/language/actualRateCard",
  "/mediaInputRates/image",
  "/mediaInputRates/video",
  "/mediaInputRates/audio",
  "/meshWhiteRate",
  "/meshTexturedMultiplier",
  "/requestShape/editInput",
  "/requestShape/editArea",
  "/requestShape/instrumental",
  "/requestShape/untextured",
  "/requestShape/maxImages",
  "/requestShape/voiceModel",
];

/** A catalog file as the lock and the loader name it: relative to the pack's catalog folder, whatever the pack's id or location. */
const CATALOG_FILE_PATTERN = /^catalog\/([a-z][A-Za-z0-9]*)\.json$/;
const SHA256 = /^sha256:[a-f0-9]{64}$/;
const POINTER = /^(\/[A-Za-z][A-Za-z0-9]*)+$/;
const FROM = /^[A-Za-z0-9_./@-]+(#(\/[A-Za-z0-9_.-]+)+)?$/;
const PROVIDER = /^[a-z][A-Za-z0-9]*$/;

const nonBlank = (value: string): boolean => /\S/.test(value);

const derivationRow = z
  .object({
    fact: z.string().regex(POINTER),
    from: z.array(z.string().regex(FROM)).min(1),
  })
  .strict();

const findingRow = z
  .object({
    model: z.string().refine(nonBlank, "must be a non-empty string"),
    fact: z.string().regex(POINTER),
    reason: z.string().refine(nonBlank, "must be a non-empty string"),
  })
  .strict();

/** The sourced unit prices of a provider file (L52). Only credit is defined; a unit with no source is refused. */
const unitFactMirror = z
  .object({
    value: z.object({ amountMicroUsd: z.number().int().nonnegative(), unit: z.string().refine(nonBlank, "must be a non-empty string") }).strict(),
    source: z
      .object({
        kind: z.enum(["provider_document", "provider_api", "measurement"]),
        url: z.string().regex(/^https:\/\//).optional(),
        title: z.string().refine(nonBlank, "must be a non-empty string").optional(),
        sha256: z.string().optional(),
        observedAt: z.string().refine(nonBlank, "must be a non-empty string"),
      })
      .strict(),
  })
  .strict();
const unitsMirror = z.object({ credit: unitFactMirror.optional() }).strict();

const withheldRow = z.object({
  model: z.string().refine(nonBlank, "must be a non-empty string"),
  reason: z.string().refine(nonBlank, "must be a non-empty string"),
  from: z.array(z.string().regex(FROM)).min(1),
}).strict();

/** The mirror of catalog-file.schema.json. Each entry is checked again by validateCatalogEntry. */
const catalogFileMirror = z
  .object({
    schemaVersion: z.literal(1),
    provider: z.string().regex(PROVIDER),
    entries: z.array(z.unknown()).min(1),
    derivations: z.record(z.string(), z.array(derivationRow).min(1)),
    findings: z.array(findingRow),
    withheld: z.array(withheldRow).optional(),
    units: unitsMirror.optional(),
  })
  .strict();

const lockPins = z.record(z.string().regex(/^[A-Za-z0-9_./-]+$/), z.string().regex(SHA256))
  .refine((pins) => Object.keys(pins).length > 0, "must contain at least one pin");
/** A catalog may be empty, and the lock then says so: zero catalog file pins. Schemas and inputs are always pinned. */
const filePins = z.record(z.string().regex(/^[A-Za-z0-9_./-]+$/), z.string().regex(SHA256));
const catalogLockMirror = z.object({
  schemaVersion: z.literal(1),
  catalogRevision: z.string().regex(SHA256),
  generator: z.literal("scripts/catalog/lock.ts"),
  schemas: lockPins,
  inputs: lockPins,
  files: filePins,
}).strict();
type CatalogLock = z.infer<typeof catalogLockMirror>;

export interface ProviderCatalog {
  readonly revision: string;
  readonly entries: readonly CatalogEntry[];
  entry(provider: string, model: string): CatalogEntry | undefined;
  forClass(operationClass: OperationClass): readonly CatalogEntry[];
}

function byteOrder(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function fail(message: string): never {
  throw new Error(`provider catalog: ${message}`);
}

function readBytes(path: string): Buffer {
  try {
    return readFileSync(path);
  } catch (error) {
    return fail(`cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function parseJson(path: string, bytes: Buffer): unknown {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    return fail(`invalid JSON in ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function readCatalogLock(root: string): CatalogLock {
  const path = resolve(root, "catalog", "catalog-lock.json");
  const parsed = catalogLockMirror.safeParse(parseJson(path, readBytes(path)));
  if (!parsed.success) fail(`${path} fails the catalog lock mirror: ${parsed.error.message}`);
  return parsed.data;
}

function readCatalogFiles(root: string, lock: CatalogLock): Readonly<Record<string, unknown>> {
  const directory = resolve(root, "catalog", "catalog");
  const pins = new Map<string, string>();
  for (const [path, digest] of Object.entries(lock.files)) {
    const match = CATALOG_FILE_PATTERN.exec(path);
    if (match === null) fail(`${path} is not a catalog file path in the lock`);
    const provider = match[1]!;
    if (pins.has(provider)) fail(`${path} duplicates a provider file in the lock`);
    pins.set(provider, digest);
  }
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch (error) {
    return fail(`cannot read ${directory}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const files: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const name of names.sort(byteOrder)) {
    if (!name.endsWith(".json")) continue;
    const key = `catalog/${name}`;
    const match = CATALOG_FILE_PATTERN.exec(key);
    if (match === null) fail(`${resolve(directory, name)} is not a catalog file path`);
    const provider = match[1]!;
    const expected = pins.get(provider);
    if (expected === undefined) fail(`${resolve(directory, name)} is not pinned in the catalog lock`);
    const path = resolve(directory, name);
    const bytes = readBytes(path);
    const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    if (digest !== expected) fail(`${path} digest ${digest} does not equal the declared ${expected}`);
    files[key] = parseJson(path, bytes);
    pins.delete(provider);
  }
  if (pins.size > 0) fail(`${resolve(directory, `${pins.keys().next().value}.json`)} is missing from the catalog`);
  return files;
}

/** Each fact of an entry, keyed by its pointer. */
function factsOf(entry: CatalogEntry): Record<string, unknown> {
  const facts: Record<string, unknown> = {};
  facts["/identity"] = entry.identity;
  facts["/quoteRate"] = entry.quoteRate;
  for (const capability of MODEL_CAPABILITIES) facts[`/capabilities/${capability}`] = entry.capabilities[capability];
  facts["/limits/durationSeconds"] = entry.limits.durationSeconds;
  facts["/limits/aspectRatios"] = entry.limits.aspectRatios;
  facts["/limits/resolutions"] = entry.limits.resolutions;
  facts["/limits/inputBytes"] = entry.limits.inputBytes;
  facts["/limits/promptChars"] = entry.limits.promptChars;
  facts["/outputHosts"] = entry.outputHosts;
  facts["/rate/requestsPerMinute"] = entry.rate.requestsPerMinute;
  facts["/rate/concurrentJobs"] = entry.rate.concurrentJobs;
  facts["/region"] = entry.region;
  facts["/licence/commercialUse"] = entry.licence.commercialUse;
  facts["/licence/inputTraining"] = entry.licence.inputTraining;
  facts["/deprecation"] = entry.deprecation;
  facts["/listPrice"] = entry.listPrice;
  facts["/language/protocols"] = entry.language?.protocols;
  facts["/language/inputModalities"] = entry.language?.inputModalities;
  facts["/language/outputModalities"] = entry.language?.outputModalities;
  facts["/language/contextTokens"] = entry.language?.contextTokens;
  facts["/language/inputTokens"] = entry.language?.inputTokens;
  facts["/language/outputTokens"] = entry.language?.outputTokens;
  facts["/language/rateCard"] = entry.language?.rateCard;
  facts["/language/actualRateCard"] = entry.language?.actualRateCard;
  facts["/mediaInputRates/image"] = entry.mediaInputRates?.image;
  facts["/mediaInputRates/video"] = entry.mediaInputRates?.video;
  facts["/mediaInputRates/audio"] = entry.mediaInputRates?.audio;
  facts["/meshWhiteRate"] = entry.meshWhiteRate;
  facts["/meshTexturedMultiplier"] = entry.meshTexturedMultiplier;
  facts["/requestShape/editInput"] = entry.requestShape?.editInput;
  facts["/requestShape/editArea"] = entry.requestShape?.editArea;
  facts["/requestShape/instrumental"] = entry.requestShape?.instrumental;
  facts["/requestShape/untextured"] = entry.requestShape?.untextured;
  facts["/requestShape/maxImages"] = entry.requestShape?.maxImages;
  facts["/requestShape/voiceModel"] = entry.requestShape?.voiceModel;
  return facts;
}

const hasValue = (fact: unknown): boolean => typeof fact === "object" && fact !== null && "value" in fact;

function verifyDerivations(entry: CatalogEntry, rows: readonly { readonly fact: string }[]): void {
  const facts = factsOf(entry);
  const label = `${entry.provider} ${entry.model}`;
  for (const row of rows) {
    if (!hasValue(facts[row.fact])) fail(`${label}: derivation ${row.fact} names a fact with no value`);
  }
  for (const pointer of KNOWN_FACT_POINTERS) {
    const count = rows.filter((row) => row.fact === pointer).length;
    if (hasValue(facts[pointer]) && count !== 1) fail(`${label}: ${pointer} has a value and ${count} derivations, not exactly one`);
  }
}

/**
 * Checks a set of catalog files, keyed `catalog/<provider>.json`, and returns the catalog with the revision they compute. Throws on
 * any mismatch: a file that fails the mirror, an entry that fails the E0 mirror, an entry revision that does not recompute, a fact
 * with a value and no single derivation, or a derivation or finding that names a fact with no value. It does not compare the
 * revision with a lock; scripts/catalog/lock.ts uses it to read the revision it pins.
 */
export function checkProviderCatalog(files: Readonly<Record<string, unknown>>): ProviderCatalog {
  const paths = Object.keys(files).sort(byteOrder);
  // An empty set of files is a catalog with no providers. The caller reached it through a lock that pins zero files, so it is explicit.
  const entries: CatalogEntry[] = [];
  const seen = new Set<string>();
  for (const path of paths) {
    const match = CATALOG_FILE_PATTERN.exec(path);
    if (match === null) fail(`${path} is not a catalog file path`);
    const pathProvider = match[1] ?? "";
    const parsed = catalogFileMirror.safeParse(files[path]);
    if (!parsed.success) fail(`${path} fails the catalog file mirror: ${parsed.error.message}`);
    const file = parsed.data;
    if (file.provider !== pathProvider) fail(`${path} holds provider ${file.provider}`);
    const models = new Set<string>();
    let previous: string | undefined;
    for (const [index, raw] of file.entries.entries()) {
      const verdict = validateCatalogEntry(raw);
      if (!verdict.valid) fail(`${path} entry ${index} fails the entry mirror: ${JSON.stringify(verdict.failures)}`);
      const entry = verdict.entry;
      if (entry.provider !== file.provider) fail(`${path} entry ${index} holds provider ${entry.provider}`);
      if ((entry.language !== undefined) !== entry.operationClasses.some((cls) => categoryOfClass(cls) === "language")) {
        fail(`${entry.provider} ${entry.model}: language record does not match its classes`);
      }
      if (previous !== undefined && byteOrder(previous, entry.model) >= 0) fail(`${path} entries are not sorted and unique by model at ${entry.model}`);
      previous = entry.model;
      models.add(entry.model);
      const key = `${entry.provider}\u0000${entry.model}`;
      if (seen.has(key)) fail(`${entry.provider} ${entry.model} appears in more than one file`);
      seen.add(key);
      const { revision, ...withoutRevision } = entry;
      if (hostedContentDigest(withoutRevision) !== revision) fail(`${entry.provider} ${entry.model} revision does not recompute`);
      verifyDerivations(entry, file.derivations[entry.model] ?? []);
      entries.push(entry);
    }
    for (const row of file.withheld ?? []) {
      if (models.has(row.model)) fail(`${path} withholds ${row.model}, which is also an entry`);
    }
    for (const model of Object.keys(file.derivations)) {
      if (!models.has(model)) fail(`${path} derivations name ${model}, which has no entry`);
    }
    for (const finding of file.findings) {
      if (!KNOWN_FACT_POINTERS.includes(finding.fact)) fail(`${path} finding names unknown fact ${finding.fact}`);
      if (!models.has(finding.model)) fail(`${path} finding names ${finding.model}, which has no entry`);
      const entry = entries.find((candidate) => candidate.provider === file.provider && candidate.model === finding.model);
      if (entry === undefined || hasValue(factsOf(entry)[finding.fact])) fail(`${path} finding ${finding.fact} on ${finding.model} names a fact with a value`);
    }
  }
  const sorted = [...entries].sort((a, b) => byteOrder(a.provider, b.provider) || byteOrder(a.model, b.model));
  const revision = hostedContentDigest({
    schemaVersion: 1,
    entries: sorted.map((entry) => ({ provider: entry.provider, model: entry.model, revision: entry.revision })),
  });
  const byKey = new Map(sorted.map((entry) => [`${entry.provider}\u0000${entry.model}`, entry] as const));
  return {
    revision,
    entries: sorted,
    entry: (provider, model) => byKey.get(`${provider}\u0000${model}`),
    forClass: (operationClass) => sorted.filter((entry) => entry.operationClasses.includes(operationClass)),
  };
}

/**
 * Verifies a set of catalog files and returns the catalog. As checkProviderCatalog, and the revision must equal the declared one.
 * Without an explicit revision, verification uses the linked pack's declared catalog revision.
 */
export function verifyProviderCatalog(files: Readonly<Record<string, unknown>>, declaredRevision?: string): ProviderCatalog {
  const catalog = checkProviderCatalog(files);
  const expectedRevision = declaredRevision ?? readCatalogLock(packRoot()).catalogRevision;
  if (catalog.revision !== expectedRevision) fail(`catalog revision ${catalog.revision} does not equal the declared ${expectedRevision}`);
  return catalog;
}

let loaded: { readonly catalog: ProviderCatalog; readonly files: Readonly<Record<string, unknown>> } | undefined;

function loadCatalogData(): NonNullable<typeof loaded> {
  if (loaded === undefined) {
    const root = packRoot();
    const lock = readCatalogLock(root);
    const files = readCatalogFiles(root, lock);
    loaded = { catalog: verifyProviderCatalog(files, lock.catalogRevision), files };
  }
  return loaded;
}

/** The catalog the engine reads. Verified on first call, then served from memory. */
export function loadProviderCatalog(): ProviderCatalog {
  return loadCatalogData().catalog;
}

/** A sourced unit price of one provider (L52). Settlement reads it; admission never does (09 section 2.1). */
export interface UnitPrice {
  readonly amountMicroUsd: number;
  readonly unit: string;
  readonly source: { readonly kind: string; readonly url?: string | undefined; readonly title?: string | undefined; readonly observedAt: string };
}

/** The sourced price of one unit of a provider, or undefined when the catalog states none. Verifies the catalog first. */
export function unitPrice(provider: string, unit: "credit"): UnitPrice | undefined {
  const file = loadCatalogData().files[`catalog/${provider}.json`];
  if (file === undefined) return undefined;
  const fact = catalogFileMirror.parse(file).units?.[unit];
  if (fact === undefined) return undefined;
  return { amountMicroUsd: fact.value.amountMicroUsd, unit: fact.value.unit, source: fact.source };
}
