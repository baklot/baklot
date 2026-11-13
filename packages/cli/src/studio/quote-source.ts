/**
 * The studio quote source (studio-application phase E, DISPATCH-steps-6-12.md section 5, decisions L43 and L51). It prices
 * one candidate for one prepared request. The engine verifies what it returns in its own transactions (quotes.ts).
 *
 * Attested routes (KIE, fal, Oxen, ElevenLabs) take their maximum from the operator-signed tariff for the route's endpoint
 * and model. A tariff that is missing, expired, signed by an untrusted key, or of another capability yields no quote.
 *
 * Atlas prices by `calculate`. The read goes to exactly the destination the quote read names, under the authorization the
 * admission passes in (L48), with the key the process reads for the credential's revision. Its raw response is stored as an
 * owned artifact and its evidence record is written before the quote returns. An estimated answer is returned as a
 * `provider_estimate`, which the admission refuses (L43). A failed read yields no quote.
 */
import { createHash } from "node:crypto";
import type { OperationClass } from "../../../core/src/operation-classes.ts";
import type { ArtifactStore } from "../../../core/src/ports.ts";
import { STUDIO_QUOTE_READS, studioRouteFor, type StudioRoute } from "../../../core/src/provider-endpoints.ts";
import type { SelectionQuote } from "../../../core/src/provider-selection.ts";
import { createOwnedArtifactStore } from "../../../pipeline/src/hosted/artifact-registry-v2.ts";
import { hostedCredentialDocumentId } from "../../../pipeline/src/hosted/credential-identity.ts";
import { operationInputDigest, operationTransportDigest, type OperationTransport } from "../../../pipeline/src/hosted/operation-state.ts";
import { StateConflict, type Json, type StateDatabase } from "../../../pipeline/src/hosted/production-state.ts";
import { TariffRepository, tariffDigest } from "../../../pipeline/src/hosted/tariff-state.ts";
import type { StudioCredentials, StudioPreparedTransport, StudioQuoteSource } from "../../../pipeline/src/hosted/studio/contract.ts";
import { recordStudioQuoteEvidence, STUDIO_QUOTE_EVIDENCE_FORMAT, type StudioQuoteEvidence } from "../../../pipeline/src/hosted/studio/quotes.ts";
import { calculateAtlasUpperBoundCents } from "../../../providers/src/atlas-calculate.ts";

/** The quote input the studio admission passes; contract.ts declares it on StudioQuoteSource. */
type StudioQuoteInput = Parameters<StudioQuoteSource["quote"]>[0];

/** The provider's service capability for each class: a tariff whose capability differs does not price the class. */
const SERVICE_CAPABILITY: Partial<Record<OperationClass, string>> = {
  "shot-still": "image",
  "shot-video": "video",
  "lip-sync": "video",
  "final-voice": "speech",
  score: "music",
  "sound-effect": "sound",
};

/** Micro-USD in one cent of Atlas's upper bound: 1 cent is 10 000 micro-USD. */
const MICROS_PER_CENT = 10_000;

export type StudioFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface StudioQuoteSourceOptions {
  readonly db: StateDatabase;
  readonly accountId: string;
  /** Holds each raw provider response as an owned artifact of the production that asked. */
  readonly store: ArtifactStore;
  readonly tariffs: TariffRepository;
  readonly credentials: StudioCredentials;
  readonly atlas?: { readonly fetch?: StudioFetch | undefined } | undefined;
  readonly clock?: (() => number) | undefined;
}

/** The fields of a prepared Atlas video body that price it, read from the adapter's own JSON. */
interface AtlasVideoBody {
  readonly model: string;
  readonly duration: number;
  readonly sound?: boolean | undefined;
  readonly resolution?: string | undefined;
}

/** An Atlas calculate answer's price, estimate flag and billing basis. */
interface CalculateAnswer {
  readonly priceDollars: number;
  readonly estimated: boolean;
  readonly tokenBilled: boolean;
}

/** The body of a prepared Atlas video request, or null when it names no model or duration. */
function videoBodyOf(text: string): AtlasVideoBody | null {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof json !== "object" || json === null || !("model" in json) || !("duration" in json)) return null;
  const { model, duration } = json;
  if (typeof model !== "string" || typeof duration !== "number") return null;
  const sound = "sound" in json && typeof json.sound === "boolean" ? json.sound : undefined;
  const resolution = "resolution" in json && typeof json.resolution === "string" ? json.resolution : undefined;
  return { model, duration, sound, resolution };
}

/**
 * The calculate input of one prepared request, built field by field from it (L43). A video prices its body's model,
 * duration, sound and resolution. An image prices its model and the adapter's shape. A class with no quote read has none.
 */
function calculateInputOf(operationClass: OperationClass, handle: unknown): Record<string, unknown> | null {
  if (operationClass === "shot-still") {
    if (typeof handle !== "object" || handle === null || !("prepared" in handle)) return null;
    const prepared = handle.prepared;
    if (typeof prepared !== "object" || prepared === null || !("atlasModel" in prepared) || !("shape" in prepared)) return null;
    const { atlasModel, shape } = prepared;
    if (typeof atlasModel !== "string" || typeof shape !== "object" || shape === null) return null;
    return { model: atlasModel, ...shape };
  }
  if (operationClass === "shot-video") {
    if (typeof handle !== "object" || handle === null || !("body" in handle) || typeof handle.body !== "string") return null;
    const body = videoBodyOf(handle.body);
    if (body === null) return null;
    return {
      model: body.model,
      duration: body.duration,
      ...(body.sound === undefined ? {} : { sound: body.sound }),
      ...(body.resolution === undefined ? {} : { resolution: body.resolution }),
    };
  }
  return null;
}

/** The price, estimate flag and billing basis of an Atlas calculate answer, or null when the answer does not state a price. */
function answerOf(text: string): CalculateAnswer | null {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof json !== "object" || json === null || !("data" in json)) return null;
  const data = json.data;
  if (typeof data !== "object" || data === null || !("price" in data)) return null;
  const raw = data.price;
  const priceDollars = typeof raw === "string" ? Number.parseFloat(raw) : raw;
  if (typeof priceDollars !== "number" || !Number.isFinite(priceDollars) || priceDollars < 0) return null;
  const estimated = "estimated" in data && data.estimated === true;
  const tokenBilled = !("token_billed" in data) || data.token_billed !== false;
  return { priceDollars, estimated, tokenBilled };
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function createStudioQuoteSource(options: StudioQuoteSourceOptions): { quote(input: StudioQuoteInput): Promise<SelectionQuote | null> } {
  const clock = options.clock ?? Date.now;
  const fetchFn: StudioFetch = options.atlas?.fetch ?? globalThis.fetch;

  async function attested(input: StudioQuoteInput, route: StudioRoute): Promise<SelectionQuote | null> {
    const signed = await options.db
      .transaction((tx) => options.tariffs.currentInTransaction(tx, route.endpointId, input.candidate.model))
      .catch((error: unknown) => {
        if (error instanceof StateConflict) return null;
        throw error;
      });
    if (signed === null || signed.statement.capability !== SERVICE_CAPABILITY[input.operationClass]) return null;
    return {
      provider: input.candidate.provider,
      model: input.candidate.model,
      ref: tariffDigest(signed),
      accountId: input.accountId,
      maximumMicroUsd: signed.statement.maximumMicros,
      source: "attested",
      current: true,
    };
  }

  async function atlas(
    input: StudioQuoteInput,
    prepared: StudioPreparedTransport,
    authorize: (transport: OperationTransport) => Promise<void>,
    route: StudioRoute,
    read: { readonly method: "POST"; readonly endpointId: string; readonly url: string },
  ): Promise<SelectionQuote | null> {
    const calculated = calculateInputOf(input.operationClass, prepared.handle);
    if (calculated === null) return null;
    const body = JSON.stringify(calculated);
    const transport: OperationTransport = { endpointId: read.endpointId, url: read.url, method: read.method, bodyDigest: sha256Hex(body) };
    // A refusal here is an authorization failure and propagates: it is not a missing quote.
    await authorize(transport);
    const record = await options.db.get<{ schema: number; revision: number; state: string }>(`providerCredentials/${hostedCredentialDocumentId(options.accountId, input.candidate.provider)}`);
    if (record === null || record.schema !== 1 || record.state !== "active") return null;
    // The read holds its own claim (E-L52): the key is released only for this provider and revision.
    const claim = { state: "held" as const, provider: input.candidate.provider, credentialRevision: record.revision };
    const apiKey = await options.credentials.forRead(input.candidate.provider, record.revision, { kind: "quote", claim });
    if (apiKey === null) return null;
    const response = await fetchFn(read.url, {
      method: read.method,
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "User-Agent": "backlot" },
      body,
    }).catch(() => null);
    if (response === null || !response.ok) return null;
    const text = await response.text();
    const answer = answerOf(text);
    if (answer === null) return null;

    const estimatedCents = Math.round(answer.priceDollars * 100 * 1000) / 1000;
    const maximumMicros = calculateAtlasUpperBoundCents(estimatedCents, answer.tokenBilled) * MICROS_PER_CENT;
    const owned = createOwnedArtifactStore({
      accountId: options.accountId,
      source: { productionId: input.productionId, unitId: input.actionId, operation: "atlas-calculate" },
      state: options.db,
      store: options.store,
    });
    const stored = await owned.put(new TextEncoder().encode(text), "application/json");
    const evidence: StudioQuoteEvidence = {
      format: STUDIO_QUOTE_EVIDENCE_FORMAT,
      accountId: options.accountId,
      productionId: input.productionId,
      actionId: input.actionId,
      provider: input.candidate.provider,
      model: input.candidate.model,
      endpointId: route.endpointId,
      requestDigest: operationInputDigest(input.request as unknown as Json),
      transportDigest: operationTransportDigest(prepared.transport),
      // The body was built from JSON and is read back as the same JSON, so it is a Json value.
      input: JSON.parse(body) as Json,
      responseDigest: stored.digest,
      estimated: answer.estimated,
      priceMicros: Math.round(answer.priceDollars * 1_000_000),
      maximumMicros,
      observedAtMs: clock(),
    };
    const ref = await recordStudioQuoteEvidence(options.db, evidence);
    return {
      provider: input.candidate.provider,
      model: input.candidate.model,
      ref,
      accountId: options.accountId,
      maximumMicroUsd: maximumMicros,
      source: answer.estimated ? "provider_estimate" : "provider_quote",
      current: true,
    };
  }

  return {
    async quote(input: StudioQuoteInput): Promise<SelectionQuote | null> {
      if (input.accountId !== options.accountId) throw new StateConflict("the quote source serves another account");
      const { prepared, authorize } = input;
      if (prepared === undefined || authorize === undefined) throw new Error("a studio quote needs the prepared request and its authorization");
      const route = studioRouteFor(input.candidate.provider, input.operationClass);
      if (route === null) return null;
      const read = STUDIO_QUOTE_READS[input.candidate.provider];
      if (read === undefined) return attested(input, route);
      return atlas(input, prepared, authorize, route, read);
    },
  };
}
