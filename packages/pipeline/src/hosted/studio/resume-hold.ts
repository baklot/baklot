import { hostedProductionPath, StateConflict, type StateTransaction } from "../production-state.ts";
import type { StudioPerson } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { readStudioArchived } from "./production-listing.ts";

export const STUDIO_RESUME_HOLD_FORMAT = "studio-resume-hold-v1";

export type StudioResumeHold = {
  readonly format: typeof STUDIO_RESUME_HOLD_FORMAT;
  readonly holdId: string;
  readonly archivedAt: string;
  readonly archivedBy: StudioPerson;
  readonly source: { readonly kind: "archive_act"; readonly id: string } | { readonly kind: "legacy_archive_entry" };
} & (
  | { readonly state: "held" }
  | { readonly state: "released"; readonly release: { readonly previewDigest: string; readonly at: string; readonly by: StudioPerson }; readonly wake: "pending" | "done" }
);

export interface StudioWorkFence {
  readonly state: "active" | "archived" | "paused";
  /** Null identifies a production with no hold history. */
  readonly epoch: string | null;
}

export interface StudioResumeItem {
  readonly id: string;
  readonly kind: "agent" | "renderer" | "continuation" | "gate" | "study";
  readonly label: string;
  readonly availability: "ready" | "waiting" | "blocked";
  readonly cost: "no_studio_charge" | "external" | "priced_at_start";
}

export type StudioResumeRefusalCode = "archived" | "not_paused" | "hold_changed" | "preview_changed" | "budget_unavailable" | "unresolved_work";
export interface StudioResumeView {
  readonly productionId: string;
  readonly title: string;
  readonly holdId: string;
  readonly previewDigest: string;
  readonly items: readonly StudioResumeItem[];
  readonly budget: { readonly spentMicros: number; readonly reservedMicros: number; readonly remainingMicros: number };
  readonly refusal: { readonly code: StudioResumeRefusalCode; readonly message: string } | null;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const digest = /^sha256:[0-9a-f]{64}$/;
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const timestamp = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
function person(value: unknown, accountId: string): value is StudioPerson {
  return object(value) && Object.keys(value).sort().join(",") === "accountId,kind" && value.kind === "person" && value.accountId === accountId;
}

export function studioResumeHoldPath(address: StudioAddress): string {
  return `${hostedProductionPath(address.accountId, address.productionId)}/studioWork/resumeHold`;
}

/** Invalid persisted pause metadata is never treated as permission to work. */
export async function readStudioResumeHold(reader: Pick<StateTransaction, "get">, address: StudioAddress): Promise<StudioResumeHold | null> {
  const value = await reader.get<unknown>(studioResumeHoldPath(address));
  if (value === null) return null;
  if (!object(value) || value.format !== STUDIO_RESUME_HOLD_FORMAT || typeof value.holdId !== "string" || !uuid.test(value.holdId)
    || !timestamp(value.archivedAt) || !person(value.archivedBy, address.accountId) || !object(value.source)
    || (value.source.kind === "legacy_archive_entry"
      ? Object.keys(value.source).join(",") !== "kind"
      : value.source.kind !== "archive_act" || Object.keys(value.source).sort().join(",") !== "id,kind"
        || typeof value.source.id !== "string" || value.source.id.length === 0 || Buffer.byteLength(value.source.id, "utf8") > 500)
    || (value.state === "held"
      ? Object.keys(value).sort().join(",") !== "archivedAt,archivedBy,format,holdId,source,state"
      : value.state !== "released" || Object.keys(value).sort().join(",") !== "archivedAt,archivedBy,format,holdId,release,source,state,wake"
        || !object(value.release) || Object.keys(value.release).sort().join(",") !== "at,by,previewDigest"
        || typeof value.release.previewDigest !== "string" || !digest.test(value.release.previewDigest)
        || !timestamp(value.release.at) || !person(value.release.by, address.accountId) || (value.wake !== "pending" && value.wake !== "done"))) {
    throw new StateConflict("invalid studio resume hold");
  }
  return value as StudioResumeHold;
}

/** Call within the committing transaction, before any writes, to authorize work. */
export async function readStudioWorkFence(reader: Pick<StateTransaction, "get">, address: StudioAddress): Promise<StudioWorkFence> {
  const [archived, hold] = await Promise.all([readStudioArchived(reader, address.accountId), readStudioResumeHold(reader, address)]);
  const entry = archived.get(address.productionId);
  if (entry !== undefined) {
    if (entry.holdId !== undefined && (hold === null || hold.state !== "held" || hold.holdId !== entry.holdId
      || hold.source.kind !== "archive_act" || hold.archivedAt !== entry.archivedAt || hold.archivedBy.accountId !== entry.archivedBy.accountId)) {
      throw new StateConflict("studio archive hold mismatch");
    }
    return { state: "archived", epoch: hold?.holdId ?? null };
  }
  return { state: hold?.state === "held" ? "paused" : "active", epoch: hold?.holdId ?? null };
}

export class StudioWorkStopped extends StateConflict {
  constructor(readonly fence: StudioWorkFence) {
    super(fence.state === "paused" ? "production_paused" : fence.state === "archived" ? "production_archived" : "work_epoch_changed");
    this.name = "StudioWorkStopped";
  }
}

/** When expectedEpoch is supplied, including null, stale asynchronous work cannot cross a later hold. */
export async function assertStudioWorkActive(tx: Pick<StateTransaction, "get">, address: StudioAddress, expectedEpoch?: string | null): Promise<StudioWorkFence> {
  const fence = await readStudioWorkFence(tx, address);
  if (fence.state !== "active" || (expectedEpoch !== undefined && fence.epoch !== expectedEpoch)) throw new StudioWorkStopped(fence);
  return fence;
}
