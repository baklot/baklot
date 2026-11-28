/**
 * Which of a route's overlapping renders may draw. A page is drawn again for a live change, for a refused call, and for a reload, and each
 * reads before it draws, so two can be reading at once. The one that began last is the one the person waits on: an earlier one that finishes
 * after it must draw nothing, or it takes out what the later one put back (the words kept after a refused pin).
 *
 * The order belongs to the route (its `signal`, which the router aborts on navigation), not to the page as a whole: a render left over from a
 * route the person has left must neither draw nor count against the route they are on.
 */
export interface RenderTurn {
  /** Whether this render may still draw: its route is still the one shown, and no later render of that route has begun. */
  readonly current: () => boolean;
}

export class RenderOrder {
  private readonly latest = new WeakMap<AbortSignal, number>();

  /** The turn a render of the route `signal` takes, or null when the route has already been left: such a render does nothing at all. */
  begin(signal: AbortSignal): RenderTurn | null {
    if (signal.aborted) return null;
    const mine = (this.latest.get(signal) ?? 0) + 1;
    this.latest.set(signal, mine);
    return { current: () => !signal.aborted && this.latest.get(signal) === mine };
  }
}
