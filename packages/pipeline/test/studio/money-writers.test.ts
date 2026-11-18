import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

/**
 * Source guard for the engine's money writers (studio-application phase E, L54). Only budget-state.ts (the budget paths and
 * the accounting writers) and owner-acts.ts may write a budget limit or the operation class caps document. A state write is
 * a `tx.set` or `tx.create` call; a Map's `.set` is not one.
 */

const PACKAGES = resolve(import.meta.dir, "../../..");

const WRITERS: Record<string, true> = {
  "pipeline/src/hosted/budget-state.ts": true,
  "pipeline/src/hosted/studio/owner-acts.ts": true,
};

/**
 * Commission creates the production budget with the limit it is given. It may create that limit and may never set one.
 * That departs from L45, which commissions at zero; the report names it for the lead to decide.
 */
const COMMISSION_CREATE: Record<string, true> = { "pipeline/src/hosted/studio/production.ts": true };

const LIMIT_KEY = /\blimitMicros\s*:/;
const CAPS_DOCUMENT = /settings\/operation-classes|operationClassSettingsPath\(/;
const STATE_WRITE = /\btx\.(set|create)\(/;
const BUDGET_SET = /\btx\.set\([^)]*udget/;

/** The reasons a source file writes money it may not write. Empty when it writes none. */
export function moneyWriteReasons(relativePath: string, source: string): string[] {
  if (WRITERS[relativePath] === true) return [];
  const writes = STATE_WRITE.test(source);
  const reasons: string[] = [];
  const commissionCreatesOnly = COMMISSION_CREATE[relativePath] === true && !BUDGET_SET.test(source);
  if (LIMIT_KEY.test(source) && writes && !commissionCreatesOnly) reasons.push("writes limitMicros");
  if (CAPS_DOCUMENT.test(source) && writes) reasons.push("writes the operation class caps document");
  return reasons;
}

/** Fence access to the fee decision preparers and the canonical fee-record path. */
function feeDecisionReasons(relativePath: string, source: string): string[] {
  const reasons: string[] = [];
  const feeModule = relativePath === "pipeline/src/hosted/studio/asset-fees.ts";
  const feePathModule = relativePath === "pipeline/src/hosted/studio/asset-fee-record.ts";
  if (!feeModule && relativePath !== "pipeline/src/hosted/studio/owner-acts.ts" && /\bprepareStudioAssetFee(?:Approval|Decline)InTransaction\b/.test(source)) reasons.push("accesses a fee decision preparer");
  if (!feeModule && !feePathModule && /\bstudioAssetFeePath\b/.test(source)) reasons.push("accesses the fee record path");
  return reasons;
}

function sourceFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return path.endsWith(".ts") ? [path] : [];
  });
}

function packageSources(): string[] {
  return readdirSync(PACKAGES).flatMap((pkg) => {
    const src = join(PACKAGES, pkg, "src");
    try {
      if (!statSync(src).isDirectory()) return [];
    } catch {
      return [];
    }
    return sourceFiles(src).map((file) => relative(PACKAGES, file).split("\\").join("/"));
  });
}

describe("money writers: source guard", () => {
  test("no source file outside budget-state.ts and owner-acts.ts writes a budget limit or the caps document", () => {
    const files = packageSources();
    expect(files.length).toBeGreaterThan(50);
    const flagged = files.flatMap((file) => moneyWriteReasons(file, readFileSync(join(PACKAGES, file), "utf8")).map((reason) => `${file}: ${reason}`));
    expect(flagged).toEqual([]);
  });

  test("the guard fails a file that writes a limit or the caps document (negative control)", () => {
    expect(moneyWriteReasons("pipeline/src/hosted/rogue.ts", "await tx.set(path, { ...budget, limitMicros: 10_000 });")).toEqual(["writes limitMicros"]);
    expect(moneyWriteReasons("pipeline/src/hosted/rogue.ts", "tx.set(operationClassSettingsPath(accountId), document);")).toEqual(["writes the operation class caps document"]);
    expect(moneyWriteReasons("pipeline/src/hosted/rogue.ts", "const headroom = budget.limitMicros - budget.spentMicros;")).toEqual([]);
    expect(moneyWriteReasons("pipeline/src/hosted/rogue.ts", "const cache = new Map(); cache.set(key, value);")).toEqual([]);
  });

  test("the commission creates its budget but may not set one", () => {
    expect(moneyWriteReasons("pipeline/src/hosted/studio/production.ts", "const budget: Budget = { limitMicros: budgetLimitMicros };\ntx.create(budgetPath, budget);")).toEqual([]);
    expect(moneyWriteReasons("pipeline/src/hosted/studio/production.ts", "tx.set(budgetPath, { limitMicros: 1 });")).toEqual(["writes limitMicros"]);
  });

  test("only owner acts invoke the fee decision preparers and only fee modules address fee records", () => {
    const files = packageSources();
    const flagged = files.flatMap((file) => feeDecisionReasons(file, readFileSync(join(PACKAGES, file), "utf8")).map((reason) => `${file}: ${reason}`));
    expect(flagged).toEqual([]);
    expect(feeDecisionReasons("pipeline/src/hosted/rogue.ts", 'import { prepareStudioAssetFeeApprovalInTransaction as approve } from "./studio/asset-fees.ts";')).toEqual(["accesses a fee decision preparer"]);
    expect(feeDecisionReasons("pipeline/src/hosted/rogue.ts", "tx.set(studioAssetFeePath(accountId, actionId), forged);")).toEqual(["accesses the fee record path"]);
    expect(feeDecisionReasons("pipeline/src/hosted/studio/owner-acts.ts", "prepareStudioAssetFeeDeclineInTransaction(tx, accountId, decision);")).toEqual([]);
  });
});
