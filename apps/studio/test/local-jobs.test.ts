import { describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { withArtifactScope } from "../../../packages/core/src/gcs-store.ts";
import { createCloudRunJobDispatcher } from "../../../packages/bridge/src/cloud-run-job.ts";
import type { StudioAgentLaunchPermit } from "../../../packages/pipeline/src/hosted/studio/agent-ports.ts";
import { readDeployedJobConfig } from "../server/config.ts";
import { STUDIO_APP_DEPS_PARITY, STUDIO_INTENDED_DIFFERENCES, STUDIO_JOB_PORTS, STUDIO_LOCAL_OPTIONS, STUDIO_PROCESS_ENV_UNUSED, STUDIO_WORK_OPTIONS_PARITY, STUDIO_WORK_RUNTIME_PARITY } from "../server/composition.ts";
import { readEditorialContinuationSettings, readStudioEditorialAssemblyUrl } from "../server/editorial-job.ts";
import { localEditorialInjection, localJobEnv, localWorkDispatcher, type LocalWorkDispatcher } from "../server/local-jobs.ts";
import { startStudioLocalStack } from "../server/local-stack.ts";
import { testBundleDirectory } from "./bundle.ts";
import { readStudioMediaJobEnvironment } from "../server/media-job.ts";
import * as workMain from "../server/work-main.ts";
import { studioWorkJobPorts } from "../server/work-main.ts";
import { testDeps } from "./support.ts";
import { localStudioMediaRuntime } from "../server/media-runtime.ts";
import type { StudioServerDeps } from "../server/deps.ts";
import * as editorialJob from "../server/editorial-job.ts";

const ADDRESS = { accountId: "local-jobs", productionId: "production-1" };
const HOLD = "12345678-1234-4123-8123-123456789abc";

function permit(epoch: string | null, overrides: Partial<StudioAgentLaunchPermit> = {}): StudioAgentLaunchPermit {
  return { attemptId: "a".repeat(32), epoch, deadlineMs: Date.now() + 60_000, now: () => Date.now(), authorize: async () => undefined, ...overrides };
}

/** The arguments the deployed dispatcher sends for one permit, read from the request it makes. */
async function deployedArguments(launch: StudioAgentLaunchPermit): Promise<string[]> {
  let sent: string[] | undefined;
  await createCloudRunJobDispatcher({
    job: "projects/studio-test/locations/us-central1/jobs/studio-work",
    getAccessToken: async () => "token",
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { overrides: { containerOverrides: { args: string[] }[] } };
      sent = body.overrides.containerOverrides[0]!.args;
      return new Response("{}", { status: 200 });
    },
  }).dispatch(ADDRESS, launch);
  if (sent === undefined) throw new Error("the deployed dispatcher sent nothing");
  return sent;
}

/** A stack's deps with the media and editorial ports a work job's injection is made of. */
function workDeps(): StudioServerDeps {
  const base = testDeps();
  return { ...base, media: localStudioMediaRuntime(base), editorial: { worker: null, jobs: { async start() { return true; } } } };
}

describe("the local work dispatcher", () => {
  test("starts the work job entry with the arguments the deployed dispatcher sends for the same permit", async () => {
    const entry = spyOn(workMain, "startDeployedWork").mockResolvedValue(undefined);
    try {
      const dispatcher = localWorkDispatcher(workDeps);
      for (const epoch of [null, HOLD]) {
        entry.mockClear();
        const launch = permit(epoch);
        await dispatcher.dispatch(ADDRESS, launch);
        await dispatcher.settled();
        expect(entry).toHaveBeenCalledTimes(1);
        expect(entry.mock.calls[0]![1]).toEqual(await deployedArguments(launch));
      }
    } finally {
      entry.mockRestore();
    }
  });

  test("checks the permit at the send edge, as the deployed dispatcher does, and starts nothing when it is refused", async () => {
    const entry = spyOn(workMain, "startDeployedWork").mockResolvedValue(undefined);
    try {
      const dispatcher = localWorkDispatcher(workDeps);
      await expect(dispatcher.dispatch(ADDRESS, permit(null, { authorize: async () => { throw new Error("permit unavailable"); } }))).rejects.toThrow("permit unavailable");
      await expect(dispatcher.dispatch(ADDRESS, permit(null, { deadlineMs: 1_000, now: () => 1_000 }))).rejects.toThrow("expired");
      await dispatcher.settled();
      expect(entry).not.toHaveBeenCalled();
    } finally {
      entry.mockRestore();
    }
  });
});

describe("the local job environment", () => {
  test("is read by the readers each deployed job entry runs, and names the same groups the deployed environment does", () => {
    const mail = { from: "Studio <sign-in@example.com>", apiKey: "captured" };
    for (const process of ["studio-work", "studio-editorial", "studio-delivery"] as const) {
      const env = localJobEnv({ deps: testDeps({ mail }) }, process, "runner-1");
      expect(studioWorkJobPorts(readDeployedJobConfig(env))).toEqual({ work: true, media: true, delivery: true, editorial: true, mail: true });
      expect(readStudioMediaJobEnvironment(env).runner).toBe("runner-1");
      expect(readStudioEditorialAssemblyUrl(env)).toBe("https://assembly.local.test");
      expect(readEditorialContinuationSettings(env).editorial).toEqual({ region: "local", job: "studio-editorial" });
    }
  });

  test("composition inventory includes each configured work-job service", () => {
    const env = localJobEnv({ deps: testDeps({ mail: { from: "a@example.com", apiKey: "k" } }) }, "studio-work");
    const ports = studioWorkJobPorts(readDeployedJobConfig(env));
    for (const [port, dependency] of [["work", "workDispatcher"], ["media", "media"], ["delivery", "delivery"], ["editorial", "editorial"], ["mail", "mail"]] as const) {
      expect(ports[port]).toBe(true);
      expect(STUDIO_JOB_PORTS["studio-work"]).toContain(dependency);
    }
  });

  test("missing hold writer inventory does not prevent job configuration", () => {
    const env = localJobEnv({ deps: testDeps() }, "studio-work");
    delete env.STUDIO_HOLD_WRITER_INVENTORY;
    expect(readDeployedJobConfig(env).holdWriterInventory).toBeUndefined();
    expect(studioWorkJobPorts(readDeployedJobConfig(env)).delivery).toBe(true);
  });


  test("composition explanations cite existing engine sources", () => {
    const parity = [STUDIO_APP_DEPS_PARITY, STUDIO_WORK_OPTIONS_PARITY, STUDIO_WORK_RUNTIME_PARITY];
    const reasons = parity.flatMap((table) => Object.values(table).flatMap((row) => "reason" in row ? [row.reason] : []));
    reasons.push(...Object.values(STUDIO_LOCAL_OPTIONS).map((row) => row.reason), ...STUDIO_INTENDED_DIFFERENCES.map((row) => row.reason));
    for (const rows of Object.values(STUDIO_PROCESS_ENV_UNUSED)) reasons.push(...Object.values(rows));
    for (const reason of reasons) {
      const citations = [...reason.matchAll(/((?:apps|packages)\/[\w./-]+?\.ts)\b(?::(\d+)(?:-(\d+))?)?/g)];
      expect(citations.length, reason).toBeGreaterThan(0);
      for (const [, path, first, last] of citations) {
        const count = readFileSync(resolve(import.meta.dir, "../../..", path!), "utf8").split("\n").length;
        if (first !== undefined) expect(Number(first) >= 1 && Number(last ?? first) <= count, reason).toBe(true);
      }
    }
  });
  test("carries the mail group exactly when the stack has mail", () => {
    expect(studioWorkJobPorts(readDeployedJobConfig(localJobEnv({ deps: testDeps() }, "studio-work"))).mail).toBe(false);
    expect(studioWorkJobPorts(readDeployedJobConfig(localJobEnv({ deps: testDeps({ mail: { from: "a@example.com", apiKey: "k" } }) }, "studio-work"))).mail).toBe(true);
  });

  test("only identifies resources: every origin is a reserved test name", () => {
    const env = localJobEnv({ deps: testDeps() }, "studio-work");
    for (const key of ["STUDIO_PUBLIC_ORIGIN", "STUDIO_RENDER_URL", "STUDIO_INSPECTION_URL", "STUDIO_ASSEMBLY_URL"]) {
      expect(new URL(env[key]!).hostname.endsWith(".local.test"), key).toBe(true);
    }
  });
});

describe("the clients the local jobs run on", () => {
  test("the editorial job keeps its work port bound when the stack has no dispatcher of its own, and the port starts the work job in process", async () => {
    const entry = spyOn(workMain, "startDeployedWork").mockResolvedValue(undefined);
    try {
      // This is the stack the editorial lane runs on: no in-process work, so no dispatcher in its deps.
      const deps = workDeps();
      expect(deps.workDispatcher).toBeUndefined();
      const dispatcher = localEditorialInjection(deps).launchers?.work as LocalWorkDispatcher | undefined;
      expect(dispatcher).toBeDefined();
      // A render that finishes and queues claimable work asks this port: the send edge checks the permit, then the work job's entry runs here.
      await expect(dispatcher!.dispatch(ADDRESS, permit(null, { authorize: async () => { throw new Error("permit unavailable"); } }))).rejects.toThrow("permit unavailable");
      expect(entry).not.toHaveBeenCalled();
      const launch = permit(null);
      await dispatcher!.dispatch(ADDRESS, launch);
      await dispatcher!.settled();
      expect(entry).toHaveBeenCalledTimes(1);
      expect(entry.mock.calls[0]![1]).toEqual(await deployedArguments(launch));
    } finally {
      entry.mockRestore();
    }
  });

  test("a stack that has its own dispatcher hands the editorial job that one", () => {
    const deps = { ...workDeps(), workDispatcher: { async dispatch() { /* the stack's own */ } } };
    expect(localEditorialInjection(deps).launchers?.work).toBe(deps.workDispatcher);
  });

  test("a work job started after the caller's artifact scope has closed still runs its entry, in a scope of its own", async () => {
    let ran = false;
    const entry = spyOn(workMain, "startDeployedWork").mockImplementation(async () => {
      // The real entry opens a scope first, and a scope may not be opened under one that has closed.
      await withArtifactScope({ untilMs: Date.now() + 60_000 }, async () => { ran = true; });
    });
    try {
      const dispatcher = localWorkDispatcher(workDeps);
      // A render's follow-on: the dispatch is requested inside the render's scope, and its permit check finishes after that scope ends.
      const late = Promise.withResolvers<void>();
      await withArtifactScope({ untilMs: Date.now() + 60_000 }, async () => {
        setTimeout(() => { dispatcher.dispatch(ADDRESS, permit(null)).then(late.resolve, late.reject); }, 25);
      });
      await late.promise;
      await dispatcher.settled();
      expect(entry).toHaveBeenCalledTimes(1);
      expect(ran).toBe(true);
    } finally {
      entry.mockRestore();
    }
  });

  /** A started stack, closed exactly once from `finally` whatever the test did, with the one close promise the test may also wait on. */
  async function withStack(run: (local: Awaited<ReturnType<typeof startStudioLocalStack>>, close: () => Promise<void>) => Promise<void>): Promise<void> {
    const local = await startStudioLocalStack({ bundleDir: await testBundleDirectory(), inProcessWork: true });
    let closing: Promise<void> | undefined;
    const close = () => (closing ??= local.close());
    try {
      await run(local, close);
    } finally {
      await close();
    }
  }
  const turns = async () => { for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve)); };
  const renderTarget = (letter: string) => ({ accountId: ADDRESS.accountId, productionId: ADDRESS.productionId, renderId: `render_${letter.repeat(32)}` });

  test("closing the stack takes no new launch, waits for a job held open, and disposes the stores only after it", async () => {
    const barrier = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const entry = spyOn(workMain, "startDeployedWork").mockImplementation(async () => { entered.resolve(); await barrier.promise; });
    try {
      await withStack(async (local, close) => {
        // The checks store is really disposed: the spy records the call and goes through to it.
        const real = local.deps.checks!.store.dispose.bind(local.deps.checks!.store);
        const order: string[] = [];
        const dispose = spyOn(local.deps.checks!.store, "dispose").mockImplementation(() => { order.push("dispose"); return real(); });
        try {
          await local.work!.dispatch(ADDRESS, permit(null));
          await entered.promise;
          const closing = close().then(() => { order.push("closed"); });
          await turns();
          // The job is held open, so close is still waiting and nothing has been disposed.
          expect(order).toEqual([]);
          expect(dispose).not.toHaveBeenCalled();
          // A launch asked for while closing is refused, by the stack's dispatcher and by the editorial port.
          await expect(local.work!.dispatch(ADDRESS, permit(null))).rejects.toThrow("closing");
          expect(await local.deps.editorial!.jobs.start(renderTarget("a"))).toBe(false);
          expect(entry).toHaveBeenCalledTimes(1);
          barrier.resolve();
          await closing;
          expect(order).toEqual(["dispose", "closed"]);
        } finally {
          barrier.resolve();
          await close();
          dispose.mockRestore();
        }
      });
    } finally {
      barrier.resolve();
      entry.mockRestore();
    }
  }, 60_000);

  test("a launch held at its permit check when the stack closes is waited for, starts its job before close ends, and no launch after the seal starts one", async () => {
    const authorize = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const entry = spyOn(workMain, "startDeployedWork").mockImplementation(async () => { entered.resolve(); });
    try {
      await withStack(async (local, close) => {
        const order: string[] = [];
        const held = local.work!.dispatch(ADDRESS, permit(null, { authorize: async () => { order.push("authorizing"); await authorize.promise; } }));
        // Admitted before its first await: the launch is in the tracker while its permit is still being checked.
        await new Promise((resolve) => setImmediate(resolve));
        const closing = close().then(() => { order.push("closed"); });
        try {
          await turns();
          expect(order).toEqual(["authorizing"]);
          // After the seal: a launch is refused, and a render's continuation (an editorial start) takes no job.
          await expect(local.work!.dispatch(ADDRESS, permit(null))).rejects.toThrow("closing");
          expect(await local.deps.editorial!.jobs.start(renderTarget("b"))).toBe(false);
          authorize.resolve();
          await held;
          await closing;
          // The admitted launch ran its entry once, before close finished; nothing started after the seal.
          expect(entry).toHaveBeenCalledTimes(1);
          expect(order).toEqual(["authorizing", "closed"]);
        } finally {
          authorize.resolve();
          await held.catch(() => undefined);
          await close();
        }
      });
    } finally {
      authorize.resolve();
      entry.mockRestore();
    }
  }, 60_000);

  test("a render admitted before the seal is waited for through its whole run, and the same stack refuses the next one", async () => {
    const barrier = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const run = spyOn(editorialJob, "runStudioEditorialJob").mockImplementation(async () => { entered.resolve(); await barrier.promise; return 0; });
    try {
      await withStack(async (local, close) => {
        const order: string[] = [];
        try {
          expect(await local.deps.editorial!.jobs.start(renderTarget("c"))).toBe(true);
          await entered.promise;
          const closing = close().then(() => { order.push("closed"); });
          await turns();
          // The render is admitted and held open: close waits for it, and a second render is refused behind the seal.
          expect(order).toEqual([]);
          expect(await local.deps.editorial!.jobs.start(renderTarget("d"))).toBe(false);
          expect(run).toHaveBeenCalledTimes(1);
          barrier.resolve();
          await closing;
          expect(order).toEqual(["closed"]);
        } finally {
          barrier.resolve();
          await close();
        }
      });
    } finally {
      barrier.resolve();
      run.mockRestore();
    }
  }, 60_000);

  test("the work job's render tool port is served in process, not by the worker client with a Google credential", async () => {
    const entry = spyOn(workMain, "startDeployedWork").mockResolvedValue(undefined);
    try {
      const dispatcher = localWorkDispatcher(workDeps);
      await dispatcher.dispatch(ADDRESS, permit(null));
      await dispatcher.settled();
      const injection = entry.mock.calls[0]![2];
      expect(injection.renderTool).toBeDefined();
      // The environment still binds the port by its render URL; the injected client replaces how it is served, never whether.
      expect(readDeployedJobConfig(localJobEnv({ deps: workDeps() }, "studio-work")).work?.renderUrl).toBe("https://render.local.test");
    } finally {
      entry.mockRestore();
    }
  });
});
