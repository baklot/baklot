import { Firestore } from "@google-cloud/firestore";
import { SecretManagerServiceClient } from "@google-cloud/secret-manager";
import { createCloudRunJobDispatcher } from "../../../packages/bridge/src/cloud-run-job.ts";
import type { GcsStorageDriver } from "../../../packages/core/src/gcs-driver.ts";
import { createHostedAgentExecutor } from "../../../packages/pipeline/src/hosted/studio/agent-hosted.ts";
import { loadStudioAgentTasks } from "../../../packages/pipeline/src/hosted/studio/agent-instructions.ts";
import { requestSuccessorAgentWorkDispatch } from "../../../packages/pipeline/src/hosted/studio/agent-dispatch.ts";
import { completeStudioAgentOutput } from "../../../packages/pipeline/src/hosted/studio/agent-reads.ts";
import { FirestoreStateDatabase } from "../../../packages/pipeline/src/hosted/firestore-state.ts";
import { withStudioLiveFeed, type StudioLiveDatabase } from "../../../packages/pipeline/src/hosted/studio/live-feed.ts";
import type { StateDatabase } from "../../../packages/pipeline/src/hosted/production-state.ts";
import type { StudioAgentTaskLookup } from "../../../packages/pipeline/src/hosted/studio/agent-availability.ts";
import { productionMedium } from "../../../packages/pipeline/src/hosted/studio/commission-store.ts";
import { readAgentExecutor } from "../../../packages/pipeline/src/hosted/studio/agent-executor.ts";
import type { StudioAgentOutput, StudioAgentRunContext, StudioAgentRunnerLease, StudioAgentWorkLease, StudioAgentWorkRecord } from "../../../packages/pipeline/src/hosted/studio/agent-ports.ts";
import { effectiveAgentExecutor, readAgentWork, readAgentWorkIndex } from "../../../packages/pipeline/src/hosted/studio/agent-records.ts";
import { readStudioWorkFence } from "../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import { claimAgentRunner, claimAgentWork, releaseAgentRunner, workTaskEnabled } from "../../../packages/pipeline/src/hosted/studio/agent-work.ts";
import type { StudioRuntime } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { outstandingStudioActions } from "../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import type { StudioAddress } from "../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { studioRuntimeOf } from "./app.ts";
import { readDeployedJobConfig, type DeployedJobEnvironment } from "./config.ts";
import type { StudioClock, StudioSecretReader, StudioServerDeps, VendorFetch } from "./deps.ts";
import { deployedStudioMediaRuntime } from "./media-runtime.ts";
import { studioModelPortOf } from "./model-port.ts";
import { studioAgentReviewSource } from "./agent-review-source.ts";
import { studioVault } from "./vault.ts";

const WORK_BUDGET_MS = 12 * 60_000;
const WORK_RENEW_MS = 60_000;
const VAULT_MASTER_BYTES = 32;

/** The completion implementation records the result and finishes the work in one fenced transaction. */
export type StudioWorkCompletion = (
  rt: StudioRuntime,
  address: StudioAddress,
  work: StudioAgentWorkRecord,
  output: StudioAgentOutput,
  leases: { readonly runner: StudioAgentRunnerLease; readonly work: StudioAgentWorkLease },
) => Promise<void>;

export interface RunProductionWorkOptions {
  readonly taskFor?: StudioAgentTaskLookup;
  readonly complete?: StudioWorkCompletion;
  readonly budgetMs?: number;
  readonly launch?: { readonly attemptId: string; readonly epoch: string | null };
  /** Schedule the renewal callback. Returning a function stops further callbacks. */
  readonly scheduleRenewal?: (renew: () => Promise<void>, intervalMs: number) => () => void;
}

function nowOf(rt: StudioRuntime): number {
  const now = (rt.clock ?? Date.now)();
  if (!Number.isSafeInteger(now) || now < 0) throw new Error("invalid work clock");
  return now;
}

/** Read the stored records, not index order, to preserve oldest-first execution. */
async function claimable(rt: StudioRuntime, address: StudioAddress, taskFor: StudioAgentTaskLookup, expectedEpoch: string | null): Promise<StudioAgentWorkRecord[]> {
  const [index, choice, fence, medium] = await Promise.all([readAgentWorkIndex(rt.db, address), readAgentExecutor(rt.db, address.accountId), readStudioWorkFence(rt.db, address), productionMedium(rt.db, address)]);
  if (fence.state !== "active" || fence.epoch !== expectedEpoch) return [];
  const records = await Promise.all(index.open.map((entry) => readAgentWork(rt.db, address, entry.workId)));
  const now = nowOf(rt);
  const result: StudioAgentWorkRecord[] = [];
  for (const work of records) {
    if (work === null) throw new Error("agent work index names missing work");
    if (effectiveAgentExecutor(work, choice.choice, now, rt.maxClockSkewMs) === "studio" && workTaskEnabled(taskFor, work, medium)) result.push(work);
  }
  return result.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.workId.localeCompare(b.workId));
}

async function executeClaim(
  rt: StudioRuntime,
  address: StudioAddress,
  claimed: StudioAgentWorkRecord,
  runner: StudioAgentRunnerLease,
  taskFor: StudioAgentTaskLookup,
  complete: StudioWorkCompletion,
  scheduleRenewal?: RunProductionWorkOptions["scheduleRenewal"],
): Promise<"released" | "terminal"> {
  if (claimed.lease === null || rt.agentExecutor === undefined) throw new Error("agent work claim is missing its executor or lease");
  let lease = claimed.lease;
  let completed = false;
  let closed = false;
  let renewalError: unknown;
  let renewalFailed = false;
  let tail: Promise<void> = Promise.resolve();
  const locked = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = tail.then(operation);
    tail = result.then(() => undefined, () => undefined);
    return result;
  };
  const current = (): StudioAgentWorkLease => {
    if (closed || completed) throw new Error("agent work claim is closed");
    if (renewalFailed) throw renewalError;
    if (lease.expiresAtMs <= nowOf(rt) + rt.maxClockSkewMs) throw new Error("agent work lease expired");
    return lease;
  };
  const renew = async (): Promise<void> => {
    try {
      await locked(async () => {
        if (closed || completed) return;
        const previous = current();
        const updated = await claimAgentWork(rt, address, { workId: claimed.workId, owner: "studio-work", runner, taskFor });
        if (updated?.lease === null || updated?.lease === undefined || updated.lease.epoch !== previous.epoch || updated.lease.claimId !== previous.claimId) {
          throw new Error("agent work lease lost");
        }
        lease = updated.lease;
      });
    } catch (error) {
      renewalFailed = true;
      renewalError = error;
      throw error;
    }
  };
  const schedule = scheduleRenewal ?? ((callback, intervalMs) => {
    const timer = setInterval(() => { void callback().catch(() => undefined); }, intervalMs);
    return () => clearInterval(timer);
  });
  const stop = schedule(renew, WORK_RENEW_MS);
  const context: StudioAgentRunContext = {
    runner,
    currentWorkLease: current,
    withWorkLease: (operation) => locked(() => operation(current())),
    complete: (output) => locked(async () => {
      const workLease = current();
      if (output.workId !== claimed.workId) throw new Error("agent output names different work");
      await complete(rt, address, claimed, output, { runner, work: workLease });
      completed = true;
    }),
  };
  try {
    await rt.agentExecutor.run(rt, address, claimed, context);
    await tail;
    if (renewalFailed) throw renewalError;
    const after = await readAgentWork(rt.db, address, claimed.workId);
    if (after === null || after.state === "running") throw new Error("agent executor returned with work still running");
    if (after.state === "queued") {
      if (completed || after.lease !== null || after.executor !== null) throw new Error("agent executor returned without releasing its claim");
      return "released";
    }
    return "terminal";
  } finally {
    stop();
    await tail;
    closed = true;
  }
}

function combinedFailure(primary: unknown, secondary: unknown, operation: string): AggregateError {
  const message = primary instanceof Error ? primary.message : "agent work failed";
  return new AggregateError([primary, secondary], `${message}; ${operation} failed`, { cause: primary });
}

/** Runs work from one person's already-dispatched production, never discovers or queues work. */
export async function runProductionWork(rt: StudioRuntime, address: StudioAddress, options: RunProductionWorkOptions = {}): Promise<void> {
  if (rt.agentExecutor === undefined) return;
  if (options.taskFor === undefined || options.complete === undefined) throw new Error("agent work task lookup and completion are required");
  const { taskFor, complete } = options;
  const budget = options.budgetMs ?? WORK_BUDGET_MS;
  if (!Number.isSafeInteger(budget) || budget < 1 || budget > WORK_BUDGET_MS) throw new Error("invalid agent work budget");
  const runner = await claimAgentRunner(rt, address, options.launch, taskFor);
  if (runner === null) return;
  const started = nowOf(rt);
  let failure: { readonly error: unknown } | undefined;
  const refused = new Set<string>();
  const released = new Set<string>();
  // Progress is what this run itself wrote: a completion that returned, one fenced transaction under this runner's lease. A terminal
  // state the run only reads back is no proof of that, because another act can supersede an open make while the run is active.
  let completions = 0;
  const recordCompletion: StudioWorkCompletion = async (...args) => {
    await complete(...args);
    completions += 1;
  };
  let failedWorkId: string | undefined;
  try {
    while (nowOf(rt) - started < budget) {
      const candidates = (await claimable(rt, address, taskFor, runner.workEpoch ?? null)).filter((work) => !released.has(work.workId));
      let claimed: StudioAgentWorkRecord | null = null;
      for (const candidate of candidates) {
        claimed = await claimAgentWork(rt, address, { workId: candidate.workId, owner: "studio-work", runner, taskFor });
        if (claimed !== null) break;
        refused.add(candidate.workId);
      }
      if (claimed === null) break;
      failedWorkId = claimed.workId;
      refused.clear();
      const outcome = await executeClaim(rt, address, claimed, runner, taskFor, recordCompletion, options.scheduleRenewal);
      if (outcome === "released") released.add(claimed.workId);
      failedWorkId = undefined;
    }
  } catch (error) {
    failure = { error };
  }
  try {
    await releaseAgentRunner(rt, address, runner);
  } catch (error) {
    if (failure !== undefined) throw combinedFailure(failure.error, error, "runner release");
    throw error;
  }
  try {
    // A competing dispatch may have exited while this runner still held the lease.
    // After a failure, only a terminal claim can be excluded without risking an automatic retry.
    const failed = failure !== undefined && failedWorkId !== undefined
      ? await readAgentWork(rt.db, address, failedWorkId)
      : null;
    const terminalFailure = failed !== null && (failed.state === "superseded" || failed.state === "done" || failed.state === "held" || failed.state === "unusable");
    if (failure === undefined || terminalFailure) {
      const [remaining, outstanding] = await Promise.all([claimable(rt, address, taskFor, runner.workEpoch ?? null), outstandingStudioActions(rt.db, address)]);
      const needsSuccessor = remaining.some((work) => {
        if (refused.has(work.workId) || (failure !== undefined && (work.state !== "queued" || work.workId === failedWorkId))) return false;
        if (released.has(work.workId)) return outstanding.length === 0;
        return outstanding.every((action) => work.subject?.kind === "gate" && work.subject.actionId === action.id);
      });
      if (needsSuccessor) {
        if (rt.workDispatcher === undefined) throw new Error("agent work dispatcher is required for the successor");
        // The skip is the run's own: a completion it wrote, under the ticket its own claim consumed (claimAgentRunner consumed exactly
        // options.launch). A run with no ticket, a legacy job, or whose terminal states were written by others, waits out the backoff.
        const progress = options.launch !== undefined && completions > 0 ? { consumedAttemptId: options.launch.attemptId } : undefined;
        const launch = await requestSuccessorAgentWorkDispatch(rt, address, runner.workEpoch ?? null, progress);
        if (!launch.ok && !launch.deferred) throw launch.error;
      }
    }
  } catch (error) {
    if (failure !== undefined) throw combinedFailure(failure.error, error, "successor dispatch");
    throw error;
  }
  if (failure !== undefined) throw failure.error;
}

export function parseWorkAddress(args: readonly string[]): StudioAddress {
  const validAddress = (args.length === 4 || args.length === 8) && args[0] === "--account" && args[2] === "--production" && !!args[1]?.trim() && !!args[3]?.trim();
  const validLaunch = args.length === 4 || (args[4] === "--attempt" && /^[a-f0-9]{32}$/.test(args[5] ?? "") && args[6] === "--epoch"
    && (args[7] === "none" || /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(args[7] ?? "")));
  if (!validAddress || !validLaunch) throw new Error("expected --account <accountId> --production <productionId> [--attempt <id> --epoch <id|none>]");
  return { accountId: args[1]!, productionId: args[3]! };
}

/** The launch ticket the job was started with, as the job's arguments carry it: absent for a job started without one. */
export function parseWorkLaunch(args: readonly string[]): { readonly attemptId: string; readonly epoch: string | null } | undefined {
  return args.length === 8 ? { attemptId: args[5]!, epoch: args[7] === "none" ? null : args[7]! } : undefined;
}

export interface DeployedWorkInjection {
  readonly openDatabase: (projectId: string, databaseId: string) => StateDatabase;
  readonly secrets: StudioSecretReader;
  readonly clock?: StudioClock;
  readonly vendorFetch?: VendorFetch;
  readonly mediaDriver?: GcsStorageDriver;
  readonly mediaToken?: () => Promise<string>;
  readonly workToken?: () => Promise<string | null>;
  readonly workApiOrigin?: string;
  /** The wiring binds the hosted executor and the fenced result recorder here. */
  readonly bind?: (runtime: StudioRuntime, deps: StudioServerDeps, environment: DeployedJobEnvironment) => { readonly runtime: StudioRuntime; readonly options: RunProductionWorkOptions };
}

export function bindDeployedAgentWork(runtime: StudioRuntime, deps: StudioServerDeps): { readonly runtime: StudioRuntime; readonly options: RunProductionWorkOptions } {
  const vault = studioVault(deps);
  const executor = createHostedAgentExecutor({
    port: studioModelPortOf(deps.vendorFetch),
    keys: async (accountId, provider, revision) => {
      if (provider !== "openai" && provider !== "gemini") return null;
      return vault.retrieveForWorker({ accountId }, provider, revision);
    },
    readInput: async (address, _claim, input) => {
      const store = deps.media?.store;
      if (store === undefined) throw new Error("studio media is unavailable");
      const file = await store.stat(address, input.digest);
      if (file === null || file.bytes < 1 || file.mediaType !== input.mediaType || ("bytes" in input && file.bytes !== input.bytes)) {
        throw new Error("studio media is unavailable");
      }
      const bytes = await store.readRange(address, input.digest, { start: 0, end: file.bytes - 1 });
      if (bytes === null) throw new Error("studio media is unavailable");
      return bytes;
    },
    reviewSource: studioAgentReviewSource,
  });
  return {
    runtime: { ...runtime, agentExecutor: executor },
    options: {
      taskFor: (stageId) => loadStudioAgentTasks()[stageId],
      complete: async (rt, address, work, output, leases) => {
        await completeStudioAgentOutput(rt, address, work, output, leases, { reviewSource: studioAgentReviewSource });
      },
    },
  };
}

/** Validates the job configuration before opening the store or reading the vault key. */
export async function startDeployedWork(env: Readonly<Record<string, string | undefined>>, args: readonly string[], injected: DeployedWorkInjection): Promise<void> {
  const address = parseWorkAddress(args);
  const launch = parseWorkLaunch(args);
  const environment = readDeployedJobConfig(env);
  if (environment.work === undefined) throw new Error("STUDIO_WORK_JOB and STUDIO_RENDER_URL are required for studio-work");
  const db = injected.openDatabase(environment.gcpProject, environment.firestoreDatabase);
  const mayStart = await db.transaction(async (tx) => {
    const [fence, index] = await Promise.all([readStudioWorkFence(tx, address), readAgentWorkIndex(tx, address)]);
    if (fence.state !== "active") return false;
    if (launch === undefined) return fence.epoch === null;
    if (fence.epoch !== launch.epoch || index.launch?.attemptId !== launch.attemptId || index.launch.epoch !== launch.epoch || index.launch.consumed === true) return false;
    const choice = await readAgentExecutor(tx, address.accountId);
    return choice.choice === "studio" && (index.launch.executorRevision === undefined || index.launch.executorRevision === choice.revision);
  });
  if (!mayStart) return;
  const vaultMaster = await injected.secrets.access(environment.vaultMasterSecret);
  if (vaultMaster.byteLength !== VAULT_MASTER_BYTES) throw new Error("the STUDIO_VAULT_MASTER_SECRET payload must be 32 bytes");
  const dispatcher = createCloudRunJobDispatcher({
    job: environment.work.job, fetch: injected.vendorFetch ?? fetch,
    ...(injected.workToken === undefined ? {} : { getAccessToken: injected.workToken }),
    ...(injected.workApiOrigin === undefined ? {} : { apiOrigin: injected.workApiOrigin }),
  });
  const baseDeps: StudioServerDeps = {
    config: environment.config,
    db,
    clock: injected.clock ?? { now: () => Date.now() },
    vendorFetch: injected.vendorFetch ?? ((input, init) => fetch(input, init)),
    vaultMaster,
    pricing: environment.pricing,
    workDispatcher: dispatcher,
    renderUrl: environment.work.renderUrl,
  };
  const deps: StudioServerDeps = environment.media === undefined ? baseDeps : {
    ...baseDeps,
    media: deployedStudioMediaRuntime(baseDeps, environment.media, {
      project: environment.gcpProject,
      ...(injected.mediaDriver === undefined ? {} : { driver: injected.mediaDriver }),
      ...(injected.mediaToken === undefined ? {} : { token: injected.mediaToken }),
    }),
  };
  const runtime: StudioRuntime = studioRuntimeOf(deps);
  const bound = injected.bind?.(runtime, deps, environment) ?? bindDeployedAgentWork(runtime, deps);
  await runProductionWork(bound.runtime, address, { ...bound.options, ...(launch === undefined ? {} : { launch }) });
}

export async function main(env: Readonly<Record<string, string | undefined>> = process.env, args: readonly string[] = process.argv.slice(2)): Promise<void> {
  const secrets = new SecretManagerServiceClient();
  let firestore: Firestore | undefined;
  let live: StudioLiveDatabase | undefined;
  try {
    await startDeployedWork(env, args, {
      openDatabase: (projectId, databaseId) => {
        firestore = new Firestore({ projectId, databaseId });
        // The work's writes leave an entry in the production's live feed, so a page open on it learns that the work moved.
        live = withStudioLiveFeed(new FirestoreStateDatabase(firestore), { clock: () => Date.now() });
        return live;
      },
      secrets: {
        async access(name) {
          const [version] = await secrets.accessSecretVersion({ name });
          const data = version.payload?.data;
          if (!data) throw new Error(`secret version ${name} has no payload`);
          return typeof data === "string" ? Buffer.from(data, "utf8") : data;
        },
      },
    });
  } finally {
    // The feed's entries are written after the work's transactions commit: they land before the connection goes.
    await live?.flushLive();
    await Promise.all([firestore?.terminate(), secrets.close()]);
  }
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "studio work failed");
    process.exitCode = 1;
  });
}
