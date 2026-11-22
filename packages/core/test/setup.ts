/**
 * Global test setup for backlot deterministic test suite.
 *
 * Replaces globalThis.fetch with a function that throws whenever network
 * access is attempted, naming the offending URL.
 *
 * When BACKLOT_TEST_LIVE=1 is explicitly set (by `bun run test:live`),
 * the network guard is bypassed so live tests can contact vendor APIs.
 */
import "./loopback-fetch.ts";
import { beforeEach } from "bun:test";
import { enterSpendGrant, grantTestSpend } from "../src/spend-authority.ts";

function extractUrl(input: RequestInfo | URL): string {
 if (typeof input === "string") return input;
 if (input instanceof URL) return input.toString();
 if (typeof (input as Request).url === "string") return (input as Request).url;
 return String(input);
}

const isLiveSuite = Boolean(process.env["BACKLOT_TEST_LIVE"]);

if (!isLiveSuite) {
 const prohibitedFetch = (
  input: RequestInfo | URL,
  _init?: RequestInit
 ): Promise<Response> => {
  const url = extractUrl(input);
  throw new Error(
   `Network access prohibited in deterministic test suite: fetch('${url}')`
  );
 };
 globalThis.fetch = prohibitedFetch as typeof fetch;
 (globalThis as Record<string, unknown>)["__BACKLOT_DETERMINISTIC_FETCH_GUARD__"] = true;
 (globalThis as Record<symbol, unknown>)[Symbol.for("backlot.deterministic-fetch-guard")] = true;
 beforeEach(() => {
  enterSpendGrant(grantTestSpend());
 });
}
