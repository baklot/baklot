import type { DeliveryWorkHead } from "../../../../../core/src/studio/delivery-work.ts";
import { hostedProductionPath, StateConflict, type Production, type StateTransaction } from "../../production-state.ts";
import { canonicalStateJson } from "../../state-values.ts";
import { studioDigest, type StudioRuntime } from "../contract.ts";
import type { StudioAddress } from "../controller-core.ts";
import { isStudioState } from "../kind.ts";
import { isImportedState } from "../imported-kind.ts";
import { readStudioResumeHold, StudioWorkStopped, type StudioResumeItem } from "../resume-hold.ts";
import { studioMastersStart } from "./masters.ts";
import { studioPackageStart } from "./package.ts";
import { advanceStudioDeliveryWork, readLatestStudioDeliveryWork, studioDeliveryLaunchInFlight, type StudioResumeDelivery } from "./work.ts";

export interface StudioDeliveryResumeRecord {
  readonly format: "studio-delivery-resume-v1";
  readonly holdId: string;
  readonly previewDigest: string;
  readonly entries: readonly StudioResumeDelivery[];
}

export function studioDeliveryResumePath(address: StudioAddress, holdId: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(holdId)) throw new StateConflict("invalid resume hold id");
  return `${hostedProductionPath(address.accountId, address.productionId)}/deliveryWork/resume-${holdId}`;
}

export interface StudioDeliveryContinuation {
  readonly entries: readonly StudioResumeDelivery[];
  readonly rows: readonly { readonly stageId: "master-spec" | "package"; readonly item: StudioResumeItem }[];
  /** The head and record contents also bind the preview, even when their state changes without changing a work id. */
  readonly evidenceDigest: string;
  revalidate(tx: StateTransaction): Promise<boolean>;
}

/** Capture the work head and its records before the snapshot transaction, then fence the exact values it used. */
export async function prepareStudioDeliveryContinuation(rt: StudioRuntime, address: StudioAddress): Promise<StudioDeliveryContinuation> {
  const productionPath = hostedProductionPath(address.accountId, address.productionId);
  const headPath = `${productionPath}/deliveryWork/head`;
  const [head, production] = await Promise.all([rt.db.get<DeliveryWorkHead>(headPath), rt.db.get<Production>(productionPath)]);
  const eligible = production !== null && !isImportedState(production.state) && isStudioState(production.state);
  const entries: StudioResumeDelivery[] = [];
  const rows: { stageId: "master-spec" | "package"; item: StudioResumeItem }[] = [];
  const records: { path: string; value: unknown }[] = [];
  for (const kind of ["masters", "package"] as const) {
    const candidate = eligible ? await (kind === "masters" ? studioMastersStart : studioPackageStart)(rt, address) : null;
    const previous = await readLatestStudioDeliveryWork(rt.db, address, kind);
    const id = head?.latest[kind] ?? null;
    if (id !== (previous?.workId ?? null)) throw new StateConflict("resume snapshot moved");
    if (id !== null) {
      const path = `${headPath}/records/${id}`;
      const value = await rt.db.get<unknown>(path);
      if (canonicalStateJson(value) !== canonicalStateJson(previous)) throw new StateConflict("resume snapshot moved");
      records.push({ path, value });
    }
    if (candidate === null) continue;
    const same = previous?.inputDigest === candidate.inputDigest;
    const blocked = same && previous.state === "failed";
    const stageId = kind === "masters" ? "master-spec" : "package";
    rows.push({ stageId, item: { id: `delivery:${kind}`, kind: "continuation",
      label: kind === "masters" ? "Master format: make the masters" : "Handoff: pack the handoff",
      availability: blocked ? "blocked" : "ready", cost: "no_studio_charge" } });
    if (!blocked) entries.push({ kind, inputDigest: candidate.inputDigest,
      prior: same && (previous.state === "queued" || previous.state === "running" || previous.state === "superseded") ? previous.workId : null });
  }
  if (canonicalStateJson(await rt.db.get(headPath)) !== canonicalStateJson(head)) throw new StateConflict("resume snapshot moved");
  const evidenceDigest = studioDigest({ head, records });
  return {
    entries, rows, evidenceDigest,
    async revalidate(tx) {
      if (canonicalStateJson(await tx.get(headPath)) !== canonicalStateJson(head)) return false;
      for (const record of records) if (canonicalStateJson(await tx.get(record.path)) !== canonicalStateJson(record.value)) return false;
      return true;
    },
  };
}

/** Read only the bounded, immutable delivery authority created with this hold's release. */
export async function readStudioDeliveryResume(reader: Pick<StateTransaction, "get">, address: StudioAddress, holdId: string): Promise<StudioDeliveryResumeRecord | null> {
  const value = await reader.get<unknown>(studioDeliveryResumePath(address, holdId));
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value) || value === null) throw new StateConflict("invalid delivery resume record");
  const record = value as Record<string, unknown>;
  if (Object.keys(record).sort().join(",") !== "entries,format,holdId,previewDigest" || record.format !== "studio-delivery-resume-v1"
    || record.holdId !== holdId || typeof record.previewDigest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(record.previewDigest)
    || !Array.isArray(record.entries) || record.entries.length === 0 || record.entries.length > 2) throw new StateConflict("invalid delivery resume record");
  let previousKind = -1;
  for (const entry of record.entries) {
    if (typeof entry !== "object" || Array.isArray(entry) || entry === null) throw new StateConflict("invalid delivery resume record");
    const item = entry as Record<string, unknown>;
    const order = item.kind === "masters" ? 0 : item.kind === "package" ? 1 : -1;
    if (Object.keys(item).sort().join(",") !== "inputDigest,kind,prior" || order <= previousKind
      || typeof item.inputDigest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(item.inputDigest)
      || (item.prior !== null && (typeof item.prior !== "string" || !/^dw_[0-9a-f]{64}$/.test(item.prior)))) throw new StateConflict("invalid delivery resume record");
    previousKind = order;
  }
  return value as StudioDeliveryResumeRecord;
}

/** Hand off only the delivery work named by the owner who released this hold. */
export async function resumeStudioDeliveryWork(rt: StudioRuntime, address: StudioAddress, holdId: string): Promise<"done" | "deferred"> {
  try {
    const [hold, record] = await Promise.all([readStudioResumeHold(rt.db, address), readStudioDeliveryResume(rt.db, address, holdId)]);
    if (hold?.state !== "released" || hold.holdId !== holdId) return "deferred";
    if (record === null) return "done";
    if (record.previewDigest !== hold.release.previewDigest) {
      console.error(`studio delivery resume manifest mismatched: ${address.productionId}`);
      return "done";
    }
    // One clock reading decides both whether the advance launches and whether the wake may close: a claim that is live when the advance skips its launch
    // is live for the check that follows, however much real time the advance took.
    const at = (rt.clock ?? Date.now)();
    const sweep: StudioRuntime = { ...rt, clock: () => at };
    await advanceStudioDeliveryWork(sweep, address, { kind: "resume", holdId, person: hold.release.by, entries: record.entries }, { expectedEpoch: holdId });
    // Another dispatcher may hold a live claim on a reviewed record it has not yet launched. The wake stays pending: if that dispatcher died, the sweep after
    // its claim lapses launches the record; closing the wake now would leave nothing to do it.
    if (await studioDeliveryLaunchInFlight(rt.db, address, record.entries, at)) return "deferred";
    return "done";
  } catch (error) {
    if (error instanceof StudioWorkStopped) return "deferred";
    throw error;
  }
}
