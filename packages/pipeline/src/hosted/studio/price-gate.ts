/**
 * A dependency-free price gate for budget reservations. The stage modules cannot be imported here:
 * their import closure reaches the release data used to pin the instruments.
 * price-gate-load-order.test.ts checks these ids against both media's stage declarations.
 */
const HOSTED_PRICE_STAGES: Readonly<Record<string, true>> = {
  bridges: true, continuity: true, cut: true, "cut-review": true, mix: true, picture: true, qc: true, "sound-edit": true, "titles-captions": true,
};

export function studioStageNeedsConfirmedPrice(stageId: string): boolean {
  return Object.hasOwn(HOSTED_PRICE_STAGES, stageId);
}
