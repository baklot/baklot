/**
 * The immutable policy of a proof-marked account (SR1-PROOF-SPEND-CAPS, SR1-PROOF-KEY-PROVENANCE). An account carries the
 * operator-proof marker only when the operator route created it, and the deployed proof spends real money on it. Its
 * ceilings are code, not settings: no limits form, owner act or route changes them, so the proof owner, who holds a passkey
 * and can set any production budget or class cap the owner may set, still cannot raise them. They are checked inside the
 * transaction that reserves a paid operation (OperationRepository.beginOperation, the one place every studio provider
 * operation is admitted), so a request over a ceiling reserves nothing and sends nothing. The vendors' own spend limits stay
 * in place beside them.
 *
 * The ceilings are A1's (the README's 2026-11-12 decision, amended 2026-11-17) and Q3's:
 * - a request: at most the ceiling of its class, and only a class that has one. Q3's change-interpretation cap, 100,000
 *   micro-USD, is twice the quote that class is expected to carry, and it is the only paid class the deployed proof runs.
 *   Any other class is refused on a proof account until a decision names its ceiling, twice its expected quote;
 * - a run, which is one production: spent plus reserved never passes $15, the whole-run allocation A1 names for the paid
 *   routes;
 * - the account: spent plus reserved over every production and freeform asset never passes $100, A1's total.
 *
 * A provider key is spent on only when this account's proof saved it in the proof session that is still live: the key route
 * records each key an operator session saves, against that session, and admission refuses a credential revision with no such
 * record. A key already active on the account, saved in an earlier run or reached any other way, buys nothing.
 */
import type { OperationClass } from "../../../../core/src/operation-classes.ts";
import { productionBudgetPath, type Budget } from "../budget-state.ts";
import { StateConflict, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { STUDIO_CHECKS_PRODUCTION_ID, STUDIO_LIBRARY_PRODUCTION_ID } from "./library.ts";
import { studioAccountSpend } from "./spend.ts";

/** A request's ceiling by class, in micro-USD. A class with no entry is refused on a proof account. */
export const STUDIO_PROOF_REQUEST_CEILING_MICROS: Readonly<Partial<Record<OperationClass, number>>> = {
  "change-interpretation": 100_000,
};
/** One run, which is one production: its spent and reserved micro-USD never pass this. */
export const STUDIO_PROOF_RUN_CEILING_MICROS = 15_000_000;
/** Every paid proof task together: the account's spent and reserved micro-USD never pass this. */
export const STUDIO_PROOF_ACCOUNT_CEILING_MICROS = 100_000_000;

/** The refusal each rule gives. A refused reservation carries one of these as its reason. */
export const STUDIO_PROOF_REFUSALS = {
  class: "proof policy: this operation class has no request ceiling on a proof account",
  request: "proof policy: the request ceiling is exceeded",
  run: "proof policy: the run ceiling is exceeded",
  account: "proof policy: the account ceiling is exceeded",
  key: "proof policy: the provider key was not saved by the live proof session",
} as const;

/** The record of a provider key an operator session saved: which revision, and the digest of the session that saved it. */
export interface StudioProofKeyRecord {
  readonly format: "studio-proof-key-v1";
  readonly provider: string;
  readonly revision: number;
  readonly session: string;
  readonly savedAt: number;
}

export function studioProofKeyPath(accountId: string, provider: string): string {
  return `studioProofKeys/${accountId}-${provider}`;
}

export interface StudioProofAdmission {
  readonly accountId: string;
  readonly productionId: string;
  readonly operationClass: OperationClass | undefined;
  readonly provider: string;
  readonly credentialRevision: number;
  readonly maximumMicros: number;
  readonly now: number;
}

interface SessionRead {
  readonly accountId?: unknown;
  readonly origin?: unknown;
  readonly expiresAt?: unknown;
}

/**
 * Refuses a paid operation outside the proof policy, and returns for every account that carries no proof marker. Call it
 * after every other read of the admission and before its first write: it only reads.
 */
export async function assertStudioProofAdmission(tx: StateTransaction, input: StudioProofAdmission): Promise<void> {
  const account = await tx.get<{ readonly proof?: unknown }>(`studioAccounts/${input.accountId}`);
  if (account === null || typeof account !== "object" || account.proof === undefined) return;

  const ceiling = input.operationClass === undefined ? undefined : STUDIO_PROOF_REQUEST_CEILING_MICROS[input.operationClass];
  if (ceiling === undefined) throw new StateConflict(STUDIO_PROOF_REFUSALS.class);
  if (input.maximumMicros > ceiling) throw new StateConflict(STUDIO_PROOF_REFUSALS.request);

  if (input.productionId !== STUDIO_LIBRARY_PRODUCTION_ID && input.productionId !== STUDIO_CHECKS_PRODUCTION_ID) {
    const budget = await tx.get<Budget>(productionBudgetPath(input.accountId, input.productionId));
    const used = budget === null ? 0 : budget.spentMicros + budget.reservedMicros;
    if (used + input.maximumMicros > STUDIO_PROOF_RUN_CEILING_MICROS) throw new StateConflict(STUDIO_PROOF_REFUSALS.run);
  }

  const snapshot: StateDatabase = {
    get: <V>(path: string) => tx.get<V>(path),
    transaction: (body) => body(tx),
    listActions: async () => {
      throw new StateConflict("actions are not listed inside a proof admission");
    },
  };
  const spend = await studioAccountSpend(snapshot, input.accountId, input.now);
  if (spend.spentMicros + spend.reservedMicros + input.maximumMicros > STUDIO_PROOF_ACCOUNT_CEILING_MICROS) throw new StateConflict(STUDIO_PROOF_REFUSALS.account);

  const key = await tx.get<StudioProofKeyRecord>(studioProofKeyPath(input.accountId, input.provider));
  if (key === null || key.format !== "studio-proof-key-v1" || key.revision !== input.credentialRevision || typeof key.session !== "string") {
    throw new StateConflict(STUDIO_PROOF_REFUSALS.key);
  }
  const session = await tx.get<SessionRead>(`studioSessions/${key.session}`);
  if (session === null || session.accountId !== input.accountId || session.origin !== "operator" || typeof session.expiresAt !== "number" || input.now >= session.expiresAt) {
    throw new StateConflict(STUDIO_PROOF_REFUSALS.key);
  }
}
