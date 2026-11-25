import { describe, expect, test } from "bun:test";
import { PaidHolds, paidCostVerified, type PaidHoldRow } from "../proof/paid-holds.ts";

const row = (input: Partial<PaidHoldRow> & Pick<PaidHoldRow, "operationId">): PaidHoldRow => ({
  operationClass: "shot-video", endpointId: "kie.video", state: "dispatching", settledMicros: null, basis: "pending", reservedMicros: 0, maximumMicros: input.reservedMicros ?? 0, ...input,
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
    holds.arm([{ operationClass: "model-review", capMicros: 20_000 }, { operationClass: "model-review", capMicros: 30_000 }]);
    const reads = [row({ operationId: "r1", operationClass: "model-review", state: "unknown", reservedMicros: 10_000 }), row({ operationId: "r2", operationClass: "model-review", state: "unknown", reservedMicros: 20_000 })];
    const stranger = row({ operationId: "x", operationClass: "sound-effect", state: "unknown", reservedMicros: 9_000 });
    expect(holds.totals([...reads, stranger])).toEqual({ spentMicros: 0, heldMicros: 20_000 + 30_000 + 9_000 });
    expect([holds.capOf("r1"), holds.capOf("r2"), holds.capOf("x")]).toEqual([20_000, 30_000, null]);
  });

  test("an authorization is a positive whole number of micro-USD", () => {
    for (const cap of [0, -1, 1.5, Number.NaN]) expect(() => new PaidHolds().arm([{ operationClass: "poc-study", capMicros: cap }])).toThrow(RangeError);
  });
});

describe("A1's hold binds each request to the quote the studio bound for it", () => {
  test("a request is held at the lower of its reviewed ceiling and twice its quote: a $0.0007 read holds $0.0014, not the $0.02 table ceiling", () => {
    const holds = new PaidHolds();
    holds.arm([{ operationClass: "model-review", capMicros: 20_000 }]);
    expect(holds.totals([])).toEqual({ spentMicros: 0, heldMicros: 20_000 });
    expect(holds.capOf("read-1")).toBeNull();
    const read = row({ operationId: "read-1", operationClass: "model-review", reservedMicros: 700, maximumMicros: 700 });
    expect(holds.totals([read])).toEqual({ spentMicros: 0, heldMicros: 1_400 });
    expect(holds.capOf("read-1")).toBe(1_400);
    expect(holds.admitted()).toEqual([{ operationId: "read-1", operationClass: "model-review", capMicros: 1_400 }]);
  });

  test("a bound is only ever lower: a quote whose double is above the ceiling leaves the ceiling, and the studio's own larger reservation is still held", () => {
    const holds = new PaidHolds();
    holds.arm([{ operationClass: "shot-video", capMicros: 755_000 }]);
    const take = row({ operationId: "take-1", reservedMicros: 1_887_500, maximumMicros: 1_887_500 });
    expect(holds.totals([take])).toEqual({ spentMicros: 0, heldMicros: 1_887_500 });
    expect(holds.capOf("take-1")).toBe(755_000);
  });

  test("a quote that is not a positive whole number binds nothing, and an armed request with no row yet keeps its ceiling beside a bound one", () => {
    for (const quote of [0, -5, 1.5, Number.NaN]) {
      const holds = new PaidHolds();
      holds.arm([{ operationClass: "model-review", capMicros: 20_000 }]);
      holds.bind([row({ operationId: "read-1", operationClass: "model-review", reservedMicros: 700, maximumMicros: quote })]);
      expect({ quote, cap: holds.capOf("read-1") }).toEqual({ quote, cap: 20_000 });
    }
    const holds = new PaidHolds();
    holds.arm([{ operationClass: "shot-still", capMicros: 5_530 }, { operationClass: "shot-video", capMicros: 755_000 }]);
    const still = row({ operationId: "still-1", operationClass: "shot-still", reservedMicros: 1_000, maximumMicros: 1_000 });
    expect(holds.totals([still])).toEqual({ spentMicros: 0, heldMicros: 2_000 + 755_000 });
  });

  test("a bound outlives its step, and a settlement above it is what the run flags", () => {
    const holds = new PaidHolds();
    holds.arm([{ operationClass: "model-review", capMicros: 20_000 }]);
    const read = settled("read-1", 1_600, { operationClass: "model-review", maximumMicros: 700 });
    holds.retire([read]);
    expect(holds.capOf("read-1")).toBe(1_400);
    expect(read.settledMicros ?? 0).toBeGreaterThan(holds.capOf("read-1") ?? Number.POSITIVE_INFINITY);
    expect(holds.totals([read])).toEqual({ spentMicros: 1_600, heldMicros: 0 });
  });

  test("two requests of one class are each bound by their own quote, in the order they were armed", () => {
    const holds = new PaidHolds();
    holds.arm([{ operationClass: "model-review", capMicros: 20_000 }, { operationClass: "model-review", capMicros: 20_000 }]);
    const rows = [
      row({ operationId: "r1", operationClass: "model-review", reservedMicros: 700, maximumMicros: 700 }),
      row({ operationId: "r2", operationClass: "model-review", reservedMicros: 4_700, maximumMicros: 4_700 }),
    ];
    expect(holds.totals(rows)).toEqual({ spentMicros: 0, heldMicros: 1_400 + 9_400 });
    expect([holds.capOf("r1"), holds.capOf("r2")]).toEqual([1_400, 9_400]);
  });
});

describe("a request that can cost money is covered only by the one operation in dispatch that the step armed and the studio quoted, going to its route's host", () => {
  const HOSTS: Readonly<Record<string, string>> = { "fal.flux": "fal.run", "kie.video": "api.kie.ai", "atlas.image": "api.atlascloud.ai" };
  const hostOf = (endpointId: string): string | null => HOSTS[endpointId] ?? null;
  const armed = (): PaidHolds => {
    const holds = new PaidHolds();
    holds.arm([{ operationClass: "poc-study", capMicros: 5_530 }]);
    return holds;
  };
  const dispatching = (extra: Partial<PaidHoldRow> = {}): PaidHoldRow => row({ operationId: "op-1", operationClass: "poc-study", endpointId: "fal.flux", state: "dispatching", reservedMicros: 2_765, maximumMicros: 2_765, ...extra });
  const refusal = (holds: PaidHolds, rows: readonly PaidHoldRow[], host = "fal.run"): string | null => holds.sendRefusal(rows, { host }, hostOf);

  test("covers the operation in dispatch that took an armed authorization, and binds its hold to the quote it was admitted at", () => {
    const holds = armed();
    expect(refusal(holds, [dispatching()])).toBeNull();
    expect(holds.capOf("op-1")).toBe(5_530);
    const small = armed();
    expect(refusal(small, [dispatching({ reservedMicros: 700, maximumMicros: 700 })])).toBeNull();
    expect(small.capOf("op-1")).toBe(1_400);
    // Rows that finished in an earlier step already hold their own authorizations, so they do not count against this one.
    const later = new PaidHolds();
    later.arm([{ operationClass: "poc-study", capMicros: 5_530 }]);
    const done = settled("done-1", 10, { operationClass: "poc-study" });
    later.retire([done]);
    later.arm([{ operationClass: "poc-study", capMicros: 5_530 }]);
    expect(refusal(later, [done, dispatching()])).toBeNull();
    expect(later.capOf("done-1")).toBe(5_530);
  });

  test("refuses when nothing is in dispatch: a reserved, acknowledged, finished, unknown or unsubmitted operation, or none at all, covers no send", () => {
    expect(refusal(armed(), [])).toBe("the studio has admitted no request in dispatch, so no quote or reservation covers this one");
    for (const state of ["reserved", "acknowledged", "result_ready", "settled", "unknown", "not_submitted"] as const) {
      expect({ state, refusal: refusal(armed(), [dispatching({ state })]) }).toEqual({ state, refusal: "the studio has admitted no request in dispatch, so no quote or reservation covers this one" });
    }
  });

  test("refuses when two are in dispatch, since this one cannot be told from the other", () => {
    expect(refusal(armed(), [dispatching(), dispatching({ operationId: "op-2" })])).toBe("2 requests are in dispatch at once, so this one cannot be told from the others");
  });

  test("refuses an operation the step never armed: another class, or an authorization retired when its step ended", () => {
    const other = armed();
    expect(refusal(other, [dispatching({ operationClass: "sound-effect" })])).toBe("op-1 is not a request this step armed an authorization for");
    expect(other.capOf("op-1")).toBeNull();
    // A step that ended with its request still queued drops that authorization, so the request a later pass admits is not covered.
    const retired = armed();
    retired.retire([]);
    expect(refusal(retired, [dispatching()])).toBe("op-1 is not a request this step armed an authorization for");
    // An authorization that another row already took does not cover a second row of its class.
    const taken = armed();
    expect(refusal(taken, [dispatching()])).toBeNull();
    expect(refusal(taken, [settled("op-1", 5, { operationClass: "poc-study", endpointId: "fal.flux" }), dispatching({ operationId: "op-9" })])).toBe("op-9 is not a request this step armed an authorization for");
  });

  test("refuses an operation the studio bound no quote for: none, zero, negative, fractional or not a number", () => {
    for (const maximumMicros of [0, -5, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect({ maximumMicros, refusal: refusal(armed(), [dispatching({ maximumMicros })]) }).toEqual({ maximumMicros, refusal: "the studio bound no quote for op-1" });
    }
  });

  test("refuses a request to another vendor than the operation's route names, and an operation whose route this run does not know", () => {
    expect(refusal(armed(), [dispatching()], "api.kie.ai")).toBe("a request to api.kie.ai is not the one op-1 sends: its route goes to fal.run");
    for (const host of ["api.atlascloud.ai", "queue.fal.run", "fal.run.evil.example", "FAL.RUN", ""]) {
      expect({ host, refused: refusal(armed(), [dispatching()], host) !== null }).toEqual({ host, refused: true });
    }
    expect(refusal(armed(), [dispatching({ endpointId: "fal.unheard-of" })])).toBe("the route fal.unheard-of of op-1 names no vendor host this run knows");
    expect(refusal(armed(), [dispatching({ endpointId: "atlas.image" })], "api.atlascloud.ai")).toBeNull();
  });
});
