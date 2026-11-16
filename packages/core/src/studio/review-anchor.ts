/** The anchor contract's label limit, measured as UTF-16 code units by the player. */
export const STUDIO_ANCHOR_LABEL_LIMIT = 200;

/** The review source's text rule, shared with timeline anchor identities. */
export function isStudioReviewText(value: string): boolean {
  let length = 0;
  for (const _character of value) {
    length += 1;
    if (length > 500) return false;
  }
  return length > 0;
}

/** The exact label a player puts on a timeline anchor. */
export function studioAnchorLabel(label: string): string {
  return label.slice(0, STUDIO_ANCHOR_LABEL_LIMIT);
}

/** An unknown-length source has one item per track spanning the measured review copy. */
export function studioReviewItemDuration(declaredFrames: number | null, measuredFrames: number, itemDuration: number): number {
  return declaredFrames === null ? measuredFrames : itemDuration;
}

/** Timeline clips are displayed in ascending start-frame order. */
export function compareStudioReviewItemStart(a: { readonly start: number }, b: { readonly start: number }): number {
  return a.start - b.start;
}
