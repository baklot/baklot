import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { productionBudgetPath } from "../../../packages/pipeline/src/hosted/budget-state.ts";
import { hostedCredentialDocumentId } from "../../../packages/pipeline/src/hosted/credential-identity.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { operationClassSettingsPath } from "../../../packages/pipeline/src/hosted/operation-class-settings.ts";
import { createGeminiWireFake, GEMINI_FAKE_API_KEY } from "../../../packages/providers/test/wire-fakes/gemini.ts";
import { loadProviderCatalog } from "../../../packages/pipeline/src/hosted/provider-catalog.ts";
import { createHostedAgentExecutor } from "../../../packages/pipeline/src/hosted/studio/agent-hosted.ts";
import { setAgentExecutor } from "../../../packages/pipeline/src/hosted/studio/agent-executor.ts";
import { loadStudioAgentTasks } from "../../../packages/pipeline/src/hosted/studio/agent-instructions.ts";
import { readAgentWork, readStageAgentState } from "../../../packages/pipeline/src/hosted/studio/agent-records.ts";
import { advanceAgentWork, finishAgentWork } from "../../../packages/pipeline/src/hosted/studio/agent-work.ts";
import { newStudioCallBudget, readStudioCallBudget, STUDIO_EDITORIAL_PRICE_LINE, studioCallBudgetId } from "../../../packages/pipeline/src/hosted/studio/call-budget.ts";
import { AGENT_WORK_ATTEMPT_LIMIT } from "../../../packages/pipeline/src/hosted/studio/agent-answers.ts";
import { studioClassCeiling } from "../../../packages/pipeline/src/hosted/studio/spend.ts";
import { studioEditorialHeldMakeStartsDetailed } from "../../../packages/pipeline/src/hosted/studio/starts.ts";
import { readStudioProductionSpend, studioExactMoney } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { STUDIO_STAGE_MODULES } from "../../../packages/pipeline/src/hosted/studio/stages/index.ts";
import type { StudioStageModule } from "../../../packages/pipeline/src/hosted/studio/stages/generic.ts";
import type { StudioStageView } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { makeEditorialFixture } from "../proof/fixtures/editorial.ts";
import { seedEditorialProduction } from "../proof/fixtures/editorial-seed.ts";
import type { LaneStack } from "../proof/lanes.ts";
import { studioRuntimeOf } from "../server/app.ts";
import { localStudioMediaRuntime } from "../server/media-runtime.ts";
import { studioModelPortOf } from "../server/model-port.ts";
import { runProductionWork } from "../server/work-main.ts";
import { agentWorkRoutes } from "../server/routes/agent-work.ts";
import { signIn, withServer } from "./agent-support.ts";
import { loopbackRequest, testDeps } from "./support.ts";

const ACCOUNT = "acct_deferred_price";

describe("deferred editorial maker price", () => {
  test.each([false, true])("a deferred maker needs its own confirmation when an earlier call has a price: %s", async (inheritedPrice) => {
    const dir = await mkdtemp(join(tmpdir(), "editorial-price-"));
    const db = new MemoryStateDatabase();
    const deps = testDeps({ db });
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
      await setAgentExecutor(rt, seed, { person, executor: "studio", expectedRevision: 0 });
      await db.transaction(async (tx) => {
        const path = productionBudgetPath(ACCOUNT, seed.productionId);
        const budget = await tx.get<Record<string, unknown>>(path);
        if (!budget) throw new Error("fixture has no production budget");
        tx.set(operationClassSettingsPath(ACCOUNT), { schemaVersion: 1, revision: 1, classes: {
          "agent-authoring": { maxOperationMicroUsd: 120_000 }, "model-review": { maxOperationMicroUsd: 30_000 },
        } });
        for (const provider of ["gemini", "openai"]) tx.set(`providerCredentials/${hostedCredentialDocumentId(ACCOUNT, provider)}`, { schema: 1, state: "active", revision: 1 });
        tx.set(path, { ...budget, limitMicros: 20_000_000 });
      });
      // This earlier call has a finite price for its own work, not the still-deferred First cut.
      const inherited = newStudioCallBudget(seed, studioCallBudgetId("stage_call", "call_voice"), 1);
      if (inheritedPrice) await db.transaction(async (tx) => { tx.create(inherited.path, inherited.value); });
      const tasks = loadStudioAgentTasks();
      await advanceAgentWork(rt, seed, { kind: "make_ready", stageId: "cut", cause: "media_facts" }, (id) => tasks[id]);
      const work = (await readStageAgentState(db, seed, "cut")).work.find((item) => item.kind === "make" && item.state === "held");
      expect(work?.hold?.detail).toBe(STUDIO_EDITORIAL_PRICE_LINE);
      if (!work) throw new Error("the deferred maker was not held");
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
      await withServer(deps, [agentWorkRoutes(rt)], async (port) => {
        const root = `/api/studio/productions/${seed.productionId}/stages/cut`;
        const call = async (method: "GET" | "POST", suffix: string, body?: unknown, extra: Record<string, string> = {}) => {
          const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
          const res = await loopbackRequest(port, { method, path: `${root}${suffix}`, headers: {
            cookie: session.cookie, "x-csrf-token": session.csrf, ...(method === "POST" ? { origin: "http://localhost:4317" } : {}),
            ...(bytes ? { "content-type": "application/json", "content-length": String(bytes.length) } : {}), ...extra,
          }, body: bytes });
          return { status: res.status, body: JSON.parse(res.body) as Record<string, unknown> };
        };
        const shown = await call("GET", "");
        expect(shown.status).toBe(200);
        const view = shown.body as unknown as StudioStageView;
        expect(view.call.kind).toBe("waiting");
        if (view.call.kind !== "waiting") throw new Error("the held maker is not waiting");
        expect(view.call.line).toContain("at most $");
        expect(view.call).toMatchObject({ confirmMake: true });
        expect(view.call.line).toContain(studioExactMoney(ceiling));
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
        expect(budget?.ceilingMicros).toBe(ceiling);
        expect(budget?.committedMicros).toBe(0);
        expect((await call("POST", "/work/confirm", { viewDigest: view.viewDigest })).status).not.toBe(200);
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
          await runProductionWork(hosted, seed, { taskFor: (id) => id === "cut" ? tasks[id] : null, scheduleRenewal: () => () => {},
            complete: async (runtime, address, claimed, _output, leases) => {
              await finishAgentWork(runtime, address, { workId: claimed.workId, lease: leases.work, runner: leases.runner, resultId: "recorded-result" });
            } });
          expect(fake.generations).toHaveLength(1);
          expect((await readAgentWork(db, seed, work.workId))?.state).toBe("done");
          const charged = await readStudioCallBudget(db, seed, queued!.budgetId!);
          expect(charged?.committedMicros).toBeGreaterThan(0);
          expect(charged!.committedMicros).toBeLessThanOrEqual(ceiling);
        }
      });
    } finally {
      modules.cut = original;
      await media.store.dispose?.();
      await rm(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
