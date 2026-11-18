import { z } from "zod";
import { OPERATION_CLASS_IDS, type OperationClass } from "./operation-classes.ts";
import { priceUnitSchema, type PriceUnit } from "./studio/common.ts";

/**
 * The provider catalog entry (studio-application phase E, DISPATCH.md section 4.3, contract A; 09 section 2.1).
 * The schema is contracts/provider-catalog/entry.schema.json. This mirror is hand-written and pinned to the schema's
 * bytes by BACKLOT_PROVIDER_CATALOG_ENTRY_SCHEMA_SHA256; the mirror test checks the pin.
 *
 * Every fact is either a sourced value or unknown. A capability is never a bare boolean. A model without a sourced
 * start-frame fact is not eligible for a generated shot, whose video must start from its approved still.
 */

export const BACKLOT_PROVIDER_CATALOG_ENTRY_SCHEMA_SHA256 = "5cda82317b62faea87215dce55d75cea5ec8e8af367407badaad991908dbc311";

/** The capability names, in schema order (the modelCapability enum of common.schema.json). */
export const MODEL_CAPABILITIES = [
  "startFrame",
  "endFrame",
  "referenceImage",
  "referenceVideo",
  "nativeAudio",
  "lipSync",
  "seedControl",
  "deterministic",
  "textToVideo",
  "imageToVideo",
  "imageEdit",
  "videoEdit",
  "imageTo3d",
  "textTo3d",
  "readsImages",
  "readsVideo",
  "readsAudio",
  "structuredOutput",
] as const;
export type ModelCapability = (typeof MODEL_CAPABILITIES)[number];

export const ASPECT_RATIOS = ["16:9", "9:16", "1:1", "4:3"] as const;
export type AspectRatio = (typeof ASPECT_RATIOS)[number];

export interface FactSource {
  readonly kind: "provider_document" | "provider_api" | "measurement" | "owner_decision" | "price_index";
  readonly url?: string | undefined;
  readonly sha256?: string | undefined;
  readonly observedAt: string;
  readonly title?: string | undefined;
  /** owner_decision only: the basis the owner recorded, and the decision record that states it. */
  readonly basis?: "published_terms" | "owner_accepted_terms_silent" | undefined;
  readonly decision?: string | undefined;
}

/** A sourced value `{value, source}`, optionally with the parser that read it, or `{unknown: true}`. */
export type Fact<T> =
  | { readonly value: T; readonly source: FactSource; readonly parserVersion?: string | undefined }
  | { readonly unknown: true };

export interface Resolution {
  readonly width: number;
  readonly height: number;
}

export interface DurationSeconds {
  readonly min: number;
  readonly max: number;
}

export interface ListPrice {
  readonly amountMicroUsd: number;
  readonly unit: PriceUnit;
  readonly outputAmountMicroUsd?: number | undefined;
}

/** Token prices are micro-USD per million tokens. A stated zero is retained. */
export interface LanguageRateCard {
  readonly inputMicros: number;
  readonly outputMicros: number;
  readonly cacheMicros?: number | undefined;
  readonly cacheCreationMicros?: number | undefined;
  readonly cacheCreation1hMicros?: number | undefined;
  readonly inputAudioMicros?: number | undefined;
  readonly cacheAudioMicros?: number | undefined;
  readonly inputImageMicros?: number | undefined;
  readonly outputImageMicros?: number | undefined;
  readonly promptThresholds?: readonly {
    readonly threshold: number;
    readonly inputMicros: number;
    readonly outputMicros: number;
    readonly cacheMicros?: number | undefined;
    readonly cacheCreationMicros?: number | undefined;
    readonly cacheCreation1hMicros?: number | undefined;
  }[] | undefined;
}

export interface LanguageFacts {
  readonly protocols: Fact<readonly string[]>;
  readonly inputModalities: Fact<readonly string[]>;
  readonly outputModalities: Fact<readonly string[]>;
  readonly contextTokens: Fact<number>;
  readonly inputTokens: Fact<number>;
  readonly outputTokens: Fact<number>;
  readonly rateCard: Fact<LanguageRateCard>;
  /** Atlas's second card. The raw discount has no documented meaning for this card. */
  readonly actualRateCard: Fact<LanguageRateCard & { readonly discount?: number | undefined }>;
}

export interface ModelIdentity {
  readonly id: string;
  readonly name: string;
}

export interface QuoteRate {
  readonly amountMicroUsd: number;
  readonly unit: Exclude<PriceUnit, "unstated">;
  readonly outputAmountMicroUsd?: number | undefined;
  readonly tier: string;
}

export interface Deprecation {
  readonly status: "active" | "deprecated" | "removed";
  readonly date?: string | undefined;
}

export interface CatalogEntry {
  readonly schemaVersion: 1;
  readonly provider: string;
  readonly model: string;
  readonly name: string;
  readonly identity: Fact<ModelIdentity>;
  readonly quoteRate: Fact<QuoteRate>;
  readonly operationClasses: readonly OperationClass[];
  readonly capabilities: { readonly [K in ModelCapability]: Fact<boolean> };
  readonly limits: {
    readonly durationSeconds: Fact<DurationSeconds>;
    readonly aspectRatios: Fact<readonly AspectRatio[]>;
    readonly resolutions: Fact<readonly Resolution[]>;
    readonly inputBytes: Fact<number>;
    readonly promptChars: Fact<number>;
  };
  readonly language?: LanguageFacts | undefined;
  readonly outputHosts: Fact<readonly string[]>;
  readonly rate: { readonly requestsPerMinute: Fact<number>; readonly concurrentJobs: Fact<number> };
  readonly region: Fact<readonly string[]>;
  readonly licence: {
    readonly commercialUse: Fact<"allowed" | "prohibited">;
    readonly inputTraining?: Fact<"not_used" | "used_unless_opted_out" | "used"> | undefined;
    readonly termsUrl?: string | undefined;
    readonly termsDigest?: string | undefined;
  };
  readonly deprecation: Fact<Deprecation>;
  readonly mediaInputRates?: Readonly<Partial<Record<"image" | "video" | "audio", { readonly value: { readonly inputMicros: number; readonly cachedInputMicros: number | null }; readonly source: FactSource } | undefined>>> | undefined;
  /** A sourced white-mesh charge per output; absent when the source does not identify one. */
  readonly meshWhiteRate?: { readonly value: number; readonly source: FactSource } | undefined;
  readonly meshTexturedMultiplier?: { readonly value: number; readonly source: FactSource } | undefined;
  readonly requestShape?: {
    readonly editInput?: Fact<boolean> | undefined;
    readonly editArea?: Fact<boolean> | undefined;
    readonly instrumental?: Fact<boolean> | undefined;
    readonly untextured?: Fact<boolean> | undefined;
    readonly maxImages?: { readonly value: number; readonly source: FactSource } | undefined;
    readonly voiceModel?: { readonly value: string; readonly source: FactSource } | undefined;
  } | undefined;
  readonly listPrice: Fact<ListPrice>;
  readonly revision: string;
}

export interface CatalogEntryFailure {
  readonly field: string;
  readonly reason: string;
}

export type CatalogEntryValidation = { readonly valid: true; readonly entry: CatalogEntry } | { readonly valid: false; readonly failures: CatalogEntryFailure[] };

/** The value of a sourced fact, or undefined for an unknown one. Never a default. */
export function knownValue<T>(fact: Fact<T>): T | undefined {
  return "value" in fact ? fact.value : undefined;
}

// ---------------------------------------------------------------------------
// The zod mirror. Each rule restates one keyword of entry.schema.json or common.schema.json.
// ---------------------------------------------------------------------------

const nonEmptyString = z.string().refine((value) => /\S/.test(value), "must be a non-empty string");
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/, "must be a sha256 digest");
const date = z.string().regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/, "must be a date");
const timestamp = z
  .string()
  .regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,9})?Z$/, "must be a UTC timestamp");
const httpsUrl = z.string().regex(/^https:\/\//, "must be an https URL");
const providerId = z.string().regex(/^[a-z][A-Za-z0-9]*$/, "must be a provider id");
const hostname = z
  .string()
  .regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/, "must be a hostname");
const nonNegativeInteger = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const positiveInteger = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const nonNegativeNumber = z.number().finite().min(0);
const dimension = z.number().int().min(16).max(8192);
const resolution = z.object({ width: dimension, height: dimension }).strict();
const aspectRatio = z.enum(ASPECT_RATIOS);
const operationClass = z.enum(OPERATION_CLASS_IDS);

/** JSON Schema uniqueItems: no two items share a key. */
function distinct<T>(key: (item: T) => string): (items: T[]) => boolean {
  return (items) => new Set(items.map(key)).size === items.length;
}

const factSource = z
  .object({
    kind: z.enum(["provider_document", "provider_api", "measurement"]),
    url: httpsUrl.optional(),
    sha256: digest.optional(),
    observedAt: z.union([date, timestamp]),
    title: nonEmptyString.optional(),
  })
  .strict();

const priceIndexSource = z
  .object({
    kind: z.literal("price_index"),
    url: httpsUrl.optional(),
    sha256: digest.optional(),
    observedAt: z.union([date, timestamp]),
    title: nonEmptyString.optional(),
  })
  .strict();

const providerApiSource = factSource.extend({ kind: z.literal("provider_api") }).strict();

const ownerDecisionSource = z
  .object({
    kind: z.literal("owner_decision"),
    observedAt: z.union([date, timestamp]),
    basis: z.enum(["published_terms", "owner_accepted_terms_silent"]),
    decision: z.string().regex(/^docs\/decisions\/[^#\s]+\.md#[A-Za-z0-9-]+$/, "must name a decision record"),
  })
  .strict();

/** Only commercialUse may carry an owner decision; every other fact keeps the common factSource, which refuses it. */
const commercialUseSource = z.union([factSource, ownerDecisionSource]);

const unknownFact = z.object({ unknown: z.literal(true) }).strict();

function fact<T extends z.ZodTypeAny>(value: T) {
  return z.union([z.object({ value, source: factSource, parserVersion: nonEmptyString.optional() }).strict(), unknownFact]);
}

const booleanFact = fact(z.boolean());

/** Language fields mirror the stricter sourced-value shape in the entry schema. */
function languageFact<T extends z.ZodTypeAny>(value: T) {
  return z.union([z.object({ value, source: factSource }).strict(), unknownFact]);
}
const stringListFact = languageFact(z.array(nonEmptyString).min(1).refine(distinct<string>((item) => item)));
const languageRateCardFields = {
  inputMicros: nonNegativeInteger,
  outputMicros: nonNegativeInteger,
  cacheMicros: nonNegativeInteger.optional(),
  cacheCreationMicros: nonNegativeInteger.optional(),
  cacheCreation1hMicros: nonNegativeInteger.optional(),
  inputAudioMicros: nonNegativeInteger.optional(),
  cacheAudioMicros: nonNegativeInteger.optional(),
  inputImageMicros: nonNegativeInteger.optional(),
  outputImageMicros: nonNegativeInteger.optional(),
  promptThresholds: z.array(z.object({
    threshold: positiveInteger,
    inputMicros: nonNegativeInteger,
    outputMicros: nonNegativeInteger,
    cacheMicros: nonNegativeInteger.optional(),
    cacheCreationMicros: nonNegativeInteger.optional(),
    cacheCreation1hMicros: nonNegativeInteger.optional(),
  }).strict()).min(1).optional(),
};
const language = z.object({
  protocols: stringListFact,
  inputModalities: stringListFact,
  outputModalities: stringListFact,
  contextTokens: languageFact(positiveInteger),
  inputTokens: languageFact(positiveInteger),
  outputTokens: languageFact(positiveInteger),
  rateCard: languageFact(z.object(languageRateCardFields).strict()),
  actualRateCard: languageFact(z.object({ ...languageRateCardFields, discount: nonNegativeInteger.optional() }).strict()),
}).strict();

const capabilities = z
  .object({
    startFrame: booleanFact,
    endFrame: booleanFact,
    referenceImage: booleanFact,
    referenceVideo: booleanFact,
    nativeAudio: booleanFact,
    lipSync: booleanFact,
    seedControl: booleanFact,
    deterministic: booleanFact,
    textToVideo: booleanFact,
    imageToVideo: booleanFact,
    imageEdit: booleanFact,
    videoEdit: booleanFact,
    imageTo3d: booleanFact,
    textTo3d: booleanFact,
    readsImages: booleanFact,
    readsVideo: booleanFact,
    readsAudio: booleanFact,
    structuredOutput: booleanFact,
  })
  .strict();

const catalogEntry = z
  .object({
    schemaVersion: z.literal(1),
    provider: providerId,
    model: nonEmptyString,
    name: nonEmptyString,
    identity: z.union([
      z.object({
        value: z.object({ id: nonEmptyString, name: nonEmptyString }).strict(),
        source: z.union([priceIndexSource, providerApiSource]),
        parserVersion: nonEmptyString.optional(),
      }).strict(),
      unknownFact,
    ]),
    quoteRate: fact(z.object({
      amountMicroUsd: nonNegativeInteger,
      unit: priceUnitSchema.exclude(["unstated"]),
      outputAmountMicroUsd: nonNegativeInteger.optional(),
      tier: nonEmptyString,
    }).strict()),
    operationClasses: z.array(operationClass).min(1).refine(distinct<string>((item) => item)),
    capabilities,
    limits: z
      .object({
        durationSeconds: fact(z.object({ min: positiveInteger, max: positiveInteger }).strict()),
        aspectRatios: fact(z.array(aspectRatio).min(1).refine(distinct<string>((item) => item))),
        resolutions: fact(z.array(resolution).min(1).refine(distinct<{ width: number; height: number }>((item) => `${item.width}x${item.height}`))),
        inputBytes: fact(nonNegativeInteger),
        promptChars: fact(nonNegativeInteger),
      })
      .strict(),
    language: language.optional(),
    outputHosts: fact(z.array(hostname).min(1).refine(distinct<string>((item) => item))),
    rate: z
      .object({
        requestsPerMinute: fact(nonNegativeNumber),
        concurrentJobs: fact(nonNegativeNumber),
      })
      .strict(),
    region: fact(z.array(nonEmptyString).min(1).refine(distinct<string>((item) => item))),
    licence: z
      .object({
        commercialUse: z.union([
          z.object({ value: z.enum(["allowed", "prohibited"]), source: commercialUseSource, parserVersion: nonEmptyString.optional() }).strict(),
          unknownFact,
        ]),
        termsUrl: httpsUrl.optional(),
        termsDigest: digest.optional(),
        inputTraining: fact(z.enum(["not_used", "used_unless_opted_out", "used"])).optional(),
      })
      .strict()
      .superRefine((licence, context) => {
        const source = "source" in licence.commercialUse ? licence.commercialUse.source : undefined;
        if (source === undefined || !("basis" in source) || source.basis !== "published_terms") return;
        if (licence.termsUrl === undefined) context.addIssue({ code: z.ZodIssueCode.custom, path: ["termsUrl"], message: "is required when the decision rests on published terms" });
        if (licence.termsDigest === undefined) context.addIssue({ code: z.ZodIssueCode.custom, path: ["termsDigest"], message: "is required when the decision rests on published terms" });
      }),
    deprecation: fact(
      z
        .object({
          status: z.enum(["active", "deprecated", "removed"]),
          date: date.optional(),
        })
        .strict(),
    ),
    mediaInputRates: z.object({
      image: z.object({ value: z.object({ inputMicros: nonNegativeInteger, cachedInputMicros: nonNegativeInteger.nullable() }).strict(), source: factSource }).strict().optional(),
      video: z.object({ value: z.object({ inputMicros: nonNegativeInteger, cachedInputMicros: nonNegativeInteger.nullable() }).strict(), source: factSource }).strict().optional(),
      audio: z.object({ value: z.object({ inputMicros: nonNegativeInteger, cachedInputMicros: nonNegativeInteger.nullable() }).strict(), source: factSource }).strict().optional(),
    }).strict().optional(),
    meshWhiteRate: z.object({ value: positiveInteger, source: factSource }).strict().optional(),
    meshTexturedMultiplier: z.object({ value: z.number().finite().positive().max(Number.MAX_SAFE_INTEGER), source: factSource }).strict().optional(),
    requestShape: z.object({
      editInput: booleanFact.optional(),
      editArea: booleanFact.optional(),
      instrumental: booleanFact.optional(),
      untextured: booleanFact.optional(),
      maxImages: z.object({ value: positiveInteger, source: factSource }).strict().optional(),
      voiceModel: z.object({ value: nonEmptyString, source: factSource }).strict().optional(),
    }).strict().optional(),
    listPrice: fact(z.object({
      amountMicroUsd: nonNegativeInteger,
      unit: priceUnitSchema,
      outputAmountMicroUsd: nonNegativeInteger.optional(),
    }).strict().superRefine((price, context) => {
      if (price.unit === "per_million_input_tokens" && price.outputAmountMicroUsd === undefined) {
        context.addIssue({ code: z.ZodIssueCode.custom, path: ["outputAmountMicroUsd"], message: "is required with an input token price" });
      }
    })),
    revision: digest,
  })
  .strict();

const FACT_REASON = "must be a sourced value {value, source} or {unknown: true}";

function failuresOf(error: z.ZodError): CatalogEntryFailure[] {
  return error.issues.map((issue) => ({
    field: issue.path.length === 0 ? "(root)" : issue.path.join("."),
    reason: issue.code === "invalid_union" ? FACT_REASON : issue.message,
  }));
}

/**
 * Validates a catalog entry against the mirror. The cross-field rule that JSON Schema cannot state, that
 * durationSeconds.min is not above max, is checked after the shape. The revision is checked by the catalog
 * loader, which recomputes it from the entry.
 */
export function validateCatalogEntry(value: unknown): CatalogEntryValidation {
  const parsed = catalogEntry.safeParse(value);
  if (!parsed.success) return { valid: false, failures: failuresOf(parsed.error) };
  const entry: CatalogEntry = parsed.data;
  const { durationSeconds } = entry.limits;
  if ("value" in durationSeconds && durationSeconds.value.min > durationSeconds.value.max) {
    return { valid: false, failures: [{ field: "limits.durationSeconds.value", reason: "min must not be above max" }] };
  }
  return { valid: true, entry };
}
