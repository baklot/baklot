import { z } from "zod";
import { creativeStationSchema, nonNegativeIntegerSchema, opaqueAccountIdSchema, positiveIntegerSchema, productionIdSchema, timestampSchema } from "./common.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

/** SHA-256 of contracts/studio/live.schema.json. */
export const STUDIO_LIVE_SCHEMA_SHA256 = "60b5672985ae200e6fc4b0418544f24e0bf3128be12dde0fa50f58ea9c1ea6db";

export const STUDIO_LIVE_KINDS = ["artifact", "call", "note", "team", "work", "import"] as const;
export type StudioLiveKind = (typeof STUDIO_LIVE_KINDS)[number];
/** A production keeps its last 100 changes. A page that was away longer reads the production afresh. */
export const STUDIO_LIVE_RING = 100;
/** A person stays on a stage this long after the last time their page said so. */
export const STUDIO_PRESENCE_MS = 75_000;
/** A production keeps at most this many people on its stages. */
export const STUDIO_PRESENCE_LIMIT = 20;

const unique = (values: readonly unknown[]): boolean => new Set(values).size === values.length;

export const studioLiveEventSchema = z.object({
  seq: positiveIntegerSchema,
  at: timestampSchema,
  stages: z.union([z.literal("all"), z.array(creativeStationSchema).min(1).max(44).refine(unique, "stages must be unique")]),
  kinds: z.array(z.enum(STUDIO_LIVE_KINDS)).min(1).max(6).refine(unique, "kinds must be unique"),
}).strict();

export const studioLiveHeadSchema = z.object({
  schemaVersion: z.literal(1),
  format: z.literal("studio-live-head-v1"),
  seq: nonNegativeIntegerSchema,
  events: z.array(studioLiveEventSchema).max(STUDIO_LIVE_RING),
}).strict().superRefine((head, ctx) => {
  head.events.forEach((event, index) => {
    const previous = head.events[index - 1];
    if (previous !== undefined && event.seq <= previous.seq) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["events", index, "seq"], message: "events must be in ascending order" });
    }
  });
  const last = head.events.at(-1);
  if (last !== undefined && last.seq !== head.seq) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["seq"], message: "seq must equal the seq of the last event" });
  }
});

const stageOrNullSchema = creativeStationSchema.nullable();

export const studioPresenceSchema = z.object({
  schemaVersion: z.literal(1),
  format: z.literal("studio-presence-v1"),
  productionId: productionIdSchema,
  viewers: z.array(z.object({ accountId: opaqueAccountIdSchema, stageId: stageOrNullSchema, until: timestampSchema }).strict()).max(STUDIO_PRESENCE_LIMIT),
}).strict().superRefine((presence, ctx) => {
  const seen = new Set<string>();
  presence.viewers.forEach((viewer, index) => {
    if (seen.has(viewer.accountId)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["viewers", index, "accountId"], message: "a person appears once" });
    seen.add(viewer.accountId);
  });
});

export const studioLiveChangesSchema = z.object({
  seq: nonNegativeIntegerSchema,
  events: z.array(studioLiveEventSchema).max(STUDIO_LIVE_RING),
  reset: z.boolean(),
  presence: z.array(z.object({ name: z.string().min(1).max(320), stageId: stageOrNullSchema }).strict()).max(STUDIO_PRESENCE_LIMIT),
}).strict();

export type StudioLiveEvent = z.infer<typeof studioLiveEventSchema>;
export type StudioLiveHead = z.infer<typeof studioLiveHeadSchema>;
export type StudioPresence = z.infer<typeof studioPresenceSchema>;
export type StudioLiveChanges = z.infer<typeof studioLiveChangesSchema>;

export function validateStudioLiveHead(value: unknown): StudioValidationResult<StudioLiveHead> {
  return validateWithZod(studioLiveHeadSchema, value);
}
export function validateStudioPresence(value: unknown): StudioValidationResult<StudioPresence> {
  return validateWithZod(studioPresenceSchema, value);
}
export function validateStudioLiveChanges(value: unknown): StudioValidationResult<StudioLiveChanges> {
  return validateWithZod(studioLiveChangesSchema, value);
}
export const studioLiveDefValidators: Readonly<Record<string, (value: unknown) => StudioValidationResult<unknown>>> = {
  "#/$defs/event": (value) => validateWithZod(studioLiveEventSchema, value),
  "#/$defs/presence": validateStudioPresence,
  "#/$defs/changes": validateStudioLiveChanges,
};
