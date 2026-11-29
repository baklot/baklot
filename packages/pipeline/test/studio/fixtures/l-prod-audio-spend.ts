/**
 * The real media job over fakes, for the audio classes: the real catalog's routes with a sourced rate, the real quote arithmetic over it, and
 * admission, reservation and the ledger as they are. Vendors are fakes that return a file. The driver's jobs are run through it one by one.
 */
import type { CatalogEntry, Fact } from "../../../../core/src/provider-catalog-entry.ts";
import { MODEL_CAPABILITIES } from "../../../../core/src/provider-catalog-entry.ts";
import { studioRouteFor } from "../../../../core/src/provider-endpoints.ts";
import { quoteFromRate } from "../../../../cli/src/studio/quote-source.ts";
import { reservationPath, type Reservation } from "../../../src/hosted/budget-state.ts";
import { hostedCredentialDocumentId } from "../../../src/hosted/credential-identity.ts";
import { operationClassSettingsPath } from "../../../src/hosted/operation-class-settings.ts";
import { currentHostedOperationId, hostedOperationPath, operationInputDigest, type ProviderOperation } from "../../../src/hosted/operation-state.ts";
import { hostedActionPath, type Json } from "../../../src/hosted/production-state.ts";
import { loadProviderCatalog, type ProviderCatalog } from "../../../src/hosted/provider-catalog.ts";
import type { StudioMediaRequest, StudioMediaTransport } from "../../../src/hosted/studio/contract.ts";
import { advanceStudioMediaJob, type StudioMediaRuntime } from "../../../src/hosted/studio/media-jobs.ts";
import { advanceStudioProduction } from "../../../src/hosted/studio/production-work.ts";
import { ACCOUNT, ADDRESS, MemoryArtifacts } from "./produce-flow.ts";
import { DEPS, WORK, type World } from "./l-prod-world.ts";
import { mediaPayloadOf } from "./l-prod-audio-world.ts";

import { expect } from "bun:test";

const fact = <T>(value: T): Fact<T> => ({ value, source: { kind: "measurement", observedAt: "2026-11-16T00:00:00Z" } });

/**
 * The real catalog's entry of each route the audio classes take, with a sourced rate and every capability the unit needs: the real
 * catalog sources no per-second rate for sound effects and no voice settings for any speech model, so against it these jobs hold at quote.
 */
export function audioCatalog(): ProviderCatalog {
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

export async function setCaps(world: World, caps: Readonly<Record<string, number>>): Promise<void> {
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

export const step = (world: World) => advanceStudioProduction(world.rt, ADDRESS, WORK, DEPS);

/** The vendors are fakes; the quote is the real arithmetic over the catalog's sourced rate, and admission, reservation and the ledger are the real ones. */
export function mediaRuntime(world: World): StudioMediaRuntime {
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

export interface Started { readonly operationClass: string; readonly unit: string; readonly held: string | null; readonly maximumMicros: number | null }

/** Every make the driver queues, each run through the real media job: what admission reserved for it, or why it held first. */
export async function startedByDriver(world: World): Promise<readonly Started[]> {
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

