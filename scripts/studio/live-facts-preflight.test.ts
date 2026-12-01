import { describe, expect, test } from "bun:test";
import { describeStudioResource, latestStudioDeploy, readyStudioRevision, studioResourceContainer, studioSchedulerReady } from "./live-facts.ts";

const service = {
  status: {
    latestCreatedRevisionName: "studio-1", latestReadyRevisionName: "studio-1",
    conditions: [{ type: "Ready", status: "True" }], traffic: [{ revisionName: "studio-1", percent: 100 }],
  },
  spec: { template: { spec: { containers: [{ image: "studio@sha256:abc" }] } } },
};

describe("preflight resource facts", () => {
  test("reads the newest deploy for the exact revision without dispatching", async () => {
    const revision = "a".repeat(40);
    const fake: typeof fetch = async (input, init) => {
      expect(init?.method).toBeUndefined();
      const url = new URL(String(input));
      expect(url.searchParams.get("head_sha")).toBe(revision);
      expect(url.searchParams.get("branch")).toBe("main");
      return Response.json({ workflow_runs: [{ id: 1, head_sha: revision, head_branch: "main", status: "completed", conclusion: "success" }] });
    };
    expect(await latestStudioDeploy({ repository: "owner/repo", revision, token: "test", fetch: fake })).toEqual({ id: 1, status: "completed", conclusion: "success" });
    const wrong: typeof fetch = async () => Response.json({ workflow_runs: [{ id: 1, head_sha: "b".repeat(40), head_branch: "main", status: "completed", conclusion: "success" }] });
    await expect(latestStudioDeploy({ repository: "owner/repo", revision, token: "test", fetch: wrong })).rejects.toThrow("invalid deploy run record");
  });

  test("reads a service without invoking or modifying it", async () => {
    let args: readonly string[] = [];
    const result = await describeStudioResource({ kind: "service", name: "studio", project: "project-id", region: "us-central1", run: async (call) => { args = call; return JSON.stringify(service); } });
    expect(args).toEqual(["run", "services", "describe", "studio", "--region=us-central1", "--project=project-id", "--format=json"]);
    expect(readyStudioRevision(result)).toBe("studio-1");
    expect(studioResourceContainer(result, "service")?.image).toBe("studio@sha256:abc");
  });

  test("refuses split traffic, an unready revision and a malformed container", () => {
    expect(readyStudioRevision({ ...service, status: { ...service.status, traffic: [{ revisionName: "studio-2", percent: 100 }] } })).toBeNull();
    expect(readyStudioRevision({ ...service, status: { ...service.status, conditions: [{ type: "Ready", status: "False" }] } })).toBeNull();
    expect(studioResourceContainer({ spec: { template: { spec: { containers: [] } } } }, "service")).toBeNull();
  });

  test("reads the nested job container and rejects resource names that are flags", async () => {
    const job = { spec: { template: { spec: { template: { spec: { containers: [{ image: "job" }] } } } } } };
    expect(studioResourceContainer(job, "job")?.image).toBe("job");
    await expect(describeStudioResource({ kind: "job", name: "--bad", project: "project-id", region: "us-central1", run: async () => "{}" })).rejects.toThrow("invalid studio resource identifier");
  });

  test("requires an enabled scheduler with a recent successful attempt to the sweep", () => {
    const now = Date.parse("2026-01-01T00:00:00Z"), origin = "https://studio.example";
    const url = `${origin}/__work/sweep`;
    const job = { state: "ENABLED", lastAttemptTime: "2025-12-31T23:59:00Z", httpTarget: { uri: url, oidcToken: { audience: url } } };
    expect(studioSchedulerReady(job, origin, now)).toBe(true);
    expect(studioSchedulerReady({ ...job, status: { code: 7 } }, origin, now)).toBe(false);
    expect(studioSchedulerReady({ ...job, lastAttemptTime: "2025-12-31T23:50:00Z" }, origin, now)).toBe(false);
    expect(studioSchedulerReady({ ...job, httpTarget: { uri: url, oidcToken: { audience: origin } } }, origin, now)).toBe(false);
  });
});
