import { describe, expect, test } from "bun:test";
import { PaidHolds, paidCostVerified, type PaidHoldRow } from "../proof/paid-holds.ts";

const row = (input: Partial<PaidHoldRow> & Pick<PaidHoldRow, "operationId">): PaidHoldRow => ({
  operationClass: "shot-video", state: "dispatching", settledMicros: null, basis: "pending", reservedMicros: 0, ...input,
});
const settled = (operationId: string, settledMicros: number, extra: Partial<PaidHoldRow> = {}): PaidHoldRow => row({ operationId, state: "settled", settledMicros, basis: "actual", reservedMicros: 0, ...extra });

describe("A1's hold: an unverified request keeps its whole authorized cap", () => {
  test("a lost acknowledgement keeps the authorized $3.775, not the $1.8875 the studio reserved", () => {
    const holds = new PaidHolds();
    holds.arm([{ operationClass: "shot-video", capMicros: 3_775_000 }]);
    expect(holds.totals([])).toEqual({ spentMicros: 0, heldMicros: 3_775_000 });
    const unknown = row({ operationId: "op-1", state: "unknown", reservedMicros: 1_887_500 });
    expect(holds.totals([unknown])).toEqual({ spentMicros: 0, heldMicros: 3_775_000 });
    holds.retire([unknown]);
    expect(holds.totals([unknown])).toEqual({ spentMicros: 0, heldMicros: 3_775_000 });
  });

  test("a reservation above the authorization is held in full, and a request is never held below either", () => {
    const holds = new PaidHolds();
    holds.arm([{ operationClass: "shot-video", capMicros: 755_000 }]);
    const unknown = row({ operationId: "op-1", state: "unknown", reservedMicros: 1_887_500 });
    expect(holds.totals([unknown]).heldMicros).toBe(1_887_500);
  });

  test("a settlement that has not arrived, and one on an unverified basis, keep the cap; a verified one is spent at what it cost", () => {
    const holds = new PaidHolds();
    holds.arm([{ operationClass: "shot-video", capMicros: 80_000 }, { operationClass: "shot-video", capMicros: 80_000 }, { operationClass: "shot-video", capMicros: 80_000 }]);
    const waiting = row({ operationId: "a", state: "result_ready" as PaidHoldRow["state"], reservedMicros: 40_000 });
    const unverified = settled("b", 30_000, { basis: "unverified" });
    const verified = settled("c", 12_000);
    expect(holds.totals([waiting, unverified, verified])).toEqual({ spentMicros: 12_000, heldMicros: 160_000 });
    expect(paidCostVerified(verified)).toBe(true);
    for (const notVerified of [waiting, unverified, settled("d", 1, { reservedMicros: 1 }), settled("e", 1, { basis: "pending" }), row({ operationId: "f", state: "settled", settledMicros: null })]) expect(paidCostVerified(notVerified)).toBe(false);
  });

  test("a write-off is a settlement, and the cap it held is released", () => {
    const holds = new PaidHolds();
    holds.arm([{ operationClass: "shot-video", capMicros: 755_000 }]);
    expect(holds.totals([settled("op-1", 1_887_500, { basis: "write_off" })])).toEqual({ spentMicros: 1_887_500, heldMicros: 0 });
  });

  test("an armed request the studio never admitted holds its cap while its step runs and nothing once it ended", () => {
    const holds = new PaidHolds();
    holds.arm([{ operationClass: "shot-still", capMicros: 5_530 }, { operationClass: "shot-video", capMicros: 755_000 }]);
    const still = settled("still-1", 2_765, { operationClass: "shot-still" });
    expect(holds.totals([still])).toEqual({ spentMicros: 2_765, heldMicros: 755_000 });
    holds.retire([still]);
    expect(holds.totals([still])).toEqual({ spentMicros: 2_765, heldMicros: 0 });
  });

  test("a step the studio refused cannot lend its cap to the next step's row of the same class", () => {
    const holds = new PaidHolds();
    holds.arm([{ operationClass: "poc-study", capMicros: 999_000 }]);
    holds.retire([]);
    holds.arm([{ operationClass: "poc-study", capMicros: 5_530 }]);
    const next = row({ operationId: "op-2", operationClass: "poc-study", state: "unknown", reservedMicros: 2_765 });
    expect(holds.totals([next])).toEqual({ spentMicros: 0, heldMicros: 5_530 });
  });

  test("rows take authorizations of their own class in the order they were armed, and an unexpected row holds its own reservation", () => {
    const holds = new PaidHolds();
    holds.arm([{ operationClass: "model-review", capMicros: 20_000 }, { operationClass: "model-review", capMicros: 20_000 }]);
    const reads = [row({ operationId: "r1", operationClass: "model-review", state: "unknown", reservedMicros: 300 }), row({ operationId: "r2", operationClass: "model-review", state: "unknown", reservedMicros: 300 })];
    const stranger = row({ operationId: "x", operationClass: "sound-effect", state: "unknown", reservedMicros: 9_000 });
    expect(holds.totals([...reads, stranger])).toEqual({ spentMicros: 0, heldMicros: 49_000 });
  });

  test("an authorization is a positive whole number of micro-USD", () => {
    for (const cap of [0, -1, 1.5, Number.NaN]) expect(() => new PaidHolds().arm([{ operationClass: "poc-study", capMicros: cap }])).toThrow(RangeError);
  });
});
