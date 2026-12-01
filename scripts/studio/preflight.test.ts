import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../packages/pipeline/src/hosted/memory-state.ts";
import { readOnlyStateDatabase, ReadOnlyStateWrite } from "../../packages/pipeline/src/hosted/read-only-state.ts";
import { studioPreflight, type PreflightDependencies, type PreflightInput } from "./preflight.ts";

const REVISION = "a".repeat(40);
const IMAGE = `us-docker.pkg.dev/p/studio/baklot-studio@sha256:${"b".repeat(64)}`;
const ORIGIN = "https://studio.example";
const INPUT: PreflightInput = { project: "proj", region: "us-central1", account: "owner@example.test", medium: "picture", origin: ORIGIN, revision: REVISION, repository: "owner/repo", token: "t" };

function service(revision = REVISION): Record<string, unknown> {
  return {
    status: { latestCreatedRevisionName: "studio-1", latestReadyRevisionName: "studio-1", conditions: [{ type: "Ready", status: "True" }], traffic: [{ revisionName: "studio-1", percent: 100 }] },
    spec: { template: { spec: { containers: [{ image: IMAGE, env: [{ name: "STUDIO_SOURCE_REVISION", value: revision }, { name: "STUDIO_FIRESTORE_DATABASE", value: "db" }, { name: "STUDIO_ACCOUNTS", value: "owner@example.test" }] }] } } },
  };
}

function job(name: string, identity: string): Record<string, unknown> {
  return { metadata: { name }, spec: { template: { spec: { template: { spec: { serviceAccountName: identity, containers: [{ image: IMAGE }] } } } } } };
}

/** A gcloud stub that answers every describe, logging call arguments. */
function world(options: { schedulerError?: boolean; serviceRevision?: string; refresh?: "ran" | "unavailable"; scan?: string } = {}): { run: PreflightDependencies["run"]; calls: string[][] } {
  const calls: string[][] = [];
  const now = Date.parse("2026-12-01T00:00:00Z");
  const run: NonNullable<PreflightDependencies["run"]> = async (args) => {
    calls.push([...args]);
    const text = args.join(" ");
    if (text.startsWith("run services describe studio ")) return JSON.stringify(service(options.serviceRevision));
    if (text.startsWith("run services describe")) return JSON.stringify({ status: { latestCreatedRevisionName: "w-1", latestReadyRevisionName: "w-1", conditions: [{ type: "Ready", status: "True" }], traffic: [{ revisionName: "w-1", percent: 100 }] } });
    if (text.startsWith("run jobs describe studio-work")) return JSON.stringify(job("studio-work", "studio-runtime@proj.iam.gserviceaccount.com"));
    if (text.startsWith("run jobs describe studio-editorial")) return JSON.stringify(job("studio-editorial", "studio-runtime@proj.iam.gserviceaccount.com"));
    if (text.startsWith("run jobs describe studio-media")) return JSON.stringify(job("studio-media", "studio-media@proj.iam.gserviceaccount.com"));
    if (text.startsWith("run jobs describe studio-delivery")) return JSON.stringify(job("studio-delivery", "studio-media@proj.iam.gserviceaccount.com"));
    if (text.startsWith("scheduler jobs describe")) {
      return JSON.stringify({ state: "ENABLED", lastAttemptTime: new Date(now - 60_000).toISOString(), httpTarget: { uri: `${ORIGIN}/__work/sweep`, oidcToken: { audience: `${ORIGIN}/__work/sweep` } }, ...(options.schedulerError ? { status: { code: 7 } } : {}) });
    }
    if (text.startsWith("logging read")) {
      return JSON.stringify([{ textPayload: `studio work sweep: 1 productions, 0 steps, 0 settled, ${options.refresh === "unavailable" ? "release refresh unavailable" : `0 refreshed, release ${"0".repeat(64)}, scan ${options.scan ?? "complete"}`}` }]);
    }
    throw new Error(`unexpected gcloud call: ${text}`);
  };
  return { run, calls };
}

function fetchWith(options: { revision?: string; deployConclusion?: string } = {}): typeof fetch {
  return async (input) => {
    const url = String(input);
    if (url.endsWith("/auth/session")) return new Response(null, { headers: { "x-studio-revision": options.revision ?? REVISION } });
    if (url.includes("/actions/workflows/studio-deploy.yml/runs")) {
      return Response.json({ workflow_runs: [{ id: 9, head_sha: REVISION, head_branch: "main", status: "completed", conclusion: options.deployConclusion ?? "success" }] });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
}

const emptyOpen = async () => ({ db: new MemoryStateDatabase(), close: async () => { } });

async function passing(overrides: Partial<PreflightDependencies> = {}, input: Partial<PreflightInput> = {}): Promise<Awaited<ReturnType<typeof studioPreflight>>> {
  const w = world();
  return studioPreflight({ ...INPUT, ...input }, { run: w.run, fetch: fetchWith(), now: () => Date.parse("2026-12-01T00:00:00Z"), open: emptyOpen, ...overrides });
}

describe("studio preflight", () => {
  test("every line is PASS or INFO when the world is correct, and the write wrapper refuses writes", async () => {
    const lines = await passing();
    expect(lines.filter((line) => line.level === "FAIL")).toEqual([]);
    expect(lines.map((line) => line.number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16].filter((n) => n <= lines.length));
    // Check 15 and check 16 are the INFO-only lines; check 5 is INFO because the broker is not exercised.
    expect(lines.filter((line) => line.level === "INFO").map((line) => line.number)).toEqual(expect.arrayContaining([5, 15, 16]));
    const wrapped = readOnlyStateDatabase(new MemoryStateDatabase());
    await expect(wrapped.transaction(async (tx) => { tx.set("x", 1); })).rejects.toBeInstanceOf(ReadOnlyStateWrite);
  });

  test("negative control: a revision the service does not serve stops at check 1", async () => {
    const lines = await passing({ fetch: fetchWith({ revision: "c".repeat(40) }) });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ number: 1, level: "FAIL" });
  });

  test("negative control: an unsuccessful deploy fails check 2", async () => {
    const lines = await passing({ fetch: fetchWith({ deployConclusion: "failure" }) });
    expect(lines.find((line) => line.number === 2)).toMatchObject({ level: "FAIL" });
  });

  test("negative control: a scheduler error fails check 6", async () => {
    const w = world({ schedulerError: true });
    const lines = await studioPreflight(INPUT, { run: w.run, fetch: fetchWith(), now: () => Date.parse("2026-12-01T00:00:00Z"), open: emptyOpen });
    expect(lines.find((line) => line.number === 6)).toMatchObject({ level: "FAIL" });
  });

  test("negative control: an unavailable refresh fails check 7", async () => {
    const w = world({ refresh: "unavailable" });
    const lines = await studioPreflight(INPUT, { run: w.run, fetch: fetchWith(), now: () => Date.parse("2026-12-01T00:00:00Z"), open: emptyOpen });
    expect(lines.find((line) => line.number === 7)).toMatchObject({ level: "FAIL" });
  });

  test("no gcloud call mutates anything: every call is a describe, read, or list", async () => {
    const w = world();
    await studioPreflight(INPUT, { run: w.run, fetch: fetchWith(), now: () => Date.parse("2026-12-01T00:00:00Z"), open: emptyOpen });
    for (const args of w.calls) expect(args[0] === "run" || args[0] === "scheduler" || args[0] === "logging").toBe(true);
    for (const args of w.calls) expect(args.some((arg) => /^(update|deploy|execute|pause|resume|create|delete)$/.test(arg))).toBe(false);
  });
});
