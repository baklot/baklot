import { expect, test } from "bun:test";
import { runWorkContinuation } from "../proof/fixtures/work-continuation.ts";
import { testBundleDirectory } from "./bundle.ts";

test("a finished candidate render makes its review read eligible", async () => {
  const result = await runWorkContinuation({ bundleDir: await testBundleDirectory() });
  expect(result.workState).toBe("done");
  expect(result.render?.state).toBe("finished");
  expect(result.render?.outcome?.status).toBe("ok");
  expect(result.eligibleRead).not.toBeNull();
  expect(result.eligibleRead?.subject).toBe(result.candidateId);
  expect(result.googleReads).toBe(0);
  expect(result.renderClientCalls).toBe(0);
  expect(result.remoteConnects).toEqual([]);
}, 600_000);
