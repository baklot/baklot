import { grantTestSpend, withSpendGrant } from "../../../../core/src/spend-authority.ts";
import type { Spend } from "./produce-flow.ts";

/**
 * A still send needs a spend grant. It is made in this setup file, the one kind of non-test file where `grantTestSpend(` may appear
 * (paid-endpoints.test.ts Rule f: tests and setup), so the production lane's world fixture re-exports it instead of calling it.
 */
export const spend: Spend = (run) => withSpendGrant(grantTestSpend(), run);
