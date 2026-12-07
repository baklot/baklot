import { z } from "zod";
import { nonEmptyStringSchema } from "./common.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

/** The sha256 pins of the public example roles and the schema. */
export const STUDIO_AGENT_ROLES_DATA_SHA256 = "99a55cce154437fa7409da9aa9cce0612b4f1364cc62ea58da3276145f717b79";
export const STUDIO_AGENT_ROLES_SCHEMA_SHA256 = "bb97ef8501d65f776415fa878feb86e78c0932164b32e0816d8e53580e1eb8a3";

const roleRecordSchema = z.object({ label: nonEmptyStringSchema, does: nonEmptyStringSchema }).strict();

const roleShape = {
  producer: roleRecordSchema,
  "story-editor": roleRecordSchema,
  "art-director": roleRecordSchema,
  music: roleRecordSchema,
  continuity: roleRecordSchema,
  casting: roleRecordSchema,
  "fact-checker": roleRecordSchema,
  "voice-director": roleRecordSchema,
  editor: roleRecordSchema,
  "picture-reviewer": roleRecordSchema,
  "sound-reviewer": roleRecordSchema,
  colorist: roleRecordSchema,
  mix: roleRecordSchema,
  caption: roleRecordSchema,
  audience: roleRecordSchema,
  rights: roleRecordSchema,
  brand: roleRecordSchema.optional(),
};

export const studioAgentRolesSchema = z.object({ schemaVersion: z.literal(1), roles: z.object(roleShape).strict() }).strict();
export type StudioAgentRoles = z.infer<typeof studioAgentRolesSchema>;
export type StudioAgentRoleId = keyof StudioAgentRoles["roles"];
export type StudioAgentRole = z.infer<typeof roleRecordSchema>;

export const STUDIO_AGENT_ROLE_IDS: readonly StudioAgentRoleId[] = Object.keys(roleShape) as StudioAgentRoleId[];

/** Default role descriptions corresponding to the public example. */
export const STUDIO_AGENT_ROLES: Readonly<Record<StudioAgentRoleId, Readonly<StudioAgentRole>>> = {
  producer: { label: "Producer agent", does: "Organizes the production brief." },
  "story-editor": { label: "Story editor agent", does: "Develops the story outline." },
  "art-director": { label: "Art director agent", does: "Plans the visual style." },
  music: { label: "Music agent", does: "Reviews the musical direction." },
  continuity: { label: "Continuity agent", does: "Tracks narrative consistency." },
  casting: { label: "Casting agent", does: "Coordinates roles and performers." },
  "fact-checker": { label: "Fact checker agent", does: "Checks claims against sources." },
  "voice-director": { label: "Voice director agent", does: "Guides spoken delivery." },
  editor: { label: "Editor agent", does: "Arranges picture and sound." },
  "picture-reviewer": { label: "Picture reviewer agent", does: "Reviews the picture." },
  "sound-reviewer": { label: "Sound reviewer agent", does: "Reviews the audio." },
  colorist: { label: "Colorist agent", does: "Adjusts the color treatment." },
  mix: { label: "Mix agent", does: "Balances audio tracks." },
  caption: { label: "Caption agent", does: "Prepares timed captions." },
  audience: { label: "Audience agent", does: "Reviews the viewing experience." },
  rights: { label: "Rights agent", does: "Tracks permissions for materials." },
  brand: { label: "Brand agent", does: "Checks supplied brand assets." },
};

export function validateStudioAgentRoles(value: unknown): StudioValidationResult<StudioAgentRoles> {
  return validateWithZod(studioAgentRolesSchema, value);
}

/** Validators for the schema's $defs entries, keyed as `#/$defs/<name>`. */
export const studioAgentRolesDefValidators: Readonly<Record<string, (value: unknown) => StudioValidationResult<unknown>>> = {
  "#/$defs/roleRecord": (value) => validateWithZod(roleRecordSchema, value),
};
