/**
 * Imported recordings (audio and video) are held unplayable until their consent has been checked here.
 *
 * A recording made by the earlier engine carries no consent lineage into an import, and the studio's recording consent hold (PR #333) is
 * not on main yet. Until that check can run for an import, every imported recording is shown by name and not played, whatever its grant:
 * the records block says why and the media route refuses its bytes. Images and documents are not recordings and are unaffected.
 *
 * This is the one switch. When the consent check lands, `importedRecordingHold` is replaced by that check (it returns the reason a recording
 * stays held, or null once its consent is verified); nothing else reads the constant.
 */
export const IMPORTED_RECORDINGS_HELD_UNTIL_CONSENT_CHECKED = true;

export const IMPORTED_RECORDING_HOLD_REASON = "This recording came from an earlier production and its consent has not been checked here.";

const RECORDING_MEDIA_TYPES: ReadonlySet<string> = new Set(["audio/mp4", "audio/mpeg", "audio/wav", "video/mp4"]);

/** Why an imported file may not be played, or null when it may. Keyed by the record's kind and, when known, its stored media type. */
export function importedRecordingHold(file: { readonly kind: string; readonly mediaType?: string }): string | null {
  if (!IMPORTED_RECORDINGS_HELD_UNTIL_CONSENT_CHECKED) return null;
  const recording = file.kind === "audio" || file.kind === "video" || (file.mediaType !== undefined && RECORDING_MEDIA_TYPES.has(file.mediaType));
  return recording ? IMPORTED_RECORDING_HOLD_REASON : null;
}
