import { describe, expect, test } from "bun:test";
import type { CatalogEntry, Fact } from "../../../core/src/provider-catalog-entry.ts";
import { MODEL_CAPABILITIES } from "../../../core/src/provider-catalog-entry.ts";
import { studioRouteFor } from "../../../core/src/provider-endpoints.ts";
import { quoteFromRate } from "../../../cli/src/studio/quote-source.ts";
import { reservationPath, type Reservation } from "../../src/hosted/budget-state.ts";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { currentHostedOperationId, hostedOperationPath, operationInputDigest, type ProviderOperation } from "../../src/hosted/operation-state.ts";
import { hostedActionPath, type Json } from "../../src/hosted/production-state.ts";
import { loadProviderCatalog, type ProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import type { StudioMediaRequest, StudioMediaTransport, StudioPerson, StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { loadStudioBindingState } from "../../src/hosted/studio/controller.ts";
import { advanceStudioMediaJob, type StudioMediaRuntime } from "../../src/hosted/studio/media-jobs.ts";
import { advanceStudioProduction } from "../../src/hosted/studio/production-work.ts";
import { studioClassCeiling } from "../../src/hosted/studio/spend.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import type { StudioStageContext } from "../../src/hosted/studio/stages/generic.ts";
import { STUDIO_STAGE_MODULES } from "../../src/hosted/studio/stages/index.ts";
import { ACCOUNT, ADDRESS, MemoryArtifacts, person } from "./fixtures/produce-flow.ts";
import { DEPS, WORK, type World } from "./fixtures/l-prod-world.ts";
import { acceptAudioInputs, audioWorld, finishMediaAction, mediaPayloadOf, noteAudioStage, pressSendBack } from "./fixtures/l-prod-audio-world.ts";

type Stage = "voice" | "score" | "sound";
const STAGES: readonly Stage[] = ["voice", "score", "sound"];
const CLASS = { voice: "final-voice", score: "score", sound: "sound-effect" } as const;
/** A cap that holds any one operation of the sourced rates. The printed ceiling is this for each operation the call starts. */
const CAP = 5_000_000;
const ANCHOR: Record<Stage, Record<string, Json> | null> = { voice: { kind: "time", ms: 0, sourceCueId: "l1" }, score: null, sound: null };

const fact = <T>(value: T): Fact<T> => ({ value, source: { kind: "measurement", observedAt: "2026-11-16T00:00:00Z" } });

/**
 * The real catalog's entry of each route the audio classes take, with a sourced rate and every capability the unit needs: the real
 * catalog sources no per-second rate for sound effects and no voice settings for any speech model, so against it these jobs hold at quote.
 */
function audioCatalog(): ProviderCatalog {
  const real = loadProviderCatalog();
  const rates: Record<string, CatalogEntry["quoteRate"]> = {
    "elevenLabs/eleven_v4": fact({ unit: "per_1k_characters" as const, amountMicroUsd: 80_000, tier: "test" }),
    "kie/suno/v6": fact({ unit: "per_request" as const, amountMicroUsd: 60_000, tier: "test" }),
    "elevenLabs/eleven_text_to_sound_v2": fact({ unit: "per_second_output" as const, amountMicroUsd: 20_000, tier: "test" }),
  };
  const entries = Object.entries(rates).map(([key, quoteRate]): CatalogEntry => {
    const [provider, ...rest] = key.split("/");
    const entry = real.entry(provider!, rest.join("/"));
    if (entry === undefined) throw new Error(`the real catalog has no ${key}`);
    return { ...entry, quoteRate, capabilities: Object.fromEntries(MODEL_CAPABILITIES.map((name) => [name, fact(true)])) as CatalogEntry["capabilities"] };
  });
  return { revision: real.revision, entries, entry: (provider, model) => entries.find((item) => item.provider === provider && item.model === model), forClass: (operationClass) => entries.filter((item) => item.operationClasses.includes(operationClass)) };
}

async function contextOf(world: World, stageId: Stage, viewer: StudioPerson = person(ACCOUNT)): Promise<StudioStageContext> {
  return {
    rt: world.rt, address: ADDRESS, person: viewer, reads: { release: world.release, agentGrants: [] }, definition: loadStudioStageRegistry().byId[stageId],
    artifacts: [], primary: null, binding: await loadStudioBindingState(world.db, ADDRESS, world.release), placement: null, effective: null, madeBy: null,
  };
}

async function setCaps(world: World, caps: Readonly<Record<string, number>>): Promise<void> {
  await world.db.transaction(async (tx) => {
    const settings = await tx.get<{ readonly revision: number; readonly classes: Record<string, unknown> }>(operationClassSettingsPath(ACCOUNT));
    const providers = ["elevenLabs", "kie"];
    const present = await Promise.all(providers.map(async (provider) => (await tx.get(`providerCredentials/${hostedCredentialDocumentId(ACCOUNT, provider)}`)) !== null));
    const classes = { ...(settings?.classes ?? {}), ...Object.fromEntries(Object.entries(caps).map(([name, cap]) => [name, { maxOperationMicroUsd: cap }])) };
    tx.set(operationClassSettingsPath(ACCOUNT), { schemaVersion: 1, revision: (settings?.revision ?? 0) + 1, classes } as unknown as Json);
    providers.forEach((provider, index) => {
      if (!present[index]) tx.create(`providerCredentials/${hostedCredentialDocumentId(ACCOUNT, provider)}`, { schema: 1, revision: 1, state: "active" });
    });
  });
}

const step = (world: World) => advanceStudioProduction(world.rt, ADDRESS, WORK, DEPS);

/** F3 with the audio stages' inputs accepted and every line, cue and bed made once, the keys and the audio caps set. Nothing is noted yet. */
async function madeWorld(): Promise<World> {
  const world = await audioWorld({ sound: true });
  const rt: StudioRuntime = { ...world.rt, catalog: audioCatalog().entries };
  const armed: World = { ...world, rt };
  await setCaps(armed, { "final-voice": CAP, score: CAP, "sound-effect": CAP });
  await acceptAudioInputs(armed);
  for (let turn = 0; turn < 8; turn += 1) {
    const stepped = await step(armed);
    if (stepped.enqueued[0] === undefined) break;
    await finishMediaAction(armed, stepped.enqueued[0]);
  }
  return armed;
}

/** The vendors are fakes; the quote is the real arithmetic over the catalog's sourced rate, and admission, reservation and the ledger are the real ones. */
function mediaRuntime(world: World): StudioMediaRuntime {
  const catalog = audioCatalog();
  const transport: StudioMediaTransport = {
    async prepare(request) {
      if (!("kind" in request)) throw new Error("a shot request in an audio test");
      const route = studioRouteFor(request.provider, request.operationClass);
      if (route === null) throw new Error(`no route for ${request.provider}`);
      return { operationClass: request.operationClass, transport: { endpointId: route.endpointId, url: "https://vendor.test.invalid/submit", method: "POST", bodyDigest: operationInputDigest(request as unknown as Json) }, handle: request };
    },
    async send(prepared) {
      const request = prepared.handle as StudioMediaRequest;
      return { providerJobId: null, result: { bytes: new TextEncoder().encode(`result:${request.operationClass}:${request.model}`), mediaType: "audio/wav" } };
    },
  };
  return {
    release: world.release, transport, artifacts: new MemoryArtifacts(), credentials: { forOperation: async () => "test-key", forRead: async () => "test-key" }, pricing: { trustedTariffKeys: {}, quoteMaxAgeMs: null }, catalog: () => catalog,
    quotes: {
      async quote({ candidate, request }) {
        if (!("kind" in request)) throw new Error("a shot quote in an audio test");
        const entry = catalog.entry(candidate.provider, candidate.model);
        const maximum = entry === undefined ? null : quoteFromRate(entry, request);
        if (maximum === null) return null;
        return { ...candidate, accountId: ACCOUNT, ref: `${candidate.provider}/${candidate.model}`, maximumMicroUsd: maximum, source: "provider_facts", current: true };
      },
    },
    maxClockSkewMs: 0, workerId: "audio-spend-test", leaseMs: 60_000, clock: () => Date.now(), measuredDuration: async () => 8,
    downloadMedia: async () => { throw new Error("this fake does not download"); },
  };
}

interface Started { readonly operationClass: string; readonly unit: string; readonly held: string | null; readonly maximumMicros: number | null }

/** Every make the driver queues, each run through the real media job: what admission reserved for it, or why it held first. */
async function startedByDriver(world: World): Promise<readonly Started[]> {
  const runtime = mediaRuntime(world);
  const started: Started[] = [];
  for (let turn = 0; turn < 12; turn += 1) {
    const actionId = (await step(world)).enqueued[0];
    if (actionId === undefined) break;
    const payload = await mediaPayloadOf(world, actionId);
    let advanced = await advanceStudioMediaJob(world.db, ADDRESS, actionId, runtime);
    for (let again = 0; again < 8 && advanced.kind !== "finished" && advanced.kind !== "held"; again += 1) advanced = await advanceStudioMediaJob(world.db, ADDRESS, actionId, runtime);
    const operation = await world.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, await currentHostedOperationId(world.db, ACCOUNT, ADDRESS.productionId, payload.logicalStepId)));
    const unit = `${payload.unit.kind}/${payload.unit.id}`;
    if (operation === null) {
      const result = (await world.db.get<{ readonly result: { readonly reason?: string; readonly detail?: string } | null }>(hostedActionPath(ACCOUNT, actionId)))?.result;
      started.push({ operationClass: payload.operationClass, unit, held: `${result?.reason ?? "held"}: ${result?.detail ?? ""}`, maximumMicros: null });
      expect(advanced.kind).toBe("held");
      continue;
    }
    const reservation = await world.db.get<Reservation>(reservationPath(ACCOUNT, operation.id));
    expect(reservation?.maximumMicros).toBe(operation.maximumMicros);
    started.push({ operationClass: payload.operationClass, unit, held: null, maximumMicros: operation.maximumMicros });
  }
  return started;
}

describe("P5: the price printed before a Send back covers what admission reserves when it is pressed", () => {
  for (const stage of STAGES) {
    test(`${stage}: one enumerated item for each reservation the driver then makes, and the ceiling covers their sum`, async () => {
      const world = await madeWorld();
      expect(await STUDIO_STAGE_MODULES[stage].starts!(await contextOf(world, stage), "send_back", null)).toEqual([]);
      await noteAudioStage(world, stage, ANCHOR[stage], "Again, please.");
      const items = await STUDIO_STAGE_MODULES[stage].starts!(await contextOf(world, stage), "send_back", null);
      expect(items.length).toBeGreaterThan(0);
      expect(items.every((item) => item.operationClass === CLASS[stage] && item.stageId === stage)).toBe(true);
      const ceiling = await studioClassCeiling(world.rt, ADDRESS, items);
      if (ceiling.kind !== "priced") throw new Error(`the ceiling is ${JSON.stringify(ceiling)}`);
      await pressSendBack(world, stage);
      const started = await startedByDriver(world);
      expect(started.map((entry) => entry.operationClass)).toEqual(items.map((item) => item.operationClass));
      expect(started.filter((entry) => entry.held !== null)).toEqual([]);
      const total = started.reduce((sum, entry) => sum + entry.maximumMicros!, 0);
      expect(total).toBeGreaterThan(0);
      expect(total).toBeLessThanOrEqual(ceiling.maximumMicros);
      expect(ceiling.maximumMicros).toBe(CAP * items.length);
      for (const entry of started) expect(entry.maximumMicros).toBeLessThanOrEqual(CAP);
    });
  }

  test("a note pinned to nothing starts every unit of the stage, and the driver reserves for each", async () => {
    const world = await madeWorld();
    await noteAudioStage(world, "sound", null, "Softer.");
    const items = await STUDIO_STAGE_MODULES.sound.starts!(await contextOf(world, "sound"), "send_back", null);
    await pressSendBack(world, "sound");
    expect((await startedByDriver(world)).map((entry) => entry.operationClass)).toEqual(items.map((item) => item.operationClass));
  });

  test("Accept and a Send back with no note start nothing: the enumerator is empty and the driver reserves nothing", async () => {
    const world = await madeWorld();
    for (const stage of STAGES) {
      expect(await STUDIO_STAGE_MODULES[stage].starts!(await contextOf(world, stage), "accept", null)).toEqual([]);
      expect(await STUDIO_STAGE_MODULES[stage].starts!(await contextOf(world, stage), "send_back", null)).toEqual([]);
    }
    expect(await startedByDriver(world)).toEqual([]);
  });

  test("without a cap the ceiling is held, not free, and admission holds the same work", async () => {
    const world = await madeWorld();
    await noteAudioStage(world, "voice", ANCHOR.voice, "Again, please.");
    await setCaps(world, { "final-voice": 0 });
    await world.db.transaction(async (tx) => {
      const settings = await tx.get<{ readonly revision: number; readonly classes: Record<string, unknown> }>(operationClassSettingsPath(ACCOUNT));
      const { "final-voice": _dropped, ...classes } = settings!.classes;
      tx.set(operationClassSettingsPath(ACCOUNT), { schemaVersion: 1, revision: settings!.revision + 1, classes } as unknown as Json);
    });
    const items = await STUDIO_STAGE_MODULES.voice.starts!(await contextOf(world, "voice"), "send_back", null);
    expect(await studioClassCeiling(world.rt, ADDRESS, items)).toMatchObject({ kind: "held", reason: "spend_refused" });
    await pressSendBack(world, "voice");
    const started = await startedByDriver(world);
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ operationClass: "final-voice", maximumMicros: null });
    expect(started[0]!.held).not.toBeNull();
  });
});
