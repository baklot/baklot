import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { OperationClass } from "../../../core/src/operation-classes.ts";
import { fundBudget } from "./funding.ts";
import { BudgetRepository, productionBudgetPath, reservationPath, type Budget, type Reservation } from "../../src/hosted/budget-state.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { appendOperationLedgerEntry, readOperationLedger } from "../../src/hosted/operation-ledger.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, operationTransportDigest, OperationRepository, type OperationAuthority } from "../../src/hosted/operation-state.ts";
import { hostedActionPath, ProductionRepository, type Action, type Lease } from "../../src/hosted/production-state.ts";
import { STUDIO_PRODUCTION_INDEX_FORMAT, studioIndexPath } from "../../src/hosted/studio/production-index.ts";
import { STUDIO_CHECKS_PRODUCTION_ID, STUDIO_LIBRARY_PRODUCTION_ID } from "../../src/hosted/studio/library.ts";
import {
  STUDIO_PROOF_ACCOUNT_CEILING_MICROS,
  STUDIO_PROOF_REFUSALS,
  STUDIO_PROOF_REQUEST_CEILING_MICROS,
  STUDIO_PROOF_RUN_CEILING_MICROS,
  studioProofKeyPath,
  type StudioProofKeyRecord,
} from "../../src/hosted/studio/proof-policy.ts";

/**
 * SR1-PROOF-SPEND-CAPS and the server half of SR1-PROOF-KEY-PROVENANCE, proven where they bind: the transaction that admits a
 * paid operation (OperationRepository.beginOperation). Every case gives the account an owner who has raised its production
 * budget far past any ceiling, which is what the proof owner can do through the limits form, and then asks for an admission.
 */

const ACCOUNT = "account";
const PRODUCTION = "film";
const OTHER_PRODUCTION = "other-film";
const NOW = 1_000;
const SESSION_TOKEN = "ab".repeat(32);
const SESSION_DIGEST = createHash("sha256").update(SESSION_TOKEN).digest("hex");
const STUDIO_STATE = { hostedAdmission: "studio-v1", stateFormat: "studio-state-v1" };
const CLASS: OperationClass = "change-interpretation";
const RAISED_LIMIT = 1_000_000_000;
const AT = "2026-11-20T00:00:00.000Z";

interface Options {
  /** The account's marker. Absent means an ordinary account. */
  readonly proof?: boolean;
  readonly operationClass?: OperationClass;
  readonly maximum?: number;
  /** What this production has already spent. */
  readonly spent?: number;
  /** What another production of the same account has already spent. */
  readonly otherSpent?: number;
  /** The provider key's provenance: saved by a live operator session (default for a proof account), or one of the ways it can fail. */
  readonly key?: "saved" | "absent" | "other-revision" | "no-session" | "expired-session" | "other-account-session" | "ordinary-session";
}

async function fixture(options: Options = {}) {
  const db = new MemoryStateDatabase();
  const productions = new ProductionRepository(db, ACCOUNT, { clock: () => NOW, maxClockSkewMs: 0 });
  await productions.create(PRODUCTION, STUDIO_STATE);
  const budget = new BudgetRepository(db, ACCOUNT);
  await budget.createProductionBudget(PRODUCTION, RAISED_LIMIT);
  if (options.otherSpent !== undefined) {
    await productions.create(OTHER_PRODUCTION, STUDIO_STATE);
    await budget.createProductionBudget(OTHER_PRODUCTION, RAISED_LIMIT);
  }
  const lease: Lease = { actionId: "action", productionId: PRODUCTION, owner: "worker", claimId: "claim", epoch: 1, expiresAtMs: 100_000 };
  const spendBudgetId = await fundBudget(db, { accountId: ACCOUNT, productionId: PRODUCTION }, "proof-policy", RAISED_LIMIT);
  const action: Action = {
    id: lease.actionId, productionId: PRODUCTION, kind: "studio.generate", paid: false, spendBudgetId,
    payload: { format: "studio-generate-action-v1", mode: "transform", logicalStepId: "original", inputDigest: `sha256:${"a".repeat(64)}` },
    fingerprint: "fingerprint", status: "running", epoch: lease.epoch, owner: lease.owner, claimId: lease.claimId,
    expiresAtMs: lease.expiresAtMs, createdAtMs: NOW, updatedAtMs: NOW, result: null,
  };
  const key = options.key ?? "saved";
  await db.transaction(async (tx) => {
    tx.create(hostedActionPath(ACCOUNT, action.id), action);
    tx.create(hostedActionOperationIndexPath(ACCOUNT, action.id), emptyActionOperationIndex(PRODUCTION, action.id));
    tx.create(studioIndexPath(ACCOUNT), {
      format: STUDIO_PRODUCTION_INDEX_FORMAT,
      productions: [{ productionId: PRODUCTION, createdAt: AT }, ...(options.otherSpent === undefined ? [] : [{ productionId: OTHER_PRODUCTION, createdAt: AT }])],
    });
    if (options.proof === true) {
      tx.create(`studioAccounts/${ACCOUNT}`, { format: "studio-account-v1", email: "proof@example.test", createdAt: NOW, proof: { kind: "operator-proof", email: "proof@example.test" } });
      if (key !== "absent") {
        tx.create<StudioProofKeyRecord>(studioProofKeyPath(ACCOUNT, "openai"), {
          format: "studio-proof-key-v1", provider: "openai", revision: key === "other-revision" ? 2 : 1,
          session: key === "no-session" ? "cd".repeat(32) : SESSION_DIGEST, savedAt: NOW,
        });
        if (key !== "no-session") {
          tx.create(`studioSessions/${SESSION_DIGEST}`, {
            format: "studio-session-v1", accountId: key === "other-account-session" ? "someone-else" : ACCOUNT, email: "proof@example.test",
            origin: key === "ordinary-session" ? "email_code" : "operator", createdAt: NOW, expiresAt: key === "expired-session" ? NOW : NOW + 1_800_000,
          });
        }
      }
    }
  });
  const setSpent = async (productionId: string, spentMicros: number) => {
    await db.transaction(async (tx) => {
      const path = productionBudgetPath(ACCOUNT, productionId);
      const current = await tx.get<Budget>(path);
      tx.set(path, { ...current!, spentMicros, revision: 1 });
    });
  };
  if (options.spent !== undefined) await setSpent(PRODUCTION, options.spent);
  if (options.otherSpent !== undefined) await setSpent(OTHER_PRODUCTION, options.otherSpent);
  const transport = { endpointId: "test.model", url: "https://model.invalid/submit", method: "POST", bodyDigest: "body" };
  const authority: OperationAuthority = {
    quote: async () => ({
      operationClass: options.operationClass ?? CLASS, provider: "openai", model: "model", credentialRevision: 1, requestDigest: "request",
      quoteDigest: "quote", transportDigest: operationTransportDigest(transport), maximumMicros: options.maximum ?? 50_000,
    }),
    dispatch: async () => undefined,
    cost: async () => {
      throw new Error("settlement is not used here");
    },
  };
  const operations = new OperationRepository(db, ACCOUNT, { clock: () => NOW, maxClockSkewMs: 0, authority });
  const request = { productionId: PRODUCTION, expectedRevision: 0, lease, logicalStepId: "step-1", inputBindingDigest: "input" };
  const untouched = async () => {
    expect(await db.get<Budget>(productionBudgetPath(ACCOUNT, PRODUCTION))).toMatchObject({ reservedMicros: 0 });
    expect(await readOperationLedger(db, ACCOUNT, PRODUCTION)).toEqual([]);
  };
  return { db, operations, request, untouched };
}

describe("a proof-marked account's paid admission is held to immutable ceilings", () => {
  test("the ceilings are A1's and Q3's", () => {
    expect(STUDIO_PROOF_REQUEST_CEILING_MICROS).toEqual({ "change-interpretation": 100_000 });
    expect(STUDIO_PROOF_RUN_CEILING_MICROS).toBe(15_000_000);
    expect(STUDIO_PROOF_ACCOUNT_CEILING_MICROS).toBe(100_000_000);
  });

  test("an account with no proof marker is unaffected: a request over every proof ceiling is admitted under its own limits", async () => {
    const h = await fixture({ operationClass: "shot-video", maximum: 20_000_000, otherSpent: 95_000_000 });
    const { operation } = await h.operations.beginOperation(h.request);
    expect(operation.maximumMicros).toBe(20_000_000);
    expect(await h.db.get<Budget>(productionBudgetPath(ACCOUNT, PRODUCTION))).toMatchObject({ reservedMicros: 20_000_000 });
  });

  test("a proof account admits a request inside every ceiling and reserves it", async () => {
    const h = await fixture({ proof: true, maximum: STUDIO_PROOF_REQUEST_CEILING_MICROS[CLASS]!, spent: STUDIO_PROOF_RUN_CEILING_MICROS - 100_000, otherSpent: STUDIO_PROOF_ACCOUNT_CEILING_MICROS - STUDIO_PROOF_RUN_CEILING_MICROS + 100_000 - 100_000 });
    const { operation } = await h.operations.beginOperation(h.request);
    expect(operation.maximumMicros).toBe(100_000);
    expect(await h.db.get<Budget>(productionBudgetPath(ACCOUNT, PRODUCTION))).toMatchObject({ reservedMicros: 100_000 });
  });

  test("the request ceiling holds although the owner raised the production budget far above it", async () => {
    const h = await fixture({ proof: true, maximum: STUDIO_PROOF_REQUEST_CEILING_MICROS[CLASS]! + 1 });
    await expect(h.operations.beginOperation(h.request)).rejects.toThrow(STUDIO_PROOF_REFUSALS.request);
    await h.untouched();
  });

  test("a class with no proof ceiling is refused", async () => {
    const h = await fixture({ proof: true, operationClass: "shot-video", maximum: 1 });
    await expect(h.operations.beginOperation(h.request)).rejects.toThrow(STUDIO_PROOF_REFUSALS.class);
    await h.untouched();
  });

  test("the run ceiling holds: one production never passes $15 spent and reserved, whatever its budget says", async () => {
    const edge = await fixture({ proof: true, maximum: 50_000, spent: STUDIO_PROOF_RUN_CEILING_MICROS - 50_000 });
    expect((await edge.operations.beginOperation(edge.request)).operation.maximumMicros).toBe(50_000);
    // The admitted request is held, and a held amount counts against the run as spent does.
    await expect(edge.operations.beginOperation({ ...edge.request, logicalStepId: "step-2" })).rejects.toThrow(STUDIO_PROOF_REFUSALS.run);
    const over = await fixture({ proof: true, maximum: 50_000, spent: STUDIO_PROOF_RUN_CEILING_MICROS - 49_999 });
    await expect(over.operations.beginOperation(over.request)).rejects.toThrow(STUDIO_PROOF_REFUSALS.run);
    await over.untouched();
  });

  test("the account ceiling holds: every production together never passes $100 spent and reserved", async () => {
    const edge = await fixture({ proof: true, maximum: 50_000, otherSpent: STUDIO_PROOF_ACCOUNT_CEILING_MICROS - 50_000 });
    expect((await edge.operations.beginOperation(edge.request)).operation.maximumMicros).toBe(50_000);
    const over = await fixture({ proof: true, maximum: 50_000, otherSpent: STUDIO_PROOF_ACCOUNT_CEILING_MICROS - 49_999 });
    await expect(over.operations.beginOperation(over.request)).rejects.toThrow(STUDIO_PROOF_REFUSALS.account);
    await over.untouched();
  });

  test("the account ceiling counts what the shared library and the checks address hold, which no production budget records", async () => {
    for (const held of [STUDIO_LIBRARY_PRODUCTION_ID, STUDIO_CHECKS_PRODUCTION_ID]) {
      const hold = async (db: MemoryStateDatabase, micros: number) => {
        await db.transaction(async (tx) => {
          const appended = await appendOperationLedgerEntry(tx, ACCOUNT, held, { operationId: `${held}-operation`, actionId: `${held}-action`, operationClass: "poc-study", stationId: null, createdAtMs: NOW });
          appended.commit();
          tx.create<Reservation>(reservationPath(ACCOUNT, `${held}-operation`), {
            actionId: `${held}-operation`, productionId: held, maximumMicros: micros, status: "reserved", actualMicros: null, settlementEvidence: null, accounting: { schema: 1, basis: "pending" },
          });
        });
      };
      const edge = await fixture({ proof: true, maximum: 50_000 });
      await hold(edge.db, STUDIO_PROOF_ACCOUNT_CEILING_MICROS - 50_000);
      expect({ held, maximum: (await edge.operations.beginOperation(edge.request)).operation.maximumMicros }).toEqual({ held, maximum: 50_000 });
      const over = await fixture({ proof: true, maximum: 50_000 });
      await hold(over.db, STUDIO_PROOF_ACCOUNT_CEILING_MICROS - 49_999);
      await expect(over.operations.beginOperation(over.request)).rejects.toThrow(STUDIO_PROOF_REFUSALS.account);
      await over.untouched();
    }
  });

  test("the reservation of an admitted request counts against the account at the next admission", async () => {
    const h = await fixture({ proof: true, maximum: 100_000, otherSpent: STUDIO_PROOF_ACCOUNT_CEILING_MICROS - 150_000 });
    expect((await h.operations.beginOperation(h.request)).operation.maximumMicros).toBe(100_000);
    await expect(h.operations.beginOperation({ ...h.request, logicalStepId: "step-2" })).rejects.toThrow(STUDIO_PROOF_REFUSALS.account);
  });
});

describe("a proof account's paid admission needs a key its live operator session saved (SR1-PROOF-KEY-PROVENANCE)", () => {
  test("a key saved by the live operator session is admitted", async () => {
    const h = await fixture({ proof: true });
    expect((await h.operations.beginOperation(h.request)).operation.provider).toBe("openai");
  });

  const refusals: readonly (readonly [string, NonNullable<Options["key"]>])[] = [
    ["a key already active on the account, with no record of how it was saved", "absent"],
    ["a record for another revision of the key", "other-revision"],
    ["a record whose session no longer exists", "no-session"],
    ["a record whose session has expired or was signed out", "expired-session"],
    ["a record whose session belongs to another account", "other-account-session"],
    ["a record whose session is not an operator session", "ordinary-session"],
  ];
  for (const [name, key] of refusals) {
    test(`${name} is refused`, async () => {
      const h = await fixture({ proof: true, key });
      await expect(h.operations.beginOperation(h.request)).rejects.toThrow(STUDIO_PROOF_REFUSALS.key);
      await h.untouched();
    });
  }
});
