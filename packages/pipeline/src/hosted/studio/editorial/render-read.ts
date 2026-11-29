import { validateStudioEditorialRender, type StudioEditorialRender } from "../../../../../core/src/studio/editorial-render.ts";
import { hostedProductionPath, type StateDatabase } from "../../production-state.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import type { StudioAddress } from "../controller-core.ts";

export function editorialRenderPath(address: StudioAddress, renderId: string): string {
  return `${hostedProductionPath(address.accountId, address.productionId)}/editorialRenders/${Buffer.from(renderId, "utf8").toString("base64url")}`;
}

/** Read and verify a render without importing the renderer's orchestration closure. */
export async function readEditorialRender(db: Pick<StateDatabase, "get">, address: StudioAddress, renderId: string): Promise<StudioEditorialRender | null> {
  const raw = await db.get<unknown>(editorialRenderPath(address, renderId));
  if (raw === null) return null;
  const checked = validateStudioEditorialRender(raw);
  if (!checked.valid || checked.value.renderId !== renderId || checked.value.productionId !== address.productionId) {
    throw new StateValueIntegrityError("editorial render record does not match its address");
  }
  return checked.value;
}
