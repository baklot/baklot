/**
 * The shot type ids of the shotgrammar catalog, embedded so the hosted engine imports nothing outside core and pipeline.
 * packages/pipeline/test/studio/shot-type-ids.test.ts fails when this list and the catalog differ.
 */
export const STUDIO_SHOT_TYPE_IDS: readonly string[] = [
 "extreme_close_up",
 "big_close_up",
 "close_up",
 "medium_close_up",
 "medium_shot",
 "medium_long_shot",
 "medium_wide_shot",
 "full_shot",
 "wide_shot",
 "extreme_wide_shot",
 "over_the_shoulder",
 "dirty_single",
 "clean_single",
 "two_shot",
 "three_shot",
 "crowd_shot",
 "insert_shot",
 "macro_detail_shot",
 "ecommerce_packshot",
 "lifestyle_product_hero",
 "landscape_establishing",
];

const known = new Set(STUDIO_SHOT_TYPE_IDS);

/** True for an exact catalog id. An alias or a different case is not an id. */
export function isStudioShotTypeId(id: string): boolean {
 return known.has(id);
}
