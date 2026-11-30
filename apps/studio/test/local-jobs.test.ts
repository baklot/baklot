import { describe, expect, spyOn, test } from "bun:test";
import { createCloudRunJobDispatcher } from "../../../packages/bridge/src/cloud-run-job.ts";
import type { StudioAgentLaunchPermit } from "../../../packages/pipeline/src/hosted/studio/agent-ports.ts";
import { readDeployedJobConfig } from "../server/config.ts";
import { readEditorialContinuationSettings, readStudioEditorialAssemblyUrl } from "../server/editorial-job.ts";
import { localJobEnv, localWorkDispatcher } from "../server/local-jobs.ts";
import { readStudioMediaJobEnvironment } from "../server/media-job.ts";
import * as workMain from "../server/work-main.ts";
import { studioWorkJobPorts } from "../server/work-main.ts";
import { testDeps } from "./support.ts";
import { localStudioMediaRuntime } from "../server/media-runtime.ts";
import type { StudioServerDeps } from "../server/deps.ts";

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
    for (const process of ["studio-work", "studio-editorial"] as const) {
      const env = localJobEnv({ deps: testDeps({ mail }) }, process, "runner-1");
      expect(studioWorkJobPorts(readDeployedJobConfig(env))).toEqual({ work: true, media: true, editorial: true, mail: true });
      expect(readStudioMediaJobEnvironment(env).runner).toBe("runner-1");
      expect(readStudioEditorialAssemblyUrl(env)).toBe("https://assembly.local.test");
      expect(readEditorialContinuationSettings(env).editorial).toEqual({ region: "local", job: "studio-editorial" });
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
