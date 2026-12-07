import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../packages/pipeline/src/hosted/memory-state.ts";
import { readOnlyStateDatabase, ReadOnlyStateWrite } from "../../packages/pipeline/src/hosted/read-only-state.ts";
import { hostedCredentialDocumentId } from "../../packages/pipeline/src/hosted/credential-identity.ts";
import { operationClassSettingsPath } from "../../packages/pipeline/src/hosted/operation-class-settings.ts";
import { productionBudgetPath } from "../../packages/pipeline/src/hosted/budget-state.ts";
import { agentExecutorPath } from "../../packages/pipeline/src/hosted/studio/agent-records.ts";
import { providerProbePath } from "../../packages/pipeline/src/hosted/studio/probe-record.ts";
import { commissionStudioProduction } from "../../packages/pipeline/src/hosted/studio/production.ts";
import { STUDIO_RESUME_HOLD_FORMAT, studioResumeHoldPath } from "../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import { STUDIO_GATE_RELEASE } from "../../packages/pipeline/src/hosted/studio/release-data.ts";
import { studioStarterPolicy } from "../../packages/pipeline/src/hosted/studio/starter.ts";
import { studioReleaseRefreshPath } from "../../packages/pipeline/src/hosted/studio/work-index.ts";
import { accountPath, identityPath } from "../../apps/studio/server/identity.ts";
import { providerKeySavedPath } from "../../apps/studio/server/vault.ts";
import type { OperationClass } from "../../packages/core/src/operation-classes.ts";
import { studioReleaseKey } from "./live-facts.ts";
import { studioPreflight, type PreflightDependencies, type PreflightInput, type PreflightLine } from "./preflight.ts";

const REVISION = "a".repeat(40);
const IMAGE = `us-docker.pkg.dev/p/studio/baklot-studio@sha256:${"b".repeat(64)}`;
const OTHER_IMAGE = `us-docker.pkg.dev/p/studio/baklot-studio@sha256:${"c".repeat(64)}`;
const ORIGIN = "https://studio.example";
const EMAIL = "owner@example.test";
const ACCOUNT = "acct_owner";
const PRODUCTION = "final-run";
const NOW = Date.parse("2026-12-01T00:00:00Z");
const INPUT: PreflightInput = { project: "proj", region: "us-central1", account: EMAIL, medium: "picture", origin: ORIGIN, revision: REVISION, repository: "owner/repo", token: "t" };

interface World {
  readonly serviceRevision?: string;
  readonly serviceImage?: string;
  readonly allowlist?: string;
  readonly schedulerError?: boolean;
  readonly refresh?: "ran" | "unavailable";
  readonly missingJob?: string;
  readonly jobImage?: string;
  readonly unreadyWorker?: string;
  readonly wrongIdentity?: string;
  readonly otherRelease?: boolean;
}

function service(options: World): Record<string, unknown> {
  return {
    status: { latestCreatedRevisionName: "studio-1", latestReadyRevisionName: "studio-1", conditions: [{ type: "Ready", status: "True" }], traffic: [{ revisionName: "studio-1", percent: 100 }] },
    spec: { template: { spec: { containers: [{ image: options.serviceImage ?? IMAGE, env: [
      { name: "STUDIO_SOURCE_REVISION", value: options.serviceRevision ?? REVISION },
      { name: "STUDIO_FIRESTORE_DATABASE", value: "db" },
      { name: "STUDIO_ACCOUNTS", value: options.allowlist ?? EMAIL },
    ] }] } } },
  };
}

function job(name: string, identity: string, image: string): Record<string, unknown> {
  return { metadata: { name }, spec: { template: { spec: { template: { spec: { serviceAccountName: identity, containers: [{ image }] } } } } } };
}

/** A gcloud stub that answers every describe and the one log read, recording each call's arguments. */
function world(options: World = {}): { run: NonNullable<PreflightDependencies["run"]>; calls: string[][] } {
  const calls: string[][] = [];
  const key = studioReleaseKey().slice("sha256:".length);
  const run: NonNullable<PreflightDependencies["run"]> = async (args) => {
    calls.push([...args]);
    const text = args.join(" ");
    if (text.startsWith("run services describe studio ")) return JSON.stringify(service(options));
    if (text.startsWith("run services describe")) {
      const unready = options.unreadyWorker !== undefined && text.startsWith(`run services describe ${options.unreadyWorker} `);
      return JSON.stringify({ status: { latestCreatedRevisionName: "w-2", latestReadyRevisionName: unready ? "w-1" : "w-2", conditions: [{ type: "Ready", status: "True" }], traffic: [{ revisionName: "w-2", percent: 100 }] } });
    }
    for (const [name, identity] of [["studio-work", "studio-runtime"], ["studio-editorial", "studio-runtime"], ["studio-media", "studio-media"], ["studio-delivery", "studio-media"]] as const) {
      if (!text.startsWith(`run jobs describe ${name} `)) continue;
      if (options.missingJob === name) throw new Error(`gcloud run jobs failed: ${name} not found`);
      return JSON.stringify(job(name, `${options.wrongIdentity === name ? "studio-other" : identity}@proj.iam.gserviceaccount.com`, options.jobImage ?? IMAGE));
    }
    if (text.startsWith("scheduler jobs describe")) {
      return JSON.stringify({ state: "ENABLED", lastAttemptTime: new Date(NOW - 60_000).toISOString(), httpTarget: { uri: `${ORIGIN}/__work/sweep`, oidcToken: { audience: `${ORIGIN}/__work/sweep` } }, ...(options.schedulerError ? { status: { code: 7 } } : {}) });
    }
    if (text.startsWith("logging read")) {
      return JSON.stringify([{ textPayload: `studio work sweep: 1 productions, 0 steps, 0 settled, 0 review notices ended unsent, ${options.refresh === "unavailable" ? "release refresh unavailable" : `0 refreshed, release ${options.otherRelease ? "e".repeat(64) : key}, scan complete`}` }]);
    }
    throw new Error(`unexpected gcloud call: ${text}`);
  };
  return { run, calls };
}

function fetchWith(options: { revision?: string; deployConclusion?: string } = {}): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/auth/session")) return new Response(null, { headers: { "x-studio-revision": options.revision ?? REVISION } });
    if (url.includes("/actions/workflows/studio-deploy.yml/runs")) {
      return Response.json({ workflow_runs: [{ id: 9, head_sha: REVISION, head_branch: "main", status: "completed", conclusion: options.deployConclusion ?? "success" }] });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
}

interface Store {
  /** Leave the named part of the final-run account out. */
  readonly omit?: readonly ("identity" | "gemini" | "cap" | "cursor" | "production")[];
  readonly executor?: "studio" | "assistant";
  readonly budgetLimitMicros?: number;
  readonly resumed?: boolean;
  readonly capped?: readonly OperationClass[];
}

/** The passing store: the owner's identity and account, the studio executor, both saved and probed keys, caps for the two always-checked classes, the release cursor and one production. */
async function seeded(options: Store = {}): Promise<MemoryStateDatabase> {
  const db = new MemoryStateDatabase();
  const omit = new Set(options.omit ?? []);
  const executor = options.executor ?? "studio";
  await db.transaction(async (tx) => {
    if (!omit.has("identity")) {
      tx.set(identityPath(EMAIL), { format: "studio-identity-v1", accountId: ACCOUNT, email: EMAIL, createdAt: 1 });
      tx.set(accountPath(ACCOUNT), { format: "studio-account-v1", email: EMAIL, createdAt: 1 });
    }
    tx.set(agentExecutorPath(ACCOUNT), { schemaVersion: 1, revision: 1, executor, setAt: "2026-01-01T00:00:00.000Z", setBy: { kind: "person", accountId: ACCOUNT } });
    for (const provider of omit.has("gemini") ? ["openai"] : ["openai", "gemini"]) {
      tx.set(`providerCredentials/${hostedCredentialDocumentId(ACCOUNT, provider)}`, { schema: 1, revision: 1, state: "active" });
      tx.set(providerKeySavedPath(ACCOUNT, provider), { format: "studio-key-saved-v1", provider, revision: 1, savedAt: "2026-01-01T00:00:00.000Z" });
      tx.set(providerProbePath(ACCOUNT, provider), { format: "provider-probe-v1", provider, credentialRevision: 1, endpointId: "test", result: "ok", httpStatus: 200, checkedAt: 1 });
    }
    if (!omit.has("cap")) {
      const classes = Object.fromEntries((options.capped ?? ["agent-authoring", "model-review"]).map((name) => [name, { maxOperationMicroUsd: 1_000_000 }]));
      tx.set(operationClassSettingsPath(ACCOUNT), { schemaVersion: 1, revision: 1, classes });
    }
    if (!omit.has("cursor")) {
      const key = studioReleaseKey();
      tx.set(studioReleaseRefreshPath(key), { format: "studio-release-refresh-v2", releaseKey: key, cycle: 3, accountAfter: null, current: null, refreshed: 4, pending: 0, complete: true, incarnation: "local", waiting: 0, owed: 0 });
    }
  });
  if (!omit.has("production")) {
    const address = { accountId: ACCOUNT, productionId: PRODUCTION };
    await commissionStudioProduction(db, { ...address, budgetLimitMicros: options.budgetLimitMicros ?? 5_000_000, policy: studioStarterPolicy(PRODUCTION, { kind: "person", accountId: ACCOUNT }, new Date(NOW).toISOString()) }, { clock: () => NOW });
    if (options.resumed) {
      await db.transaction(async (tx) => {
        tx.set(studioResumeHoldPath(address), {
          format: STUDIO_RESUME_HOLD_FORMAT, holdId: "00000000-0000-4000-8000-000000000001", archivedAt: "2026-01-01T00:00:00.000Z", archivedBy: { kind: "person", accountId: ACCOUNT },
          source: { kind: "legacy_archive_entry" }, state: "released", release: { at: "2026-01-02T00:00:00.000Z", by: { kind: "person", accountId: ACCOUNT }, previewDigest: `sha256:${"d".repeat(64)}` }, wake: "done",
        });
      });
    }
  }
  return db;
}

async function lines(options: { world?: World; store?: Store; input?: Partial<PreflightInput>; fetch?: typeof fetch; release?: PreflightDependencies["release"]; db?: MemoryStateDatabase } = {}): Promise<readonly PreflightLine[]> {
  const w = world(options.world);
  const db = options.db ?? await seeded(options.store);
  return studioPreflight({ ...INPUT, ...options.input }, {
    run: w.run, fetch: options.fetch ?? fetchWith(), now: () => NOW, open: async () => ({ db, close: async () => { } }),
    ...(options.release === undefined ? {} : { release: options.release }),
  });
}
const named = { production: PRODUCTION } as const;
const failing = (result: readonly PreflightLine[]): number[] => result.filter((line) => line.level === "FAIL").map((line) => line.number);
const at = (result: readonly PreflightLine[], number: number): PreflightLine => {
  const line = result.find((candidate) => candidate.number === number);
  if (line === undefined) throw new Error(`no line ${number}`);
  return line;
};

describe("studio preflight, passing world", () => {
  test("no production named: every line is PASS or INFO, in order, with the account printed by id", async () => {
    const result = await lines();
    expect(failing(result)).toEqual([]);
    expect(result.map((line) => line.number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
    expect(result.filter((line) => line.level === "INFO").map((line) => line.number)).toEqual([5, 11, 12, 13, 15, 16]);
    expect(result.filter((line) => line.level === "PASS").map((line) => line.number)).toEqual([1, 2, 3, 4, 6, 7, 8, 9, 10, 14]);
    expect(at(result, 8).fact).toContain(ACCOUNT);
    expect(result.some((line) => line.fact.includes(EMAIL) || line.source.includes(EMAIL))).toBe(false);
    // Check 11 prints its scope, and a class outside it that is not ready is INFO, not FAIL.
    expect(at(result, 11).fact).toContain("checked scope: agent-authoring, model-review");
    expect(at(result, 11).fact).toContain("outside the checked scope");
    expect(at(result, 11).fact).toContain("analysis: bounded by class cap and production budget, no per-call confirmation");
    expect(at(result, 11).fact).toContain("media: needs a confirmed price per call");
  });

  test("a named production: budget and fence PASS, stuck work INFO, and nothing fails", async () => {
    const result = await lines({ input: named });
    expect(failing(result)).toEqual([]);
    expect(at(result, 12)).toMatchObject({ level: "PASS", fact: "limit 5000000, spent 0, reserved 0 micro-USD" });
    expect(at(result, 13)).toMatchObject({ level: "PASS", fact: "active, null epoch" });
    expect(at(result, 16)).toMatchObject({ level: "INFO" });
    expect(at(result, 16).fact).toContain("editorial queued past retry: none");
  });

  test("the audio medium evaluates its own package standing and says which medium", async () => {
    const result = await lines({ input: { medium: "audio" } });
    expect(failing(result)).toEqual([]);
    expect(at(result, 14).fact.startsWith("audio: package check decides")).toBe(true);
    expect((await lines()).find((line) => line.number === 14)?.fact.startsWith("picture: package check decides")).toBe(true);
  });

  test("the passing world issues only describe and read calls and never a gcloud write", async () => {
    const w = world();
    const db = await seeded();
    await studioPreflight({ ...INPUT, ...named }, { run: w.run, fetch: fetchWith(), now: () => NOW, open: async () => ({ db, close: async () => { } }) });
    expect(w.calls.length).toBeGreaterThan(0);
    for (const args of w.calls) expect(["run", "scheduler", "logging"]).toContain(args[0]!);
    for (const args of w.calls) expect(args.some((arg) => /^(update|deploy|execute|pause|resume|create|delete)$/.test(arg))).toBe(false);
  });

  test("the store handed to the checks refuses every write before it commits", async () => {
    const db = new MemoryStateDatabase();
    const wrapped = readOnlyStateDatabase(db);
    await expect(wrapped.transaction(async (tx) => { tx.set("scratch/x", 1); })).rejects.toBeInstanceOf(ReadOnlyStateWrite);
    expect(await db.get("scratch/x")).toBeNull();
  });

  test("the script reaches the store only through the read-only wrapper and opens no transaction of its own", async () => {
    const source = await Bun.file(new URL("./preflight.ts", import.meta.url)).text();
    expect(source.match(/opened\.db/g)).toHaveLength(1);
    expect(source).toContain("readOnlyStateDatabase(opened.db)");
    expect(/\b(?:transaction|runTransaction|batch|bulkWriter)\(/.test(source)).toBe(false);
  });
});

describe("studio preflight, negative controls: each check turns FAIL", () => {
  test("1: a revision the service does not serve stops at check 1", async () => {
    const result = await lines({ fetch: fetchWith({ revision: "c".repeat(40) }) });
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ number: 1, level: "FAIL" });
  });

  test("2: an unsuccessful deploy of the commit fails check 2", async () => {
    expect(failing(await lines({ fetch: fetchWith({ deployConclusion: "failure" }) }))).toEqual([2]);
  });

  test("3: a service whose STUDIO_SOURCE_REVISION is another commit, or whose image is not a digest, fails check 3", async () => {
    expect(failing(await lines({ world: { serviceRevision: "d".repeat(40) } }))).toEqual([3]);
    expect(failing(await lines({ world: { serviceImage: "us-docker.pkg.dev/p/studio/baklot-studio:latest" } })).includes(3)).toBe(true);
  });

  test("4: a missing job, and a job on another image digest, fail check 4", async () => {
    for (const name of ["studio-work", "studio-editorial", "studio-media", "studio-delivery"]) expect(failing(await lines({ world: { missingJob: name } }))).toEqual([4]);
    expect(failing(await lines({ world: { jobImage: OTHER_IMAGE } }))).toEqual([4]);
    for (const name of ["studio-work", "studio-editorial", "studio-media", "studio-delivery"]) expect(failing(await lines({ world: { wrongIdentity: name } }))).toEqual([4]);
  });

  test("5: a worker service that is not on its ready revision fails check 5", async () => {
    for (const name of ["studio-inspection", "studio-assembly", "studio-render", "studio-media-fetch-broker"]) expect(failing(await lines({ world: { unreadyWorker: name } }))).toEqual([5]);
  });

  test("6: a scheduler attempt that ended in an error fails check 6", async () => {
    expect(failing(await lines({ world: { schedulerError: true } }))).toEqual([6]);
  });

  test("7: a sweep that reports release refresh unavailable, or a missing cursor, fails check 7", async () => {
    expect(failing(await lines({ world: { refresh: "unavailable" } }))).toEqual([7]);
    expect(failing(await lines({ store: { omit: ["cursor"] } }))).toEqual([7]);
    expect(failing(await lines({ world: { otherRelease: true } }))).toEqual([7]);
  });

  test("8: an account with no identity, or one the service does not allow, fails check 8 and stops the facts that depend on it", async () => {
    const unknown = await lines({ store: { omit: ["identity"] } });
    expect(failing(unknown)).toEqual(expect.arrayContaining([8, 9, 10, 11]));
    expect(failing(await lines({ world: { allowlist: "someone@example.test" } })).includes(8)).toBe(true);
  });

  test("9: the assistant executor with no studio:work grant fails check 9", async () => {
    expect(failing(await lines({ store: { executor: "assistant" } }))).toEqual([9]);
  });

  test("10: a missing Gemini key fails check 10", async () => {
    expect(failing(await lines({ store: { omit: ["gemini"] } }))).toContain(10);
  });

  test("11: an unset cap on agent-authoring or model-review fails check 11, with or without a production", async () => {
    for (const input of [{}, named]) {
      for (const capped of [["model-review"], ["agent-authoring"], []] as const) {
        const result = await lines({ store: { capped }, input });
        expect(at(result, 11).level).toBe("FAIL");
        expect(at(result, 11).fact).toContain("not ready in checked scope: no_cap");
      }
    }
    expect(at(await lines({ store: { omit: ["cap"] } }), 11).level).toBe("FAIL");
  });

  test("12: a production whose budget limit is zero fails check 12", async () => {
    expect(failing(await lines({ store: { budgetLimitMicros: 0 }, input: named }))).toEqual([12]);
  });

  test("13: a production that was resumed (a non-null epoch) fails check 13", async () => {
    expect(failing(await lines({ store: { resumed: true }, input: named }))).toEqual([13]);
  });

  test("14: a shipped release whose package check cannot decide fails check 14, and names the medium", async () => {
    const unarmed = { ...STUDIO_GATE_RELEASE(), instruments: { ...STUDIO_GATE_RELEASE().instruments, "package-inspection": { implementationDigest: null, controls: {} } } };
    for (const medium of ["picture", "audio"] as const) {
      const result = await lines({ release: unarmed, input: { medium } });
      expect(failing(result)).toEqual([14]);
    }
    expect(at(await lines({ release: unarmed }), 14).fact).toBe("The required fact is absent, invalid, or could not be read.");
  });

  test("11, 12, 13 and 16: a named production that is not in the store fails every fact that reads it", async () => {
    const result = await lines({ store: { omit: ["production"] }, input: named });
    expect(failing(result)).toEqual([11, 12, 13, 16]);
  });

  test("15: the attestation line is INFO whether or not an attestation is stored", async () => {
    expect(at(await lines(), 15).level).toBe("INFO");
    expect(at(await lines(), 15).fact).toContain("attestation absent or inventory differs");
  });
});
