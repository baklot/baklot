import { describe, expect, test } from "bun:test";
import { RenderOrder } from "../web/render-order.ts";

describe("which stage render of a route may draw", () => {
  test("the render that began last may draw, and an earlier one that finishes after it may not", () => {
    const order = new RenderOrder();
    const route = new AbortController();
    const first = order.begin(route.signal);
    const second = order.begin(route.signal);
    expect(first?.current()).toBe(false);
    expect(second?.current()).toBe(true);
    // A third begins while the second is still reading: the second is now the stale one.
    const third = order.begin(route.signal);
    expect(second?.current()).toBe(false);
    expect(third?.current()).toBe(true);
  });

  test("a reload that was waiting on a request when the person left the page does nothing, and takes no turn from the page they are on", () => {
    const order = new RenderOrder();
    const stageA = new AbortController();
    const stageB = new AbortController();
    // The person is on stage A; a note's request is still in flight.
    const drawnA = order.begin(stageA.signal);
    expect(drawnA?.current()).toBe(true);
    // They go to stage B, which begins its render; the router aborts A's route.
    stageA.abort();
    const drawnB = order.begin(stageB.signal);
    expect(drawnB?.current()).toBe(true);
    // The request returns and A's reload runs with A's aborted signal: no turn at all, and B's render is still the one that draws.
    expect(order.begin(stageA.signal)).toBeNull();
    expect(drawnB?.current()).toBe(true);
    expect(drawnA?.current()).toBe(false);
  });

  test("a render that was reading when its route was left may not draw", () => {
    const order = new RenderOrder();
    const route = new AbortController();
    const turn = order.begin(route.signal);
    expect(turn?.current()).toBe(true);
    route.abort();
    expect(turn?.current()).toBe(false);
  });

  test("renders of two routes do not order each other", () => {
    const order = new RenderOrder();
    const one = new AbortController();
    const other = new AbortController();
    const first = order.begin(one.signal);
    order.begin(other.signal);
    order.begin(other.signal);
    expect(first?.current()).toBe(true);
  });
});
