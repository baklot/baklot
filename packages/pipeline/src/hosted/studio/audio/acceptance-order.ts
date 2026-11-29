import { hostedProductionPath, StateConflict } from "../../production-state.ts";
import { readStudioCommission } from "../commission-store.ts";
import type { StudioAddress, StudioReader } from "../controller-core.ts";

/** The last audio acceptance committed, in transaction order rather than wall-clock order. */
export interface StudioListeningAcceptance {
  readonly format: "studio-listening-acceptance-v1";
  readonly sequence: number;
  readonly stageId: "shot-plan" | "pages" | "bridges";
  readonly kind: "decision" | "stage_call";
  readonly id: string;
  readonly budgetId: string | null;
}

export function studioListeningAcceptancePath(address: StudioAddress): string {
  return `${hostedProductionPath(address.accountId, address.productionId)}/studioWork/listeningAcceptance`;
}

export async function readStudioListeningAcceptance(reader: StudioReader, address: StudioAddress): Promise<StudioListeningAcceptance | null> {
  const raw = await reader.get<unknown>(studioListeningAcceptancePath(address));
  if (raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new StateConflict("invalid listening acceptance order");
  const value = raw as Partial<StudioListeningAcceptance>;
  if (value.format !== "studio-listening-acceptance-v1" || !Number.isSafeInteger(value.sequence) || value.sequence! < 1
    || typeof value.id !== "string" || !value.id || (value.budgetId !== null && (typeof value.budgetId !== "string" || !value.budgetId))
    || !((value.stageId === "shot-plan" && value.kind === "decision") || ((value.stageId === "pages" || value.stageId === "bridges") && value.kind === "stage_call"))) {
    throw new StateConflict("invalid listening acceptance order");
  }
  return value as StudioListeningAcceptance;
}

/** Prepare this marker beside the call and budget, after the caller has checked its work fence. */
export async function prepareStudioListeningAcceptance(
  reader: StudioReader, address: StudioAddress,
  input: Pick<StudioListeningAcceptance, "stageId" | "kind" | "id" | "budgetId">,
): Promise<{ readonly path: string; readonly value: StudioListeningAcceptance } | null> {
  if ((await readStudioCommission(reader, address))?.medium !== "audio") return null;
  const previous = await readStudioListeningAcceptance(reader, address);
  const sequence = (previous?.sequence ?? 0) + 1;
  if (!Number.isSafeInteger(sequence)) throw new StateConflict("listening acceptance order exhausted");
  return { path: studioListeningAcceptancePath(address), value: { format: "studio-listening-acceptance-v1", sequence, ...input } };
}
