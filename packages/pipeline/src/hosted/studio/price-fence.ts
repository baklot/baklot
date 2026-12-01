import { hostedProductionPath, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { productionBudgetPath, stationBudgetPath } from "../budget-state.ts";
import { operationClassSettingsPath } from "../operation-class-settings.ts";
import { creativeStationSchema } from "../../../../core/src/studio/common.ts";
import { PROVIDER_RECORDS } from "../../../../core/src/provider-records.ts";
import { hostedCredentialDocumentId } from "../credential-identity.ts";
import { providerProbePath } from "./probe-record.ts";
import { agentExecutorPath } from "./agent-records.ts";
import { studioDigest, type StudioRuntime } from "./contract.ts";
import type { StudioAddress, StudioReader } from "./controller-core.ts";
import { StudioStageCallRefused } from "./stage-calls.ts";
import type { StudioCallCeiling } from "./starts.ts";
import type { StudioPricedItem } from "./ceiling-types.ts";

/**
 * The stored settings a stage call's price stands on: the account's per-operation caps, the production's spending limit, every
 * station's spending limit (a station with less room than the caps imply lowers the printed amount) and who runs the agent
 * work. Spending itself is not in it (the printed price already moves with the room that is left). A call reads it with the
 * view it was shown and again where it commits, so a cap or limit moved in another tab between the two refuses the call.
 *
 * The fence tells the person the price moved. What stops the work from costing more than was shown is the call budget the
 * confirmed amount is recorded as (`call-budget.ts`), which admission counts down.
 */
export async function studioPriceFence(reader: StudioReader, address: StudioAddress): Promise<string> {
  const [caps, budget, executor, stations, credentials] = await Promise.all([
    reader.get<unknown>(operationClassSettingsPath(address.accountId)),
    reader.get<{ readonly limitMicros?: unknown } | null>(productionBudgetPath(address.accountId, address.productionId)),
    reader.get<unknown>(agentExecutorPath(address.accountId)),
    Promise.all(creativeStationSchema.options.map(async (stationId) => {
      const station = await reader.get<{ readonly limitMicros?: unknown } | null>(stationBudgetPath(address.accountId, address.productionId, stationId));
      return [stationId, station?.limitMicros ?? null] as const;
    })),
    Promise.all(Object.keys(PROVIDER_RECORDS).sort().map(async (provider) => {
      const credential = await reader.get<{ readonly schema?: unknown; readonly revision?: unknown; readonly state?: unknown } | null>(`providerCredentials/${hostedCredentialDocumentId(address.accountId, provider)}`);
      const probe = await reader.get<{ readonly credentialRevision?: unknown; readonly result?: unknown } | null>(providerProbePath(address.accountId, provider));
      return [provider, credential?.schema ?? null, credential?.revision ?? null, credential?.state ?? null, probe?.credentialRevision ?? null, probe?.result ?? null] as const;
    })),
  ]);
  return studioDigest({ caps, limit: budget?.limitMicros ?? null, executor, stations: stations.filter(([, limit]) => limit !== null), credentials });
}

/**
 * Whether a decision would start paid work whose price its recorder was not shown: the owner's own preview could not bound it
 * (`"unbounded"`), which is refused (`price_unconfirmed`). A member's decision is covered by the owner's confirmation (decision-price.ts).
 */
export function studioDecisionPriceUnconfirmed(input: { readonly shown: StudioCallCeiling }): boolean {
  return input.shown === "unbounded";
}

/** Where a prepared decision keeps the price it was prepared under, until its passkey step records it. */
export function studioPriceFencePath(address: StudioAddress, challengeId: string): string {
  return `${hostedProductionPath(address.accountId, address.productionId)}/priceFences/${challengeId}`;
}

/**
 * What a member's decision stands on when it starts paid work: the owner's confirmed price for this stage and call (decision-price.ts),
 * which the recording spends. A decision that starts no paid work is `free`. A member's prepared price with neither was prepared before
 * the owner confirmed first, and is refused where it is recorded.
 */
export type StudioPreparedConsumes =
  | { readonly kind: "owner_price"; readonly stageId: string; readonly call: "accept" | "send_back" | "choose"; readonly whatDigest: string; readonly round: string | null; readonly notesDigest?: string }
  | { readonly kind: "free" };

/** The price a decision was prepared under: the fence of the settings it stood on, and the amount the person was shown (null where none was). */
export interface StudioPreparedPrice {
  readonly fence: string;
  readonly ceilingMicros: StudioCallCeiling;
  readonly round?: string | null;
  readonly items?: readonly StudioPricedItem[];
  readonly consumes?: StudioPreparedConsumes;
}

/** The record a decision's preparation writes, in the transaction that creates its challenge. */
export function studioPreparedPriceWrite(address: StudioAddress, challengeId: string, price: StudioPreparedPrice): { readonly path: string; readonly value: StudioPreparedPrice & { readonly format: "studio-price-fence-v1" } } {
  return { path: studioPriceFencePath(address, challengeId), value: { format: "studio-price-fence-v1", ...price } };
}

/** Refuses with `price_changed` when the settings the price stands on moved since the fence was taken. */
export async function assertStudioPriceFence(reader: StudioReader, address: StudioAddress, fence: string): Promise<void> {
  if (await studioPriceFence(reader, address) !== fence) throw new StudioStageCallRefused("price_changed", "the price this call showed has changed");
}

/** Recompute the shown ceiling using the same transaction that records the confirmation. */
export async function assertStudioPriceCeiling(tx: StateTransaction, rt: StudioRuntime, address: StudioAddress, items: readonly StudioPricedItem[], ceiling: number): Promise<void> {
  const db: StateDatabase = {
    get: tx.get.bind(tx),
    transaction: (body) => body(tx),
    listActions: async () => { throw new Error("actions are unavailable in a price transaction"); },
  };
  // Starts imports the price fence through the stage view.
  const { studioItemsCeilingMicros } = await import("./starts.ts");
  const operations = items.map(({ stageId, operationClass, subject, quantity, attempts }) => ({
    stageId, operationClass, quantity, attempts, ...(subject === null ? {} : { subject }),
  }));
  if (await studioItemsCeilingMicros({ ...rt, db }, address, operations) !== ceiling) {
    throw new StudioStageCallRefused("price_changed", "the price this call showed has changed");
  }
}

function consumesOf(value: unknown): StudioPreparedConsumes | undefined {
  const item = value as { readonly kind?: unknown; readonly stageId?: unknown; readonly call?: unknown; readonly whatDigest?: unknown; readonly round?: unknown; readonly notesDigest?: unknown } | null;
  if (item === null || typeof item !== "object") return undefined;
  if (item.kind === "free") return { kind: "free" };
  if (item.kind === "owner_price" && typeof item.stageId === "string" && typeof item.whatDigest === "string" && (item.round === null || typeof item.round === "string") && (item.call === "accept" || item.call === "send_back" || item.call === "choose")) {
    return { kind: "owner_price", stageId: item.stageId, call: item.call, whatDigest: item.whatDigest, round: item.round, ...(typeof item.notesDigest === "string" ? { notesDigest: item.notesDigest } : {}) };
  }
  return undefined;
}

/** The price a decision was prepared under, to be checked where its passkey step records it. Null when none was kept. */
export async function readStudioPreparedPrice(reader: StudioReader, address: StudioAddress, challengeId: string): Promise<StudioPreparedPrice | null> {
  const stored = await reader.get<{ readonly format: string; readonly fence: string; readonly ceilingMicros?: number | "unbounded" | null; readonly consumes?: unknown; readonly round?: unknown; readonly items?: readonly StudioPricedItem[] } | null>(studioPriceFencePath(address, challengeId));
  if (stored?.format !== "studio-price-fence-v1" || typeof stored.fence !== "string") return null;
  const consumes = consumesOf(stored.consumes);
  return {
    fence: stored.fence,
    ceilingMicros: stored.ceilingMicros === "unbounded" ? "unbounded" : typeof stored.ceilingMicros === "number" && Number.isSafeInteger(stored.ceilingMicros) && stored.ceilingMicros >= 0 ? stored.ceilingMicros : null,
    ...(stored.round === null || typeof stored.round === "string" ? { round: stored.round } : {}),
    ...(Array.isArray(stored.items) ? { items: stored.items } : {}),
    ...(consumes === undefined ? {} : { consumes }),
  };
}
