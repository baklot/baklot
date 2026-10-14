/**
 * Errors shared by the KIE generators.
 *
 * MissingReferenceImageError lived in both kie-image-video.ts and
 * kie-kling-elements.ts, with a different default message in each, so a caller
 * catching the one it imported never matched the one the other module threw.
 * The class lives here once and each generator supplies its own message, which
 * is the part that was ever genuinely different.
 */
export class MissingReferenceImageError extends Error {
  readonly code = "MISSING_REFERENCE_IMAGE";

  constructor(message: string) {
    super(message);
    this.name = "MissingReferenceImageError";
  }
}
