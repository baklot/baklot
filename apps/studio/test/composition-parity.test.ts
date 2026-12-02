import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { MemoryGcsStorageDriver } from "../../../packages/core/src/gcs-driver.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import type { StudioAgentLaunchPermit } from "../../../packages/pipeline/src/hosted/studio/agent-ports.ts";
import type { StudioMediaLaunch } from "../../../packages/pipeline/src/hosted/studio/media-ports.ts";
import type { StudioReviewJobRuntime } from "../../../packages/pipeline/src/hosted/studio/review-media.ts";
import { closeServer, listenLoopback } from "./support.ts";
import { MASTER, RESEND } from "./deployed-env.ts";
import { testBundleDirectory } from "./bundle.ts";
import { envFromTerraform, PLATFORM_ENV, readTerraformTexts, terraformProcessEnv, terraformQuoteMaxAgeMs } from "../../../infra/studio/test/process-env.ts";
import {
  STUDIO_APP_DEPS_PARITY, STUDIO_INTENDED_DIFFERENCES, STUDIO_JOB_PORTS, STUDIO_LOCAL_OPTIONS, STUDIO_PROCESS_ENV_UNUSED, STUDIO_WORK_OPTIONS_PARITY,
  STUDIO_WORK_RUNTIME_PARITY, studioParityProblems, type StudioParity,
} from "../server/composition.ts";
import type { StudioServerDeps } from "../server/deps.ts";
import { localWorkDispatcher } from "../server/local-jobs.ts";
import { startStudioLocalStack, STUDIO_LOCAL_QUOTE_MAX_AGE_MS, type StudioLocalStack, type StudioLocalStackOptions } from "../server/local-stack.ts";
import { startDeployedStudio, type DeployedStudio } from "../server/main.ts";
import * as mediaJob from "../server/media-job.ts";
import { studioMediaJobRuntimeOf } from "../server/media-job.ts";
import { studioDeployedWorkOptions, type StudioWorkMountOptions } from "../server/runtime.ts";
import * as workMain from "../server/work-main.ts";
import type { DeployedWorkInjection } from "../server/work-main.ts";
import type { StudioWorkRuntime } from "../../../packages/pipeline/src/hosted/studio/work-index.ts";

const REPO = join(import.meta.dir, "../../..");
const ADDRESS = { accountId: "parity", productionId: "production-1" };
const MASTER_BYTES = Buffer.alloc(32, 7);
const TEXTS = readTerraformTexts();

type Env = Record<string, string | undefined>;

function fakeSecrets(): { access(name: string): Promise<Uint8Array> } {
  const values: Record<string, Uint8Array> = { [MASTER]: MASTER_BYTES, [RESEND]: Buffer.from("re_test_fake_key") };
  return { access: async (name) => { const value = values[name]; if (value === undefined) throw new Error(`no fake secret ${name}`); return value; } };
}

async function freePort(): Promise<number> {
  const probe = createServer();
  const port = await listenLoopback(probe);
  await closeServer(probe);
  return port;
}

/** The deployed entry over the environment Terraform gives the app and fake platform clients. */
async function deployedStudio(): Promise<DeployedStudio> {
  const env = envFromTerraform("studio", { PORT: String(await freePort()), STUDIO_BUNDLE_DIR: await testBundleDirectory() });
  return startDeployedStudio(env, {
    openDatabase: () => new MemoryStateDatabase(),
    secrets: fakeSecrets(),
    mediaDriver: new MemoryGcsStorageDriver(),
    providerToken: async () => "fake-token",
    studioAccountsPage: async () => [],
  });
}

function permit(epoch: string | null): StudioAgentLaunchPermit {
  return { attemptId: "a".repeat(32), epoch, deadlineMs: Date.now() + 60_000, now: () => Date.now(), authorize: async () => undefined };
}

class ReachedBind extends Error {
  constructor(readonly deps: StudioServerDeps) { super("the job reached its bind"); }
}

/** Runs the real job entry over an environment and its clients, and stops at the point it binds its ports, with the deps it composed. */
async function jobDeps(env: Env, injection: Omit<DeployedWorkInjection, "bind">): Promise<StudioServerDeps> {
  const bind: NonNullable<DeployedWorkInjection["bind"]> = (_runtime, deps) => { throw new ReachedBind(deps); };
  try {
    await workMain.startDeployedWork(env, ["--account", ADDRESS.accountId, "--production", ADDRESS.productionId], { ...injection, bind });
  } catch (error) {
    if (error instanceof ReachedBind) return error.deps;
    throw error;
  }
  throw new Error("the work job never reached its bind: it refused to start");
}

/** The ports a job's composed deps bind. A `renderTool` is a local client of the port `renderUrl` binds, not another port. */
function boundPorts(deps: StudioServerDeps): readonly string[] {
  return (Object.keys(deps) as (keyof StudioServerDeps)[]).filter((key) => deps[key] !== undefined && key !== "renderTool").sort();
}

function without<T extends object>(value: T, key: string): T {
  const copy = { ...value } as Record<string, unknown>;
  delete copy[key];
  return copy as T;
}

let local: StudioLocalStack;
let deployed: DeployedStudio;

beforeAll(async () => {
  local = await startStudioLocalStack({ bundleDir: await testBundleDirectory(), accounts: ["owner@example.com"] });
  deployed = await deployedStudio();
}, 120_000);

afterAll(async () => {
  await local?.close();
  await deployed?.close();
});

describe("the local stack and the deployed entry build the same composition", () => {
  test("the stock local composition and the one Terraform's environment builds differ only as the tables list", () => {
    expect(studioParityProblems(local.composition(), deployed.composition())).toEqual([]);
  });

  test("the sweep runtime is built once and is the one the listener mounts, on both sides", () => {
    for (const side of [local, deployed]) {
      const composition = side.composition();
      expect(composition.work).not.toBeNull();
      expect(side.composition().work).toBe(composition.work);
    }
  });

  test("the mounted sweep route runs the sweep runtime composition() exposes", async () => {
    const work = local.composition().work as { accountsPage?: StudioWorkRuntime["accountsPage"] };
    const original = work.accountsPage!.bind(work);
    let reads = 0;
    work.accountsPage = async (after, limit) => { reads++; return original(after, limit); };
    try {
      await local.sweep();
    } finally {
      work.accountsPage = original;
    }
    expect(reads).toBeGreaterThan(0);
  });

  test("a restarted local listener builds its own composition over the same store", async () => {
    const before = local.composition();
    await local.restartListener();
    const after = local.composition();
    expect(after.work).not.toBe(before.work);
    expect(after.deps.db).toBeDefined();
    expect(studioParityProblems(after, deployed.composition())).toEqual([]);
  });

  test("negative control: a deployed composition with editorial removed fails the both rule", () => {
    const composition = deployed.composition();
    const problems = studioParityProblems(local.composition(), { ...composition, deps: without(composition.deps, "editorial") });
    expect(problems).toEqual(["server dependency editorial is classified both but is present locally and absent deployed"]);
  });

  test("negative control: a sweep runtime without refreshChecks fails", () => {
    const composition = deployed.composition();
    const problems = studioParityProblems(local.composition(), { ...composition, work: without(composition.work!, "refreshChecks") });
    expect(problems).toEqual(["sweep hook refreshChecks is classified both but is present locally and absent deployed"]);
  });

  test("negative control: a hook the deployed runtime has and the local one lacks fails, and one neither classifies is named", () => {
    const localComposition = local.composition();
    const problems = studioParityProblems({ ...localComposition, work: without(localComposition.work!, "resumeEditorialRenders") }, deployed.composition());
    expect(problems).toEqual(["sweep hook resumeEditorialRenders is classified both but is absent locally and present deployed"]);
    const extra = { ...deployed.composition().work!, resumeSomethingNew: async () => undefined } as StudioWorkRuntime;
    expect(studioParityProblems(localComposition, { ...deployed.composition(), work: extra })).toEqual(["sweep hook resumeSomethingNew has no row in STUDIO_WORK_RUNTIME_PARITY"]);
  });

  test("negative control: a server dependency set on one side only, and one no row classifies, fail", () => {
    const composition = deployed.composition();
    const localOnlyOnDeployed = studioParityProblems(local.composition(), { ...composition, deps: { ...composition.deps, delivery: local.deps.delivery } });
    expect(localOnlyOnDeployed).toEqual(["server dependency delivery is classified local-only but is present deployed"]);
    const unclassified = { ...composition.deps, newPort: {} } as unknown as StudioServerDeps;
    expect(studioParityProblems(local.composition(), { ...composition, deps: unclassified })).toEqual(["server dependency newPort has no row in STUDIO_APP_DEPS_PARITY"]);
    const deployedOnlyOnLocal = { ...local.composition().deps, renderUrl: "https://render.example.run.app" };
    expect(studioParityProblems({ ...local.composition(), deps: deployedOnlyOnLocal }, composition)).toEqual(["server dependency renderUrl is classified deployed-only but is present locally and present deployed"]);
  });

  test("negative control: the sweep runtime built on one side only fails", () => {
    const composition = deployed.composition();
    expect(studioParityProblems(local.composition(), { ...composition, work: null })).toEqual(["the sweep runtime is built only locally"]);
    expect(studioParityProblems({ ...local.composition(), work: null }, composition)).toEqual(["the sweep runtime is built only deployed"]);
  });

  test("negative control: a sweep hook the app never installs fails once a composition installs it", () => {
    const composition = deployed.composition();
    const installed = { ...composition.work!, refreshIncarnationId: "incarnation" };
    expect(studioParityProblems(local.composition(), { ...composition, work: installed })).toEqual(["sweep hook refreshIncarnationId is classified neither but is absent locally and present deployed"]);
  });
});

describe("the classification tables", () => {
  const bothOptions = (Object.entries(STUDIO_WORK_OPTIONS_PARITY) as [keyof StudioWorkMountOptions, StudioParity][]).filter(([, parity]) => parity.kind === "both").map(([key]) => key).sort();

  test("the app composes exactly the sweep options classified both", () => {
    const { deps, runtime } = local.composition();
    const options = studioDeployedWorkOptions(deps, runtime);
    expect(Object.keys(options).sort()).toEqual(bothOptions);
    expect(Object.keys(studioDeployedWorkOptions(deployed.composition().deps, deployed.composition().runtime)).sort()).toEqual(bothOptions);
  });

  test("negative control: an option the app composes that no row calls both is found", () => {
    const { deps, runtime } = local.composition();
    const composed = Object.keys({ ...studioDeployedWorkOptions(deps, runtime), renderer: undefined }).sort();
    expect(composed).not.toEqual(bothOptions);
  });

  test("a row added for a key that does not exist, or a key without a row, is a type error", () => {
    // @ts-expect-error an added server dependency has no row
    const missingDependency: { readonly [K in keyof (StudioServerDeps & { readonly added?: number })]-?: StudioParity } = STUDIO_APP_DEPS_PARITY;
    // @ts-expect-error an added sweep option has no row
    const missingOption: { readonly [K in keyof (StudioWorkMountOptions & { readonly added?: number })]-?: StudioParity } = STUDIO_WORK_OPTIONS_PARITY;
    // @ts-expect-error an added sweep hook has no row
    const missingHook: { readonly [K in "refreshChecks" | "addedHook"]-?: StudioParity } = STUDIO_WORK_RUNTIME_PARITY;
    // @ts-expect-error an added local-stack option has no row
    const missingLocalOption: { readonly [K in keyof (StudioLocalStackOptions & { readonly added?: number })]-?: { readonly deployed: string | null; readonly reason: string } } = STUDIO_LOCAL_OPTIONS;
    expect([missingDependency, missingOption, missingHook, missingLocalOption].length).toBe(4);
  });

  test("every local-stack option names the variable that decides it deployed, and the variable is the studio's", () => {
    const names = new Set([...terraformProcessEnv("studio", TEXTS), ...PLATFORM_ENV.studio, "STUDIO_BUNDLE_DIR", "STUDIO_ROLLOUT_ID"]);
    for (const [option, row] of Object.entries(STUDIO_LOCAL_OPTIONS)) {
      if (row.deployed === null) continue;
      for (const name of row.deployed.split(",")) expect([option, names.has(name)]).toEqual([option, true]);
    }
  });

  test("negative control: an option naming a variable the studio is not given is found", () => {
    const names = new Set(terraformProcessEnv("studio", TEXTS));
    expect(names.has("STUDIO_NOT_A_VARIABLE")).toBe(false);
  });

  test("every reason cites code that exists: a path under the repository and a line inside it", () => {
    const reasons = [
      ...Object.values(STUDIO_APP_DEPS_PARITY), ...Object.values(STUDIO_WORK_OPTIONS_PARITY), ...Object.values(STUDIO_WORK_RUNTIME_PARITY),
    ].flatMap((parity) => "reason" in parity ? [parity.reason] : []);
    reasons.push(...Object.values(STUDIO_LOCAL_OPTIONS).map((row) => row.reason), ...STUDIO_INTENDED_DIFFERENCES.map((row) => row.reason));
    for (const unused of Object.values(STUDIO_PROCESS_ENV_UNUSED)) reasons.push(...Object.values(unused));
    expect(reasons.length).toBeGreaterThan(40);
    for (const reason of reasons) {
      const cites = [...reason.matchAll(/((?:apps|packages|infra)\/[\w./-]+?\.(?:tfvars|tf|ts)\b)(?::(\d+)(?:-(\d+))?)?/g)];
      expect([reason, cites.length > 0]).toEqual([reason, true]);
      for (const [, path, from, to] of cites) {
        const lines = readFileSync(join(REPO, path!), "utf8").split("\n").length;
        if (from !== undefined) expect([reason, Number(to ?? from) <= lines && Number(from) >= 1]).toEqual([reason, true]);
      }
    }
  });

  test("the intended differences are listed once each", () => {
    const ids = STUDIO_INTENDED_DIFFERENCES.map((row) => row.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBeGreaterThanOrEqual(5);
  });

  test("the stock local quote age is the one Terraform sets for the studio", () => {
    expect(STUDIO_LOCAL_QUOTE_MAX_AGE_MS).toBe(terraformQuoteMaxAgeMs(TEXTS));
    expect(local.deps.pricing).toEqual({ trustedTariffKeys: {}, quoteMaxAgeMs: terraformQuoteMaxAgeMs(TEXTS) });
    expect(deployed.deps.pricing?.quoteMaxAgeMs).toBe(terraformQuoteMaxAgeMs(TEXTS));
  });

  test("negative control: a local default quote age that is not Terraform's is found", () => {
    expect(STUDIO_LOCAL_QUOTE_MAX_AGE_MS).not.toBe(terraformQuoteMaxAgeMs({ "apphosting.tf": 'STUDIO_QUOTE_MAX_AGE_MS = "300000"' }));
  });
});

describe("studio-work binds the same ports deployed and locally", () => {
  const injection: Omit<DeployedWorkInjection, "bind"> = {
    openDatabase: () => new MemoryStateDatabase(),
    secrets: fakeSecrets(),
    mediaDriver: new MemoryGcsStorageDriver(),
    vendorFetch: async () => { throw new Error("no network in the composition test"); },
  };
  const expected = [...STUDIO_JOB_PORTS["studio-work"]].sort();

  test("startDeployedWork over Terraform's environment binds exactly the ports listed", async () => {
    expect(boundPorts(await jobDeps(envFromTerraform("studio-work"), injection))).toEqual(expected);
  });

  test("the local work dispatcher runs the same entry over the local environment and binds the same ports", async () => {
    const entry = spyOn(workMain, "startDeployedWork").mockResolvedValue(undefined);
    let call: Parameters<typeof workMain.startDeployedWork>;
    try {
      const dispatcher = localWorkDispatcher(() => local.deps);
      await dispatcher.dispatch(ADDRESS, permit(null));
      await dispatcher.settled();
      call = entry.mock.calls[0]!;
    } finally {
      entry.mockRestore();
    }
    const [env, , localInjection] = call;
    expect(boundPorts(await jobDeps(env, localInjection))).toEqual(expected);
  });

  test("negative control: Terraform without the editorial group leaves the job without the editorial port", async () => {
    const bound = boundPorts(await jobDeps(envFromTerraform("studio-work", { STUDIO_EDITORIAL_JOB: undefined, STUDIO_ASSEMBLY_URL: undefined }), injection));
    expect(bound).not.toEqual(expected);
    expect(expected.filter((port) => !bound.includes(port))).toEqual(["editorial"]);
  });

  test("negative control: half an editorial group is refused before any port is bound", async () => {
    await expect(jobDeps(envFromTerraform("studio-work", { STUDIO_EDITORIAL_JOB: undefined }), injection)).rejects.toThrow("STUDIO_EDITORIAL_JOB is required when STUDIO_ASSEMBLY_URL is set");
  });
});

describe("the local media launcher runs the deployed media job's entry", () => {
  const REVIEW_JOB_KEYS = ["db", "clock", "maxClockSkewMs", "media"] as const satisfies readonly (keyof StudioReviewJobRuntime)[];
  const exhaustive: [Exclude<keyof StudioReviewJobRuntime, (typeof REVIEW_JOB_KEYS)[number]>] extends [never] ? true : never = true;
  const REVIEW_MEDIA_KEYS = ["store", "tool"] as const satisfies readonly (keyof StudioReviewJobRuntime["media"])[];

  test("it passes a runtime with the keys the deployed job builds, and the stack's clock besides", async () => {
    expect(exhaustive).toBe(true);
    const received = Promise.withResolvers<StudioReviewJobRuntime>();
    const entry = spyOn(mediaJob, "executeStudioMediaJob").mockImplementation(async (rt) => { received.resolve(rt); return 0; });
    try {
      const target: StudioMediaLaunch = {
        ...ADDRESS, id: `rm_${"a".repeat(40)}`, epoch: null, attemptId: "b".repeat(32), deadlineMs: Date.now() + 60_000, authorize: async () => undefined, now: () => Date.now(),
      };
      expect(await local.deps.media!.jobs.start(target)).toBe(true);
      const rt = await received.promise;
      const deployedRuntime = studioMediaJobRuntimeOf(local.deps.db, { store: rt.media.store, tool: rt.media.tool });
      const keysOf = (value: StudioReviewJobRuntime): string[] => REVIEW_JOB_KEYS.filter((key) => (value as unknown as Record<string, unknown>)[key] !== undefined).sort();
      // The deployed job reads the wall clock; the local launcher hands it the stack's own, which is how a test moves time.
      expect(keysOf(rt).filter((key) => key !== "clock")).toEqual(keysOf(deployedRuntime));
      expect(REVIEW_MEDIA_KEYS.filter((key) => rt.media[key] !== undefined)).toEqual(REVIEW_MEDIA_KEYS.filter((key) => deployedRuntime.media[key] !== undefined));
    } finally {
      entry.mockRestore();
    }
  });

  test("negative control: a runtime with another key set is told apart", () => {
    const keysOf = (value: Record<string, unknown>): string[] => REVIEW_JOB_KEYS.filter((key) => value[key] !== undefined).sort();
    const deployedRuntime = studioMediaJobRuntimeOf(local.deps.db, { store: local.deps.media!.store, tool: local.deps.media!.tool });
    expect(keysOf(without(deployedRuntime, "maxClockSkewMs") as unknown as Record<string, unknown>)).not.toEqual(keysOf(deployedRuntime as unknown as Record<string, unknown>));
  });
});
