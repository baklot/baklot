import { createRequire } from "node:module";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isRecord } from "../../packages/bridge/src/validation.ts";
import { FirestoreStateDatabase } from "../../packages/pipeline/src/hosted/firestore-state.ts";
import { readOnlyStateDatabase } from "../../packages/pipeline/src/hosted/read-only-state.ts";
import type { StateDatabase } from "../../packages/pipeline/src/hosted/production-state.ts";
import type { Budget } from "../../packages/pipeline/src/hosted/budget-state.ts";
import type { StudioWorkFence } from "../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import type { StudioCredentialStanding } from "../../packages/pipeline/src/hosted/studio/credential-standing.ts";
import type { ProviderProbeRecord } from "../../packages/pipeline/src/hosted/studio/probe-record.ts";
import type { OperationClass } from "../../packages/core/src/operation-classes.ts";
import { OPERATION_CLASSES } from "../../packages/core/src/operation-classes.ts";
import { defaultClassRoutingRecords } from "../../packages/core/src/default-class-routing.ts";
import { validateRoutingRecord } from "../../packages/core/src/routing-record.ts";
import { loadProviderCatalog } from "../../packages/pipeline/src/hosted/provider-catalog.ts";
import { loadStudioArtifacts } from "../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { readStudioPolicy } from "../../packages/pipeline/src/hosted/studio/production.ts";
import { readStudioWriterAttestation } from "../../packages/pipeline/src/hosted/studio/hold-writer-cutover.ts";
import type { StudioGateRelease } from "../../packages/core/src/studio/gate-release.ts";
import {
  describeStudioResource, latestStudioDeploy, latestSweepReport, readyStudioRevision, releaseRefreshCursor, studioAccountFacts, studioCheckFacts,
  studioClassFacts, studioClassVerdict, studioProductionFacts, studioReleaseKey, studioResourceContainer, studioSchedulerReady, type GcloudRunner,
} from "./live-facts.ts";

export type PreflightLevel = "PASS" | "FAIL" | "INFO";
export interface PreflightLine { readonly level: PreflightLevel; readonly number: number; readonly check: string; readonly fact: string; readonly source: string }
export interface PreflightInput {
  readonly project: string; readonly region: string; readonly account: string; readonly medium: "picture" | "audio";
  readonly production?: string; readonly origin: string; readonly revision: string; readonly repository: string; readonly token: string;
}
export interface PreflightStudioAccount {
  readonly accountId: string;
  readonly executor: "studio" | "assistant";
  readonly assistantConnected: boolean;
  readonly keys: readonly { readonly standing: StudioCredentialStanding; readonly savedAt: string | null; readonly probe: ProviderProbeRecord | null }[];
}
export interface PreflightProductionFacts {
  readonly budget: Budget | null;
  readonly fence: StudioWorkFence;
  readonly staleEditorial: readonly string[];
  readonly refusedDelivery: readonly string[];
  readonly failedAgentLaunch: boolean;
}
export interface PreflightDependencies {
  readonly run?: GcloudRunner;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  /** The shipped release the check standings are read against; the one this checkout generates when absent. */
  readonly release?: StudioGateRelease;
  readonly holdWriterInventory?: { readonly protocol: string; readonly writers: readonly string[] };
  readonly open: (project: string, database: string) => Promise<{ readonly db: StateDatabase; close(): Promise<void> }>;
}

function environment(container: Record<string, unknown> | null): Record<string, string> {
  const result: Record<string, string> = {};
  if (!container || !Array.isArray(container.env)) return result;
  for (const entry of container.env) if (isRecord(entry) && typeof entry.name === "string" && typeof entry.value === "string") result[entry.name] = entry.value;
  return result;
}
function member(value: unknown, path: readonly string[]): unknown {
  let current = value;
  for (const key of path) { if (!isRecord(current)) return undefined; current = current[key]; }
  return current;
}
function fail(condition: boolean, message: string): void { if (!condition) throw new Error(message); }
function digest(image: unknown): string | null {
  return typeof image === "string" ? /@(sha256:[a-f0-9]{64})$/.exec(image)?.[1] ?? null : null;
}

/** Observes the final-run facts. Every read is read-only; the database wrapper refuses writes before they reach the store. */
export async function studioPreflight(input: PreflightInput, deps: PreflightDependencies): Promise<readonly PreflightLine[]> {
  const lines: PreflightLine[] = [];
  const now = (deps.now ?? Date.now)();
  const request = deps.fetch ?? fetch;
  const read = async (number: number, check: string, source: string, body: () => Promise<{ readonly level?: PreflightLevel; readonly fact: string }>): Promise<void> => {
    try { const value = await body(); lines.push({ number, check, source, level: value.level ?? "PASS", fact: value.fact }); }
    catch { lines.push({ number, check, source, level: "FAIL", fact: "The required fact is absent, invalid, or could not be read." }); }
  };
  await read(1, "live revision", "GET /auth/session", async () => {
    const response = await request(`${input.origin}/auth/session`, { redirect: "manual" });
    const served = response.headers.get("x-studio-revision");
    fail(served === input.revision, "revision differs");
    return { fact: `revision ${served}` };
  });
  if (lines[0]?.level === "FAIL") return lines;
  await read(2, "deploy", "GitHub Actions deploy run", async () => {
    const run = await latestStudioDeploy({ repository: input.repository, revision: input.revision, token: input.token, fetch: request });
    fail(run !== null && run.status === "completed" && run.conclusion === "success", "deploy not successful");
    return { fact: `successful deploy run ${run!.id}` };
  });
  const describe = (kind: "service" | "job" | "scheduler", name: string) =>
    describeStudioResource({ kind, name, project: input.project, region: input.region, ...(deps.run ? { run: deps.run } : {}) });
  let revision: string | null = null;
  let appImage: string | null = null;
  let env: Record<string, string> = {};
  await read(3, "studio service", "Cloud Run service studio", async () => {
    const service = await describe("service", "studio");
    revision = readyStudioRevision(service);
    const container = studioResourceContainer(service, "service");
    env = environment(container);
    appImage = digest(container?.image);
    fail(revision !== null && appImage !== null && env.STUDIO_SOURCE_REVISION === input.revision, "service not converged");
    return { fact: `revision ${revision}, image ${appImage}` };
  });
  await read(4, "jobs", "Cloud Run jobs studio-work, studio-editorial, studio-media, studio-delivery", async () => {
    fail(appImage !== null, "studio image unavailable");
    for (const [name, identity] of [["studio-work", "studio-runtime"], ["studio-editorial", "studio-runtime"], ["studio-media", "studio-media"], ["studio-delivery", "studio-media"]] as const) {
      const job = await describe("job", name);
      const account = member(job, ["spec", "template", "spec", "template", "spec", "serviceAccountName"]);
      fail(digest(studioResourceContainer(job, "job")?.image) === appImage && account === `${identity}@${input.project}.iam.gserviceaccount.com`, "job image or identity differs");
    }
    return { fact: "all four jobs run the studio image with their assigned identities" };
  });
  await read(5, "worker services", "Cloud Run services studio-inspection, studio-assembly, studio-render, studio-media-fetch-broker", async () => {
    for (const name of ["studio-inspection", "studio-assembly", "studio-render", "studio-media-fetch-broker"]) {
      fail(readyStudioRevision(await describe("service", name)) !== null, `${name} not ready`);
    }
    return { level: "INFO", fact: "all four services are ready on one revision; the broker was not exercised" };
  });
  await read(6, "scheduler", "Cloud Scheduler studio-work-sweep", async () => {
    fail(studioSchedulerReady(await describe("scheduler", "studio-work-sweep"), input.origin, now), "scheduler not ready");
    return { fact: "enabled; a recent attempt had no error and targets the sweep audience" };
  });

  let opened: { readonly db: StateDatabase; close(): Promise<void> } | null = null;
  try {
    const databaseId = env.STUDIO_FIRESTORE_DATABASE;
    if (databaseId) {
      try { opened = await deps.open(input.project, databaseId); } catch { opened = null; }
    }
    const db: StateDatabase | null = opened === null ? null : readOnlyStateDatabase(opened.db);
    const store = (): StateDatabase => { if (db === null) throw new Error("store unavailable"); return db; };

    await read(7, "release refresh", "Cloud Logging sweep report and Firestore cursor", async () => {
      fail(revision !== null, "revision unavailable");
      const report = await latestSweepReport({ project: input.project, service: "studio", revision: revision!, since: new Date(now - 180_000).toISOString(), ...(deps.run ? { run: deps.run } : {}) });
      const key = studioReleaseKey();
      fail(report !== null && report.refresh === "ran" && report.releaseKey === key && (report.scan === "complete" || report.scan === "partial"), "refresh unavailable");
      const cursor = await releaseRefreshCursor(store(), key);
      fail(cursor.state !== "absent", "cursor absent");
      return { fact: `${cursor.state}; pending ${cursor.pending}, owed ${cursor.owed}, waiting ${cursor.waiting}` };
    });

    let account: PreflightStudioAccount | null = null;
    await read(8, "account", "studio identity, account document and allowlist", async () => {
      account = await studioAccountFacts(store(), input.account);
      const allowed = (env.STUDIO_ACCOUNTS ?? "").split(",").map((value) => value.trim().toLowerCase());
      fail(account !== null && allowed.includes(input.account.trim().toLowerCase()), "account unavailable");
      return { fact: `account ${account!.accountId} is present and allowlisted` };
    });
    const owner = (): PreflightStudioAccount => { if (account === null) throw new Error("account unavailable"); return account; };

    await read(9, "executor", "agent executor and assistant grant", async () => {
      const value = owner();
      fail(value.executor === "studio" || value.assistantConnected, "executor unavailable");
      return { fact: value.executor === "studio" ? "studio" : "assistant with an active studio:work grant" };
    });
    await read(10, "model keys", "saved-key metadata and last probe", async () => {
      const keys = owner().keys;
      fail(keys.length === 2 && keys.every((key) => key.standing.state === "active" && key.savedAt !== null), "model key missing");
      return { fact: keys.map((key) => `${key.standing.provider}: saved, probe ${key.standing.probe}`).join("; ") };
    });

    let production: PreflightProductionFacts | null = null;
    if (input.production !== undefined && account !== null) {
      try { production = await studioProductionFacts(store(), { accountId: owner().accountId, productionId: input.production }, now); }
      catch { production = null; }
    }
    await read(11, "class readiness", "class routing records, operation caps, provider catalog and production budget", async () => {
      const accountId = owner().accountId;
      const address = input.production === undefined ? null : { accountId, productionId: input.production };
      const catalog = loadProviderCatalog();
      let routes: Set<OperationClass> | null = null;
      let classes: OperationClass[];
      if (address === null) {
        classes = defaultClassRoutingRecords({ productionId: "preflight", catalog: catalog.entries }).records.map((record) => record.scope.operationClass);
      } else {
        routes = new Set<OperationClass>();
        for (const artifact of await loadStudioArtifacts(store(), address)) {
          if (artifact.type !== "routing" || !artifact.artifactId.startsWith("routing/class/")) continue;
          const checked = validateRoutingRecord(artifact.content);
          if (!checked.valid || checked.record.scope.kind !== "class") throw new Error("invalid class routing");
          routes.add(checked.record.scope.operationClass);
        }
        classes = [...routes];
      }
      classes = [...new Set<OperationClass>([...classes, "agent-authoring", "model-review"])];
      const commercial = address === null ? true : (await readStudioPolicy(store(), address)).nonCommercial !== true;
      const rows = await Promise.all(classes.map(async (operationClass) => {
        const state = await studioClassFacts(store(), accountId, operationClass, { commercial, now });
        const verdict = studioClassVerdict(operationClass, state.result, routes);
        const cap = state.cap.kind === "set" ? String(state.cap.maxOperationMicroUsd) : "unset";
        const budget = production?.budget ? String(production.budget.limitMicros) : "not available";
        const rule = OPERATION_CLASSES[operationClass].spendClass === "analysis"
          ? "analysis: bounded by class cap and production budget, no per-call confirmation"
          : "media: needs a confirmed price per call plus its class cap";
        return { level: verdict.level, text: `${operationClass} ${verdict.level} ${verdict.detail}; cap ${cap}, production budget ${budget}; ${rule}` };
      }));
      const level: PreflightLevel = rows.some((row) => row.level === "FAIL") ? "FAIL" : rows.some((row) => row.level === "INFO") ? "INFO" : "PASS";
      return { level, fact: `checked scope: agent-authoring, model-review, plus named-production routing when --production is given; ${rows.map((row) => row.text).join("; ")}` };
    });
    await read(12, "production budget", "production budget", async () => {
      if (input.production === undefined) return { level: "INFO", fact: "no production selected" };
      fail(production?.budget != null && production.budget.limitMicros > 0 && !production.budget.breached, "budget unavailable, zero, or breached");
      return { fact: `limit ${production!.budget!.limitMicros}, spent ${production!.budget!.spentMicros}, reserved ${production!.budget!.reservedMicros} micro-USD` };
    });
    await read(13, "production fence", "production work fence", async () => {
      if (input.production === undefined) return { level: "INFO", fact: "no production selected" };
      fail(production?.fence.state === "active" && production.fence.epoch === null, "fence not active or epoch not null");
      return { fact: "active, null epoch" };
    });
    await read(14, "check standing", "dependency graph, shipped release and stored confirmations", async () => {
      const facts = await studioCheckFacts(store(), input.medium, deps.release);
      const packages = facts.filter((fact) => fact.package);
      fail(packages.length > 0 && packages.every((fact) => "decides" in fact.standing && fact.standing.decides === true), "package check does not decide");
      const person = facts.filter((fact) => !("decides" in fact.standing && fact.standing.decides === true));
      return {
        level: person.length ? "INFO" : "PASS",
        fact: `${[...new Set(facts.map((fact) => fact.productionMedium))].join("+")}: package check decides; ${person.length ? `a person is the check for ${person.map((fact) => `${fact.instrument}/${fact.controlMedium}`).join(", ")}` : "every required check decides"}`,
      };
    });
    await read(15, "writer attestation", "studioHold writer attestation", async () => {
      const matches = await readStudioWriterAttestation(store(), deps.holdWriterInventory) !== null;
      return { level: "INFO", fact: matches ? "the attestation is present and lists exactly the writer inventory" : "attestation absent or inventory differs; Pause, Archive and Restore are not part of this run" };
    });
    await read(16, "stuck work", "editorial renders, delivery records and agent launch", async () => {
      if (input.production === undefined) return { level: "INFO", fact: "no production selected" };
      fail(production !== null, "production unavailable");
      return {
        level: "INFO",
        fact: `editorial queued past retry: ${production!.staleEditorial.join(", ") || "none"}; refused delivery: ${production!.refusedDelivery.join(", ") || "none"}; agent launch failed: ${production!.failedAgentLaunch}`,
      };
    });
  } finally { await opened?.close(); }
  return lines;
}

function argumentsOf(args: readonly string[], env: NodeJS.ProcessEnv): PreflightInput {
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i], value = args[i + 1];
    if (!name || !["--project", "--region", "--account", "--medium", "--production", "--origin"].includes(name) || !value || value.startsWith("--") || values.has(name)) {
      throw new Error("invalid preflight arguments");
    }
    values.set(name, value);
  }
  const required = (key: string): string => { const value = values.get(key); if (!value) throw new Error(`${key} is required`); return value; };
  const medium = required("--medium");
  const origin = values.get("--origin") ?? "https://studio.baklot.ai";
  if ((medium !== "picture" && medium !== "audio") || !/^https:\/\/[^/]+$/.test(origin)) throw new Error("invalid medium or origin");
  const revision = env.GITHUB_SHA, repository = env.GITHUB_REPOSITORY, token = env.GH_TOKEN;
  if (!revision || !repository || !token) throw new Error("GITHUB_SHA, GITHUB_REPOSITORY and GH_TOKEN are required");
  const production = values.get("--production");
  return {
    project: required("--project"), region: required("--region"), account: required("--account"), medium, origin, revision, repository, token,
    ...(production === undefined ? {} : { production }),
  };
}

async function main(): Promise<void> {
  const input = argumentsOf(process.argv.slice(2), process.env);
  const lines = await studioPreflight(input, {
    open: async (project, database) => {
      const requirePipeline = createRequire(new URL("../../packages/pipeline/package.json", import.meta.url));
      const { Firestore } = requirePipeline("@google-cloud/firestore") as { Firestore: new (options: { projectId: string; databaseId: string }) => ConstructorParameters<typeof FirestoreStateDatabase>[0] & { terminate(): Promise<void> } };
      const firestore = new Firestore({ projectId: project, databaseId: database });
      return { db: new FirestoreStateDatabase(firestore), close: () => firestore.terminate() };
    },
  });
  for (const line of lines) console.log(`${line.level} ${line.number}. ${line.check}: ${line.fact} [source: ${line.source}]`);
  if (process.env.RUNNER_TEMP) await writeFile(join(process.env.RUNNER_TEMP, "preflight.json"), JSON.stringify(lines, null, 2));
  if (lines.some((line) => line.level === "FAIL")) process.exitCode = 1;
}
if (import.meta.main) main().catch(() => { console.error("FAIL preflight: input or observation could not be read"); process.exitCode = 1; });
