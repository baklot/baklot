import { AsyncLocalStorage } from "node:async_hooks";

/**
 * The send cutoff of a release refresh: the deadline after which an instrument may start no request, kept in an async context so the instrument
 * port can read it where it authorizes the send and the engine never hands it down through every instrument.
 *
 * The refresh's budget is cooperative. Its claim and its enqueue stop at the deadline, but a measurement that was already admitted would still send
 * its request to the inspection worker once the deadline had passed, a request whose result the finish would then refuse. `assertStudioSendCutoff`
 * runs at the last check before a send, so a request that was not started by the deadline is not started at all, and the refresh defers the check
 * (it releases its claim and records nothing). A request that has been sent is not stopped: the port's own deadline bounds it.
 *
 * Instrument modules are inside every release pin and must not import this file; the engine (loop.ts) and the process's measure port (apps/studio) do.
 */

/** The refresh's deadline passed before an instrument's request was sent: nothing was sent. */
export class StudioSendCutoff extends Error {
  constructor(message = "the release refresh's deadline passed before the request was sent") {
    super(message);
    this.name = "StudioSendCutoff";
  }
}

interface SendCutoff {
  readonly untilMs: number;
  readonly clock: () => number;
  /**
   * What the process must still hold at the last boundary before a request: the deploy generation still names it, and the refresh's claim is still its own. It runs
   * inside the port's consent transaction, so those reads are part of that transaction, and it throws `StudioSendCutoff` when one fails.
   */
  readonly admit?: (reader: { get<T>(path: string): Promise<T | null> }) => Promise<void>;
}

const cutoffs = new AsyncLocalStorage<SendCutoff>();

/** Runs `run` with the cutoff in force for everything it awaits. A run outside any cutoff (an ordinary advance, a resume wake) sends as it always did. */
export function withStudioSendCutoff<T>(cutoff: SendCutoff, run: () => Promise<T>): Promise<T> {
  return cutoffs.run(cutoff, run);
}

/** Throws `StudioSendCutoff` when a cutoff is in force and its clock has reached its deadline. Called immediately before a send, and nowhere else. */
export function assertStudioSendCutoff(): void {
  const cutoff = cutoffs.getStore();
  if (cutoff !== undefined && cutoff.clock() >= cutoff.untilMs) throw new StudioSendCutoff();
}

/** Runs the refresh's admission inside the consent transaction. A run outside any cutoff admits as it always did. */
export async function admitStudioSend(reader: { get<T>(path: string): Promise<T | null> }): Promise<void> {
  await cutoffs.getStore()?.admit?.(reader);
}
