/** The pause before a failed delivery is tried again: a minute, doubling with each failure up to an hour. `failures` is the count before this one. */
export function studioJournalBackoffMs(failures: number): number {
 return Math.min(3_600_000, 60_000 * 2 ** Math.min(failures, 6));
}
