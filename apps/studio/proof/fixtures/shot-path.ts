import type { Page } from "playwright";
import type { StudioStageView } from "../../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import type { ProviderLaneFakes } from "../lanes/l-prov.ts";
import type { BrowserSession } from "../browser.ts";
import { readStudioMediaJob } from "../../../../packages/pipeline/src/hosted/studio/media-jobs.ts";
import { BudgetRepository } from "../../../../packages/pipeline/src/hosted/budget-state.ts";
import { loadStudioReviewState } from "../../../../packages/pipeline/src/hosted/studio/review.ts";
import { readStudioShotAcceptance } from "../../../../packages/pipeline/src/hosted/studio/shot-acceptance.ts";
import { readStudioCallBudget, studioCallBudgetId } from "../../../../packages/pipeline/src/hosted/studio/call-budget.ts";
import { readStageCalls } from "../../../../packages/pipeline/src/hosted/studio/stage-calls.ts";
import { advanceStudio } from "../../../../packages/pipeline/src/hosted/studio/loop.ts";
import { readStudioStudyRequest } from "../../../../packages/pipeline/src/hosted/studio/study-request.ts";
import { nudgeStudioWork } from "../../../../packages/pipeline/src/hosted/studio/work-index.ts";
import { hostedAccountKey } from "../../../../packages/pipeline/src/hosted/production-state.ts";
import { readStudioProductionView } from "../../../../packages/pipeline/src/hosted/studio/controller.ts";
import { studioApprovedShotStudy } from "../../../../packages/pipeline/src/hosted/studio/graph.ts";
import { readStudioGreenlightView } from "../../../../packages/pipeline/src/hosted/studio/greenlight.ts";
import { STUDIO_GATE_RELEASE } from "../../../../packages/pipeline/src/hosted/studio/release-data.ts";
import { outstandingStudioActions } from "../../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { enqueueStudioGeneration } from "../../../../packages/pipeline/src/hosted/studio/generation.ts";
import { StudioControllerRefused } from "../../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { readPlanProof, stageJson } from "../stages.ts";
import { checkFixtureBoard, fixtureBoardInput } from "../fixture-pack/data.ts";
import { runProofAgent } from "../agent.ts";
import { consentInBrowser } from "../consent.ts";
import { loopbackFetch } from "../../test/agent-support.ts";
import candidateFixture from "../../../../contracts/studio/agent-candidate/valid-made.json";
import workFixture from "../../../../contracts/studio/agent-work/valid-queued.json";
import { studioAgentCandidateSchema, studioAgentWorkRecordSchema } from "../../../../packages/core/src/studio/agent-work.ts";
import { MemoryStateDatabase } from "../../../../packages/pipeline/src/hosted/memory-state.ts";
import { publishJsonValue } from "../../../../packages/pipeline/src/hosted/state-values.ts";
import { assembleAgentContext } from "../../../../packages/pipeline/src/hosted/studio/agent-context.ts";
import { agentCandidateHeadPath, agentCandidatePath, agentWorkPath } from "../../../../packages/pipeline/src/hosted/studio/agent-records.ts";
import { readStudioAgentCandidate } from "../../../../packages/pipeline/src/hosted/studio/agent-candidates.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { studioDigest, studioProductionScope } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import { addSecondStarterShot } from "../../../../packages/pipeline/test/studio/fixtures/starter-production.ts";
import { studioRuntimeOf } from "../../server/app.ts";
import { studioWorkRuntime } from "../../server/runtime.ts";
import { studioRouteHoldOf } from "../../server/route-holds.ts";
import type { StudioLocalStack } from "../../server/local-stack.ts";
import { createAtlasWireFake } from "../../../../packages/providers/test/wire-fakes/atlas.ts";
import { syntheticPng } from "../../../../packages/providers/test/wire-fakes/png.ts";

import { withArtifactScope } from "../../../../packages/core/src/gcs-store.ts";
import { amendStudioMemberships, readStudioPolicy } from "../../../../packages/pipeline/src/hosted/studio/production.ts";
import { loadStudioBindingState, openStudioIntentReview, readStudioLiveReviewBindings } from "../../../../packages/pipeline/src/hosted/studio/controller.ts";
import { INTENT_UNIT } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import { studioArtifactInputDigest } from "../../../../packages/pipeline/src/hosted/studio/graph.ts";
import { prepareStudioDecision, recordStudioDecision } from "../../../../packages/pipeline/src/hosted/studio/review.ts";
import { readStudioProductionRead } from "../../../../packages/pipeline/src/hosted/studio/production-read.ts";
import { runGate, verifier } from "../../../../packages/pipeline/test/studio/fixtures/produce-flow.ts";
import { fundBudget } from "../../../../packages/pipeline/test/studio/funding.ts";
import { setAgentExecutor } from "../../../../packages/pipeline/src/hosted/studio/agent-executor.ts";
import { studioShotCandidateQuote } from "../../../../packages/pipeline/src/hosted/studio/shot-plan-quote.ts";

const SHOTS = ["SAMPLE-SH01", "SAMPLE-SH02"] as const;
const CAMERAS = [
  { size: "close", angle: "eye", lensMm: 50, move: { kind: "dolly", direction: "in", speed: "slow" } },
  { size: "wide", angle: "eye", lensMm: 35, move: { kind: "static", speed: "slow" } },
] as const;

/** A fake-only Atlas wire and bounded result broker for the isolated positive path. */
export function positiveAtlasFakes(base: ProviderLaneFakes): ProviderLaneFakes {
  const atlas = createAtlasWireFake({ imageBytes: (_path, width, height) => syntheticPng(width, height, "gradient"), videoPriceDollars: 0.01 });
  const atlasFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "api.atlascloud.ai" && url.pathname === "/api/v1/model/calculate" && init?.method === "POST") {
      if (!new Headers(init.headers).get("authorization")?.startsWith("Bearer ")) throw new Error("the fake Atlas quote lacks a bearer credential");
      return Response.json({ code: 200, message: "success", data: { price: 0.01, origin_price: 0.01, estimated: false } });
    }
    const response = await atlas.fetch(input, init);
    if (url.hostname === "atlas-output.fake.invalid" && url.pathname.startsWith("/image/") && response.ok) {
      const image = syntheticPng(320, 180, "gradient"), identity = new TextEncoder().encode(url.pathname);
      const bytes = new Uint8Array(image.length + identity.length);
      bytes.set(image); bytes.set(identity, image.length);
      return new Response(bytes, { status: 200, headers: { "content-type": "image/png" } });
    }
    if (url.hostname === "atlas-output.fake.invalid" && url.pathname.startsWith("/video/") && response.ok) {
      return new Response(new Uint8Array(base.video), { status: 200, headers: { "content-type": "video/mp4" } });
    }
    return response;
  };
  return {
    ...base, atlasCloud: atlas,
    wireFakes: base.wireFakes.map((mount) => ["api.atlascloud.ai", "atlas-output.fake.invalid", "atlas-media.oss-us-west-1.aliyuncs.com"].includes(mount.host)
      ? { ...mount, fetch: atlasFetch } : mount),
    io(deps) {
      const original = base.io(deps);
      return {
        ...original,
        async fetch(policy, url, types, assertLeaseActive) {
          if (policy !== "proof.atlas.image" && policy !== "proof.atlas.video") return original.fetch(policy, url, types, assertLeaseActive);
          const target = new URL(url);
          const expected = policy === "proof.atlas.image" ? /^\/image\/unrecorded-image-[1-9][0-9]*\.png$/ : /^\/video\/unrecorded-video-[1-9][0-9]*\.mp4$/;
          if (target.protocol !== "https:" || target.hostname !== "atlas-output.fake.invalid" || target.port || target.search || target.hash
            || target.username || target.password || !expected.test(target.pathname)) throw new Error("the proof result URL is outside its fake host and route");
          assertLeaseActive();
          const response = await deps.vendorFetch(url, { redirect: "error" });
          const mediaType = (response.headers.get("content-type") ?? "").split(";")[0]!.trim();
          const bytes = new Uint8Array(await response.arrayBuffer());
          if (!response.ok || !types.includes(mediaType) || bytes.length === 0 || bytes.length > 4 * 1024 * 1024) throw new Error("the proof result failed its media bounds");
          assertLeaseActive();
          return { bytes, mediaType };
        },
      };
    },
  };
}

/** A current candidate, not an accepted call, for two generated harbor shots. */
export async function seedShotCandidate(page: Page, stack: StudioLocalStack, accountId: string, productionId: string, positive = false): Promise<{ readonly candidateId: string; readonly shots: readonly string[] }> {
  const db = stack.deps.db;
  if (!(db instanceof MemoryStateDatabase)) throw new Error("the shot path fixture requires its in-memory local store");
  const address = { accountId, productionId };
  const person = { kind: "person" as const, accountId };
  await addSecondStarterShot(db, address, Date.now);
  if (positive) {
    const policy = await readStudioPolicy(db, address);
    await amendStudioMemberships(db, {
      address, expectedVersion: policy.version, actor: person,
      memberships: [...policy.memberships, {
        schemaVersion: 1, scope: "production", scopeId: productionId,
        principal: { kind: "person", accountId: "shot-path-screener" }, role: "screener",
        grantedBy: person, grantedAt: new Date().toISOString(),
      }],
    });
    const constraints = await readStudioArtifact(db, { ...address, artifactId: "constraints" });
    const value = constraints?.content;
    if (!constraints || !value || typeof value !== "object" || Array.isArray(value)
      || !value.timebase || typeof value.timebase !== "object" || Array.isArray(value.timebase)) throw new Error("the starter constraints are missing");
    await writeStudioArtifact(db, {
      ...address, artifactId: "constraints", type: "constraints", baseRevision: constraints.revision.revision,
      content: { ...value, timebase: { ...value.timebase, fps: 24, resolution: { width: 320, height: 180 }, envelope: { minFrames: 240, maxFrames: 762 } } },
      author: person, origin: "human_edit", summary: "Small synthetic proof frames", lineage: { from: "human_input" },
    });
    const deliverables = await readStudioArtifact(db, { ...address, artifactId: "deliverables" });
    if (!deliverables) throw new Error("the starter deliverable is missing");
    await writeStudioArtifact(db, {
      ...address, artifactId: "deliverables", type: "deliverables", baseRevision: deliverables.revision.revision,
      content: { schemaVersion: 1, outputs: { "master/16x9": { kind: "picture", aspect: "16:9", resolution: { width: 320, height: 180 }, fps: 24 } } },
      author: person, origin: "human_edit", summary: "Small synthetic proof output", lineage: { from: "human_input" },
    });
    await writeStudioArtifact(db, {
      ...address, artifactId: "references", type: "references", baseRevision: null,
      content: { schemaVersion: 1, scope: "production", entries: [] },
      author: person, origin: "human_edit", summary: "No external sources for the fictional harbor", lineage: { from: "human_input" },
    });
  }
  await writeStudioArtifact(db, {
    ...address, artifactId: "direction-book", type: "direction-book", baseRevision: null,
    content: { schemaVersion: 1, look: "Cool dawn with warm lantern light.", cameraLanguage: ["static", "push_in"], shotTypes: ["wide_shot", "close_up"], rules: ["Keep the lantern on its ledge."], shotDefaults: ["Natural light."] },
    author: person, origin: "human_edit", summary: "Fictional harbor direction", lineage: { from: "human_input" },
  });
  const rt = studioRuntimeOf(stack.deps);
  await advanceStudio(db, address, rt);
  await acceptPriorStage(page, stack, productionId, "pages");
  await acceptPriorStage(page, stack, productionId, "direction-book");
  const documents = [];
  const bases = [];
  for (const [index, id] of SHOTS.entries()) {
    const artifactId = `shot-contract/${id}`;
    const base = await readStudioArtifact(db, { ...address, artifactId });
    if (!base?.content || typeof base.content !== "object" || Array.isArray(base.content)) throw new Error(`${artifactId} is missing`);
    const camera = CAMERAS[index];
    if (camera === undefined) throw new Error(`camera missing for ${artifactId}`);
    const ref = { artifactId, revision: base.revision.revision, digest: base.revision.digest };
    const content = {
      ...base.content,
      ...(positive ? { targetFrames: 120 } : {}),
      prompt: index === 0 ? "A lantern glows beside a fictional harbor at dawn, seen close." : "A wide view of the same harbor as daylight reaches the water.",
      prohibitions: [], performance: { source: { kind: "generated" }, characters: { kind: "none" }, audio: { mode: "none" } },
      requirements: { capabilities: [], startFrame: "required" }, visualStatus: "illustrative reconstruction",
      design: { elements: [{ element: "camera", reason: index === 0 ? "Reveal the light." : "Establish the harbor.", params: camera }] },
    };
    const value = await publishJsonValue(db, studioProductionScope(accountId, productionId), "studio-document", content);
    bases.push(ref);
    documents.push({ artifactId, base: { revision: ref.revision, digest: ref.digest }, content: value });
  }
  const work = studioAgentWorkRecordSchema.parse({
    ...workFixture, productionId, stageId: "shot-plan", role: "art-director", bases,
    startedBy: { kind: "commission", stageId: "shot-plan", id: productionId, at: workFixture.createdAt, person },
  });
  await db.transaction(async (tx) => tx.set(agentWorkPath(address, work.workId), work));
  const assembled = await assembleAgentContext(studioRuntimeOf(stack.deps), address, work);
  if (assembled.kind !== "ready") throw new Error(`shot candidate context: ${assembled.detail}`);
  const instructionsDigest = studioDigest("two-shot path instructions");
  const candidate = studioAgentCandidateSchema.parse({
    ...candidateFixture, productionId, stageId: "shot-plan", role: "art-director", workId: work.workId, documents,
    context: assembled.context, instructionsDigest, answerDigest: studioDigest("two-shot path answer"),
  });
  await db.transaction(async (tx) => {
    tx.set(agentWorkPath(address, work.workId), { ...work, executor: "assistant", state: "done", resultId: candidate.candidateId, context: assembled.context, contextDigest: assembled.context.digest, instructionsDigest });
    tx.set(agentCandidatePath(address, candidate.candidateId), candidate);
    tx.set(agentCandidateHeadPath(address, "shot-plan"), { schemaVersion: 1, format: "studio-agent-candidate-head-v1", candidateId: candidate.candidateId });
  });
  if (positive) {
    const isolated = MemoryStateDatabase.fromDocuments(db.exportDocuments());
    const probe = { ...rt, db: isolated };
    await setAgentExecutor(probe, address, { person, executor: "studio", expectedRevision: 0 });
    const injected = await studioShotCandidateQuote(probe, address, candidate);
    const { testOnlyShotJudgedQuote: _injection, ...ordinary } = probe;
    const held = await studioShotCandidateQuote(ordinary, address, candidate);
    if (probe.testOnlyShotJudgedQuote !== true || injected.hold !== undefined || injected.executor.choice !== "studio"
      || held.hold?.line !== "Hosted Shot list checks need an exact confirmed price before this candidate can be accepted.") {
      throw new Error(`the memory-only hosted quote probe failed: ${JSON.stringify({ injected, held })}`);
    }
    console.log("STUDIO PATH hosted quote: memory-only injection permits pricing; ordinary runtime remains held");
  }
  return { candidateId: candidate.candidateId, shots: SHOTS };
}

async function acceptPriorStage(page: Page, stack: StudioLocalStack, productionId: string, stageId: string): Promise<void> {
  const root = `/api/studio/productions/${encodeURIComponent(productionId)}/stages/${stageId}`;
  await page.goto(`${stack.origin}/studio/${encodeURIComponent(productionId)}/${stageId}`, { waitUntil: "load" });
  await page.waitForSelector(`main[data-screen="${stageId}"][data-ready="true"]`);
  const view = await stageJson<StudioStageView>(page, root);
  if (view.call.kind === "made" && view.call.outcome === "accepted") return;
  if (view.call.kind !== "decide" || !view.call.accept.enabled) throw new Error(`${stageId} cannot be accepted: ${JSON.stringify(view.call)}`);
  const answer = page.waitForResponse((response) => response.request().method() === "POST"
    && [ `${root}/calls`, `${root}/calls/record` ].includes(new URL(response.url()).pathname), { timeout: 30_000 });
  await page.locator('[data-action="accept"]').click();
  const response = await answer;
  if (response.status() !== 200) throw new Error(`${stageId} acceptance failed: ${response.status()} ${await response.text()}`);
}

async function assertGenerationRefused(stack: StudioLocalStack, address: { readonly accountId: string; readonly productionId: string },
  artifact: "shot-still" | "take", videoSubmits: () => number): Promise<void> {
  const db = stack.deps.db;
  const budget = new BudgetRepository(db, address.accountId);
  const before = await budget.getProductionBudget(address.productionId);
  const actionsBefore = await db.listActions(hostedAccountKey(address.accountId), address.productionId);
  let refusal: unknown = null;
  try {
    await enqueueStudioGeneration(db, address, { shotId: SHOTS[0], artifact }, { release: stack.composition().runtime.release ?? STUDIO_GATE_RELEASE() });
  } catch (error) { refusal = error; }
  const after = await budget.getProductionBudget(address.productionId);
  const actionsAfter = await db.listActions(hostedAccountKey(address.accountId), address.productionId);
  if (!(refusal instanceof StudioControllerRefused) || before?.reservedMicros !== after?.reservedMicros
    || actionsAfter.length !== actionsBefore.length || videoSubmits() !== 0) {
    throw new Error(`premature ${artifact} was not refused before enqueue and reservation: ${String(refusal)}`);
  }
  console.log(`STUDIO PATH premature ${artifact}: refused "${refusal.message}", 0 new actions or reservations, 0 video submits`);
}

/** Supply the unrelated screening prerequisite in memory; Sources and its stills remain real work. */
async function seedScreening(stack: StudioLocalStack, address: { readonly accountId: string; readonly productionId: string }, video: Uint8Array): Promise<void> {
  const db = stack.deps.db;
  if (!(db instanceof MemoryStateDatabase)) throw new Error("screening fixture requires an in-memory store");
  const rt = stack.composition().runtime;
  const release = rt.release ?? STUDIO_GATE_RELEASE();
  const media = stack.deps.media?.store;
  if (media === undefined) throw new Error("screening fixture requires the local media store");
  const stored = await withArtifactScope({ untilMs: Date.now() + 60_000 }, () =>
    media.put({ ...address, unitId: "screening", operation: "shot-path-fixture" }, video, "video/mp4"));
  const state = await loadStudioBindingState(db, address, release);
  const input = studioArtifactInputDigest(state, "animatic");
  if (!input.ok) throw new Error(`screening fixture cannot bind the animatic: ${input.reasons.join(", ")}`);
  await writeStudioArtifact(db, {
    ...address, artifactId: "animatic", type: "animatic", baseRevision: null, content: null,
    digest: stored.digest, inputDigest: input.digest, inputs: [], author: { kind: "system", component: "shot-path-fixture" },
    origin: "transform", summary: "Synthetic screening prerequisite", lineage: { from: "no_recording_content" },
  });
  await runGate(db, release, INTENT_UNIT, "animatic", "instrument", undefined, address);
  await runGate(db, release, INTENT_UNIT, "screening", "instrument", undefined, address);
  const screener = { kind: "person" as const, accountId: "shot-path-screener" };
  const version = await openStudioIntentReview(db, address, "screening", {
    release, eligibleReviewersByRole: { screener: [screener] }, viewingDigests: [stored.digest], workingDocumentsShown: [],
  });
  const prepared = await prepareStudioDecision(db, address, { actor: screener, version: version.version, decision: { value: "approve" } });
  const live = await readStudioLiveReviewBindings(db, address, release, prepared.challengeId);
  await recordStudioDecision(db, address, {
    challengeId: prepared.challengeId, actor: screener,
    response: { challengeId: prepared.challengeId, credentialId: "credential-f3-done-when" },
  }, { verifier, live });
  await fundBudget(db, address, prepared.challengeId, 20_000_000);
  console.log("STUDIO PATH screening prerequisite: synthetic animatic, check outcomes, screener decision and finite fixture budget");
}

/** Exercise the candidate through the same page and routes the owner uses. */
export async function runShotPath(session: BrowserSession, stack: StudioLocalStack, providers: ProviderLaneFakes, accountId: string, productionId: string, positive = false): Promise<void> {
  const { page } = session;
  const address = { accountId, productionId };
  providers.setAddress(address);
  const keys = positive ? [["atlasCloud", "atlas-lane-fixture-key"]] as const
    : [["fal", "fal-lane-fixture-key"], ["atlasCloud", "atlas-lane-fixture-key"], ["kie", "kie-lane-fixture-key"]] as const;
  for (const [provider, key] of keys) {
    await page.goto(`${stack.origin}/account/providers/${provider}`, { waitUntil: "load" });
    await page.waitForSelector('main[data-screen="provider"][data-ready="true"]');
    const form = `form[data-action="save-key"][data-provider="${provider}"]`;
    const saved = page.waitForResponse((response) => new URL(response.url()).pathname === "/account/keys/save" && response.request().method() === "POST");
    await page.fill(`${form} input[name="key"]`, key);
    await page.click(`${form} button[type="submit"]`);
    if ((await saved).status() !== 200) throw new Error(`${provider} fake key was refused`);
  }
  await page.goto(`${stack.origin}/account/limits?${new URLSearchParams({ productionId })}`, { waitUntil: "load" });
  await page.waitForSelector('main[data-screen="limits"][data-ready="true"]');
  await page.fill("#limits-production-budget", "20");
  for (const id of ["board-study", "model-review", "agent-authoring", "shot-still", "shot-video"]) await page.fill(`#limits-cap-${id}`, "1");
  await page.click('form[data-action="save-limits"] button[type="submit"]');
  await page.waitForFunction(() => document.querySelector("#limits-status")?.textContent === "Limits saved.");
  const budgets = new BudgetRepository(stack.deps.db, accountId);
  const beforeBudget = await budgets.getProductionBudget(productionId);
  if (beforeBudget === null || beforeBudget.reservedMicros !== 0) throw new Error("the production has a prior reservation");
  const fixture = await seedShotCandidate(page, stack, accountId, productionId, positive);
  const root = `/api/studio/productions/${encodeURIComponent(productionId)}`;
  await page.goto(`${stack.origin}/studio/${encodeURIComponent(productionId)}/shot-plan`, { waitUntil: "load" });
  await page.waitForSelector('main[data-screen="shot-plan"][data-ready="true"]');
  const shown = await stageJson<StudioStageView>(page, `${root}/stages/shot-plan`);
  if (shown.candidate?.candidateId !== fixture.candidateId || shown.call.kind !== "decide" || !shown.call.accept.enabled) {
    throw new Error(`the proposed shot list is not ready: ${JSON.stringify({ candidate: shown.candidate, call: shown.call })}`);
  }
  const price = shown.call.starts?.accept?.line;
  const candidate = page.locator("[data-candidate-content]").first();
  const visible = await candidate.innerText();
  const forecast = await candidate.locator(".forecast-line").innerText();
  if (typeof price !== "string" || !price.includes("at most $") || !(await page.locator('[data-starts="accept"]').innerText()).includes(price)
    || fixture.shots.some((id) => !visible.includes(id)) || await candidate.locator('.phase-cell[data-element="camera"]').count() !== 2
    || !visible.includes("Reveal the light.") || !visible.includes("Establish the harbor.") || forecast.trim() === "") {
    throw new Error(`the page did not show both choices and their prices: ${JSON.stringify({ price, forecast, visible })}`);
  }
  const videoSubmits = () => providers.kie.requests.filter((item) => item.method === "POST"
    && new URL(item.url).pathname === "/api/v1/jobs/createTask"
    && (typeof item.json !== "object" || item.json === null || !("model" in item.json) || String(item.json.model).includes("video"))).length
    + providers.atlasCloud.requests.filter((item) => item.method === "POST" && new URL(item.url).pathname === "/api/v1/model/generateVideo").length
    + providers.oxen.requests.filter((item) => item.method === "POST" && new URL(item.url).pathname === "/api/ai/queue").length
    + providers.fal.requests.filter((item) => item.method === "POST" && new URL(item.url).pathname.includes("video")).length;
  if ((await readStageCalls(stack.deps.db, address, "shot-plan")).length !== 0 || videoSubmits() !== 0) throw new Error("the shot list had a prior call or video submit");
  console.log(`STUDIO PATH shot proposal: ${fixture.shots.join(", ")} with camera choices; ${forecast}; ${price}`);
  const accepted = page.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname === `${root}/stages/shot-plan/calls`);
  await page.locator('[data-action="accept"]').click();
  const response = await accepted;
  if (response.status() !== 200) throw new Error(`the shot list acceptance was refused: ${response.status()} ${await response.text()}; request ${response.request().postData()}`);
  const acceptance = await readStudioShotAcceptance(stack.deps.db, address, fixture.candidateId);
  if (acceptance === null) throw new Error("the accepted shot list has no pending acceptance");
  const calls = (await readStageCalls(stack.deps.db, address, "shot-plan")).filter((call) => call.id === acceptance.callId);
  const budget = await readStudioCallBudget(stack.deps.db, address, studioCallBudgetId("stage_call", acceptance.callId));
  const request = await readStudioStudyRequest(stack.deps.db, address, "storyboard");
  if ((await readStudioAgentCandidate(stack.deps.db, address, fixture.candidateId))?.state !== "accepted"
    || acceptance.executor?.choice !== "assistant"
    || acceptance.state !== "recorded" || calls.length !== 1 || budget?.ceilingMicros !== acceptance.ceilingMicros
    || JSON.stringify(budget?.items) !== JSON.stringify(acceptance.items)
    || JSON.stringify(acceptance.studies.map((study) => study.artifactId)) !== JSON.stringify(fixture.shots.map((id) => `board-study/${id}`))
    || request?.trigger !== `call:${acceptance.callId}` || videoSubmits() !== 0) {
    throw new Error(`the accepted shot list did not finalize its call, price and studies: ${JSON.stringify({ acceptance, calls, budget, request, videoSubmits: videoSubmits() })}`);
  }
  const plan = await readPlanProof(page, productionId);
  console.log(`STUDIO PATH shot accept: one call ${acceptance.callId}, ceiling ${acceptance.ceilingMicros} micro-USD, ${acceptance.studies.length} studies`);
  console.log(`STUDIO PATH shot plan checks: plan revision ${plan.revision}: ${plan.instruments}`);
  const read = await runProofAgent({ origin: stack.origin, productionId, consent: consentInBrowser(page), fetch: loopbackFetch(stack.port) });
  if (read.result !== "pass" || read.planRevision !== plan.revision || read.failures.length !== 0) throw new Error(`the plan proof agent did not pass its bound read: ${JSON.stringify(read)}`);
  console.log(`STUDIO PATH shot plan read: ${read.summary}`);
  if (positive) {
    await runPositiveShotPath(session, stack, providers, address, videoSubmits);
    return;
  }
  await page.goto(`${stack.origin}/studio/${encodeURIComponent(productionId)}/storyboard`, { waitUntil: "load" });
  const logs: string[] = [];
  const runtime = studioWorkRuntime(stack.deps, studioRuntimeOf(stack.deps), { log: (line) => logs.push(line) });
  const work = await nudgeStudioWork(runtime, address, { budgetMs: 15_000 });
  const board = await stageJson<StudioStageView>(page, `${root}/stages/storyboard`);
  const cards = board.made.kind === "board" ? board.made.board.cards : [];
  const study = await readStudioStudyRequest(stack.deps.db, address, "storyboard");
  const held = study?.lastActionId === undefined ? null : await readStudioMediaJob(stack.deps.db, address, study.lastActionId);
  const remainingBudget = await readStudioCallBudget(stack.deps.db, address, studioCallBudgetId("stage_call", acceptance.callId));
  const afterBudget = await budgets.getProductionBudget(productionId);
  const review = await loadStudioReviewState(stack.deps.db, address);
  const prematureApproval = review.versions.some((item) => (item.version.stage === "board" || item.version.stage === "still")
    && item.decisions.some((decision) => decision.decision === "approve"));
  const imageSubmits = providers.fal.requests.filter((item) => item.method === "POST" && new URL(item.url).pathname.includes("/fal-ai/flux")).length
    + providers.atlasCloud.requests.filter((item) => item.method === "POST" && new URL(item.url).pathname === "/api/v1/model/generateImage").length;
  const routes = {
    falBoard: studioRouteHoldOf("fal", "board-study"), atlasBoard: studioRouteHoldOf("atlasCloud", "board-study"),
    falStill: studioRouteHoldOf("fal", "shot-still"), kieVideo: studioRouteHoldOf("kie", "shot-video"),
  };
  if (cards.length !== fixture.shots.length || cards.some((card) => card.sketch !== null)
    || (board.call.kind === "decide" && board.call.accept.enabled) || prematureApproval
    || study?.state !== "held" || held?.state !== "held" || held.operationId !== null
    || held.outcome?.outcome !== "held" || !held.outcome.detail.includes("result route is not yet verified")
    || remainingBudget?.committedMicros !== 0 || afterBudget?.reservedMicros !== beforeBudget.reservedMicros
    || imageSubmits !== 0 || videoSubmits() !== 0 || stack.vendor.refused() !== 0 || session.nonLoopbackRequests().length !== 0
    || Object.values(routes).some((route) => route?.kind !== "result_route_unverified")) {
    throw new Error(`shot held-boundary regression failed: ${JSON.stringify({ board: { status: board.status, call: board.call, cards }, study, held, remainingBudget, beforeBudget, afterBudget, prematureApproval, imageSubmits, videoSubmits: videoSubmits(), routes, work, logs })}`);
  }
  console.log(`STUDIO PATH held boundary only: ${held.outcome.detail}; 0 image submits, 0 video submits, 0 new reservations, 0 non-loopback requests`);
  console.log("STUDIO PATH held-boundary scope: Board, Sources and takes are exercised separately on the fake-only stack");
}

/** Each fake video request must carry the approved image for the shot named by its prompt. */
export function shotVideoFramesMatch(
  expected: readonly { readonly prompt: string; readonly url: string }[],
  requests: readonly { readonly json?: unknown }[],
): boolean {
  if (expected.length === 0 || requests.length !== expected.length) return false;
  const seen = new Set<number>();
  for (const request of requests) {
    const body = request.json;
    if (body === null || typeof body !== "object" || !("prompt" in body) || typeof body.prompt !== "string"
      || !("image" in body) || typeof body.image !== "string") return false;
    const prompt: string = body.prompt;
    const matches = expected.flatMap((item, index) => prompt.includes(item.prompt) ? [index] : []);
    if (matches.length !== 1 || seen.has(matches[0]!) || expected[matches[0]!]!.url !== body.image) return false;
    seen.add(matches[0]!);
  }
  return seen.size === expected.length;
}

async function runPositiveShotPath(session: BrowserSession, stack: StudioLocalStack, providers: ProviderLaneFakes,
  address: { readonly accountId: string; readonly productionId: string }, videoSubmits: () => number): Promise<void> {
  const { page } = session;
  const root = `/api/studio/productions/${encodeURIComponent(address.productionId)}`;
  await page.goto(`${stack.origin}/studio/${encodeURIComponent(address.productionId)}/shots`, { waitUntil: "load" });
  await page.waitForSelector('main[data-screen="shots"][data-ready="true"]');
  const logs: string[] = [];
  const composition = stack.composition();
  const runtime = studioWorkRuntime(composition.deps, composition.runtime, { log: (line) => logs.push(line) });
  let board: StudioStageView | null = null;
  let latest: unknown = null;
  let checkedBoard = false;
  for (let turn = 0; turn < 16; turn++) {
    latest = await nudgeStudioWork(runtime, address, { budgetMs: 10_000 });
    board = await stageJson<StudioStageView>(page, `${root}/stages/storyboard`);
    if (board.made.kind === "board" && board.made.board.cards.length === SHOTS.length && board.made.board.cards.every((card) => card.sketch !== null)) {
      if (!checkedBoard) {
        const current = await readStudioProductionView(stack.deps.db, address, composition.runtime.release ?? STUDIO_GATE_RELEASE());
        const input = fixtureBoardInput(current.state);
        if (input.board === null || input.studies.length !== SHOTS.length) throw new Error("the board check lacks its current studies");
        const missingBoard = { ...input.board, entries: input.board.entries.map((entry, index) => index === 0 ? { ...entry, study: null } : entry) };
        const missing = checkFixtureBoard({ ...input, board: missingBoard, boardDigest: studioDigest(missingBoard) });
        const stale = checkFixtureBoard({ ...input, studies: input.studies.map((study, index) => index === 0 ? { ...study, current: false } : study) });
        const good = checkFixtureBoard(input);
        if (good.result !== "pass" || missing.result !== "fail" || stale.result !== "fail"
          || !missing.checks[0]?.reasons.some((reason) => reason.includes(SHOTS[0]))
          || !stale.checks[0]?.reasons.some((reason) => reason.includes(SHOTS[0]))) {
          throw new Error(`board-index control failed: ${JSON.stringify({ good, missing, stale })}`);
        }
        checkedBoard = true;
        console.log("STUDIO PATH Board check controls: current studies passed; missing and stale same-shot studies refused");
      }
      const checks = await advanceStudio(composition.deps.db, address, composition.runtime);
      latest = { worker: latest, checks };
      board = await stageJson<StudioStageView>(page, `${root}/stages/storyboard`);
      if (board.call.kind === "decide" && board.call.accept.enabled) break;
    }
    const request = await readStudioStudyRequest(stack.deps.db, address, "storyboard");
    if (request?.state === "held" && request.lastActionId !== undefined) throw new Error(`positive study held: ${JSON.stringify(await readStudioMediaJob(stack.deps.db, address, request.lastActionId))}; ${JSON.stringify({ latest, logs })}`);
  }
  if (board?.made.kind !== "board" || board.made.board.cards.some((card) => card.sketch === null)
    || board.call.kind !== "decide" || !board.call.accept.enabled) {
    const greenlight = await readStudioGreenlightView(stack.deps.db, address, composition.runtime.release ?? STUDIO_GATE_RELEASE());
    const actions = await outstandingStudioActions(stack.deps.db, address);
    throw new Error(`positive board is not ready: ${JSON.stringify({ board: board?.call, greenlight, actions, latest, logs, jobs: providers.atlasCloud.jobs })}`);
  }
  const cards = board.made.board.cards;
  if (new Set(cards.map((card) => card.sketch?.digest)).size !== SHOTS.length) throw new Error("the fake sketches do not have distinct identities");
  const beforeBoard = await stack.deps.db.listActions(hostedAccountKey(address.accountId), address.productionId);
  if (beforeBoard.some((action) => action.kind === "studio.generate" && (action.payload as { artifact?: unknown } | null)?.artifact === "shot-still") || videoSubmits() !== 0) {
    throw new Error("a still or take was started before Board approval");
  }
  await assertGenerationRefused(stack, address, "shot-still", videoSubmits);
  await page.waitForFunction(() => document.querySelectorAll('.phase-cell[data-element="sketch"] img').length === 2, undefined, { timeout: 15_000 });
  await acceptPriorStage(page, stack, address.productionId, "storyboard");
  const review = await loadStudioReviewState(stack.deps.db, address);
  if (!review.versions.some((item) => item.version.stage === "board" && item.decisions.some((decision) => decision.decision === "approve" && decision.actor.accountId === address.accountId))) {
    throw new Error("the Board decision route did not record the owner's greenlight");
  }
  const state = await readStudioProductionView(stack.deps.db, address, composition.runtime.release ?? STUDIO_GATE_RELEASE());
  for (const card of cards) {
    const approved = studioApprovedShotStudy(state, card.shotId);
    if (!approved.ok || card.sketch === null || approved.study.artifactId !== card.sketch.artifactId
      || approved.study.revision !== card.sketch.revision || approved.study.digest !== card.sketch.digest) {
      throw new Error(`the greenlight did not bind ${card.shotId} to its displayed sketch: ${JSON.stringify({ card, approved })}`);
    }
  }
  console.log(`STUDIO PATH positive Board: ${cards.map((card) => `${card.shotId} ${card.sketch!.digest}`).join(", ")} greenlit; no earlier still or video submit`);
  await acceptPriorStage(page, stack, address.productionId, "references");
  await seedScreening(stack, address, providers.video);
  const release = composition.runtime.release ?? STUDIO_GATE_RELEASE();
  let sources: StudioStageView | null = null;
  for (let turn = 0; turn < 24; turn++) {
    latest = await nudgeStudioWork(runtime, address, { budgetMs: 10_000 });
    sources = await stageJson<StudioStageView>(page, `${root}/stages/sources`);
    if (sources.call.kind === "decide" && sources.call.accept.enabled) break;
  }
  const made = await readStudioProductionRead(composition.runtime, address, { release, agentGrants: [] });
  const stills = sources?.made.kind === "table" ? sources.made.blocks.find((block) => block.type === "stills") : undefined;
  const sourceCards = stills?.type === "stills" ? stills.cards : [];
  if (sources?.call.kind !== "decide" || !sources.call.accept.enabled || sourceCards.length !== SHOTS.length
    || made.shots.length !== SHOTS.length || made.shots.some((shot) => {
      const shown = sourceCards.find((card) => card.shotId === shot.shot.id)?.still;
      return !shot.still.ok || !shot.still.current || shown?.artifactId !== shot.still.artifactId || shown.digest !== shot.still.digest;
    }) || videoSubmits() !== 0) {
    throw new Error(`Sources is not ready with both stills: ${JSON.stringify({ call: sources?.call, cards: sourceCards, shots: made.shots, latest, logs, jobs: providers.atlasCloud.jobs })}`);
  }
  await assertGenerationRefused(stack, address, "take", videoSubmits);
  await acceptPriorStage(page, stack, address.productionId, "sources");
  const approved = await readStudioProductionRead(composition.runtime, address, { release, agentGrants: [] });
  const expected = approved.shots.map((shot) => {
    const shown = sourceCards.find((card) => card.shotId === shot.shot.id)?.still;
    if (shot.approvedStill === null || !("artifactId" in shot.approvedStill) || shown?.artifactId !== shot.approvedStill.artifactId
      || shown.digest !== shot.approvedStill.digest) throw new Error(`Sources did not approve the displayed still for ${shot.shot.id}`);
    return { prompt: shot.shot.prompt, url: `https://storage.googleapis.com/local-provider-proof/${shot.approvedStill.digest.slice(7)}` };
  });
  for (let turn = 0; turn < 24 && videoSubmits() < SHOTS.length; turn++) {
    latest = await nudgeStudioWork(runtime, address, { budgetMs: 10_000 });
  }
  const requests = providers.atlasCloud.requests.filter((item) => item.method === "POST" && new URL(item.url).pathname === "/api/v1/model/generateVideo");
  if (!shotVideoFramesMatch(expected, requests)) {
    throw new Error(`video requests did not carry the approved still for each shot: ${JSON.stringify({ expected, requests, latest, logs })}`);
  }
  let finished = await readStudioProductionRead(composition.runtime, address, { release, agentGrants: [] });
  for (let turn = 0; turn < 24 && finished.shots.some((shot) => !shot.take.ok || !shot.take.current); turn++) {
    latest = await nudgeStudioWork(runtime, address, { budgetMs: 10_000 });
    finished = await readStudioProductionRead(composition.runtime, address, { release, agentGrants: [] });
  }
  if (finished.shots.length !== SHOTS.length || finished.shots.some((shot) => !shot.take.ok || !shot.take.current)) {
    throw new Error(`fake takes did not finish: ${JSON.stringify({ shots: finished.shots, latest, logs, jobs: providers.atlasCloud.jobs })}`);
  }
  console.log(`STUDIO PATH takes: ${finished.shots.map((shot) => shot.take.ok ? shot.take.artifactId : shot.shot.id).join(", ")} persisted`);
  console.log(`STUDIO PATH Sources: ${SHOTS.length} stills approved; fake Atlas video received each exact approved digest`);
}
