import { describe, expect, test } from "bun:test";
import { describeStudioResource, readyStudioRevision, studioResourceContainer } from "./live-facts.ts";

const service = {
  status: {
    latestCreatedRevisionName: "studio-1", latestReadyRevisionName: "studio-1",
    conditions: [{ type: "Ready", status: "True" }], traffic: [{ revisionName: "studio-1", percent: 100 }],
  },
  spec: { template: { spec: { containers: [{ image: "studio@sha256:abc" }] } } },
};

describe("preflight resource facts", () => {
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
});
