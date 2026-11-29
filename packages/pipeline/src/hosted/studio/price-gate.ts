/**
 * Which stages' hosted agent work waits for the owner's confirmed price, held apart from the stage modules that declare it and the price
 * code that asks (`call-budget.ts`), which import each other's neighbours: the modules register their answer once when they load, and a
 * question asked before they have loaded is refused rather than answered "no".
 */
let confirmsPrice: ((stageId: string) => boolean) | null = null;

export function registerStudioHostedPriceGate(gate: (stageId: string) => boolean): void {
  confirmsPrice = gate;
}

export function studioStageNeedsConfirmedPrice(stageId: string): boolean {
  if (confirmsPrice === null) throw new Error("the stage modules have not registered which stages confirm a hosted price");
  return confirmsPrice(stageId);
}
