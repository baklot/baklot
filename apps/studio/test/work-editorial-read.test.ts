import { expect, test } from "bun:test";
import { observeEditorialJobs, runWorkContinuation } from "../proof/fixtures/work-continuation.ts";
import type { StudioServerDeps } from "../server/deps.ts";
import { localEditorialJobs } from "../server/editorial-jobs.ts";
import { testBundleDirectory } from "./bundle.ts";

test("the exact candidate job waits for its continuation, independent of other renders", async () => {
  const jobs = observeEditorialJobs();
  const target = { accountId: "account", productionId: "production", renderId: "render" };
  const candidate = Promise.withResolvers<void>();
  const other = Promise.withResolvers<void>();
  jobs.observer({ ...target, renderId: "other" }, other.promise);
  jobs.observer(target, candidate.promise);
  const completion = jobs.settled(target);
  let settled = false;
  void completion.then(() => { settled = true; }, () => { settled = true; });
  await Promise.resolve();
  expect(settled).toBe(false);
  candidate.resolve();
  const tick = Promise.withResolvers<void>();
  setImmediate(tick.resolve);
  await tick.promise;
  try {
    expect(settled).toBe(true);
  } finally {
    other.resolve();
  }
  await completion;
});

test("only the exact render's completion settles and its failure is propagated", async () => {
  const jobs = observeEditorialJobs();
  const target = { accountId: "account", productionId: "production", renderId: "render" };
  const pending = Promise.withResolvers<void>();
  jobs.observer({ ...target, productionId: "other" }, Promise.resolve());
  jobs.observer(target, pending.promise);
  const completion = jobs.settled(target);
  let settled = false;
  void completion.then(() => { settled = true; }, () => { settled = true; });
  await Promise.resolve();
  expect(settled).toBe(false);
  pending.reject(new Error("candidate job failed"));
  await expect(completion).rejects.toThrow("candidate job failed");
  expect(() => jobs.check(target)).toThrow("candidate job failed");
  await expect(jobs.settled({ ...target, accountId: "other" })).rejects.toThrow("No editorial job");
});

test("a local editorial launch exposes its job failure to the candidate waiter", async () => {
  const jobs = observeEditorialJobs();
  const target = { accountId: "account", productionId: "production", renderId: "render" };
  const deps = { config: { sourceRevision: "local" } } as unknown as StudioServerDeps;
  const launcher = localEditorialJobs(() => deps, undefined, jobs.observer);
  expect(await launcher.start(target)).toBe(true);
  await expect(jobs.settled(target)).rejects.toThrow("editorial runtime is unavailable");
});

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
