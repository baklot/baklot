import { expect, test } from "bun:test";
import type { StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { StudioWorkStopped } from "../../src/hosted/studio/resume-hold.ts";
import { STUDIO_STAGE_MODULES } from "../../src/hosted/studio/stages/index.ts";
import { ADDRESS, runtimeOver, startedProduction } from "./fixtures/change-harness.ts";

test("each editorial candidate hook runs its engine and forwards the work epoch", async () => {
  const db = await startedProduction();
  const base = runtimeOver(db, null);
  let starts = 0;
  const runtime: StudioRuntime = {
    ...base,
    media: {} as NonNullable<StudioRuntime["media"]>,
    editorial: { worker: null, jobs: { async start() { starts++; return false; } } },
  };
  const staleEpoch = "00000000-0000-4000-8000-000000000099";
  for (const stageId of ["cut", "sound-edit", "picture", "mix", "titles-captions"] as const) {
    const hook = STUDIO_STAGE_MODULES[stageId].candidateRecorded;
    expect(hook, stageId).toBeDefined();
    await expect(hook!(runtime, ADDRESS, { candidateId: "candidate_lazy_hook", expectedEpoch: staleEpoch }), stageId)
      .rejects.toBeInstanceOf(StudioWorkStopped);
    await expect(hook!(base, ADDRESS, { candidateId: "candidate_lazy_hook", expectedEpoch: null }), stageId).resolves.toBeUndefined();
  }
  expect(starts).toBe(0);
});
