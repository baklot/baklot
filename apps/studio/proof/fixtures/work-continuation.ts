import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withArtifactScope } from "../../../../packages/core/src/gcs-store.ts";
import type { SoundEdit } from "../../../../packages/core/src/studio/documents/sound-edit.ts";
import type { Timeline } from "../../../../packages/core/src/studio/documents/timeline.ts";
import { requestAgentWorkDispatch } from "../../../../packages/pipeline/src/hosted/studio/agent-dispatch.ts";
import { readAgentExecutor, setAgentExecutor } from "../../../../packages/pipeline/src/hosted/studio/agent-executor.ts";
import { loadStudioAgentTasks } from "../../../../packages/pipeline/src/hosted/studio/agent-instructions.ts";
import type { StudioAgentOutput } from "../../../../packages/pipeline/src/hosted/studio/agent-ports.ts";
import { agentWorkIndexPath, agentWorkOpenPath, agentWorkPath, readAgentWork, readAgentWorkIndex, readAgentWorkOpen } from "../../../../packages/pipeline/src/hosted/studio/agent-records.ts";
import { advanceAgentWork, confirmStudioEditorialHeldMake } from "../../../../packages/pipeline/src/hosted/studio/agent-work.ts";
import { advanceEditorial } from "../../../../packages/pipeline/src/hosted/studio/editorial/advance.ts";
import { editorialRenderFor } from "../../../../packages/pipeline/src/hosted/studio/editorial/renders.ts";
import type { StudioEditorialRender } from "../../../../packages/core/src/studio/editorial-render.ts";
import { readStudioLiveHead } from "../../../../packages/pipeline/src/hosted/studio/live-feed.ts";
import type { StudioReviewOpened } from "../../../../packages/pipeline/src/hosted/studio/media-ports.ts";
import { readStageCalls } from "../../../../packages/pipeline/src/hosted/studio/stage-calls.ts";
import { studioEditorialHeldMake, studioEditorialHeldMakeStartsDetailed } from "../../../../packages/pipeline/src/hosted/studio/starts.ts";
import { studioDigest } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import { studioRuntimeOf } from "../../server/app.ts";
import { productionBudgetPath } from "../../../../packages/pipeline/src/hosted/budget-state.ts";
import { hostedCredentialDocumentId } from "../../../../packages/pipeline/src/hosted/credential-identity.ts";
import { operationClassSettingsPath } from "../../../../packages/pipeline/src/hosted/operation-class-settings.ts";
import { accountPath, type StudioAccountRecord } from "../../server/identity.ts";
import { deployedAgentWorkOptions } from "../../server/work-main.ts";
import { startStudioLocalStack, type StudioLocalStackOptions } from "../../server/local-stack.ts";
import { makeEditorialFixture } from "./editorial.ts";
import { seedEditorialProduction, type SeededEditorialProduction } from "./editorial-seed.ts";

const WAIT_MS = 120_000;
const OWNER_EMAIL = "owner@continuation.example";
const REVIEWER_EMAIL = "reviewer@continuation.example";
const REVIEWER_ID = "acct_reviewer_continuation";
const SHOT_FRAMES = { SH001: 29, SH002: 32, SH003: 29 } as const;
const CUT_FRAMES = SHOT_FRAMES.SH001 + SHOT_FRAMES.SH002 + SHOT_FRAMES.SH003;

export interface WorkContinuationOptions {
  /** False removes the editorial group from the work job's environment: the negative control. Default true. */
  readonly editorialGroup?: boolean;
  /** The client bundle the local stack serves, for a caller that builds its own. */
  readonly bundleDir?: string;
  readonly stack?: Pick<StudioLocalStackOptions, "inspectionSpawn" | "wireFakes" | "pricing">;
}

export interface WorkContinuationFacts {
  readonly candidateId: string;
  readonly workState: string | undefined;
  /** The render record for the candidate, or null when nothing started one. */
  readonly render: StudioEditorialRender | null;
  /** The editorial launches the work job made for the candidate's render. */
  readonly launches: number;
  /** The live feed's position when the candidate was recorded and when the render had finished. */
  readonly liveBefore: number;
  readonly liveAfter: number;
  /** Review-open mail sent through the job's composed runtime: the captured recipients. */
  readonly mailed: readonly string[];
}

function pause(ms: number): Promise<void> {
  const ticked = Promise.withResolvers<void>();
  setTimeout(ticked.resolve, ms);
  return ticked.promise;
}

async function until<T>(read: () => Promise<T | null | undefined>, what: string): Promise<T> {
  const end = Date.now() + WAIT_MS;
  for (;;) {
    const value = await read();
    if (value !== null && value !== undefined) return value;
    if (Date.now() >= end) throw new Error(`${what} did not happen within ${WAIT_MS} ms`);
    await pause(200);
  }
}

/** The first cut the scripted editor hands in: each shot on its line, in order. */
function firstCut(seed: SeededEditorialProduction): { timeline: Timeline; sound: SoundEdit } {
  const timeline: Timeline = {
    schemaVersion: 1, fps: 30,
    items: seed.shotIds.map((shotId) => ({ kind: "take" as const, shotId, take: seed.takes[shotId], inFrame: 0, outFrame: SHOT_FRAMES[shotId] })),
    transitions: [
      { from: "SH001", to: "SH002", method: "cut", frames: 0, audioRelation: "none" },
      { from: "SH002", to: "SH003", method: "cut", frames: 0, audioRelation: "none" },
    ],
  };
  const voice = (id: "L1" | "L2" | "L3", shotId: "SH001" | "SH002" | "SH003", fadeOutFrames = 0) =>
    ({ kind: "voice" as const, artifact: seed.voices[id], anchor: { shotId, offsetFrames: 0 }, sourceInFrame: 0, durationInFrames: SHOT_FRAMES[shotId], volume: 1, duckTo: 0.3, fadeInFrames: 0, fadeOutFrames });
  const placements: SoundEdit["placements"] = {
    L1: voice("L1", "SH001"), L2: voice("L2", "SH002"), L3: voice("L3", "SH003", 15),
    MUSIC: { kind: "score", artifact: seed.score, anchor: { shotId: "SH001", offsetFrames: 0 }, sourceInFrame: 0, durationInFrames: CUT_FRAMES, volume: 0.4, fadeInFrames: 0, fadeOutFrames: 0 },
    BED: { kind: "bed", artifact: seed.bed, anchor: { shotId: "SH001", offsetFrames: 0 }, sourceInFrame: 0, durationInFrames: CUT_FRAMES, volume: 0.4, fadeInFrames: 0, fadeOutFrames: 0, loop: false },
  };
  return { timeline, sound: { schemaVersion: 2, placements, intentionalSilences: [], duckRampFrames: 10 } };
}

/**
 * Hosted agent work records a First cut on a local stack that runs the deployed work job's entry and the deployed editorial job's entry,
 * with no page open and no request made: the scripted editor stands where the model would, and everything after it is the deployed code.
 * It returns what happened; callers assert on it, or print it as lane lines.
 */
export async function runWorkContinuation(options: WorkContinuationOptions = {}): Promise<WorkContinuationFacts> {
  const dir = await mkdtemp(join(tmpdir(), "work-continuation-"));
  const mailed: string[] = [];
  let scripted: { timeline: Timeline; sound: SoundEdit } | undefined;
  let reviewers: StudioReviewOpened | undefined;
  const local = await startStudioLocalStack({
    accounts: [OWNER_EMAIL],
    ...(options.bundleDir === undefined ? {} : { bundleDir: options.bundleDir }),
    ...(options.stack ?? {}),
    inProcessWork: {
      ...(options.editorialGroup === false ? { env: (env: Record<string, string>) => { const { STUDIO_EDITORIAL_JOB: _job, STUDIO_ASSEMBLY_URL: _url, ...rest } = env; return rest; } } : {}),
      bind: (runtime) => ({
        runtime: {
          ...runtime,
          agentExecutor: {
            async run(rt, _address, work, context) {
              if (work.stageId !== "cut" || work.kind !== "make" || scripted === undefined) throw new Error(`unexpected ${work.stageId} ${work.kind} work`);
              // A review round opened during agent work notifies through the runtime this job composed from its environment.
              if (reviewers !== undefined) await rt.media?.notify(reviewers);
              const output: StudioAgentOutput = {
                workId: work.workId, answerDigest: `sha256:${"1".repeat(64)}`, kind: "made",
                made: {
                  documents: [
                    { artifactId: "timeline", operations: [{ op: "set", path: "", from: null, before: null, value: scripted.timeline as never }] },
                    { artifactId: "sound-edit", operations: [{ op: "set", path: "", from: null, before: null, value: scripted.sound as never }] },
                  ],
                  expectedEffects: ["The accepted takes, narration and music are placed in the cut."],
                },
                answers: [],
                executor: { kind: "hosted", provider: null, model: null, clientId: null, promptDigest: "sha256:scripted" },
              };
              await context.complete(output);
            },
          },
        },
        options: deployedAgentWorkOptions(),
      }),
    },
  });
  try {
    const fixture = await makeEditorialFixture(dir);
    const seed = await seedEditorialProduction({ local, accountId: "continuation-owner" } as never, fixture);
    scripted = firstCut(seed);
    const address = { accountId: seed.accountId, productionId: seed.productionId };
    const db = local.deps.db;
    const restore = local.setRelease(seed.release);
    const runtime = studioRuntimeOf(local.deps);
    const person = { kind: "person" as const, accountId: seed.accountId };

    await db.transaction(async (tx) => {
      const base = { format: "studio-account-v1" as const, createdAt: Date.now() };
      // The owner's budget, per-class caps and provider keys are what quote the First cut maker's price.
      const budgetPath = productionBudgetPath(address.accountId, address.productionId);
      const budget = await tx.get<Record<string, unknown>>(budgetPath);
      if (budget === null) throw new Error("the production budget is missing");
      tx.set<StudioAccountRecord>(accountPath(seed.accountId), { ...base, email: OWNER_EMAIL });
      tx.set<StudioAccountRecord>(accountPath(REVIEWER_ID), { ...base, email: REVIEWER_EMAIL });
      tx.set(budgetPath, { ...budget, limitMicros: 20_000_000 });
      tx.set(operationClassSettingsPath(address.accountId), { schemaVersion: 1, revision: 1, classes: {
        "agent-authoring": { maxOperationMicroUsd: 120_000 }, "model-review": { maxOperationMicroUsd: 30_000 },
      } });
      for (const provider of ["gemini", "openai"]) tx.set(`providerCredentials/${hostedCredentialDocumentId(address.accountId, provider)}`, { schema: 1, revision: 1, state: "active" });
    });
    reviewers = { address, stageId: "cut", version: { eligibleReviewersByRole: { checker: [{ kind: "person", accountId: REVIEWER_ID }] } } } as unknown as StudioReviewOpened;

    // The launches the work job makes through its editorial port are counted at the stack's own launcher, which is the port it was handed.
    const launched: string[] = [];
    const jobs = local.deps.editorial!.jobs;
    const start = jobs.start.bind(jobs);
    jobs.start = async (target) => { launched.push(target.renderId); return start(target); };

    await setAgentExecutor(runtime, address, { person, executor: "studio", expectedRevision: (await readAgentExecutor(db, address.accountId)).revision });
    // The input probe is what holds the First cut maker; it runs through the editorial job entry.
    await withArtifactScope({ untilMs: Date.now() + WAIT_MS }, () => advanceEditorial(runtime, address));
    await until(async () => { const probe = await editorialRenderFor(db, address, "takes", 1); return probe?.state === "finished" ? probe : null; }, "the input probe");

    // The seed accepts its stages without the acts that would queue their reads; only the First cut maker is this leg's work.
    const tasks = loadStudioAgentTasks();
    const last = (await readStageCalls(db, address, "sound")).filter((call) => call.call === "accept").at(-1);
    if (last === undefined) throw new Error("the seeded production has no accepted input");
    await withArtifactScope({ untilMs: Date.now() + WAIT_MS }, () => advanceAgentWork(runtime, address, { kind: "stage_call", stageId: "sound", callId: last.id }, (id) => tasks[id]));
    await db.transaction(async (tx) => {
      const [index, open] = await Promise.all([readAgentWorkIndex(tx, address), readAgentWorkOpen(tx, address.accountId)]);
      const keep = index.open.filter((entry) => entry.stageId === "cut" && entry.kind === "make");
      for (const entry of index.open) if (!keep.includes(entry)) tx.delete(agentWorkPath(address, entry.workId));
      tx.set(agentWorkIndexPath(address), { ...index, open: keep });
      tx.set(agentWorkOpenPath(address.accountId), { ...open, items: open.items.filter((item) => item.productionId !== address.productionId || keep.some((entry) => entry.workId === item.workId)) });
    });

    // The owner confirms the quoted price, which queues the make and asks for the work job. Nothing else starts it.
    const held = await studioEditorialHeldMake(runtime, address, "cut");
    if (held === null) throw new Error("the First cut maker is not held for its price");
    const quote = await studioEditorialHeldMakeStartsDetailed(runtime, address, held);
    if (quote === null || quote.quoteExecutor === undefined) throw new Error("the held First cut has no quoted price");
    const startsDigest = studioDigest({ starts: quote.starts, workId: held.workId, executor: quote.quoteExecutor });
    const workId = await confirmStudioEditorialHeldMake(runtime, address, { person, stageId: "cut", startsDigest, expectedEpoch: null });
    const dispatched = await requestAgentWorkDispatch(runtime, address, null);
    if (!dispatched.ok) throw new Error(`the work job was not requested: ${String((dispatched.error as Error | undefined)?.message)}`);
    const done = await until(async () => { const work = await readAgentWork(db, address, workId); return work?.state === "done" || work?.state === "unusable" ? work : null; }, "the First cut work");
    const candidateId = done.resultId ?? "";
    const liveBefore = (await readStudioLiveHead(db, address)).seq;
    await local.work?.settled();

    let render: StudioEditorialRender | null = null;
    if (options.editorialGroup !== false) {
      render = await until(async () => { const found = await editorialRenderFor(db, address, "cut", candidateId); return found?.state === "finished" || found?.state === "failed" ? found : null; }, "the candidate's render");
      await until(async () => (await readStudioLiveHead(db, address)).seq > liveBefore ? true : null, "the render's live feed entry");
    } else {
      render = await editorialRenderFor(db, address, "cut", candidateId);
    }
    const liveAfter = (await readStudioLiveHead(db, address)).seq;
    mailed.push(...local.resend.messages().filter((message) => message.to === REVIEWER_EMAIL).map((message) => message.to));
    restore();
    return { candidateId, workState: done.state, render, launches: launched.filter((id) => id === render?.renderId).length, liveBefore, liveAfter, mailed: [...mailed] };
  } finally {
    await local.close();
    await rm(dir, { recursive: true, force: true });
  }
}
