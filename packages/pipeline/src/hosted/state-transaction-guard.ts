import { AsyncLocalStorage } from "node:async_hooks";

const transactionScope = new AsyncLocalStorage<boolean>();

/** Database adapters wrap every transaction callback with this guard. */
export function runStateTransactionBody<T>(body: () => Promise<T>): Promise<T> {
 if (transactionScope.getStore()) throw new Error("Nested hosted state transactions are forbidden");
 return transactionScope.run(true, body);
}

/** Large immutable preparation must never run during a retryable transaction. */
export function assertOutsideStateTransaction(): void {
 if (transactionScope.getStore()) throw new Error("Hosted state preparation is forbidden inside a transaction");
}
