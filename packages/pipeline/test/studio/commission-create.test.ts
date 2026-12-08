import { studioGateControlsDir } from '../../src/hosted/studio/pack/load.ts';
import { fixedAgentReadiness } from "./fixtures/readiness-port.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { createIsProvenFromRegistry, loadControlsRegistry } from "../../../core/src/measurability.ts";
import { OPERATION_CLASS_IDS, OPERATION_CLASSES } from "../../../core/src/operation-classes.ts";
import type { StudioProjectKind } from "../../../core/src/studio/projects.ts";
import { BudgetRepository } from "../../src/hosted/budget-state.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedAccountKey, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { canonicalStateJson } from "../../src/hosted/state-values.ts";
import { loadProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { loadStudioArtifacts } from "../../src/hosted/studio/artifact-store.ts";
import { readAgentWork, readAgentWorkIndex, readAgentWorkOpen } from "../../src/hosted/studio/agent-records.ts";
import { productionMedium, readStudioCommission, studioCommissionPath } from "../../src/hosted/studio/commission-store.ts";
import { studioArtifactIndexPath, studioPolicyPath } from "../../src/hosted/studio/contract.ts";
import { studioProduceConfirmations } from "../../src/hosted/studio/commission.ts";
import { createStudioProduction, studioProductionIdOf, type CreateStudioProductionInput, type StudioRuntime } from "../../src/hosted/studio/front-door.ts";
import { readStudioPolicy } from "../../src/hosted/studio/production.ts";
import { STUDIO_COMMISSION_FORMAT } from "../../src/hosted/studio/kind.ts";
import { studioIndexPath } from "../../src/hosted/studio/production-index.ts";
import { STUDIO_AUDIO_INTENT_GATE_RECORDS } from "../../src/hosted/studio/audio/policy.ts";
import { studioStarterPolicy } from "../../src/hosted/studio/starter.ts";
import { STUDIO_PRODUCE_STILL_ATTEMPT_BUDGET, studioProducePolicyGates } from "../../src/hosted/studio/production-policy.ts";
import { createStudioProject, readStudioPlacement, readStudioProjects, studioProjectsPath, type StudioPlacementChoice } from "../../src/hosted/studio/projects.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { confirmedProduceRelease, gateReleaseFor, seedCheckCalls } from "./fixtures/synthetic-production.ts";
import { jsonOf, latestCode, LISTED, OTHER_LISTED, recordingDb, requestCode, sessionSetCookie, startHarness, tokenOf, verifyCode, type SignInHarness } from "../../../../apps/studio/test/sign-in-harness.ts";

const ACCOUNT = "acct_commission_owner";
const OWNER = { kind: "person", accountId: ACCOUNT } as const;
const CLOCK = Date.UTC(2026, 10, 16, 12);
const isProven = createIsProvenFromRegistry(loadControlsRegistry(studioGateControlsDir()));
const cases = [
 { form: "film", medium: "picture", story: "scripted fiction", container: "standalone", words: "Film, fiction" },
 { form: "commercial", medium: "picture", story: "factual essay", container: "standalone", words: "Commercial, factual essay" },
 { form: "episodic", medium: "picture", story: "documentary/interview", container: "episode", words: "Episode, documentary interview" },
 { form: "podcast", medium: "audio", story: "documentary/interview", container: "episode", words: "Podcast, documentary interview" },
] as const;
const requestFor = (value: typeof cases[number], token: string) => {
 const choice: StudioPlacementChoice = {
  client: { projectId: "own" },
  part: value.form === "episodic" || value.form === "podcast"
   ? { newProject: { parent: "client", kind: "series", title: `Series for ${token}` } } : null,
 };
 return {
  from: "brief" as const, createToken: token, title: `The ${value.form}`, form: value.form, medium: value.medium,
  story: value.story, ask: `Make a ${value.form} about a community making decisions.`, choice,
 };
};
const runtime = (db: StateDatabase): StudioRuntime => ({ db, clock: () => CLOCK, leaseMs: 30_000, maxClockSkewMs: 1_000, isProven, agentReadiness: fixedAgentReadiness(), interpreter: null });
async function project(db: StateDatabase, token: string, parent: string | null, kind: StudioProjectKind): Promise<string> {
 return (await createStudioProject(runtime(db), ACCOUNT, OWNER, { createToken: token, parent, kind, title: token })).projectId;
}

let harness: SignInHarness | null = null;
afterEach(async () => {
 if (harness !== null) await harness.close();
 harness = null;
});

async function signIn(h: SignInHarness, email = LISTED): Promise<{ cookie: string; csrf: string; accountId: string }> {
 await requestCode(h, email);
 const verified = await verifyCode(h, email, latestCode(h));
 const setCookie = sessionSetCookie(verified);
 if (setCookie === undefined) throw new Error("no sign-in cookie");
 const cookie = `baklot-studio=${tokenOf(setCookie)}`;
 const current = jsonOf(await h.request({ method: "GET", path: "/auth/session", headers: { cookie } })) as { csrfToken: string; accountId: string };
 return { cookie, csrf: current.csrfToken, accountId: current.accountId };
}

function post(h: SignInHarness, session: { cookie: string; csrf: string }, json: unknown) {
 return h.request({ method: "POST", path: "/api/studio/productions", headers: { origin: h.origin, cookie: session.cookie, "x-csrf-token": session.csrf }, json });
}

describe("commission creation", () => {
 test("the entry point writes each form, its medium, policy, zero budget and every catalog-backed class route", async () => {
  const store = recordingDb(new MemoryStateDatabase());
  const catalog = loadProviderCatalog();
  for (const value of cases) {
   const input = requestFor(value, `direct-${value.form}`);
   const { productionId } = await createStudioProduction(runtime(store.db), { ...input, accountId: ACCOUNT, person: OWNER });
   const address = { accountId: ACCOUNT, productionId };
   expect(productionId).toBe(studioProductionIdOf(ACCOUNT, input.createToken));
   expect(await readStudioCommission(store.db, address)).toMatchObject({ title: input.title, form: value.form, medium: value.medium, story: value.story, container: value.container, ask: input.ask, createdBy: OWNER });
   expect(await store.db.get(studioCommissionPath(address))).toMatchObject({ format: STUDIO_COMMISSION_FORMAT, commission: { productionId, ask: input.ask }, createChoiceDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) });
   expect(await productionMedium(store.db, address)).toBe(value.medium);
   expect(await new BudgetRepository(store.db, ACCOUNT).getProductionBudget(productionId)).toMatchObject({ limitMicros: 0, spentMicros: 0, reservedMicros: 0 });
   expect(await store.db.listActions(hostedAccountKey(ACCOUNT), productionId)).toEqual([]);
   const policy = await readStudioPolicy(store.db, address);
   const starter = studioStarterPolicy(productionId, OWNER, new Date(CLOCK).toISOString());
   const intent = value.medium === "audio" ? STUDIO_AUDIO_INTENT_GATE_RECORDS : starter.gates.filter((gate) => gate.station === "intent");
   expect(policy.gates).toEqual([...intent, ...studioProducePolicyGates({ medium: value.medium, release: STUDIO_GATE_RELEASE(), confirmed: {} })]);
   expect(policy.stillAttemptBudget).toBe(STUDIO_PRODUCE_STILL_ATTEMPT_BUDGET);
   expect(policy.animaticSound).toEqual({ music: null, effects: [], ambientBeds: [] });
   expect(policy).not.toHaveProperty("programLoudness");
   expect(await readStudioPlacement(store.db, address)).not.toBeNull();
   const expected = OPERATION_CLASS_IDS.filter((operationClass) => OPERATION_CLASSES[operationClass].routedByPrice && catalog.forClass(operationClass).length > 0).map((operationClass) => `routing/class/${operationClass}`).sort();
   const artifacts = await loadStudioArtifacts(store.db, address);
   expect(artifacts.every((artifact) => artifact.type === "routing" && artifact.artifactId.startsWith("routing/class/"))).toBe(true);
   expect(expected.length).toBeGreaterThan(1);
   expect(artifacts.map((artifact) => artifact.artifactId).sort()).toEqual(expected);
  }
 });

 test("invalid inputs and a different account refuse before any write", async () => {
  const store = recordingDb(new MemoryStateDatabase());
  const base = { ...requestFor(cases[0], "invalid"), accountId: ACCOUNT, person: OWNER };
  const invalid = [
   { ...base, form: "podcast", medium: "picture" }, { ...base, form: "short" }, { ...base, medium: "both" },
   { ...base, story: "interview" }, { ...base, title: " " }, { ...base, title: "é".repeat(101) },
   { ...base, ask: " " }, { ...base, ask: "x".repeat(2001) }, { ...base, person: { kind: "person" as const, accountId: "another-account" } },
  ];
  for (const input of invalid) {
   const before = store.writes().length;
   await expect(createStudioProduction(runtime(store.db), input)).rejects.toMatchObject({ name: "StudioViewRefused" });
   expect(store.writes()).toHaveLength(before);
  }
  expect(store.writes()).toHaveLength(0);
 });

 test("same token and all the same fields replay without writes; each changed field conflicts without writes", async () => {
  const store = recordingDb(new MemoryStateDatabase());
  const base = { ...requestFor(cases[0], "replay"), accountId: ACCOUNT, person: OWNER };
  const first = await createStudioProduction(runtime(store.db), base);
  const count = store.writes().length;
  expect(await createStudioProduction({ ...runtime(store.db), clock: () => CLOCK + 50_000 }, base)).toEqual(first);
  expect(store.writes()).toHaveLength(count);
  for (const change of [
   { title: "Another title" }, { ask: "A different request." }, { form: "commercial" }, { medium: "audio" }, { story: "factual essay" },
  ]) {
   await expect(createStudioProduction(runtime(store.db), { ...base, ...change })).rejects.toMatchObject({ code: "conflict" });
   expect(store.writes()).toHaveLength(count);
  }
  const titleOnly = { accountId: ACCOUNT, person: OWNER, title: base.title, createToken: base.createToken } as unknown as CreateStudioProductionInput;
  await expect(createStudioProduction(runtime(store.db), titleOnly)).rejects.toMatchObject({ code: "invalid_input" });
  expect(store.writes()).toHaveLength(count);
  expect(await readStudioCommission(store.db, { accountId: ACCOUNT, productionId: first.productionId })).toMatchObject({ ask: base.ask, form: base.form });
 });

 test("an interrupted create refuses a different project of the same continuity and resumes the original choice", async () => {
  const store = recordingDb(new MemoryStateDatabase());
  const firstProject = await project(store.db, "First brand", "own", "brand");
  const secondProject = await project(store.db, "Second brand", "own", "brand");
  const input = { ...requestFor(cases[0], "interrupted"), accountId: ACCOUNT, person: OWNER, choice: { client: { projectId: "own" }, part: { projectId: firstProject } } };
  const productionId = studioProductionIdOf(ACCOUNT, input.createToken);
  const address = { accountId: ACCOUNT, productionId };
  let stopNext = false;
  const interrupted: StateDatabase = {
   get: <T>(path: string) => store.db.get<T>(path),
   listActions: (accountKey, id) => store.db.listActions(accountKey, id),
   transaction: async <T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> => {
    if (stopNext) { stopNext = false; throw new Error("injected interruption"); }
    let wroteCommission = false;
    const result = await store.db.transaction((tx) => {
     const forwarding = {
      get: <V>(path: string) => tx.get<V>(path),
      create: <V>(path: string, value: V) => {
       if (path === studioCommissionPath(address)) wroteCommission = true;
       tx.create(path, value);
      },
      set: <V>(path: string, value: V) => tx.set(path, value),
      delete: (path: string) => (tx as StateTransaction & { delete(path: string): void }).delete(path),
     };
     return body(forwarding);
    });
    if (wroteCommission) stopNext = true;
    return result;
   },
  };
  await expect(createStudioProduction(runtime(interrupted), input)).rejects.toThrow("injected interruption");
  expect(await readStudioCommission(store.db, address)).toMatchObject({ ask: input.ask });
  const projectsBefore = await readStudioProjects(store.db, ACCOUNT);
  expect(await readStudioPlacement(store.db, address)).toBeNull();
  const before = store.writes().length;
  await expect(createStudioProduction(runtime(store.db), { ...input, ask: "A different request." })).rejects.toMatchObject({ code: "conflict" });
  await expect(createStudioProduction(runtime(store.db), { ...input, choice: { client: { projectId: "own" }, part: { projectId: secondProject } } })).rejects.toMatchObject({ code: "conflict" });
  expect(store.writes()).toHaveLength(before);
  expect(await readStudioProjects(store.db, ACCOUNT)).toEqual(projectsBefore);
  expect(await createStudioProduction(runtime(store.db), input)).toEqual({ productionId });
  expect(await readStudioPlacement(store.db, address)).toMatchObject({ projectId: firstProject, continuity: null });
  const completedWrites = store.writes().length;
  await expect(createStudioProduction(runtime(store.db), { ...input, choice: { client: { projectId: "own" }, part: { projectId: secondProject } } })).rejects.toMatchObject({ code: "conflict" });
  expect(store.writes()).toHaveLength(completedWrites);
  expect(await store.db.get(studioIndexPath(ACCOUNT))).toMatchObject({ productions: [expect.objectContaining({ productionId })] });
 });

 test("a failed placement cannot be retried under another parent with the same campaign continuity", async () => {
  const store = recordingDb(new MemoryStateDatabase());
  const firstParent = await project(store.db, "First parent", "own", "brand");
  const secondParent = await project(store.db, "Second parent", "own", "brand");
  const input = {
   ...requestFor(cases[1], "parent-fence"), accountId: ACCOUNT, person: OWNER,
   choice: { client: { projectId: "own" }, part: { newProject: { parent: { projectId: firstParent }, kind: "campaign" as const, title: "Launch" } } },
  };
  let fail = true;
  const interrupted: StateDatabase = {
   get: <T>(path: string) => store.db.get<T>(path),
   listActions: (accountKey, id) => store.db.listActions(accountKey, id),
   transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => store.db.transaction((tx) => {
    const forwarding = {
     get: <V>(path: string) => tx.get<V>(path),
     create: <V>(path: string, value: V) => tx.create(path, value),
     set: <V>(path: string, value: V) => {
      if (path === studioProjectsPath(ACCOUNT) && fail) { fail = false; throw new Error("placement interrupted"); }
      tx.set(path, value);
     },
     delete: (path: string) => (tx as StateTransaction & { delete(path: string): void }).delete(path),
    };
    return body(forwarding);
   }),
  };
  await expect(createStudioProduction(runtime(interrupted), input)).rejects.toThrow("placement interrupted");
  const productionId = studioProductionIdOf(ACCOUNT, input.createToken);
  const address = { accountId: ACCOUNT, productionId };
  expect(await readStudioPlacement(store.db, address)).toBeNull();
  expect(await store.db.get(studioIndexPath(ACCOUNT))).toBeNull();
  const before = store.writes().length;
  const changed = { ...input, choice: { client: { projectId: "own" }, part: { newProject: { ...input.choice.part.newProject, parent: { projectId: secondParent } } } } };
  await expect(createStudioProduction(runtime(store.db), changed)).rejects.toMatchObject({ code: "conflict" });
  expect(store.writes()).toHaveLength(before);
  expect(await createStudioProduction(runtime(store.db), input)).toEqual({ productionId });
  const placement = await readStudioPlacement(store.db, address);
  expect(placement?.continuity).toBe("campaign");
  expect(placement?.chain.map((entry) => entry.projectId)).toContain(firstParent);
  expect(placement?.chain.map((entry) => entry.projectId)).not.toContain(secondParent);
 });

 test("failure at the final index write resumes without duplicating the queued brief", async () => {
  const store = recordingDb(new MemoryStateDatabase());
  const input = { ...requestFor(cases[0], "index-interrupted"), accountId: ACCOUNT, person: OWNER };
  const productionId = studioProductionIdOf(ACCOUNT, input.createToken);
  const address = { accountId: ACCOUNT, productionId };
  let fail = true;
  const interrupted: StateDatabase = {
   get: <T>(path: string) => store.db.get<T>(path),
   listActions: (accountKey, id) => store.db.listActions(accountKey, id),
   transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => store.db.transaction((tx) => {
    const forwarding = {
     get: <V>(path: string) => tx.get<V>(path),
     create: <V>(path: string, value: V) => tx.create(path, value),
     set: <V>(path: string, value: V) => {
      if (path === studioIndexPath(ACCOUNT) && fail) { fail = false; throw new Error("index interrupted"); }
      tx.set(path, value);
     },
     delete: (path: string) => (tx as StateTransaction & { delete(path: string): void }).delete(path),
    };
    return body(forwarding);
   }),
  };
  await expect(createStudioProduction(runtime(interrupted), input)).rejects.toThrow("index interrupted");
  expect(await store.db.get(studioIndexPath(ACCOUNT))).toBeNull();
  expect(await readStudioPlacement(store.db, address)).toMatchObject({ projectId: "own" });
  const firstWork = (await readAgentWorkIndex(store.db, address)).open.filter((work) => work.stageId === "brief" && work.kind === "make");
  expect(firstWork).toHaveLength(1);
  const initialRecord = await readAgentWork(store.db, address, firstWork[0]!.workId);
  expect(initialRecord).toMatchObject({ startedBy: { kind: "commission", person: OWNER } });
  expect(await createStudioProduction(runtime(store.db), input)).toEqual({ productionId });
  const retriedWork = (await readAgentWorkIndex(store.db, address)).open.filter((work) => work.stageId === "brief" && work.kind === "make");
  expect(retriedWork.map((work) => work.workId)).toEqual(firstWork.map((work) => work.workId));
  expect((await readAgentWorkOpen(store.db, ACCOUNT)).items.filter((item) => item.productionId === productionId && item.workId === firstWork[0]!.workId)).toHaveLength(1);
  const index = await store.db.get<{ productions: readonly { productionId: string }[] }>(studioIndexPath(ACCOUNT));
  expect(index?.productions.filter((entry) => entry.productionId === productionId)).toHaveLength(1);
 });

 test("concurrent identical requests converge on one production even when their clocks differ", async () => {
  const store = recordingDb(new MemoryStateDatabase());
  const input = { ...requestFor(cases[0], "same-race"), accountId: ACCOUNT, person: OWNER };
  const [first, second] = await Promise.all([
   createStudioProduction(runtime(store.db), input),
   createStudioProduction({ ...runtime(store.db), clock: () => CLOCK + 1000 }, input),
  ]);
  expect(first).toEqual(second);
  const index = await store.db.get<{ productions: readonly { productionId: string }[] }>(studioIndexPath(ACCOUNT));
  expect(index?.productions.filter((entry) => entry.productionId === first.productionId)).toHaveLength(1);
 });

 test("creation without a production spending limit does not call a paid executor or create a global budget", async () => {
  const store = recordingDb(new MemoryStateDatabase());
  const input = { ...requestFor(cases[0], "no-spend"), accountId: ACCOUNT, person: OWNER };
  const invoked: string[] = [];
  const rt: StudioRuntime = {
   ...runtime(store.db),
   interpreter: {
    id: "not-used", contextLimitBytes: 1000,
    quote: async () => { invoked.push("quote"); throw new Error("unexpected quote"); },
    interpret: async () => { invoked.push("interpret"); throw new Error("unexpected interpretation"); }
   },
   agentExecutor: { run: async () => { invoked.push("agent"); throw new Error("unexpected agent execution"); } },
  };
  const { productionId } = await createStudioProduction(rt, input);
  expect(invoked).toEqual([]);
  expect(await new BudgetRepository(store.db, ACCOUNT).getProductionBudget(productionId)).toMatchObject({ limitMicros: 0, spentMicros: 0, reservedMicros: 0 });
  expect(await store.db.get(`hostedAccounts/${hostedAccountKey(ACCOUNT)}/accounting/budget`)).toBeNull();
  expect(await store.db.listActions(hostedAccountKey(ACCOUNT), productionId)).toEqual([]);
 });

 test("the commission fence allows only one of two concurrent different requests", async () => {
  const store = recordingDb(new MemoryStateDatabase());
  const first = { ...requestFor(cases[0], "race"), accountId: ACCOUNT, person: OWNER };
  const results = await Promise.allSettled([
   createStudioProduction(runtime(store.db), first),
   createStudioProduction(runtime(store.db), { ...first, ask: "A different request." }),
  ]);
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  const rejected = results.find((result) => result.status === "rejected");
  expect(rejected?.status === "rejected" && rejected.reason).toMatchObject({ code: "conflict" });
  const productionId = studioProductionIdOf(ACCOUNT, first.createToken);
  expect(await readStudioCommission(store.db, { accountId: ACCOUNT, productionId })).toMatchObject({ title: first.title });
  const index = await store.db.get<{ productions: readonly { productionId: string }[] }>(studioIndexPath(ACCOUNT));
  expect(index?.productions.filter((entry) => entry.productionId === productionId)).toHaveLength(1);
 });

 test("nested series and campaigns set the container from the nearest continuity", async () => {
  const store = recordingDb(new MemoryStateDatabase());
  const series = await project(store.db, "Outer series", "own", "series");
  const season = await project(store.db, "First season", series, "season");
  const campaign = await project(store.db, "Campaign inside series", series, "campaign");
  const episodeInput = {
   ...requestFor(cases[2], "season-episode"), accountId: ACCOUNT, person: OWNER,
   choice: { client: { projectId: "own" }, part: { projectId: season } },
  };
  const commercialInput = {
   ...requestFor(cases[1], "series-campaign"), accountId: ACCOUNT, person: OWNER,
   choice: { client: { projectId: "own" }, part: { projectId: campaign } },
  };
  const episode = await createStudioProduction(runtime(store.db), episodeInput);
  const commercial = await createStudioProduction(runtime(store.db), commercialInput);
  const episodeAddress = { accountId: ACCOUNT, productionId: episode.productionId };
  const commercialAddress = { accountId: ACCOUNT, productionId: commercial.productionId };
  expect(await readStudioCommission(store.db, episodeAddress)).toMatchObject({ container: "episode" });
  expect(await readStudioCommission(store.db, commercialAddress)).toMatchObject({ container: "campaign" });
  expect(await readStudioPlacement(store.db, episodeAddress)).toMatchObject({ projectId: season, continuity: "series", seriesId: series });
  expect(await readStudioPlacement(store.db, commercialAddress)).toMatchObject({ projectId: campaign, continuity: "campaign" });
  const before = await readStudioProjects(store.db, ACCOUNT);
  const writes = store.writes().length;
  expect(await createStudioProduction(runtime(store.db), episodeInput)).toEqual(episode);
  expect(await createStudioProduction(runtime(store.db), commercialInput)).toEqual(commercial);
  expect(await readStudioProjects(store.db, ACCOUNT)).toEqual(before);
  expect(store.writes()).toHaveLength(writes);
 });

 test("preflight refusals write nothing and leave the same token available for a corrected choice", async () => {
  const store = recordingDb(new MemoryStateDatabase());
  const series = await project(store.db, "Existing series", "own", "series");
  const campaign = await project(store.db, "Existing campaign", series, "campaign");
  const outside = await project(store.db, "External client", null, "client");
  const outsideBrand = await project(store.db, "External brand", outside, "brand");
  let deepest = "own";
  for (let depth = 1; depth < 8; depth++) deepest = await project(store.db, `Depth ${depth}`, deepest, "brand");
  const attempts: readonly { readonly form: typeof cases[number]; readonly choice: StudioPlacementChoice; readonly code: string }[] = [
   { form: cases[0], choice: { client: { newClient: { title: "External client" } }, part: null }, code: "title_taken" },
   { form: cases[0], choice: { client: { projectId: "own" }, part: { projectId: outsideBrand } }, code: "unknown_project" },
   { form: cases[0], choice: { client: { projectId: "own" }, part: { newProject: { parent: "client", kind: "client", title: "Nested client" } } }, code: "kind_not_allowed" },
   { form: cases[0], choice: { client: { projectId: "own" }, part: { newProject: { parent: { projectId: deepest }, kind: "brand", title: "Too deep" } } }, code: "too_deep" },
   { form: cases[1], choice: { client: { projectId: "own" }, part: { projectId: series } }, code: "form_not_allowed" },
   { form: cases[0], choice: { client: { projectId: "own" }, part: { projectId: campaign } }, code: "form_not_allowed" },
  ];
  for (const [index, item] of attempts.entries()) {
   const token = `refused-${index}`;
   const input = { ...requestFor(item.form, token), accountId: ACCOUNT, person: OWNER, choice: item.choice };
   const before = await readStudioProjects(store.db, ACCOUNT);
   const writes = store.writes().length;
   await expect(createStudioProduction(runtime(store.db), input)).rejects.toMatchObject({ code: item.code });
   expect(store.writes()).toHaveLength(writes);
   expect(await readStudioProjects(store.db, ACCOUNT)).toEqual(before);
   expect(await readStudioCommission(store.db, { accountId: ACCOUNT, productionId: studioProductionIdOf(ACCOUNT, token) })).toBeNull();
   const corrected = { ...requestFor(cases[0], token), accountId: ACCOUNT, person: OWNER };
   expect(await createStudioProduction(runtime(store.db), corrected)).toEqual({ productionId: studioProductionIdOf(ACCOUNT, token) });
  }
 });

 test("a new client and campaign are placed once and the same choice replays without writes", async () => {
  const store = recordingDb(new MemoryStateDatabase());
  const choice: StudioPlacementChoice = {
   client: { newClient: { title: "Tellgarrow Lamps" } },
   part: { newProject: { parent: "client", kind: "campaign", title: "Launch" } },
  };
  const input = { ...requestFor(cases[1], "new-client-campaign"), accountId: ACCOUNT, person: OWNER, choice };
  const { productionId } = await createStudioProduction(runtime(store.db), input);
  const address = { accountId: ACCOUNT, productionId };
  const placement = await readStudioPlacement(store.db, address);
  expect(placement?.chain.map((node) => [node.kind, node.title])).toEqual([["client", "Tellgarrow Lamps"], ["campaign", "Launch"]]);
  expect(await readStudioCommission(store.db, address)).toMatchObject({ container: "campaign" });
  const projects = await readStudioProjects(store.db, ACCOUNT);
  const writes = store.writes().length;
  expect(await createStudioProduction(runtime(store.db), input)).toEqual({ productionId });
  expect(await readStudioProjects(store.db, ACCOUNT)).toEqual(projects);
  expect(store.writes()).toHaveLength(writes);
 });

 test("an interrupted routing write keeps the original policy and routes across a changed catalog and release", async () => {
  const store = recordingDb(new MemoryStateDatabase());
  const input = { ...requestFor(cases[0], "catalog-retry"), accountId: ACCOUNT, person: OWNER };
  const productionId = studioProductionIdOf(ACCOUNT, input.createToken);
  const address = { accountId: ACCOUNT, productionId };
  const routingIndex = studioArtifactIndexPath(ACCOUNT, productionId, "routing");
  let routingWrites = 0;
  const interrupted: StateDatabase = {
   get: <T>(path: string) => store.db.get<T>(path),
   listActions: (accountKey, id) => store.db.listActions(accountKey, id),
   transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => store.db.transaction((tx) => {
    const beforeRoutingWrite = (path: string) => {
     if (path === routingIndex && ++routingWrites === 2) throw new Error("second routing write interrupted");
    };
    const forwarding = {
     get: <V>(path: string) => tx.get<V>(path),
     create: <V>(path: string, value: V) => { beforeRoutingWrite(path); tx.create(path, value); },
     set: <V>(path: string, value: V) => { beforeRoutingWrite(path); tx.set(path, value); },
     delete: (path: string) => (tx as StateTransaction & { delete(path: string): void }).delete(path),
    };
    return body(forwarding);
   }),
  };
  await expect(createStudioProduction(runtime(interrupted), input)).rejects.toThrow("second routing write interrupted");
  const storedPolicy = await store.db.get(studioPolicyPath(ACCOUNT, productionId, 1));
  const storedRoutes = (await loadStudioArtifacts(store.db, address)).filter((artifact) => artifact.type === "routing");
  expect(storedPolicy).not.toBeNull();
  expect(storedRoutes.length).toBeGreaterThan(0);
  expect(await store.db.get(studioIndexPath(ACCOUNT))).toBeNull();
  const catalog = loadProviderCatalog().entries;
  const changedClass = OPERATION_CLASS_IDS.find((operationClass) =>
   storedRoutes.some((artifact) => artifact.artifactId === `routing/class/${operationClass}`)
   && catalog.filter((entry) => entry.operationClasses.includes(operationClass)).length > 1);
  if (changedClass === undefined) throw new Error("the fixture needs a stored class with multiple offers");
  const removed = catalog.find((entry) => entry.operationClasses.includes(changedClass));
  const changedCatalog = catalog.filter((entry) => entry !== removed);
  const fixture = confirmedProduceRelease(gateReleaseFor("commission-after-deploy"));
  await seedCheckCalls(store.db, fixture.calls);
  expect(await createStudioProduction({ ...runtime(store.db), catalog: changedCatalog, release: fixture.release }, input)).toEqual({ productionId });
  expect(canonicalStateJson(await store.db.get(studioPolicyPath(ACCOUNT, productionId, 1)))).toBe(canonicalStateJson(storedPolicy));
  const actual = (await loadStudioArtifacts(store.db, address)).filter((artifact) => artifact.type === "routing");
  for (const original of storedRoutes) expect(actual.find((artifact) => artifact.artifactId === original.artifactId)?.digest).toBe(original.digest);
  const expected = new Set([
   ...storedRoutes.map((artifact) => artifact.artifactId),
   ...OPERATION_CLASS_IDS.filter((operationClass) => OPERATION_CLASSES[operationClass].routedByPrice && changedCatalog.some((entry) => entry.operationClasses.includes(operationClass))).map((operationClass) => `routing/class/${operationClass}`),
  ]);
  expect(actual.map((artifact) => artifact.artifactId).sort()).toEqual([...expected].sort());
  expect(await readStudioPlacement(store.db, address)).not.toBeNull();
  const index = await store.db.get<{ productions: readonly { productionId: string }[] }>(studioIndexPath(ACCOUNT));
  expect(index?.productions.filter((entry) => entry.productionId === productionId)).toHaveLength(1);
 });

 test("take-review authority follows verified stored confirmations, not release references alone", async () => {
  const db = new MemoryStateDatabase();
  const fixture = confirmedProduceRelease(gateReleaseFor("commission-authority"));
  // The fixture also carries each confirmation's run, run head and call head; the confirmation itself is the call record.
  const produceCalls = fixture.calls.filter((call) => call.path.includes("produce-assessment~") && typeof call.value === "object" && call.value !== null && "format" in call.value && call.value.format === "studio-check-call-v1");
  expect(produceCalls).toHaveLength(2);
  const create = async (token: string) => {
   const input = { ...requestFor(cases[0], token), accountId: ACCOUNT, person: OWNER };
   const { productionId } = await createStudioProduction({ ...runtime(db), release: fixture.release }, input);
   const policy = await readStudioPolicy(db, { accountId: ACCOUNT, productionId });
   return policy.gates.find((gate) => gate.station === "produce" && gate.unitKind === "shot" && gate.gate === "review");
  };
  expect(await studioProduceConfirmations(db, fixture.release, [])).toEqual({});
  expect(await create("unconfirmed-judge")).toMatchObject({ authorities: ["human"], humanStage: "take" });
  await seedCheckCalls(db, fixture.calls);
  expect(Object.keys(await studioProduceConfirmations(db, fixture.release, [])).sort()).toEqual(["cel_animation", "photoreal"]);
  expect(await create("confirmed-judge")).toMatchObject({ authorities: ["agent"] });
  const first = produceCalls[0]!;
  const call = await db.get<Record<string, unknown>>(first.path);
  if (call === null) throw new Error("the fixture's confirmation is missing");
  await db.transaction(async (tx) => { tx.set(first.path, { ...call, recordDigest: `sha256:${"0".repeat(64)}` }); });
  expect(await create("changed-confirmation")).toMatchObject({ authorities: ["human"], humanStage: "take" });
 });

 test("an unbound legacy commission replays only when its completed placement proves the choice", async () => {
  const store = recordingDb(new MemoryStateDatabase());
  const otherProject = await project(store.db, "Other project", "own", "brand");
  const input = { ...requestFor(cases[0], "legacy-envelope"), accountId: ACCOUNT, person: OWNER };
  const { productionId } = await createStudioProduction(runtime(store.db), input);
  const address = { accountId: ACCOUNT, productionId };
  const record = await store.db.get<{ format: string; commission: unknown }>(studioCommissionPath(address));
  if (record === null) throw new Error("the commission record is missing");
  await store.db.transaction(async (tx) => { tx.set(studioCommissionPath(address), { format: record.format, commission: record.commission }); });
  const completedWrites = store.writes().length;
  expect(await createStudioProduction(runtime(store.db), input)).toEqual({ productionId });
  await expect(createStudioProduction(runtime(store.db), { ...input, choice: { client: { projectId: "own" }, part: { projectId: otherProject } } })).rejects.toMatchObject({ code: "conflict" });
  expect(store.writes()).toHaveLength(completedWrites);
  const indexPath = studioIndexPath(ACCOUNT);
  const index = await store.db.get<{ format: string; productions: readonly { productionId: string }[] }>(indexPath);
  if (index === null) throw new Error("the production index is missing");
  await store.db.transaction(async (tx) => { tx.set(indexPath, { ...index, productions: index.productions.filter((entry) => entry.productionId !== productionId) }); });
  const partialWrites = store.writes().length;
  await expect(createStudioProduction(runtime(store.db), input)).rejects.toMatchObject({ code: "conflict" });
  expect(store.writes()).toHaveLength(partialWrites);
 });

 test("legacy missing commission means picture, but a malformed stored commission is refused", async () => {
  const db = new MemoryStateDatabase();
  const address = { accountId: ACCOUNT, productionId: "legacy" };
  expect(await productionMedium(db, address)).toBe("picture");
  await db.transaction(async (tx) => { tx.create(studioCommissionPath(address), { format: STUDIO_COMMISSION_FORMAT, commission: { medium: "audio" } }); });
  await expect(productionMedium(db, address)).rejects.toThrow();
 });

});

describe("production creation over the real HTTP routes", () => {
 test("each form opens Brief with its submitted commission and refuses an invalid podcast before writing", async () => {
  harness = await startHarness({ accounts: [LISTED] });
  const session = await signIn(harness);
  for (const value of cases) {
   const input = requestFor(value, `http-${value.form}`);
   const created = await post(harness, session, input);
   expect(created.status).toBe(200);
   const { productionId } = jsonOf(created) as { productionId: string };
   const address = { accountId: session.accountId, productionId };
   expect(await readStudioCommission(harness.store.db, address)).toMatchObject({ title: input.title, form: value.form, medium: value.medium, story: value.story, ask: input.ask, container: value.container });
   const brief = await harness.request({ method: "GET", path: `/api/studio/productions/${productionId}/stages/brief`, headers: { cookie: session.cookie } });
   expect(brief.status).toBe(200);
   expect(jsonOf(brief)).toMatchObject({ productionId, made: { kind: "document", blocks: [{ type: "rows", rows: [["Title", input.title], ["Form", value.words], ["Asked for", input.ask]] }] } });
   const before = harness.store.writes().length;
   expect(jsonOf(await post(harness, session, input))).toEqual({ productionId });
   expect(harness.store.writes()).toHaveLength(before);
   const changed = await post(harness, session, { ...input, ask: `${input.ask} Changed.` });
   expect(changed.status).toBe(409);
   expect(jsonOf(changed)).toEqual({ error: "conflict", message: "This request was already used with a different production setup. Start a new production to use these choices." });
   if (value.form === "film") {
    const otherChoice = { client: { projectId: "own" }, part: { newProject: { parent: "client", kind: "brand", title: "Another project" } } };
    const changedChoice = await post(harness, session, { ...input, choice: otherChoice });
    expect(changedChoice.status).toBe(409);
    expect(jsonOf(changedChoice)).toEqual({ error: "conflict", message: "This request was already used with a different production setup. Start a new production to use these choices." });
   }
   expect(harness.store.writes()).toHaveLength(before);
  }
  const before = harness.store.writes().length;
  const invalid = await post(harness, session, { ...requestFor(cases[3], "bad-podcast"), medium: "picture" });
  expect(invalid.status).toBe(400);
  expect(jsonOf(invalid)).toEqual({ error: "invalid_input", message: "A podcast is sound only." });
  expect(harness.store.writes()).toHaveLength(before);
  const missingDiscriminant = await post(harness, session, { ...requestFor(cases[0], "no-source"), from: undefined });
  expect(missingDiscriminant.status).toBe(400);
  expect(harness.store.writes()).toHaveLength(before);
 });

 test("unbound incomplete commissions and ordinary project refusals keep their existing response shapes", async () => {
  harness = await startHarness({ accounts: [LISTED] });
  const session = await signIn(harness);
  const input = requestFor(cases[0], "unbound-partial");
  const created = await post(harness, session, input);
  expect(created.status).toBe(200);
  const { productionId } = jsonOf(created) as { productionId: string };
  const address = { accountId: session.accountId, productionId };
  const record = await harness.store.db.get<{ format: string; commission: unknown }>(studioCommissionPath(address));
  const indexPath = studioIndexPath(session.accountId);
  const index = await harness.store.db.get<{ format: string; productions: readonly { productionId: string; createdAt: string }[] }>(indexPath);
  if (record === null || index === null) throw new Error("the creation fixture is incomplete");
  await harness.store.db.transaction(async (tx) => {
   tx.set(studioCommissionPath(address), { format: record.format, commission: record.commission });
   tx.set(indexPath, { ...index, productions: index.productions.filter((entry) => entry.productionId !== productionId) });
  });
  const before = harness.store.writes().length;
  const incomplete = await post(harness, session, input);
  expect(incomplete.status).toBe(409);
  expect(jsonOf(incomplete)).toEqual({ error: "conflict" });
  const unknownProject = await post(harness, session, {
   ...requestFor(cases[0], "unknown-project"),
   choice: { client: { projectId: "own" }, part: { projectId: `p_${"a".repeat(26)}` } },
  });
  expect(unknownProject.status).toBe(400);
  expect(jsonOf(unknownProject)).toEqual({ error: "unknown_project", message: "Choose a project for this client." });
  expect(harness.store.writes()).toHaveLength(before);
 });
});
