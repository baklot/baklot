import { z } from "zod";

import { OPERATION_CLASSES, type OperationClass, type ServiceCapability } from "./operation-classes.ts";

import type { Fact, ModelCapability } from "./provider-catalog-entry.ts";

import { modelCapabilitySchema, nonEmptyStringSchema, positiveIntegerSchema, providerIdSchema } from "./studio/common.ts";

import { validateWithZod } from "./studio/validation.ts";

export interface ProviderRecord {
    readonly name: string;
    readonly summary: string;
    readonly site: Fact<string>;
    readonly signUp: Fact<string>;
    readonly keysPage: Fact<string>;
    readonly priceIndexRoutes: readonly string[];
}

export type StudioCategoryId = "video" | "images" | "3d" | "audio" | "music" | "language";

export interface StudioReferenceJob {
    readonly seconds?: number | undefined;
    readonly width?: number | undefined;
    readonly height?: number | undefined;
    readonly models?: number | undefined;
    readonly characters?: number | undefined;
    readonly inputTokens?: number | undefined;
    readonly outputTokens?: number | undefined;
}

export interface ProviderCategory {
    readonly id: StudioCategoryId;
    readonly label: string;
    readonly sentence: string;
    readonly serviceCapabilities: readonly ServiceCapability[];
    readonly referenceJob: StudioReferenceJob;
    readonly referenceWords: string;
    readonly facts: readonly ModelCapability[];
}

export const PROVIDER_CATEGORIES: readonly { readonly id: StudioCategoryId; readonly serviceCapabilities: readonly ServiceCapability[] }[] = [
  { id: "video", serviceCapabilities: ["video", "video_edit"] },
  { id: "images", serviceCapabilities: ["image", "image_edit"] },
  { id: "3d", serviceCapabilities: ["mesh"] },
  { id: "audio", serviceCapabilities: ["speech", "sound_effect", "lip_sync"] },
  { id: "music", serviceCapabilities: ["music"] },
  { id: "language", serviceCapabilities: ["text", "review", "vision", "video_understanding", "speech_recognition"] },
];

export function categoryOfClass(operationClass: OperationClass): StudioCategoryId {
    const capabilities = OPERATION_CLASSES[operationClass].serviceCapabilities;
    const categories = new Set<StudioCategoryId>();
    for (const capability of capabilities) {
        const matches = PROVIDER_CATEGORIES.filter((category) => category.serviceCapabilities.includes(capability));
        if (matches.length !== 1)
            throw new Error(`service capability ${capability} belongs to ${matches.length} categories`);
        categories.add(matches[0]!.id);
    }
    if (categories.size !== 1)
        throw new Error(`operation class ${operationClass} belongs to ${categories.size} categories`);
    return [...categories][0]!;
}

const date = z.string().regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/);

const timestamp = z.string().regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,9})?Z$/);

const source = z.object({
    kind: z.enum(["provider_document", "provider_api", "measurement"]),
    observedAt: z.union([date, timestamp]),
    url: z.string().regex(/^https:\/\//).optional(),
    title: nonEmptyStringSchema.optional(),
    sha256: z.string().regex(/^sha256:[a-f0-9]{64}$/).optional(),
}).strict();

const urlFact = z.union([
    z.object({ value: z.string().regex(/^https:\/\//), source, parserVersion: nonEmptyStringSchema.optional() }).strict(),
    z.object({ unknown: z.literal(true) }).strict(),
]);

const distinctStrings = (items: string[]) => new Set(items).size === items.length;

const provider = z.object({
    name: nonEmptyStringSchema,
    summary: nonEmptyStringSchema,
    site: urlFact,
    signUp: urlFact,
    keysPage: urlFact,
    priceIndexRoutes: z.array(nonEmptyStringSchema).refine(distinctStrings),
}).strict();

const providerRecords = z.object({ schemaVersion: z.literal(1), providers: z.record(providerIdSchema, provider) }).strict();

const serviceCapability = z.enum(["image", "video", "image_edit", "video_edit", "mesh", "speech", "music", "sound_effect", "lip_sync", "review", "vision", "video_understanding", "speech_recognition", "text"]);

const category = z.object({
    id: z.enum(["video", "images", "3d", "audio", "music", "language"]),
    label: nonEmptyStringSchema,
    sentence: nonEmptyStringSchema,
    serviceCapabilities: z.array(serviceCapability).min(1).refine(distinctStrings),
    referenceJob: z.object({
        seconds: positiveIntegerSchema.optional(), width: positiveIntegerSchema.optional(), height: positiveIntegerSchema.optional(),
        models: positiveIntegerSchema.optional(), characters: positiveIntegerSchema.optional(), inputTokens: positiveIntegerSchema.optional(), outputTokens: positiveIntegerSchema.optional(),
    }).strict().refine((job) => Object.keys(job).length > 0),
    referenceWords: nonEmptyStringSchema,
    facts: z.array(modelCapabilitySchema).min(1).refine(distinctStrings),
}).strict();

const categoryRegistry = z.object({ schemaVersion: z.literal(1), categories: z.array(category).min(1).refine((rows) => new Set(rows.map((row) => JSON.stringify(row))).size === rows.length) }).strict().superRefine((registry, context) => {
    const ids = new Set<string>();
    const capabilities = new Set<string>();
    for (const [index, row] of registry.categories.entries()) {
        if (ids.has(row.id))
            context.addIssue({ code: z.ZodIssueCode.custom, path: ["categories", index, "id"], message: "category id must be unique" });
        ids.add(row.id);
        for (const [capabilityIndex, capability] of row.serviceCapabilities.entries()) {
            if (capabilities.has(capability))
                context.addIssue({ code: z.ZodIssueCode.custom, path: ["categories", index, "serviceCapabilities", capabilityIndex], message: "service capability must belong to one category" });
            capabilities.add(capability);
        }
    }
});

export function validateProviderRecords(value: unknown) { return validateWithZod(providerRecords, value); }

export function validateProviderCategories(value: unknown) { return validateWithZod(categoryRegistry, value); }
