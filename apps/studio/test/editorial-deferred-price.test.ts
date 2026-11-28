import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { productionBudgetPath } from "../../../packages/pipeline/src/hosted/budget-state.ts";
import { hostedCredentialDocumentId } from "../../../packages/pipeline/src/hosted/credential-identity.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { hostedProductionPath } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { operationLedgerHeadPath, operationLedgerPagePath, type OperationLedgerHead } from "../../../packages/pipeline/src/hosted/operation-ledger.ts";
import { studioActJournalPath } from "../../../packages/pipeline/src/hosted/studio/act-journal-store.ts";
import { operationClassSettingsPath } from "../../../packages/pipeline/src/hosted/operation-class-settings.ts";
import { createGeminiWireFake, GEMINI_FAKE_API_KEY } from "../../../packages/providers/test/wire-fakes/gemini.ts";
import { loadProviderCatalog } from "../../../packages/pipeline/src/hosted/provider-catalog.ts";
import { createHostedAgentExecutor } from "../../../packages/pipeline/src/hosted/studio/agent-hosted.ts";
import { studioDigest } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { requestAgentWorkDispatch } from "../../../packages/pipeline/src/hosted/studio/agent-dispatch.ts";
import { setAgentExecutor } from "../../../packages/pipeline/src/hosted/studio/agent-executor.ts";
import { loadStudioAgentTasks } from "../../../packages/pipeline/src/hosted/studio/agent-instructions.ts";
import { agentWorkIndexPath, agentWorkOpenPath, agentWorkPath, readAgentWork, readAgentWorkIndex, readAgentWorkOpen, readStageAgentState } from "../../../packages/pipeline/src/hosted/studio/agent-records.ts";
import { advanceAgentWork, claimAgentRunner, claimAgentWork, confirmStudioEditorialHeldMake, finishAgentWork, holdAgentWork, releaseAgentRunner } from "../../../packages/pipeline/src/hosted/studio/agent-work.ts";
import { newStudioCallBudget, readStudioCallBudget, STUDIO_EDITORIAL_PRICE_LINE, studioCallBudgetId, studioEditorialMakeConfirmationPath } from "../../../packages/pipeline/src/hosted/studio/call-budget.ts";
import { AGENT_WORK_ATTEMPT_LIMIT } from "../../../packages/pipeline/src/hosted/studio/agent-answers.ts";
import { studioClassCeiling } from "../../../packages/pipeline/src/hosted/studio/spend.ts";
import { studioEditorialHeldMakeStartsDetailed } from "../../../packages/pipeline/src/hosted/studio/starts.ts";
import { readStudioProductionSpend, studioExactMoney } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { studioChangeSendReadinessPath } from "../../../packages/pipeline/src/hosted/studio/change-send-index.ts";
import { readStudioResumeAct, readStudioWorkFence } from "../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import { STUDIO_STAGE_MODULES } from "../../../packages/pipeline/src/hosted/studio/stages/index.ts";
import type { StudioStageModule } from "../../../packages/pipeline/src/hosted/studio/stages/generic.ts";
import type { StudioStageView } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { TEST_READINESS } from "../proof/archive-readiness-fixture.ts";
import { makeEditorialFixture } from "../proof/fixtures/editorial.ts";
import { seedEditorialProduction } from "../proof/fixtures/editorial-seed.ts";
import type { LaneStack } from "../proof/lanes.ts";
import { studioRuntimeOf } from "../server/app.ts";
import { localStudioMediaRuntime } from "../server/media-runtime.ts";
import { studioModelPortOf } from "../server/model-port.ts";
import { runProductionWork } from "../server/work-main.ts";
import { archiveRoutes } from "../server/routes/archive.ts";
import { agentWorkRoutes } from "../server/routes/agent-work.ts";
import { signIn, withServer } from "./agent-support.ts";
import { loopbackRequest, testDeps } from "./support.ts";

const ACCOUNT = "acct_deferred_price";

describe("deferred editorial maker price", () => {
  test.each([
    { inheritedPrice: false, scenario: "ordinary" },
    { inheritedPrice: true, scenario: "executor switch" },
    { inheritedPrice: true, scenario: "assistant claim" },
    { inheritedPrice: true, scenario: "price hold after a claim" },
    { inheritedPrice: true, scenario: "studio claim" },
    { inheritedPrice: true, scenario: "existing budget without confirmation" },
    { inheritedPrice: true, scenario: "retry requires confirmation" },
    { inheritedPrice: true, scenario: "pause and resume" },
  ])("a deferred maker needs its own confirmation: $scenario", async ({ inheritedPrice, scenario }) => {
    const dir = await mkdtemp(join(tmpdir(), "editorial-price-"));
    const db = new MemoryStateDatabase();
    const deps = testDeps({ db, testOnlySimulatedHoldWriterCutover: async () => true });
    const media = localStudioMediaRuntime(deps);
    const modules = STUDIO_STAGE_MODULES as unknown as Record<string, StudioStageModule>;
    const original = modules.cut!;
    try {
      const session = await signIn(deps, ACCOUNT);
      const outsider = await signIn(deps, `${ACCOUNT}_other`);
      const fixture = await makeEditorialFixture(dir);
      const seed = await seedEditorialProduction({ local: { deps: { ...deps, media } }, accountId: ACCOUNT, productionId: "unused" } as unknown as LaneStack, fixture);
      const person = { kind: "person" as const, accountId: ACCOUNT };
      const model = loadProviderCatalog().entry("gemini", "gemini-3.5-flash-lite");
      if (!model) throw new Error("the fake model is missing from the catalog");
      const rt = { ...studioRuntimeOf({ ...deps, media }), release: seed.release, catalog: [model] };
      modules.cut = { ...original, canMake: async () => ({ ok: true }), agentContext: async () => ({ kind: "cut-sheet", value: {} }), checkCandidate: async () => [] };
      if (scenario !== "price hold after a claim") await setAgentExecutor(rt, seed, { person, executor: "studio", expectedRevision: 0 });
      await db.transaction(async (tx) => {
        const path = productionBudgetPath(ACCOUNT, seed.productionId);
        const budget = await tx.get<Record<string, unknown>>(path);
        if (!budget) throw new Error("fixture has no production budget");
        tx.set(operationClassSettingsPath(ACCOUNT), { schemaVersion: 1, revision: 1, classes: {
          "agent-authoring": { maxOperationMicroUsd: 120_000 }, "model-review": { maxOperationMicroUsd: 30_000 },
        } });
        for (const provider of ["gemini", "openai"]) tx.set(`providerCredentials/${hostedCredentialDocumentId(ACCOUNT, provider)}`, { schema: 1, state: "active", revision: 1 });
        tx.set(path, { ...budget, limitMicros: 20_000_000, reservedMicros: 0 });
        tx.set(studioChangeSendReadinessPath(seed), TEST_READINESS);
      });
      // This earlier call has a finite price for its own work, not the still-deferred First cut.
      const inherited = newStudioCallBudget(seed, studioCallBudgetId("stage_call", "call_voice"), 1);
      if (inheritedPrice) await db.transaction(async (tx) => { tx.create(inherited.path, inherited.value); });
      const tasks = loadStudioAgentTasks();
      await advanceAgentWork(rt, seed, { kind: "make_ready", stageId: "cut", cause: "media_facts" }, (id) => tasks[id]);
      if (scenario === "price hold after a claim") {
        const unheld = (await readStageAgentState(db, seed, "cut")).work.find((item) => item.kind === "make" && item.state === "queued");
        if (!unheld) throw new Error("the assistant's make was not queued");
        await setAgentExecutor(rt, seed, { person, executor: "studio", expectedRevision: 0 });
        const runner = await claimAgentRunner(rt, seed);
        if (runner === null) throw new Error("the studio runner was not claimed");
        const claim = await claimAgentWork(rt, seed, { workId: unheld.workId, owner: "studio-work", runner, taskFor: (id) => tasks[id] });
        if (claim?.lease === null || claim?.lease === undefined) throw new Error("the make was not claimed");
        await holdAgentWork(rt, seed, { workId: unheld.workId, lease: claim.lease, runner, reason: "spend_refused", detail: STUDIO_EDITORIAL_PRICE_LINE });
        await releaseAgentRunner(rt, seed, runner);
      }
      const work = (await readStageAgentState(db, seed, "cut")).work.find((item) => item.kind === "make" && item.state === "held");
      expect(work?.hold?.detail).toBe(STUDIO_EDITORIAL_PRICE_LINE);
      if (!work) throw new Error("the deferred maker was not held");
      expect(work.budgetId).toBe(`editorial_make:${work.workId}`);
      expect(work.startedBy).toMatchObject({ kind: "stage_call", id: "call_voice" });
      await advanceAgentWork(rt, seed, { kind: "stage_call", stageId: "voice", callId: "call_voice" }, (id) => tasks[id]);
      expect((await readAgentWork(db, seed, work.workId))?.state).toBe("held");
      const spend = await readStudioProductionSpend(db, seed);
      if (spend.budgetMicros === null) throw new Error("the fixture must have a production budget");
      for (const stageId of ["cut", "picture", "mix", "titles-captions"] as const) {
        const task = tasks[stageId]?.make;
        if (!task) throw new Error(`${stageId} has no maker`);
        const detail = await studioEditorialHeldMakeStartsDetailed(rt, seed, { ...work, stageId, role: task.role });
        const readers = tasks[stageId]!.reads.filter((entry) => entry.enabled && !entry.gate && entry.role !== task.role).length;
        const bounds = await studioClassCeiling(rt, seed, [
          { stageId, operationClass: "agent-authoring", quantity: 1, attempts: AGENT_WORK_ATTEMPT_LIMIT },
          ...(readers ? [{ stageId, operationClass: "model-review" as const, quantity: readers, attempts: AGENT_WORK_ATTEMPT_LIMIT }] : []),
        ]);
        if (bounds.kind !== "priced") throw new Error(`${stageId} cannot be priced`);
        const shown = Math.min(bounds.maximumMicros, spend.budgetMicros - spend.spentMicros);
        expect(detail?.ceilings.accept).toBe(shown);
        expect(detail?.starts.accept?.line).toContain(studioExactMoney(shown));
      }
      const author = await studioClassCeiling(rt, seed, [{ stageId: "cut", operationClass: "agent-authoring", quantity: 1, attempts: AGENT_WORK_ATTEMPT_LIMIT }]);
      const read = await studioClassCeiling(rt, seed, [{ stageId: "cut", operationClass: "model-review", quantity: 1, attempts: AGENT_WORK_ATTEMPT_LIMIT }]);
      if (author.kind !== "priced" || read.kind !== "priced") throw new Error("the fixture's maker and reader must both be priced");
      const ceiling = Math.min(author.maximumMicros + read.maximumMicros, spend.budgetMicros - spend.spentMicros);
      const priorCommitted = scenario === "existing budget without confirmation" ? 1 : 0;
      if (priorCommitted > 0) {
        const prior = newStudioCallBudget(seed, `editorial_make:${work.workId}`, ceiling);
        await db.transaction(async (tx) => { tx.create(prior.path, { ...prior.value, committedMicros: priorCommitted }); });
      }
      await withServer(deps, [agentWorkRoutes(rt), archiveRoutes(rt)], async (port) => {
        const productionRoot = `/api/studio/productions/${seed.productionId}`;
        const root = `${productionRoot}/stages/cut`;
        const route = async (method: "GET" | "POST", path: string, body?: unknown, extra: Record<string, string> = {}) => {
          const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
          const res = await loopbackRequest(port, { method, path, headers: {
            cookie: session.cookie, "x-csrf-token": session.csrf, ...(method === "POST" ? { origin: "http://localhost:4317" } : {}),
            ...(bytes ? { "content-type": "application/json", "content-length": String(bytes.length) } : {}), ...extra,
          }, body: bytes });
          return { status: res.status, body: JSON.parse(res.body) as Record<string, unknown> };
        };
        const call = (method: "GET" | "POST", suffix: string, body?: unknown, extra: Record<string, string> = {}) =>
          route(method, `${root}${suffix}`, body, extra);
        if (scenario === "pause and resume") {
          // The seed's fake provider reservations and synthetic continuations are not live work.
          await db.transaction(async (tx) => {
            const headPath = operationLedgerHeadPath(ACCOUNT, seed.productionId);
            const head = await tx.get<OperationLedgerHead>(headPath);
            const { budgetId: _legacyBudgetId, ...legacyWork } = work;
            tx.set(agentWorkPath(seed, work.workId), legacyWork);
            tx.delete(studioActJournalPath(seed));
            tx.delete(`${hostedProductionPath(ACCOUNT, seed.productionId)}/studioWork/afterWork`);
            tx.delete(headPath);
            for (let page = 0; page * 500 < (head?.count ?? 0); page++) tx.delete(operationLedgerPagePath(ACCOUNT, seed.productionId, page));
          });
          expect(await route("POST", `${productionRoot}/pause`, {})).toMatchObject({ status: 200 });
          const preview = await route("GET", `${productionRoot}/resume`);
          expect(preview.status).toBe(200);
          expect(preview.body.refusal).toBeNull();
          const resumed = await route("POST", `${productionRoot}/resume`, { holdId: preview.body.holdId, previewDigest: preview.body.previewDigest });
          expect(resumed).toMatchObject({ status: 200, body: { changed: true } });
          const fence = await readStudioWorkFence(db, seed);
          expect(fence.epoch).not.toBeNull();
          const release = await readStudioResumeAct(db, seed, fence.epoch!);
          expect(release?.format).toBe("studio-resume-act-v2");
          if (release?.format !== "studio-resume-act-v2") throw new Error("no reviewed resume");
          expect(release.agentWork.some((entry) => entry.workId === work.workId)).toBe(false);
        }
        if (scenario === "assistant claim" || scenario === "studio claim") {
          const assistant = scenario === "assistant claim";
          if (assistant) expect(await route("POST", "/account/agents/executor", { executor: "assistant", expectedRevision: 1 })).toMatchObject({ status: 200 });
          const own = newStudioCallBudget(seed, `editorial_make:${work.workId}`, ceiling);
          await db.transaction(async (tx) => {
            const [index, open] = await Promise.all([readAgentWorkIndex(tx, seed), readAgentWorkOpen(tx, ACCOUNT)]);
            tx.create(own.path, own.value);
            tx.set(agentWorkPath(seed, work.workId), { ...work, budgetId: own.value.budgetId, state: "queued", hold: null });
            tx.set(agentWorkIndexPath(seed), { ...index, open: index.open.map((entry) => entry.workId === work.workId ? { ...entry, state: "queued" } : entry) });
            tx.set(agentWorkOpenPath(ACCOUNT), { ...open, items: [...open.items, { productionId: seed.productionId, workId: work.workId }] });
          });
          const runner = assistant ? null : await claimAgentRunner(rt, seed);
          if (!assistant && runner === null) throw new Error("the studio runner was not claimed");
          expect(await claimAgentWork(rt, seed, { workId: work.workId, owner: assistant ? "assistant:fixture" : "studio-work", ...(runner === null ? {} : { runner }), taskFor: (id) => tasks[id] })).toBeNull();
          if (runner !== null) await releaseAgentRunner(rt, seed, runner);
          await db.transaction(async (tx) => {
            const [index, open] = await Promise.all([readAgentWorkIndex(tx, seed), readAgentWorkOpen(tx, ACCOUNT)]);
            tx.delete(own.path);
            tx.set(agentWorkPath(seed, work.workId), work);
            tx.set(agentWorkIndexPath(seed), { ...index, open: index.open.map((entry) => entry.workId === work.workId ? { ...entry, state: "held", executor: null } : entry) });
            tx.set(agentWorkOpenPath(ACCOUNT), { ...open, items: open.items.filter((entry) => entry.productionId !== seed.productionId || entry.workId !== work.workId) });
          });
          if (assistant) expect(await route("POST", "/account/agents/executor", { executor: "studio", expectedRevision: 2 })).toMatchObject({ status: 200 });
        }
        if (scenario === "executor switch") {
          expect(await route("POST", "/account/agents/executor", { executor: "assistant", expectedRevision: 1 })).toMatchObject({ status: 200 });
          const assistantView = (await call("GET", "")).body as unknown as StudioStageView;
          expect(await call("POST", "/work/again", { viewDigest: assistantView.viewDigest })).toMatchObject({ status: 409, body: { error: "price_unconfirmed" } });
          expect((await readAgentWork(db, seed, work.workId))?.state).toBe("held");
          expect(await claimAgentWork(rt, seed, { workId: work.workId, owner: "assistant:fixture", taskFor: (id) => tasks[id] })).toBeNull();
          expect(await route("POST", "/account/agents/executor", { executor: "studio", expectedRevision: 2 })).toMatchObject({ status: 200 });
          const runner = await claimAgentRunner(rt, seed);
          if (runner === null) throw new Error("the studio runner was not claimed");
          expect(await claimAgentWork(rt, seed, { workId: work.workId, owner: "studio-work", runner, taskFor: (id) => tasks[id] })).toBeNull();
          await releaseAgentRunner(rt, seed, runner);
        }
        const shown = await call("GET", "");
        expect(shown.status).toBe(200);
        const view = shown.body as unknown as StudioStageView;
        expect(view.call.kind).toBe("waiting");
        if (view.call.kind !== "waiting") throw new Error("the held maker is not waiting");
        expect(view.call.line).toContain("at most $");
        expect(view.call).toMatchObject({ confirmMake: true });
        expect(view.call.line).toContain(studioExactMoney(ceiling));
        if (scenario === "pause and resume") {
          const freshDetail = await studioEditorialHeldMakeStartsDetailed(rt, seed, work);
          if (freshDetail === null) throw new Error("the current price is unavailable");
          const startsDigest = studioDigest({ starts: freshDetail.starts, workId: work.workId });
          await expect(confirmStudioEditorialHeldMake(rt, seed, { person, stageId: "cut", startsDigest, expectedEpoch: null })).rejects.toThrow("work_epoch_changed");
          expect(await db.get(studioEditorialMakeConfirmationPath(seed, work.workId))).toBeNull();
        }
        expect(await call("POST", "/work/confirm", { viewDigest: view.viewDigest }, { "x-csrf-token": "bad" })).toMatchObject({ status: 403, body: { error: "csrf_refused" } });
        expect(await call("POST", "/work/confirm", { viewDigest: view.viewDigest }, { cookie: outsider.cookie, "x-csrf-token": outsider.csrf })).toMatchObject({ status: 404, body: { error: "not_found" } });
        const again = await call("POST", "/work/again", { viewDigest: view.viewDigest });
        expect(again).toMatchObject({ status: 409, body: { error: "price_unconfirmed" } });
        expect((await readAgentWork(db, seed, work.workId))?.state).toBe("held");
        const settingsPath = operationClassSettingsPath(ACCOUNT);
        const settings = await db.get<Record<string, unknown>>(settingsPath);
        if (!settings) throw new Error("price settings are missing");
        await db.transaction(async (tx) => { tx.set(settingsPath, { schemaVersion: 1, revision: 2, classes: {
          "agent-authoring": { maxOperationMicroUsd: 130_000 }, "model-review": { maxOperationMicroUsd: 30_000 },
        } }); });
        expect(await call("POST", "/work/confirm", { viewDigest: view.viewDigest })).toMatchObject({ status: 409, body: { error: "view_changed" } });
        expect((await readAgentWork(db, seed, work.workId))?.state).toBe("held");
        await db.transaction(async (tx) => { tx.set(settingsPath, { schemaVersion: 1, revision: 3, classes: { "agent-authoring": { maxOperationMicroUsd: 130_000 } } }); });
        const withheld = (await call("GET", "")).body as unknown as StudioStageView;
        if (withheld.call.kind !== "waiting") throw new Error("the held maker is not waiting");
        expect(withheld.call.line).not.toContain("at most");
        expect(withheld.call.confirmMake).toBeUndefined();
        expect(await call("POST", "/work/confirm", { viewDigest: withheld.viewDigest })).toMatchObject({ status: 409, body: { error: "view_changed" } });
        expect((await readAgentWork(db, seed, work.workId))?.state).toBe("held");
        await db.transaction(async (tx) => { tx.set(settingsPath, settings); });
        const confirmed = await call("POST", "/work/confirm", { viewDigest: view.viewDigest });
        expect(confirmed.status).toBe(200);
        const queued = await readAgentWork(db, seed, work.workId);
        expect(queued?.state).toBe("queued");
        expect(queued?.budgetId).toBeString();
        expect(queued!.budgetId).not.toBe(inherited.value.budgetId);
        expect(await readStudioCallBudget(db, seed, inherited.value.budgetId)).toEqual(inheritedPrice ? inherited.value : null);
        const budget = await readStudioCallBudget(db, seed, queued!.budgetId!);
        expect(budget?.ceilingMicros).toBe(ceiling + priorCommitted);
        expect(budget?.committedMicros).toBe(priorCommitted);
        const epoch = (await readStudioWorkFence(db, seed)).epoch;
        expect(queued?.authorizedEpoch).toBe(epoch);
        expect(await db.get(studioEditorialMakeConfirmationPath(seed, work.workId))).toMatchObject({
          format: "studio-editorial-make-confirmation-v1", workId: work.workId, inputBindingDigest: work.inputBindingDigest,
          budgetId: queued!.budgetId, ceilingMicros: ceiling, priorCommittedMicros: priorCommitted, authorizedEpoch: epoch, person,
        });
        expect((await call("POST", "/work/confirm", { viewDigest: view.viewDigest })).status).not.toBe(200);
        let runnableId = work.workId;
        let runnableBudget = queued!.budgetId!;
        if (scenario === "retry requires confirmation") {
          const runner = await claimAgentRunner(rt, seed);
          if (runner === null) throw new Error("the studio runner was not claimed");
          const claimed = await claimAgentWork(rt, seed, { workId: work.workId, owner: "studio-work", runner, taskFor: (id) => tasks[id] });
          if (claimed?.lease === null || claimed?.lease === undefined) throw new Error("the confirmed make was not claimed");
          await holdAgentWork(rt, seed, { workId: work.workId, lease: claimed.lease, runner, reason: "spend_refused", detail: "A later limit stopped the make." });
          await releaseAgentRunner(rt, seed, runner);
          const retryView = (await call("GET", "")).body as unknown as StudioStageView;
          const retry = await call("POST", "/work/again", { viewDigest: retryView.viewDigest });
          expect(retry.status).toBe(200);
          expect(typeof retry.body.workId).toBe("string");
          runnableId = retry.body.workId as string;
          expect(runnableId).not.toBe(work.workId);
          const heldRetry = await readAgentWork(db, seed, runnableId);
          expect(heldRetry).toMatchObject({ state: "held", hold: { detail: STUDIO_EDITORIAL_PRICE_LINE }, budgetId: `editorial_make:${runnableId}` });
          expect(await db.get(studioEditorialMakeConfirmationPath(seed, runnableId))).toBeNull();
          expect(await route("POST", "/account/agents/executor", { executor: "assistant", expectedRevision: 1 })).toMatchObject({ status: 200 });
          const assistantRetry = (await call("GET", "")).body as unknown as StudioStageView;
          expect(await call("POST", "/work/again", { viewDigest: assistantRetry.viewDigest })).toMatchObject({ status: 409, body: { error: "price_unconfirmed" } });
          expect(await route("POST", "/account/agents/executor", { executor: "studio", expectedRevision: 2 })).toMatchObject({ status: 200 });
          const price = (await call("GET", "")).body as unknown as StudioStageView;
          expect(await call("POST", "/work/confirm", { viewDigest: price.viewDigest })).toMatchObject({ status: 200, body: { workId: runnableId } });
          const confirmedRetry = await readAgentWork(db, seed, runnableId);
          expect(confirmedRetry?.state).toBe("queued");
          runnableBudget = confirmedRetry!.budgetId!;
          expect(runnableBudget).not.toBe(queued!.budgetId);
        }
        if (inheritedPrice) {
          const timeline = { schemaVersion: 1, fps: 30,
            items: seed.shotIds.map((shotId) => ({ kind: "take", shotId, take: seed.takes[shotId], inFrame: 0, outFrame: 45 })),
            transitions: seed.shotIds.slice(1).map((to, index) => ({ from: seed.shotIds[index]!, to, method: "cut", frames: 0, audioRelation: "none" })),
          };
          const sound = { schemaVersion: 2, duckRampFrames: 6, intentionalSilences: [], placements: Object.fromEntries(seed.lineIds.map((line, index) => [line, {
            kind: "voice", artifact: seed.voices[line], anchor: { shotId: seed.shotIds[index]!, offsetFrames: 0 }, sourceInFrame: 0,
            durationInFrames: 45, volume: 1, duckTo: 0.25, fadeInFrames: 0, fadeOutFrames: 0,
          }])) };
          const answer = { documents: [{ artifactId: "timeline", value: timeline }, { artifactId: "sound-edit", value: sound }].map(({ artifactId, value }) => ({
            artifactId, operations: [{ op: "set", path: "", from: null, before: null, value }],
          })), expectedEffects: ["The cut is ready."], answers: [] };
          const fake = createGeminiWireFake({ answerText: JSON.stringify(answer) });
          const hosted = { ...rt, agentExecutor: createHostedAgentExecutor({ port: studioModelPortOf(fake.fetch),
            keys: async () => GEMINI_FAKE_API_KEY, readInput: async () => { throw new Error("the cut maker has no media input"); },
            catalog: () => ({ revision: "editorial-price-test", entries: [model],
              entry: (provider, name) => provider === model.provider && name === model.model ? model : undefined,
              forClass: (operationClass) => model.operationClasses.includes(operationClass) ? [model] : [] }) }) };
          const launches: { attemptId: string; epoch: string | null }[] = [];
          if (scenario === "pause and resume") {
            const dispatched = await requestAgentWorkDispatch({ ...hosted, workDispatcher: {
              async dispatch(_address, permit) { await permit.authorize(); launches.push({ attemptId: permit.attemptId, epoch: permit.epoch }); },
            } }, seed, epoch);
            expect(dispatched.ok).toBe(true);
            expect(launches).toHaveLength(1);
          }
          await runProductionWork(hosted, seed, { taskFor: (id) => id === "cut" ? tasks[id] : null, scheduleRenewal: () => () => {}, ...(launches[0] === undefined ? {} : { launch: launches[0] }),
            complete: async (runtime, address, claimed, _output, leases) => {
              await finishAgentWork(runtime, address, { workId: claimed.workId, lease: leases.work, runner: leases.runner, resultId: "recorded-result" });
            } });
          expect(fake.generations).toHaveLength(1);
          expect((await readAgentWork(db, seed, runnableId))?.state).toBe("done");
          await runProductionWork(hosted, seed, { taskFor: (id) => id === "cut" ? tasks[id] : null, scheduleRenewal: () => () => {}, ...(launches[0] === undefined ? {} : { launch: launches[0] }),
            complete: async () => { throw new Error("a completed make ran twice"); } });
          expect(fake.generations).toHaveLength(1);
          const charged = await readStudioCallBudget(db, seed, runnableBudget);
          expect(charged?.committedMicros).toBeGreaterThan(0);
          expect(charged!.committedMicros).toBeLessThanOrEqual(ceiling + priorCommitted);
        }
      });
    } finally {
      modules.cut = original;
      await media.store.dispose?.();
      await rm(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
