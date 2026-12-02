import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { isRecord } from "../../../../packages/bridge/src/validation.ts";
import { withArtifactScope } from "../../../../packages/core/src/gcs-store.ts";
import { createIsProvenFromRegistry, loadControlsRegistry } from "../../../../packages/core/src/measurability.ts";
import { routingArtifactId, type ClassRoutingRecord } from "../../../../packages/core/src/routing-record.ts";
import type { StudioGateRelease } from "../../../../packages/core/src/studio/gate-release.ts";
import { mediaControlsSchema } from "../../../../packages/core/src/studio/media-controls.ts";
import { createGeminiWireFake, GEMINI_FAKE_API_KEY, GEMINI_HOST } from "../../../../packages/providers/test/wire-fakes/gemini.ts";
import { syntheticPng } from "../../../../packages/providers/test/wire-fakes/png.ts";
import { MemoryStateDatabase } from "../../../../packages/pipeline/src/hosted/memory-state.ts";
import { productionBudgetPath, type Budget } from "../../../../packages/pipeline/src/hosted/budget-state.ts";
import { operationClassSettingsPath } from "../../../../packages/pipeline/src/hosted/operation-class-settings.ts";
import { readOperationLedger } from "../../../../packages/pipeline/src/hosted/operation-ledger.ts";
import { hostedOperationPath, type ProviderOperation } from "../../../../packages/pipeline/src/hosted/operation-state.ts";
import { hostedAccountKey, hostedActionPath, hostedProductionPath, type Action, type Json, type StateDatabase } from "../../../../packages/pipeline/src/hosted/production-state.ts";
import { loadProviderCatalog } from "../../../../packages/pipeline/src/hosted/provider-catalog.ts";
import { writeStudioArtifact } from "../../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { enqueueStudioGateAction, readStudioProductionView } from "../../../../packages/pipeline/src/hosted/studio/controller.ts";
import { shotUnit, studioDigest, type StudioGateOutcome, type StudioUnitRef } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import { studioArtifactInputDigest } from "../../../../packages/pipeline/src/hosted/studio/graph.ts";
import { documentControlsSchema, runDocumentControls } from "../../../../packages/pipeline/src/hosted/studio/instruments/controls.ts";
import { STUDIO_INSTRUMENTS, type StudioInstrumentDeps } from "../../../../packages/pipeline/src/hosted/studio/instruments/index.ts";
import { studioJudgedReadDigest } from "../../../../packages/pipeline/src/hosted/studio/instruments/media/judged.ts";
import type { StudioMediaSubject } from "../../../../packages/pipeline/src/hosted/studio/instruments/media/port.ts";
import { owedStudioFreeChecks, runStudioGate, type StudioAdvanceRuntime } from "../../../../packages/pipeline/src/hosted/studio/loop.ts";
import type { StudioMediaRuntime } from "../../../../packages/pipeline/src/hosted/studio/media-ports.ts";
import { STUDIO_GATE_RELEASE } from "../../../../packages/pipeline/src/hosted/studio/release-data.ts";
import { STUDIO_PRODUCTION_INDEX_FORMAT, studioIndexPath } from "../../../../packages/pipeline/src/hosted/studio/production-index.ts";
import { studioResumeHoldPath } from "../../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import { claimAction, clock, ADDRESS, LEASE_MS, OPTIONS, SKEW_MS, lockIntent, reviewStills, shotGateStatuses } from "../../../../packages/pipeline/test/studio/fixtures/produce-flow.ts";
import { fixtureCheckRun } from "../../../../packages/pipeline/test/studio/fixtures/check-run.ts";
import { F3_ACCOUNT_ID, F3_OWNER_ID, seedF3 } from "../../../../packages/pipeline/test/studio/fixtures/produce-production.ts";
import { STUDIO_MAX_CLOCK_SKEW_MS } from "../../server/clock.ts";
import { parseStudioReleaseIncarnation, STUDIO_RELEASE_INCARNATION_PATH, studioDatabaseIdentity, studioReleaseIncarnationId } from "../../../../packages/pipeline/src/hosted/studio/hold-writer-cutover.ts";
import { revokeHoldAttestation, STUDIO_DEPLOYED_DATABASE } from "../../../../scripts/studio-migrations/hold-attestation-revoke.ts";
import { identityPath } from "../../server/identity.ts";
import { resumedHold } from "../../../../packages/pipeline/test/studio/fixtures/hold.ts";
import { keysOf } from "../../server/interpreter.ts";
import { startStudioLocalStack, type StudioLocalStack } from "../../server/local-stack.ts";
import { studioMeasurePortOf } from "../../server/measure-port.ts";
import { studioModelPortOf } from "../../server/model-port.ts";
import { studioVault } from "../../server/vault.ts";
import type { LaneStack } from "../lanes.ts";
import { checksPath, CONFIRMER, OUTSIDER } from "../l-g-checks.ts";
import { lgCandidate, makeLGMedia, L_G_INSTRUMENT, L_G_MEDIUM } from "../l-g-media.ts";

/**
 * W2-MEASURE lane l-g. A locked production seeded with fixture F3, in its own store and on its own local stack whose media
 * runtime is the one the studio runs: the real inspection worker (ffprobe and ffmpeg) behind the production measure port.
 * Real stills and takes are stored in that media store, and `refreshStudioChecks` runs the released instruments over them under the
 * generated release (`STUDIO_GATE_RELEASE`), which arms nothing: the required checks decide on their committed controls (D3(c)),
 * and every other check is advice. Then one judged read runs as a metered `gate-instrument` operation against a fake judge on
 * the Gemini wire fake, and the cut and package document checks run on their committed examples. The second half proves the Checks
 * path on the same stack: the confirmer signs in and adds a passkey, adds the example files (a file no check names is refused), runs
 * the set through the worker, accepts it with the passkey, the generator arms the release from that confirmation, and the armed
 * check decides on stills while an unarmed check and a release naming a missing confirmation do not.
 */
export const name = "l-g";

const exec = promisify(execFile);
const CONTROLS = new URL("../../../../manifests/studio-controls/", import.meta.url);
const TAKE_FRAMES = 48;
/** What the three generated shots are measured against: the medium that picks a take's control set, and the text and track declarations. */
const MEASURES: Json = { medium: "photoreal", renderStyle: "natural light on a studio floor", forbidText: true, clauses: [], tracks: [] };
const JUDGE_MODEL = { provider: "gemini", model: "gemini-3.5-flash-lite" } as const;
const JUDGED_INSTRUMENT = "still-forbidden-text";
const JUDGE_CAP_MICROS = 500_000;
/** The address whose account the scheduler's sweep reaches through the account directory: F3's owner. */
const SWEEP_OWNER = "sweep-owner@example.test";
const TEXT_ANSWER = { classification: "none", confidence: 0.93, explanation: "No text is visible in the picture." };
/** The deploys of this lane: each sweep stack is one deploy run, whose revoke step records its generation before the stack serves. */
const LANE_PROJECT = "studio-l-g-proof";
const LANE_REVISION = "0123456789abcdef0123456789abcdef01234567";
let deployRun = 700_000;

/** Every document of the lane's store as bytes: what a superseded sweep must leave exactly as it found it. */
function documentsOf(db: MemoryStateDatabase): string {
  return JSON.stringify([...(db as unknown as { documents: Map<string, unknown> }).documents.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** The gate actions of the production that ask for a model read, settled or not: read from every document, not from the outstanding list. */
function judgedActionsOf(db: MemoryStateDatabase): number {
  const prefix = `hostedAccounts/${hostedAccountKey(ADDRESS.accountId)}/actions/`;
  return [...(db as unknown as { documents: Map<string, unknown> }).documents.entries()]
    .filter(([path, value]) => path.startsWith(prefix) && JSON.stringify((value as Action).payload).includes('"cost":"judged"')).length;
}

function requireThat(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

/** The outcome the loop wrote as a finished gate action's result. */
function outcomeOf(action: Action | null): StudioGateOutcome {
  const result: unknown = action?.result;
  requireThat(isRecord(result) && typeof result["result"] === "string" && typeof result["detail"] === "string", "a finished gate action holds its outcome");
  // The loop wrote this action's result as a StudioGateOutcome (finishStudioGateAction), and the shape was checked above.
  return result as unknown as StudioGateOutcome;
}

/** The outcome each unit's free instrument gate holds on its live binding under the generated release, by unit. A check recorded on a binding that moved is not on it. */
async function liveOutcomes(db: StateDatabase, gate: string, release: StudioGateRelease = STUDIO_GATE_RELEASE): Promise<ReadonlyMap<string, StudioGateOutcome>> {
  const view = await readStudioProductionView(db, ADDRESS, release);
  const outcomes = new Map<string, StudioGateOutcome>();
  for (const evaluated of view.evaluation?.units ?? []) {
    const bound = evaluated.instrumentBindings[gate]?.free;
    if (bound === undefined) continue;
    const item = view.run?.evidence.find((entry) => entry.unitId === evaluated.unit.id && entry.gate === gate && entry.authority === "instrument"
      && (entry.cost === "free" || entry.cost === undefined) && studioDigest(entry.binding) === studioDigest(bound));
    if (item !== undefined) outcomes.set(evaluated.unit.id, outcomeOf(await db.get<Action>(hostedActionPath(ADDRESS.accountId, item.evidenceId))));
  }
  return outcomes;
}

/** The release a deploy that moved every instrument's pin retires: the same release with each implementation digest changed, so no check recorded under it is on a live binding. */
function retiredPins(base: StudioGateRelease, tag: string): StudioGateRelease {
  return { ...base, instruments: Object.fromEntries(Object.entries(base.instruments).map(([id, entry]) =>
    [id, entry.implementationDigest === null ? entry : { ...entry, implementationDigest: studioDigest({ lane: name, tag, instrument: id }) }])) };
}

/** A release with the same bindings as `base` and a different key: a new process of the same code, which has its own release key and so its own refresh cursor. */
function newProcessOf(base: StudioGateRelease, tag: string): StudioGateRelease {
  return { ...base, instruments: { ...base.instruments, [`lane-${tag}`]: { implementationDigest: null, controls: {} } } };
}

/** What a gate decided, in words: the checks that did not pass with their reasons, or how many passed. */
function decided(outcome: StudioGateOutcome): string {
  const checks = (outcome.checks ?? []).filter((check) => check.decides !== false);
  const unmet = checks.filter((check) => check.result !== "pass");
  return unmet.length === 0
    ? `${outcome.result} (${checks.length} deciding checks passed)`
    : `${outcome.result} (${unmet.map((check) => `${check.instrument} ${check.check} ${check.result}: ${check.reasons.join(", ")}`).join("; ")})`;
}

/** The advice a gate also recorded: checks that ran and do not decide, with their results. */
function advice(outcome: StudioGateOutcome): string {
  const checks = (outcome.checks ?? []).filter((check) => check.decides === false);
  return checks.length === 0 ? "no advice" : `advice: ${checks.map((check) => `${check.instrument} ${check.check} ${check.result}`).join(", ")}`;
}

async function ffmpeg(args: readonly string[]): Promise<void> {
  await exec("ffmpeg", ["-nostdin", "-v", "error", "-y", ...args]);
}

/** A take that starts on its still and moves: a slow push in, `TAKE_FRAMES` frames at the given rate. */
async function takeFrom(directory: string, still: string, label: string, fps: number): Promise<Uint8Array> {
  const out = join(directory, `${label}.mp4`);
  await ffmpeg([
    "-loop", "1", "-framerate", String(fps), "-i", still, "-frames:v", String(TAKE_FRAMES),
    "-vf", `zoompan=z='1+0.004*on':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=320x180:fps=${fps}`,
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-an", out,
  ]);
  return new Uint8Array(await readFile(out));
}

/** The release with the fake judge armed for one instrument's image read, and the confirmation record that arms it (a fixture: no person accepted it). */
function armedWithFakeJudge(base: StudioGateRelease): { readonly release: StudioGateRelease; readonly path: string; readonly call: Json; readonly writes: readonly { readonly path: string; readonly value: Json }[] } {
  const instrument = JUDGED_INSTRUMENT;
  const medium = "image";
  const entry = base.instruments[instrument];
  requireThat(entry !== undefined, `the release carries no ${instrument}`);
  const reads = STUDIO_INSTRUMENTS[instrument];
  requireThat(reads?.kind === "media" && reads.reads?.image !== undefined, `${instrument} registers no model read for ${medium}`);
  const judge = { model: JUDGE_MODEL, identity: null, instructionsDigest: studioJudgedReadDigest(reads.reads.image) };
  const manifestDigest = studioDigest({ lane: name, instrument, medium });
  const runId = "l-g-fixture-run";
  const checks = ["text"];
  const run = fixtureCheckRun(instrument, medium, manifestDigest, runId, checks, judge);
  const runDigest = run.head.runDigest;
  const recordDigest = studioDigest({ schema: "studio-check-confirmation-v1", instrument, medium, manifestDigest, runId, runDigest, checks, judge });
  const callId = `check-call-${studioDigest({ instrument, medium })}`;
  const call: Json = { format: "studio-check-call-v1", callId, call: "accept", instrument, medium, manifestDigest, runId, runDigest, checks, judge, recordDigest };
  const release: StudioGateRelease = {
    ...base,
    instruments: { ...base.instruments, [instrument]: { ...entry, controls: { ...entry.controls, [medium]: manifestDigest }, armed: { [medium]: { confirmation: { callId, recordDigest }, checks, judge } } } },
  };
  return { release, path: `studioChecks/${instrument}~${medium}/calls/${Buffer.from(callId).toString("base64url")}`, call, writes: run.withCall(callId) };
}

export async function run(_stack: LaneStack): Promise<readonly string[]> {
  const lines: string[] = [];
  const directory = await mkdtemp(join(tmpdir(), "l-g-"));
  const lgMedia = await makeLGMedia();
  const candidatesDir = join(directory, "candidates");
  await mkdir(candidatesDir);
  await writeFile(join(candidatesDir, `${L_G_INSTRUMENT}.${L_G_MEDIUM}.json`), `${JSON.stringify(await lgCandidate(lgMedia), null, 2)}\n`);
  const db = new MemoryStateDatabase();
  const vaultMaster = randomBytes(32);
  const gemini = createGeminiWireFake({ answerText: JSON.stringify(TEXT_ANSWER) });
  let local: StudioLocalStack | undefined;
  const sweepStacks: StudioLocalStack[] = [];
  try {
    // ---- the production: F3, intent locked, in its own store -----------------------------------------------------------------
    const seeded = await seedF3(db, { clock, generatedTakeFrames: TAKE_FRAMES, generatedMeasures: MEASURES });
    await lockIntent(db, seeded.release);
    // The Gemini host is this lane's own fake, so the judged read is the only request that reaches it.
    local = await startStudioLocalStack({
      db, vaultMaster, accounts: [CONFIRMER, OUTSIDER], wireFakes: [{ host: GEMINI_HOST, fetch: gemini.fetch }],
      checks: { candidatesDir, confirmers: { schemaVersion: 1, confirmers: [CONFIRMER] } },
    });
    const serverDeps = local.deps;
    Object.assign(serverDeps.clock, { now: clock });
    const media: StudioMediaRuntime | undefined = serverDeps.media;
    requireThat(media?.measure !== undefined, "the local stack has no production measure port");
    const measure = media.measure;
    const runtime: StudioAdvanceRuntime = { isProven: createIsProvenFromRegistry(loadControlsRegistry()), clock, leaseMs: LEASE_MS, maxClockSkewMs: SKEW_MS, release: STUDIO_GATE_RELEASE, measure };
    /** One ordinary act on a free instrument gate: the check is enqueued and run once under the generated release, as an owner's advance does. Nothing but a person's or an agent's act runs a check the refresh left owed. */
    const ordinaryAct = async (unit: StudioUnitRef, gate: "still" | "technical"): Promise<StudioGateOutcome> => {
      const queued = await enqueueStudioGateAction(db, ADDRESS, { unit, gate, authority: "instrument", cost: "free" }, { ...OPTIONS, release: STUDIO_GATE_RELEASE });
      const held = await claimAction(db, queued.action.id, queued.production.revision);
      return outcomeOf((await runStudioGate(db, ADDRESS, held, queued.production.revision, { ...runtime, measure })).action);
    };

    const store = async (unitId: string, operation: string, bytes: Uint8Array, mediaType: string): Promise<string> => {
      const owned = media.store.artifactStore({ ...ADDRESS, unitId, operation });
      // The cached media store only reads and writes inside an artifact scope.
      return (await withArtifactScope({ untilMs: Date.now() + 60_000 }, () => owned.put(bytes, mediaType))).digest;
    };
    const write = async (artifactId: string, type: "shot-still" | "take", digest: string): Promise<void> => {
      // The evaluated state: a take's input digest names the shot's approved still, which only the evaluation's qualified table holds.
      const state = (await readStudioProductionView(db, ADDRESS, STUDIO_GATE_RELEASE)).state;
      const inputs = studioArtifactInputDigest(state, artifactId);
      requireThat(inputs.ok, `${artifactId} has no input digest: ${inputs.ok ? "" : inputs.reasons.join("; ")}`);
      await writeStudioArtifact(db, {
        ...ADDRESS, artifactId, type, baseRevision: null, content: null, digest, summary: `${artifactId} for the l-g lane`, inputDigest: inputs.digest,
        author: { kind: "system", component: "studio.render" }, origin: "generation",
        lineage: { from: "no_recording_content" },operationId: `operation-${studioDigest({ lane: name, artifactId }).slice(7)}`,
        generator: { provider: "fal", model: "fal-ai/flux/dev", parametersDigest: studioDigest({ lane: name, parameters: artifactId }), promptDigest: studioDigest({ lane: name, prompt: artifactId }), catalogRevision: loadProviderCatalog().revision },
      }, { clock });
    };

    // The scheduler's sweep reaches this production through the account directory and the account's production index, as it reaches one on the deployed store.
    await db.transaction(async (tx) => {
      const index = await tx.get<unknown>(studioIndexPath(ADDRESS.accountId));
      tx.create(identityPath(SWEEP_OWNER), { format: "studio-identity-v1", accountId: ADDRESS.accountId, email: SWEEP_OWNER, createdAt: clock() });
      if (index === null) tx.create(studioIndexPath(ADDRESS.accountId), { format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [{ productionId: ADDRESS.productionId, createdAt: new Date(clock()).toISOString() }] });
    });
    // Each sweep stack is one process of the studio over this store and this media bucket, with its own release: it serves the same mounted route the deployed app serves.
    const sweepClock = { now: clock() };
    const sweepStack = async (release: StudioGateRelease): Promise<StudioLocalStack> => {
      // The deploy's own revoke step records this run before the stack serves: every earlier stack is superseded from here on, as an earlier revision is on a real rollout.
      const runId = String(++deployRun);
      await revokeHoldAttestation({ db, database: studioDatabaseIdentity(LANE_PROJECT, STUDIO_DEPLOYED_DATABASE), project: LANE_PROJECT, deploy: { runId, attempt: "1" }, releaseKey: studioDigest(release), print: () => undefined, clock });
      const stack = await startStudioLocalStack({ db, vaultMaster, accounts: [SWEEP_OWNER], release, media, sourceRevision: LANE_REVISION, rolloutId: `c${LANE_REVISION.slice(0, 12)}-${runId}-1` });
      Object.assign(stack.deps.clock, { now: () => sweepClock.now });
      sweepStacks.push(stack);
      return stack;
    };
    lines.push(`production: F3 locked in its own store; media runtime is the studio's (real inspection worker behind the production measure port); released instruments run under the generated release, which arms no check`);

    // ---- the still round ----------------------------------------------------------------------------------------------------
    // Two stills with detail enough for a take that pushes in on them to move, and a third whose size is not the plan's.
    await ffmpeg(["-f", "lavfi", "-i", "testsrc=size=320x180:rate=1", "-frames:v", "1", join(directory, "still-sh02.png")]);
    await ffmpeg(["-f", "lavfi", "-i", "testsrc2=size=320x180:rate=1", "-frames:v", "1", join(directory, "still-sh03.png")]);
    const stills: Readonly<Record<string, Uint8Array>> = {
      SH02: new Uint8Array(await readFile(join(directory, "still-sh02.png"))),
      SH03: new Uint8Array(await readFile(join(directory, "still-sh03.png"))),
      SH04: syntheticPng(640, 360, "gradient"),
    };
    for (const [shot, bytes] of Object.entries(stills)) await write(`shot-still/${shot}/1`, "shot-still", await store(`shot/${shot}`, "still", bytes, "image/png"));
    // A deploy had moved the instruments' pins since these stills were checked: the first sweep runs under the retired pins and records the checks there.
    const retiredStack = await sweepStack(retiredPins(STUDIO_GATE_RELEASE, "stills"));
    const operationsAtStills = (await readOperationLedger(db, ADDRESS.accountId, ADDRESS.productionId)).length;
    const recorded = await retiredStack.sweep();
    requireThat(recorded.refresh.refreshed >= 1, `the sweep under the retired pins refreshed nothing: ${JSON.stringify(recorded.refresh)}`);
    requireThat((await liveOutcomes(db, "still")).size === 0, "a check recorded under a retired pin counted on a live binding");
    // The new process has a new release key. Its sweep finds no evidence on the live bindings and re-runs the free checks, with no person acting.
    const stillStack = await sweepStack(newProcessOf(STUDIO_GATE_RELEASE, "stills"));
    const stillSweep = await stillStack.sweep();
    // A production with a check left owed is not counted refreshed (its marker says owed): what the sweep did is read from the evidence below.
    requireThat(stillSweep.refresh.state === "complete" && stillSweep.refresh.failed === 0, `the sweep did not finish the stale checks: ${JSON.stringify(stillSweep.refresh)}`);
    const still = await liveOutcomes(db, "still");
    const evidenceBefore = (await readStudioProductionView(db, ADDRESS, STUDIO_GATE_RELEASE)).run?.evidence.length;
    const secondSweep = await stillStack.sweep();
    requireThat(secondSweep.refresh.refreshed === 0 && (await readStudioProductionView(db, ADDRESS, STUDIO_GATE_RELEASE)).run?.evidence.length === evidenceBefore, "a second sweep of the same release did work");
    requireThat((await readOperationLedger(db, ADDRESS.accountId, ADDRESS.productionId)).length === operationsAtStills, "the refresh started a metered operation");
    lines.push(`release refresh: the stills' free checks were first recorded under retired pins (sweep refreshed ${recorded.refresh.refreshed}) and counted on no live binding; the new release's sweep through the mounted /__work/sweep route re-ran the ones that pass and left the failing still owed (failed ${stillSweep.refresh.failed}) with no person acting; a second sweep refreshed ${secondSweep.refresh.refreshed} and wrote no evidence; no metered operation started`);
    // The next deploy has started: the retired release's process is superseded, and its sweep refreshes nothing and writes nothing.
    const beforeSuperseded = documentsOf(db);
    const supersededSweep = await retiredStack.sweep();
    requireThat(supersededSweep.refresh.state === "superseded" && supersededSweep.refresh.refreshed === 0 && supersededSweep.refresh.failed === 0, `the retired release's sweep was not superseded: ${JSON.stringify(supersededSweep.refresh)}`);
    requireThat(documentsOf(db) === beforeSuperseded, "a superseded sweep wrote to the store");
    lines.push(`release fence: after the next deploy the retired release's sweep wrote nothing (scan superseded)`);
    for (const shot of ["SH02", "SH03"]) requireThat(still.has(`shot/${shot}`), `the still gate of ${shot} reached no decision`);
    requireThat(still.get("shot/SH02")!.result === "pass" && still.get("shot/SH03")!.result === "pass", "a good still did not pass its gate");
    // The still of the wrong size does not pass, so the refresh recorded nothing for it: left owed. One ordinary act runs it once and it fails on its size.
    requireThat(!still.has("shot/SH04"), "the refresh recorded a still check that did not pass");
    const stillAct = await ordinaryAct(shotUnit("SH04"), "still");
    requireThat(stillAct.result === "fail" && stillAct.checks?.some((check) => check.check === "size" && check.reasons.includes("wrong_size")) === true, "a still of the wrong size did not fail on its size");
    lines.push(`still gate: SH02 ${decided(still.get("shot/SH02")!)}; SH03 ${decided(still.get("shot/SH03")!)}; SH04 left owed by the refresh, then one ordinary act: ${decided(stillAct)}`);
    requireThat(gemini.requests.length === 0, "a still check reached the judge with no judge confirmed");
    lines.push(`judges: none confirmed, so the two vision reads asked no model (${gemini.requests.length} requests to the Gemini fake)`);
    const audio = (await liveOutcomes(db, "technical")).get("audio");
    requireThat(audio === undefined, "the refresh recorded an audio check that did not pass");
    lines.push(`audio gate: left owed by the refresh, not held; the fixture's recordings are records with no bytes in the store, so no sound instrument measured anything in this lane (the sound checks run on their control sets in media-controls.test.ts)`);

    await reviewStills(db, STUDIO_GATE_RELEASE, ["SH02", "SH03"], { SH02: "approve", SH03: "approve" });
    const afterRound = { SH02: await shotGateStatuses(db, STUDIO_GATE_RELEASE, "SH02"), SH03: await shotGateStatuses(db, STUDIO_GATE_RELEASE, "SH03"), SH04: await shotGateStatuses(db, STUDIO_GATE_RELEASE, "SH04") };
    requireThat(afterRound.SH02["still"] === "passed" && afterRound.SH03["still"] === "passed" && afterRound.SH04["still"] === "failed", `the still round did not settle the gates: ${JSON.stringify(afterRound)}`);
    lines.push(`still round: opened over the two stills that passed and decided through the review engine (the fixture's assertion verifier stands in for the passkey, which l-auth proves); SH02 ${afterRound.SH02["still"]}, SH03 ${afterRound.SH03["still"]}, SH04 ${afterRound.SH04["still"]} and never reached a round`);

    // ---- the take gate ------------------------------------------------------------------------------------------------------
    const takes: Readonly<Record<string, Uint8Array>> = {
      SH02: await takeFrom(directory, join(directory, "still-sh02.png"), "take-sh02", 24),
      SH03: await takeFrom(directory, join(directory, "still-sh03.png"), "take-sh03", 30),
    };
    for (const [shot, bytes] of Object.entries(takes)) await write(`take/${shot}/1`, "take", await store(`shot/${shot}`, "take", bytes, "video/mp4"));
    // A deploy had moved the technical instruments' pins since these takes were checked: a sweep under the retired pins records their first checks there, and the evidence counts on no live binding.
    const retiredTakeRelease = retiredPins(STUDIO_GATE_RELEASE, "takes");
    const retiredTakeStack = await sweepStack(retiredTakeRelease);
    const operationsBefore = (await readOperationLedger(db, ADDRESS.accountId, ADDRESS.productionId)).length;
    const recordedTakes = await retiredTakeStack.sweep();
    requireThat(recordedTakes.refresh.refreshed >= 1, `the sweep under the retired pins refreshed nothing for the takes: ${JSON.stringify(recordedTakes.refresh)}`);
    const staleTakes = await liveOutcomes(db, "technical");
    requireThat(!staleTakes.has("shot/SH02") && !staleTakes.has("shot/SH03"), "a take check recorded under a retired pin counted on a live binding");
    // The retired sweep did record both takes' checks: on the retired release's own bindings, which are not the live ones (under pins no release arms, a check reports as advice and passes).
    const recordedTakeOutcomes = await liveOutcomes(db, "technical", retiredTakeRelease);
    requireThat(recordedTakeOutcomes.has("shot/SH02") && recordedTakeOutcomes.has("shot/SH03"), "the sweep under the retired pins recorded no check for SH02 and SH03 on the retired release's bindings");
    // A new process of the same code: its own release key, so its own refresh cursor. The takes' checks are stale under it, and the sweep re-makes them with no person acting.
    const takeStack = await sweepStack(newProcessOf(STUDIO_GATE_RELEASE, "takes"));
    const takeSweep = await takeStack.sweep();
    // A production with a check left owed is not counted refreshed (its marker says owed): what the sweep did is read from the evidence below.
    requireThat(takeSweep.refresh.state === "complete" && takeSweep.refresh.failed === 0, `the sweep did not finish the takes' checks: ${JSON.stringify(takeSweep.refresh)}`);
    lines.push(`release refresh: the takes' free checks (SH02 and SH03) were first recorded under retired pins, on the retired release's bindings (sweep refreshed ${recordedTakes.refresh.refreshed}), and counted on no live binding; the new release's sweep re-made the one that passes and left the one that fails owed (failed ${takeSweep.refresh.failed}); no metered operation started`);
    requireThat((await readOperationLedger(db, ADDRESS.accountId, ADDRESS.productionId)).length === operationsBefore, "the refresh started a metered operation");
    const take = await liveOutcomes(db, "technical");
    requireThat(take.has("shot/SH02"), "a take gate reached no decision");
    requireThat(take.get("shot/SH02")!.result === "pass", `a good take did not pass its gate: ${take.get("shot/SH02")!.detail}`);
    // The take at the wrong rate does not pass, so the refresh recorded nothing for it: the check is left owed. One ordinary act (an owner's or an agent's advance) runs it once and it fails on its rate.
    requireThat(!take.has("shot/SH03"), "the refresh recorded a take check that did not pass");
    const takeRetry = await takeStack.sweep();
    requireThat(takeRetry.refresh.refreshed === 0, `a second sweep of the same release did work for the left-owed take: ${JSON.stringify(takeRetry.refresh)}`);
    const takeAct = await ordinaryAct(shotUnit("SH03"), "technical");
    requireThat(takeAct.result === "fail" && takeAct.checks?.some((check) => check.check === "rate" && check.reasons.includes("wrong_rate")) === true, `a take at the wrong rate did not fail on its rate: ${takeAct.detail}`);
    lines.push(`take gate: SH02 ${decided(take.get("shot/SH02")!)}; SH03 left owed by the refresh, then one ordinary act: ${decided(takeAct)}`);
    lines.push(`take gate: SH02 ${advice(take.get("shot/SH02")!)}; SH03 ${advice(takeAct)}`);
    const takeStatuses = { SH02: await shotGateStatuses(db, STUDIO_GATE_RELEASE, "SH02"), SH03: await shotGateStatuses(db, STUDIO_GATE_RELEASE, "SH03") };
    requireThat(takeStatuses.SH02["technical"] === "passed" && takeStatuses.SH03["technical"] === "failed", `the take gates did not settle: ${JSON.stringify(takeStatuses)}`);
    lines.push(`take gate status: SH02 ${takeStatuses.SH02["technical"]}, SH03 ${takeStatuses.SH03["technical"]}`);

    // ---- a judged read: one metered gate-instrument operation ---------------------------------------------------------------
    await db.transaction(async (tx) => {
      tx.set(operationClassSettingsPath(F3_ACCOUNT_ID), { schemaVersion: 1, revision: 2, classes: { "shot-still": { maxOperationMicroUsd: 1_000_000 }, "shot-video": { maxOperationMicroUsd: 8_000_000 }, "gate-instrument": { maxOperationMicroUsd: JUDGE_CAP_MICROS } } });
    });
    await studioVault({ db, vaultMaster }).save({ accountId: F3_ACCOUNT_ID }, "gemini", GEMINI_FAKE_API_KEY);
    // A class that is not routed by price takes no default routing record, so a production has none for gate-instrument until one is written. This is the owner's record, permitting the fixture judge's model.
    const route: ClassRoutingRecord = { schemaVersion: 1, scope: { kind: "class", operationClass: "gate-instrument" }, rules: { permitted: [JUDGE_MODEL], mode: "cheapest_eligible", fallback: false, estimates: false } };
    await writeStudioArtifact(db, {
      ...ADDRESS, artifactId: routingArtifactId(route.scope), type: "routing", baseRevision: null, content: route as unknown as Json,
      author: { kind: "person", accountId: F3_OWNER_ID }, origin: "human_edit", summary: "gate-instrument routing for the l-g lane's fixture judge",
    lineage: { from: "human_input" },}, { clock });
    const armed = armedWithFakeJudge(STUDIO_GATE_RELEASE);
    await db.transaction(async (tx) => { tx.set(armed.path, armed.call); for (const item of armed.writes) tx.set(item.path, item.value); });
    // The port the studio builds (media-runtime.ts), naming the release that arms the fixture judge instead of the generated one, which arms none. A judged read never reaches the worker.
    const judgedPort = studioMeasurePortOf({
      db, media: media.store, worker: { async measure() { throw new Error("a judged read reached the worker"); } },
      model: { port: studioModelPortOf(serverDeps.vendorFetch), keys: keysOf(serverDeps) }, release: armed.release,
      offers: () => serverDeps.catalog ?? [], clock: () => serverDeps.clock.now(), maxClockSkewMs: STUDIO_MAX_CLOCK_SKEW_MS,
    });
    const enqueued = await enqueueStudioGateAction(db, ADDRESS, { unit: shotUnit("SH02"), gate: "still", authority: "instrument", cost: "judged" }, { ...OPTIONS, release: armed.release });
    const lease = await claimAction(db, enqueued.action.id, enqueued.production.revision);
    const before = gemini.requests.length;
    const finished = await runStudioGate(db, ADDRESS, lease, enqueued.production.revision, { ...runtime, release: armed.release, measure: judgedPort });
    const read = outcomeOf(finished.action);
    const text = read.checks?.find((check) => check.instrument === JUDGED_INSTRUMENT && check.check === "text");
    requireThat(text !== undefined && text.result === "pass" && text.decides !== false, `the judged read did not decide: ${read.detail}`);
    requireThat(text.measured?.read?.model.model === JUDGE_MODEL.model, "the read does not name the confirmed judge");
    const ledger = await readOperationLedger(db, ADDRESS.accountId, ADDRESS.productionId);
    requireThat(ledger.length === 1, `the judged read opened ${ledger.length} operations, not one`);
    const operation = await db.get<ProviderOperation>(hostedOperationPath(ADDRESS.accountId, ledger[0]!.operationId));
    requireThat(operation?.operationClass === "gate-instrument" && operation.state === "settled" && operation.parentActionId === lease.actionId, "the read is not one settled gate-instrument operation of the gate action");
    const budget = await db.get<Budget>(productionBudgetPath(ADDRESS.accountId, ADDRESS.productionId));
    requireThat(budget !== null && budget.reservedMicros === 0 && budget.spentMicros > 0, "the read did not settle against the production budget");
    const wire = gemini.requests.map((request) => new URL(request.url).pathname.replace(/^\/v1beta\/models\/[^/:]+/, "/models/<model>"));
    requireThat(gemini.generations.length === 1 && gemini.requests.length > before, "the read did not reach the Gemini fake once");
    lines.push(`judged read: ${JUDGED_INSTRUMENT} text ${text.result} by ${text.measured!.read!.model.provider}/${text.measured!.read!.model.model}: the model said "${String(text.measured!.values["classification"])}" and the read's own rule gave the verdict, as the fixture confirmation armed it`);
    lines.push(`judged read: one ${operation.operationClass} operation at station ${operation.stationId ?? "none"}, ${operation.state}, parented to its gate action; spend settled against the production and nothing left reserved; the Gemini fake saw ${wire.length} requests (${[...new Set(wire.map((path) => path.replace(/^.*:/, "")))].join(", ")})`);

    // ---- the cut and package document checks, on their committed examples --------------------------------------------------
    const deps: StudioInstrumentDeps = { isProven: runtime.isProven, editJudge: runtime.editJudge };
    const state = (await readStudioProductionView(db, ADDRESS, STUDIO_GATE_RELEASE)).state;
    for (const instrument of ["conformance-to-locked-edit", "caption-timing-vs-narration-cues"]) {
      const entry = STUDIO_INSTRUMENTS[instrument];
      requireThat(entry !== undefined && entry.kind !== "media", `${instrument} is not a registered document instrument`);
      const file = entry.controlsFile;
      const json: unknown = JSON.parse(await readFile(new URL(file, CONTROLS), "utf8"));
      const outcome = runDocumentControls([{ file: `manifests/studio-controls/${file}`, json }], deps).files.find((item) => item.instrument === instrument);
      requireThat(outcome?.met === true, `${instrument} missed an example: ${JSON.stringify(outcome?.controls.filter((control) => !control.met))}`);
      const manifest = documentControlsSchema.parse(json);
      // A control's reason reads "gate_failed: <check>[: <code>]: <detail>"; the failure it names is the check, and the code when it has one.
      const named = new Map<string, number>();
      for (const control of manifest.controls) {
        if (control.expect !== "not_pass") continue;
        const [, check, code] = control.reason!.split(": ");
        const failure = code !== undefined && /^[a-z_]+$/.test(code) ? `${check}/${code}` : String(check);
        named.set(failure, (named.get(failure) ?? 0) + 1);
      }
      const good = manifest.controls.filter((control) => control.expect === "pass").length;
      requireThat(named.size > 0 && good > 0, `${instrument} has no known good example and known bad example`);
      const gate = entry.run(state, deps);
      const held = gate.checks.filter((check) => check.result === "held").map((check) => `${check.check} ${check.reasons[0]?.slice(0, 80) ?? ""}`);
      lines.push(`${instrument}: ${manifest.controls.length} examples through the instrument, every one met: ${good} pass, ${manifest.controls.length - good} fail by name (${[...named].map(([failure, count]) => `${failure} x${count}`).join(", ")}); on F3's own binding state it ${gate.result === "pass" ? "passes" : `${gate.result}: ${held.join(" | ")}`}`);
    }

    const packageManifest = mediaControlsSchema.parse(JSON.parse(await readFile(new URL("media/package-inspection.document.json", CONTROLS), "utf8")));
    const packageEntry = STUDIO_INSTRUMENTS["package-inspection"];
    requireThat(packageEntry?.kind === "media", "package-inspection is not a registered media instrument");
    const specs = packageManifest.controls.filter((control) => control.check === "spec");
    requireThat(specs.some((control) => control.expect === "pass") && specs.some((control) => control.expect === "not_pass"), "the package spec check has no known good and known bad example");
    const stored = new Map<string, string>();
    const missed: string[] = [];
    for (const control of specs) {
      for (const item of control.subject.media) {
        if (stored.has(item.sha256)) continue;
        const bytes = new Uint8Array(await readFile(new URL(`media/files/${item.sha256.slice("sha256:".length)}`, CONTROLS)));
        const digest = await store("package/master", "master", bytes, item.mediaType);
        requireThat(digest === item.sha256, `the stored master is not the example's file: ${digest}`);
        stored.set(item.sha256, digest);
      }
      const subject: StudioMediaSubject = {
        medium: packageManifest.medium,
        files: control.subject.media.map((item) => ({ role: item.role, digest: item.sha256, label: `${control.id}: ${item.role}` })),
        input: control.input as Json, documents: [],
      };
      const measured = await packageEntry.operation(subject, { measure, checks: ["spec"], judge: null, scope: { address: ADDRESS, step: studioDigest({ lane: name, control: control.id }) } });
      requireThat(!("unavailable" in measured), `the package check could not measure ${control.id}: ${"unavailable" in measured ? measured.unavailable : ""}`);
      const result = measured.checks.find((check) => check.check === "spec");
      const wanted = control.expect === "pass" ? ["pass", ""] : ["fail", control.reason ?? ""];
      if (result === undefined || result.result !== wanted[0] || result.reasons.join(",") !== wanted[1]) missed.push(`${control.id}: ${result?.result ?? "no result"} ${result?.reasons.join(",") ?? ""}`);
    }
    requireThat(missed.length === 0, `the package spec check missed: ${missed.join("; ")}`);
    lines.push(`package-inspection spec: ${specs.length} examples through the production port and the real worker, every one met (${specs.filter((control) => control.expect === "pass").length} as specified passes; ${specs.filter((control) => control.expect === "not_pass").length} fail as spec_mismatch: ${specs.filter((control) => control.expect === "not_pass").map((control) => control.id.replace(/^spec-asks-for-|^manifest-counts-/, "").replace(/-/g, " ")).join(", ")})`);
    await checksPath({ local, db, lines, media: lgMedia, candidatesDir, laneName: name, address: ADDRESS, store, measure, release: STUDIO_GATE_RELEASE, advisoryInstrument: JUDGED_INSTRUMENT });

    // ---- the metered guard: a mounted sweep under a release that arms a judge sends the judge nothing -----------------------------------
    const guard = armedWithFakeJudge(retiredPins(STUDIO_GATE_RELEASE, "metered"));
    const guardView = await readStudioProductionView(db, ADDRESS, guard.release);
    const judgedBinding = guardView.evaluation?.units.find((unit) => unit.unit.id === "shot/SH02")?.instrumentBindings["still"]?.judged;
    requireThat(judgedBinding !== undefined, "SH02 has no judged still binding under the armed release");
    requireThat(!(guardView.run?.evidence ?? []).some((item) => item.unitId === "shot/SH02" && item.gate === "still" && item.cost === "judged" && studioDigest(item.binding) === studioDigest(judgedBinding)), "SH02's judged binding already has evidence");
    const judgedBefore = judgedActionsOf(db);
    const requestsBeforeGuard = gemini.requests.length;
    const ledgerBeforeGuard = (await readOperationLedger(db, ADDRESS.accountId, ADDRESS.productionId)).length;
    const guarded = await (await sweepStack(guard.release)).sweep();
    // The wrong-size still, the wrong-rate take and the audio with no bytes stay owed, so the production is not counted refreshed: the scan finished and nothing failed.
    requireThat(guarded.refresh.state === "complete" && guarded.refresh.failed === 0, `the sweep under the armed release did not finish: ${JSON.stringify(guarded.refresh)}`);
    requireThat(gemini.requests.length === requestsBeforeGuard && judgedActionsOf(db) === judgedBefore && (await readOperationLedger(db, ADDRESS.accountId, ADDRESS.productionId)).length === ledgerBeforeGuard, "the mounted sweep made a judged action, asked the judge or started a metered operation");
    lines.push(`metered guard: ${JUDGED_INSTRUMENT} armed on SH02; the mounted sweep sent ${gemini.requests.length - requestsBeforeGuard} judge requests and made ${judgedActionsOf(db) - judgedBefore} judged actions; no metered operation started`);

    // ---- the sweep's other outcomes, through the same mounted route ---------------------------------------------------------------
    const advanceFor = (release: StudioGateRelease): StudioAdvanceRuntime => ({ ...runtime, clock: () => sweepClock.now, release });
    const markerOf = (release: StudioGateRelease) => db.get<{ readonly state: string; readonly attempts?: number; readonly nextAtMs?: number; readonly incarnation?: string }>(
      `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/releaseRefresh/${studioDigest(release).slice(7)}`);
    // The incarnation the store records now: the deploy step of the sweep stack in hand wrote it, and every marker of that sweep carries its id.
    const storedIncarnation = async (): Promise<string | null> => {
      const recorded = parseStudioReleaseIncarnation(await db.get(STUDIO_RELEASE_INCARNATION_PATH));
      return recorded === null ? null : studioReleaseIncarnationId(recorded);
    };
    const evidenceCount = async () => (await readStudioProductionView(db, ADDRESS, STUDIO_GATE_RELEASE)).run?.evidence.length ?? 0;
    const operationsAtEnd = (await readOperationLedger(db, ADDRESS.accountId, ADDRESS.productionId)).length;
    const requestsAtEnd = gemini.requests.length;
    // Another worker holds a gate action of this production under a live claim: the sweep takes nothing, defers, and writes no marker.
    const heldRelease = retiredPins(STUDIO_GATE_RELEASE, "held");
    const heldStack = await sweepStack(heldRelease);
    const claimed = await enqueueStudioGateAction(db, ADDRESS, { unit: shotUnit("SH02"), gate: "still", authority: "instrument", cost: "free" }, { ...OPTIONS, release: heldRelease });
    await claimAction(db, claimed.action.id, claimed.production.revision);
    const owedHeld = await owedStudioFreeChecks(db, ADDRESS, advanceFor(heldRelease));
    requireThat(owedHeld.length > 0 && owedHeld.every((item) => item.heldByLiveClaim), `the held production's owed checks are not all held: ${JSON.stringify(owedHeld)}`);
    const deferred = await heldStack.sweep();
    requireThat(deferred.refresh.refreshed === 0 && deferred.refresh.failed === 0 && await markerOf(heldRelease) === null, `a pass held by a live claim was not deferred: ${JSON.stringify(deferred.refresh)}`);
    sweepClock.now += 10 * 60_000;
    const resumedSweep = await heldStack.sweep();
    // The checks that pass are re-made; the ones that do not (the wrong-size still, the wrong-rate take, the audio with no bytes, and under pins no release arms the intent document checks) are attempted once, recorded nowhere and left owed: the marker says owed, and the production is not counted refreshed.
    const leftOwed = (await owedStudioFreeChecks(db, ADDRESS, advanceFor(heldRelease))).map((item) => `${item.unitId}/${item.gate}`).sort();
    requireThat(resumedSweep.refresh.state === "complete" && resumedSweep.refresh.failed === 0 && (await markerOf(heldRelease))?.state === "owed" && ["audio/technical", "shot/SH03/technical", "shot/SH04/still"].every((id) => leftOwed.includes(id)), `the sweep did not finish the held checks once the claim lapsed, or did not leave the checks that cannot pass owed: ${JSON.stringify({ refresh: resumedSweep.refresh, leftOwed, marker: await markerOf(heldRelease) })}`);
    lines.push(`release refresh deferred: with another worker's claim live the sweep refreshed ${deferred.refresh.refreshed}, failed ${deferred.refresh.failed} and wrote no marker; once the claim lapsed it ran the checks, the marker is owed and ${leftOwed.join(", ")} are left to an owner's act`);
    // The production moves under a work epoch (a resumed production never returns to a null epoch): the sweep marks it waiting for its owner, calls no check, and does not fail, back off or keep the scan open.
    await resumedHold(db, ADDRESS);
    const waitRelease = retiredPins(STUDIO_GATE_RELEASE, "epoch");
    const waitStack = await sweepStack(waitRelease);
    const evidenceBeforeEpoch = await evidenceCount();
    const waited = await waitStack.sweep();
    const waitMarker = await markerOf(waitRelease);
    const waitIncarnation = await storedIncarnation();
    requireThat(waited.refresh.refreshed === 0 && waited.refresh.failed === 0 && waited.refresh.waiting === 1 && waited.refresh.state === "complete" && waitMarker?.state === "waiting" && waitIncarnation !== null && waitMarker.incarnation === waitIncarnation && await evidenceCount() === evidenceBeforeEpoch,
      `a production under a work epoch was not marked waiting with no check run, under the store's incarnation: ${JSON.stringify({ refresh: waited.refresh, waitMarker, waitIncarnation })}`);
    requireThat((await owedStudioFreeChecks(db, ADDRESS, advanceFor(waitRelease))).length > 0, "the production under a work epoch owes no check, so the leg proves nothing");
    sweepClock.now += 61_000;
    const waitedAgain = await waitStack.sweep();
    requireThat(waitedAgain.refresh.refreshed === 0 && waitedAgain.refresh.failed === 0 && waitedAgain.refresh.waiting === undefined && (await markerOf(waitRelease))?.state === "waiting" && await evidenceCount() === evidenceBeforeEpoch,
      `a later sweep touched the waiting production: ${JSON.stringify(waitedAgain.refresh)}`);
    lines.push(`release refresh waiting: under a work epoch the sweep refreshed ${waited.refresh.refreshed}, failed ${waited.refresh.failed}, counted ${waited.refresh.waiting} waiting for owner, wrote a waiting marker and ran no check (evidence unchanged, the check still owed); the scan completed and a later sweep did not revisit it`);
    // The epoch moves again, to a hold: the production is paused, so it waits for its owner too, and the sweep records no evidence.
    await db.transaction(async (tx) => {
      tx.set(studioResumeHoldPath(ADDRESS), {
        format: "studio-resume-hold-v1", holdId: randomUUID(), archivedAt: new Date(clock()).toISOString(), archivedBy: { kind: "person", accountId: ADDRESS.accountId },
        source: { kind: "pause_act", id: "1795176000000-pause-0123456789abcdef0123456789abcdef" }, state: "held",
      });
    });
    const pausedRelease = retiredPins(STUDIO_GATE_RELEASE, "paused");
    const evidenceBeforePause = await evidenceCount();
    const pausedStack = await sweepStack(pausedRelease);
    const refused = await pausedStack.sweep();
    const pausedMarker = await markerOf(pausedRelease);
    const pausedIncarnation = await storedIncarnation();
    requireThat(refused.refresh.refreshed === 0 && refused.refresh.failed === 0 && refused.refresh.waiting === 1 && refused.refresh.state === "complete" && pausedMarker?.state === "waiting" && pausedIncarnation !== null && pausedMarker.incarnation === pausedIncarnation && pausedIncarnation !== waitIncarnation && await evidenceCount() === evidenceBeforePause,
      `a sweep touched a paused production, held the scan open, or recorded it under another incarnation: ${JSON.stringify({ refresh: refused.refresh, pausedMarker, pausedIncarnation })}`);
    sweepClock.now += 61_000;
    const pausedAgain = await pausedStack.sweep();
    requireThat(pausedAgain.refresh.refreshed === 0 && pausedAgain.refresh.failed === 0 && pausedAgain.refresh.waiting === undefined && (await markerOf(pausedRelease))?.state === "waiting" && await evidenceCount() === evidenceBeforePause, `a later sweep touched the paused production: ${JSON.stringify(pausedAgain.refresh)}`);
    lines.push(`release refresh paused: after the work epoch moved to a hold the sweep refreshed ${refused.refresh.refreshed}, failed ${refused.refresh.failed}, counted ${refused.refresh.waiting} waiting for owner, wrote a waiting marker and recorded no evidence`);
    requireThat((await readOperationLedger(db, ADDRESS.accountId, ADDRESS.productionId)).length === operationsAtEnd && gemini.requests.length === requestsAtEnd, "a refresh sweep started a metered operation or asked the judge");
    requireThat(sweepStacks.every((stack) => stack.vendor.refused() === 0), "a sweep stack refused a vendor request");
    lines.push(`release refresh metering: ${sweepStacks.length} sweep stacks served the route; no sweep started a metered operation or asked the judge`);

    requireThat(local.vendor.refused() === 0, `the lane's stack refused ${local.vendor.refused()} vendor requests`);
    lines.push(`network: ${local.vendor.served()} vendor requests served by the Gemini fake, ${local.vendor.refused()} refused, ${gemini.generations.length} generation`);
    const external = local.vendor.refused() + _stack.local.vendor.refused() + _stack.session.nonLoopbackRequests().length;
    requireThat(external === 0, `the lane made ${external} non-loopback requests`);
    lines.push(`network: ${external} non-loopback requests`);
    return lines;
  } finally {
    for (const stack of sweepStacks) await stack.close();
    await local?.close();
    await local?.deps.media?.store.dispose?.();
    await rm(directory, { recursive: true, force: true });
  }
}
