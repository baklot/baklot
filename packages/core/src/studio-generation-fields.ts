/** Fields accepted by the studio's generated-take transport. */
export const STUDIO_GENERATION_FIELDS: ReadonlySet<string> = new Set([
  "schemaVersion", "operationClass", "shotId", "provider", "model", "prompt", "steering", "width", "height", "aspect",
  "fps", "frames", "durationSeconds", "audioMode", "startFrame", "seed",
]);

export function studioShotExtraField(draft: object): string | null {
  return Object.keys(draft).find((key) => !STUDIO_GENERATION_FIELDS.has(key)) ?? null;
}
