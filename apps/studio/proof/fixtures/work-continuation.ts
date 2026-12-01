import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withArtifactScope } from "../../../../packages/core/src/gcs-store.ts";
import type { StudioEditorialRender } from "../../../../packages/core/src/studio/editorial-render.ts";
import type { StudioGateRelease } from "../../../../packages/core/src/studio/gate-release.ts";
import type { SoundEdit } from "../../../../packages/core/src/studio/documents/sound-edit.ts";
import type { Timeline } from "../../../../packages/core/src/studio/documents/timeline.ts";
import { createGeminiWireFake, GEMINI_FAKE_API_KEY, GEMINI_HOST } from "../../../../packages/providers/test/wire-fakes/gemini.ts";
import { assembleAgentContext } from "../../../../packages/pipeline/src/hosted/studio/agent-context.ts";
import { readAgentExecutor } from "../../../../packages/pipeline/src/hosted/studio/agent-executor.ts";
import { loadStudioAgentTasks } from "../../../../packages/pipeline/src/hosted/studio/agent-instructions.ts";
import { agentWorkIndexPath, agentWorkOpenPath, agentWorkPath, readAgentWork, readAgentWorkIndex, readAgentWorkOpen, readStageAgentReadHead } from "../../../../packages/pipeline/src/hosted/studio/agent-records.ts";
import { advanceAgentWork } from "../../../../packages/pipeline/src/hosted/studio/agent-work.ts";
import { advanceEditorial } from "../../../../packages/pipeline/src/hosted/studio/editorial/advance.ts";
import { editorialRenderFor } from "../../../../packages/pipeline/src/hosted/studio/editorial/renders.ts";
import type { StudioReviewOpened } from "../../../../packages/pipeline/src/hosted/studio/media-ports.ts";
import { readStageCalls } from "../../../../packages/pipeline/src/hosted/studio/stage-calls.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { studioDigest, type StudioRuntime } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import { advanceStudioProduction } from "../../../../packages/pipeline/src/hosted/studio/production-work.ts";
import { studioAgentReviewSource } from "../../server/agent-review-source.ts";
import { studioRuntimeOf } from "../../server/app.ts";
import { startStudioLocalStack, type StudioLocalStack, type StudioLocalStackOptions } from "../../server/local-stack.ts";
import { SIGN_IN_SUBJECT } from "../../server/sign-in-mail.ts";
import { bindDeployedAgentWork } from "../../server/work-main.ts";
import { SoftwareAuthenticator } from "../../test/software-authenticator.ts";
import { loopbackRequest, type LoopbackResponse } from "../../test/support.ts";
import { makeEditorialFixture } from "./editorial.ts";
import { seedEditorialProduction, type SeededEditorialProduction } from "./editorial-seed.ts";
import { MemoryStateDatabase } from "../../../../packages/pipeline/src/hosted/memory-state.ts";
import type { StudioRouteModule } from "../../server/http.ts";
import { watchOutbound } from "../../test/outbound-guard.ts";
import { logCommittedWrites, missingLiveEntries, writesNamed } from "../../test/write-log.ts";

/** What the editorial job's transactions are logged under, so its feed entries are counted apart from any other job's. */
const EDITORIAL_TAG = "editorial-job";

const WAIT_MS = 120_000;
const OWNER_EMAIL = "owner@continuation.example";
const REVIEWER_EMAIL = "reviewer@continuation.example";
const SHOT_FRAMES = { SH001: 29, SH002: 32, SH003: 29 } as const;
const CUT_FRAMES = SHOT_FRAMES.SH001 + SHOT_FRAMES.SH002 + SHOT_FRAMES.SH003;

export interface WorkContinuationOptions {
  /** False removes the editorial group from the work job's environment: the negative control. Default true. */
  readonly editorialGroup?: boolean;
  /** The client bundle the local stack serves, for a caller that builds its own. */
  readonly bundleDir?: string;
  /** Where the run's scratch directory is made. Default: the system temp directory. */
  readonly scratchRoot?: string;
  readonly stack?: Pick<StudioLocalStackOptions, "inspectionSpawn" | "wireFakes" | "pricing">;
}

export interface WorkContinuationFacts {
  readonly candidateId: string;
  readonly workState: string | undefined;
  /** The render record for the candidate, or null when nothing started one. */
  readonly render: StudioEditorialRender | null;
  /** The editorial launches made for the candidate's render. */
  readonly launches: number;
  /** Review-open mail sent through the job's composed runtime: the captured recipients. */
  readonly mailed: readonly string[];
  /** The status of the owner's price confirmation. */
  readonly confirmStatus: number;
  /** How many committed writes settled the candidate's render (finished or failed), and the feed entries still owed for the editorial job's writes. */
  readonly terminalWrites: number;
  readonly missingFeed: readonly string[];
  /** The Takes reel's revision when it was made stale at the work's finish, and when the run ended: later when the job made it again. */
  readonly staleReelRevision: number | null;
  /** Whether the finishing act, run against the work job's composed runtime, made the reel again. */
  readonly reelMade: boolean;
  readonly reelRevision: number | null;
  /** What the run reached outside the process: Google credential reads, render worker client calls, and sockets to non-loopback hosts. */
  readonly googleReads: number;
  readonly renderClientCalls: number;
  readonly remoteConnects: readonly string[];
  /** The requests that reached the render route, and every request the run's client sent. */
  readonly renderRouteRequests: readonly string[];
  readonly served: readonly string[];
  /** The read the finished render made eligible, as its persisted record names it: the work id, the candidate it is about, and its state when found and when the run ended. Null when there is none. */
  readonly eligibleRead: { readonly workId: string; readonly subject: string; readonly stateWhenFound: string; readonly stateAtEnd: string } | null;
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

interface Session { readonly cookie: string; readonly csrf: string; readonly accountId: string }

/** Every request this run's loopback client sent, as `METHOD path`: what the server was asked. */
let served: string[] = [];

/** What the running run's loopback client has sent so far, in order. */
export function workContinuationRequests(): string[] {
  return [...served];
}

function send(stack: StudioLocalStack, method: string, path: string, input: { readonly session?: Session; readonly json?: unknown } = {}): Promise<LoopbackResponse> {
  served.push(`${method} ${path}`);
  const headers: Record<string, string> = { origin: stack.origin };
  if (input.session !== undefined) { headers["cookie"] = input.session.cookie; headers["x-csrf-token"] = input.session.csrf; }
  const body = input.json === undefined ? undefined : Buffer.from(JSON.stringify(input.json), "utf8");
  if (body !== undefined) { headers["content-type"] = "application/json"; headers["content-length"] = String(body.length); }
  return loopbackRequest(stack.port, { method, path, headers, body });
}

function field(response: LoopbackResponse, name: string): string {
  const value: unknown = Reflect.get(JSON.parse(response.body) as object, name);
  if (typeof value !== "string") throw new Error(`the reply to ${response.status} has no ${name}: ${response.body.slice(0, 200)}`);
  return value;
}

function mustBe(response: LoopbackResponse, status: number, what: string): LoopbackResponse {
  if (response.status !== status) throw new Error(`${what} answered ${response.status}: ${response.body.slice(0, 300)}`);
  return response;
}

/** Signs an address in the way a person does: the mailed code, then the session read back from the server. */
async function signIn(stack: StudioLocalStack, email: string): Promise<Session> {
  const sentAfter = stack.resend.messages().length;
  mustBe(await send(stack, "POST", "/auth/code", { json: { email } }), 202, "requesting a sign-in code");
  const code = await until(async () => {
    const mail = stack.resend.messages().slice(sentAfter).filter((item) => item.to === email && item.subject === SIGN_IN_SUBJECT).at(-1);
    return mail === undefined ? null : /\b([0-9]{8})\b/.exec(mail.text)?.[1] ?? null;
  }, "the sign-in mail");
  const verified = mustBe(await send(stack, "POST", "/auth/verify", { json: { email, code } }), 200, "verifying the code");
  const setCookie = String(verified.headers["set-cookie"] ?? "");
  const token = /baklot-studio=([^;]+)/.exec(setCookie)?.[1];
  if (token === undefined) throw new Error("no session cookie");
  const cookie = `baklot-studio=${token}`;
  const current = mustBe(await loopbackRequest(stack.port, { method: "GET", path: "/auth/session", headers: { cookie, origin: stack.origin } }), 200, "reading the session");
  return { cookie, csrf: field(current, "csrfToken"), accountId: field(current, "accountId") };
}

/** The owner's setup, through the routes the account pages post to: a passkey, both provider keys, the limits and the executor. */
async function ownerSetup(stack: StudioLocalStack, session: Session, productionId: string, executorRevision: number): Promise<void> {
  const rp = { rpId: stack.deps.config.relyingPartyId, origin: stack.origin };
  const begun = mustBe(await send(stack, "POST", "/account/passkeys/options", { session, json: {} }), 200, "starting the passkey");
  const reply: unknown = JSON.parse(begun.body);
  const options: unknown = typeof reply === "object" && reply !== null && "options" in reply ? reply.options : null;
  const challenge: unknown = typeof options === "object" && options !== null && "challenge" in options ? options.challenge : null;
  if (typeof challenge !== "string") throw new Error("the passkey reply has no challenge");
  const authenticator = new SoftwareAuthenticator();
  const registered = authenticator.register({ challenge, ...rp });
  mustBe(await send(stack, "POST", "/account/passkeys/verify", { session, json: { challengeId: field(begun, "challengeId"), response: registered } }), 200, "enrolling the passkey");
  // One provider's key, so the model is the one whose fake carries the cut.
  for (const [provider, key] of [["gemini", GEMINI_FAKE_API_KEY]] as const) {
    const step = mustBe(await send(stack, "POST", "/account/keys/save/options", { session, json: { provider, keyDigest: createHash("sha256").update(key).digest("hex") } }), 200, `starting the ${provider} key`);
    const response = authenticator.assert({ challenge: field(step, "webAuthnChallenge"), ...rp });
    mustBe(await send(stack, "POST", "/account/keys/save", { session, json: { stepId: field(step, "stepId"), provider, key, response } }), 200, `saving the ${provider} key`);
  }
  const limits = { productionId, productionBudgetMicros: 20_000_000, stageBudgets: {}, caps: { "agent-authoring": 120_000, "model-review": 30_000 } };
  const limitStep = mustBe(await send(stack, "POST", "/account/limits/options", { session, json: limits }), 200, "starting the limits");
  const limitResponse = authenticator.assert({ challenge: field(limitStep, "webAuthnChallenge"), ...rp });
  mustBe(await send(stack, "POST", "/account/limits", { session, json: { challengeId: field(limitStep, "challengeId"), response: limitResponse } }), 200, "saving the limits");
  mustBe(await send(stack, "POST", "/account/agents/executor", { session, json: { executor: "studio", expectedRevision: executorRevision } }), 200, "choosing the studio executor");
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
 * Hosted agent work records a First cut on a local stack that runs the deployed work job's entry (`startDeployedWork`) and the deployed
 * editorial job's entry (`runStudioEditorialJob`), with no stage page open. The owner's setup and price confirmation go through the same
 * routes the pages post to; the only scripted part is the model's answer, which stands where the model call would. It returns what
 * happened; callers assert on it, or print it as lane lines.
 */
export async function runWorkContinuation(options: WorkContinuationOptions = {}): Promise<WorkContinuationFacts> {
  // The traps are claimed before anything of this run exists: a run refused them (another run owns them) touches nothing, so the active run's request log and stack are not disturbed.
  const outbound = watchOutbound();
  served = [];
  let dir: string;
  try {
    dir = await mkdtemp(join(options.scratchRoot ?? tmpdir(), "work-continuation-"));
  } catch (error) {
    // The traps are process-wide: a run that cannot make its scratch directory gives them back before it fails.
    outbound.restore();
    throw error;
  }
  const editorialJob = new AsyncLocalStorage<string>();
  const logged = logCommittedWrites(new MemoryStateDatabase(), () => editorialJob.getStore() ?? null);
  const renderRouteRequests: string[] = [];
  // The no-page proof: a request that reaches the render route is recorded and refused, so the run cannot pass by asking for the render the way a page would.
  const renderRouteTripwire: StudioRouteModule = [{
    method: "POST", path: "/api/studio/productions/:id/stages/:stageId/render",
    handle: (ctx) => { renderRouteRequests.push(`POST /stages/${ctx.params["stageId"] ?? "?"}/render`); ctx.json(500, { error: "the render route was reached" }); },
  }];
  let scripted: { timeline: Timeline; sound: SoundEdit } | undefined;
  let reviewers: StudioReviewOpened | undefined;
  let release: StudioGateRelease | undefined;
  let jobRuntime: StudioRuntime | undefined;
  // The model answers over the wire: the OpenAI and Gemini fakes the stack mounts, with the first cut as their answer.
  const answerText = () => JSON.stringify({
    documents: [
      { artifactId: "timeline", operations: [{ op: "set", path: "", from: null, before: null, value: scripted?.timeline ?? null }] },
      { artifactId: "sound-edit", operations: [{ op: "set", path: "", from: null, before: null, value: scripted?.sound ?? null }] },
    ],
    expectedEffects: ["The accepted takes, narration and music are placed in the cut."],
    answers: [],
  });
  let local: StudioLocalStack;
  try {
  local = await startStudioLocalStack({
    accounts: [OWNER_EMAIL, REVIEWER_EMAIL],
    db: logged.db,
    routes: [renderRouteTripwire],
    ...(options.bundleDir === undefined ? {} : { bundleDir: options.bundleDir }),
    ...(options.stack ?? {}),
    wireFakes: [
      { host: GEMINI_HOST, fetch: (input, init) => createGeminiWireFake({ answerText: answerText() }).fetch(input, init) },
    ],
    inProcessWork: {
      ...(options.editorialGroup === false ? { env: (env: Record<string, string>) => { const { STUDIO_EDITORIAL_JOB: _job, STUDIO_ASSEMBLY_URL: _url, ...rest } = env; return rest; } } : {}),
      bind: (runtime, deps) => {
        // The deployed executor, vault and recorder. The seeded production runs under a test release, which the job's runtime reads too.
        const bound = bindDeployedAgentWork(release === undefined ? runtime : { ...runtime, release }, deps);
        const hosted = bound.runtime.agentExecutor;
        if (hosted === undefined) throw new Error("the deployed binding has no executor");
        const composed: StudioRuntime = {
          ...bound.runtime,
          agentExecutor: {
            async run(rt, address, work, context) {
              // A review round opened during agent work notifies through the runtime this job composed from its environment.
              if (reviewers !== undefined) await rt.media?.notify(reviewers);
              await hosted.run(rt, address, work, context);
            },
          },
        };
        // The runtime this job composed from its environment, kept for the leg that runs the finishing act against it.
        jobRuntime = composed;
        return { options: bound.options, runtime: composed };
      },
    },
  });
  } catch (error) {
    outbound.restore();
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
  try {
    const watch = outbound;
    const owner = await signIn(local, OWNER_EMAIL);
    const reviewer = await signIn(local, REVIEWER_EMAIL);
    const fixture = await makeEditorialFixture(dir);
    const seed = await seedEditorialProduction({ local, accountId: owner.accountId } as never, fixture);
    scripted = firstCut(seed);
    // The production's agent-authoring route permits the one model whose wire fake carries the cut.
    const route = await readStudioArtifact(local.deps.db, { accountId: seed.accountId, productionId: seed.productionId, artifactId: "routing/class/agent-authoring" });
    if (route === null) throw new Error("the seeded production has no agent-authoring route");
    const routing = { schemaVersion: 1, scope: { kind: "class", operationClass: "agent-authoring" }, rules: { permitted: [{ provider: "gemini", model: "gemini-3.5-flash-lite" }], mode: "cheapest_eligible", fallback: false, estimates: false } };
    await writeStudioArtifact(local.deps.db, { accountId: seed.accountId, productionId: seed.productionId, artifactId: route.pointer.artifactId, type: "routing", baseRevision: route.pointer.revision, content: routing, author: { kind: "system", component: "work-continuation" }, origin: "transform", summary: "Agent route", inputs: [], inputDigest: studioDigest(routing) }, { clock: () => local.deps.clock.now() });
    release = seed.release;
    const address = { accountId: seed.accountId, productionId: seed.productionId };
    const db = local.deps.db;
    const restore = local.setRelease(seed.release);
    const runtime = studioRuntimeOf(local.deps);
    reviewers = { address, stageId: "cut", version: { eligibleReviewersByRole: { checker: [{ kind: "person", accountId: reviewer.accountId }] } } } as unknown as StudioReviewOpened;
    const reelId = "reel/takes";

    // The launches the work job makes through its editorial port are counted at the stack's own launcher, which is the port it was handed.
    const launched: string[] = [];
    const jobs = local.deps.editorial!.jobs;
    const start = jobs.start.bind(jobs);
    jobs.start = async (target) => { launched.push(target.renderId); return editorialJob.run(EDITORIAL_TAG, () => start(target)); };

    await ownerSetup(local, owner, seed.productionId, (await readAgentExecutor(db, address.accountId)).revision);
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
    const held = (await readAgentWorkIndex(db, address)).open.find((entry) => entry.stageId === "cut" && entry.kind === "make" && entry.state === "held");
    if (held === undefined) throw new Error("the First cut maker is not held for its price");
    const heldWork = await readAgentWork(db, address, held.workId);
    if (heldWork === null) throw new Error("the held First cut maker has no record");
    // The maker reads the inputs' review copies. Reading a stage asks for its copy, as the page does, and the media job makes it.
    const root = `/api/studio/productions/${encodeURIComponent(seed.productionId)}`;
    await until(async () => {
      for (const stageId of ["takes", "voice", "score", "sound", "cut"]) mustBe(await send(local, "GET", `${root}/stages/${stageId}`, { session: owner }), 200, `reading ${stageId}`);
      const assembled = await withArtifactScope({ untilMs: Date.now() + WAIT_MS }, () => assembleAgentContext(runtime, address, heldWork, { reviewSource: studioAgentReviewSource }));
      return assembled.kind === "held" ? null : true;
    }, "the inputs' review copies");

    // The owner reads the stage and confirms the price the way the page does; the route queues the make and asks for the work job.
    const stage = mustBe(await send(local, "GET", `${root}/stages/cut`, { session: owner }), 200, "reading the First cut stage");
    const confirmed = await send(local, "POST", `${root}/stages/cut/work/confirm`, { session: owner, json: { viewDigest: field(stage, "viewDigest"), tz: "UTC" } });
    if (confirmed.status !== 200) throw new Error(`the price confirmation answered ${confirmed.status}: ${confirmed.body.slice(0, 300)}`);
    const done = await until(async () => { const work = await readAgentWork(db, address, held.workId); return work?.state === "done" || work?.state === "unusable" ? work : null; }, "the First cut work");
    const candidateId = done.resultId ?? "";
    await local.work?.settled();

    let render: StudioEditorialRender | null = null;
    let missingFeed: readonly string[] = [];
    let terminalWrites = 0;
    if (options.editorialGroup !== false) {
      render = await until(async () => { const found = await editorialRenderFor(db, address, "cut", candidateId); return found?.state === "finished" || found?.state === "failed" ? found : null; }, "the candidate's render");
      // The terminal write is the one the page needs: the render's record settled, and the feed owes the owner an entry for that very write.
      // Only what ran under the editorial job's own call chain is counted, on both sides: another job's feed entry cannot stand in for it.
      const settled = render;
      terminalWrites = writesNamed(logged.log, (write) => {
        const record = write.value as { readonly renderId?: string; readonly state?: string } | undefined;
        return write.path.includes("/editorialRenders/") && record?.renderId === settled.renderId && (record?.state === "finished" || record?.state === "failed");
      }, EDITORIAL_TAG).length;
      const deadline = Date.now() + 30_000;
      for (;;) {
        missingFeed = missingLiveEntries(logged.log, address, EDITORIAL_TAG);
        if (missingFeed.length === 0 || Date.now() >= deadline) break;
        await pause(300);
      }
    } else {
      render = await editorialRenderFor(db, address, "cut", candidateId);
    }
    // The read the finished render made eligible, found by what its persisted record says it is about (this candidate), in whatever state it has reached: open work first, then the
    // stage's recorded reads for one an eager launch already finished. The wake after the render queues it, so it is waited for.
    const readOfCandidate = async (): Promise<{ readonly workId: string; readonly state: string; readonly subject: string } | null> => {
      for (const entry of (await readAgentWorkIndex(db, address)).open) {
        if (entry.kind !== "read" || entry.stageId !== "cut") continue;
        const record = await readAgentWork(db, address, entry.workId);
        if (record?.kind === "read" && record.stageId === "cut" && record.subject?.kind === "candidate" && record.subject.candidateId === candidateId) return { workId: record.workId, state: record.state, subject: record.subject.candidateId };
      }
      for (const read of (await readStageAgentReadHead(db, address, "cut")).reads) {
        if (read.subject.kind === "candidate" && read.subject.candidateId === candidateId && read.workId !== null) return { workId: read.workId, state: "done", subject: read.subject.candidateId };
      }
      return null;
    };
    let eligibleRead = await readOfCandidate();
    if (options.editorialGroup !== false) {
      const foundBy = Date.now() + 30_000;
      while (eligibleRead === null && Date.now() < foundBy) { await pause(300); eligibleRead = await readOfCandidate(); }
    }
    let staleReelRevision: number | null = null;
    let reelMade = false;
    if (options.editorialGroup !== false) {
      // The Takes reel the seed made goes out of date. The finishing act, run against the runtime the work job composed from its environment, has to make it again
      // through the render tool port that environment binds: the one leg of the job that needs a reel the seed does not hold.
      const current = await readStudioArtifact(db, { ...address, artifactId: reelId });
      if (current === null || current.revision.inputs === undefined) throw new Error("the seeded production has no Takes reel to make stale");
      const written = await writeStudioArtifact(db, {
        ...address, artifactId: reelId, type: current.pointer.type, baseRevision: current.pointer.revision, content: null, digest: current.revision.digest,
        inputs: current.revision.inputs, inputDigest: studioDigest({ stale: current.revision.inputDigest }),
        author: { kind: "system", component: "work-continuation" }, origin: "transform", summary: "Takes reel made stale",
      }, { clock: () => local.deps.clock.now() });
      staleReelRevision = written.revision;
      if (jobRuntime === undefined) throw new Error("the work job composed no runtime");
      const composed = jobRuntime;
      const stepped = await withArtifactScope({ untilMs: Date.now() + WAIT_MS }, () => advanceStudioProduction(composed, address, { kind: "work_finished" }));
      reelMade = stepped.opened.includes("reel:takes");
    }
    const finalReel = await readStudioArtifact(db, { ...address, artifactId: reelId });
    // The same read, by its work id, once the run has ended: whatever state the work job reached with it.
    const eligibleReadFacts = eligibleRead === null ? null : {
      workId: eligibleRead.workId, subject: eligibleRead.subject, stateWhenFound: eligibleRead.state,
      stateAtEnd: (await readAgentWork(db, address, eligibleRead.workId))?.state ?? "missing",
    };
    const mailed = local.resend.messages().filter((message) => message.to === REVIEWER_EMAIL && message.subject !== SIGN_IN_SUBJECT).map((message) => message.to);
    restore();
    return {
      candidateId, workState: done.state, render, launches: launched.filter((id) => id === render?.renderId).length, mailed, confirmStatus: confirmed.status,
      terminalWrites, missingFeed, staleReelRevision, reelMade, reelRevision: finalReel?.revision.revision ?? null,
      googleReads: watch.googleReads(), renderClientCalls: watch.renderClientCalls(), remoteConnects: watch.remoteConnects(),
      renderRouteRequests, served: [...served], eligibleRead: eligibleReadFacts,
    };
  } finally {
    try {
      await local.close();
    } finally {
      outbound?.restore();
      await rm(dir, { recursive: true, force: true });
    }
  }
}
