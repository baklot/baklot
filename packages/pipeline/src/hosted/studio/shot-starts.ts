import { validateShotContract } from "../../../../core/src/studio/documents/shot-contract.ts";
import { StateValueIntegrityError } from "../state-values.ts";
import type { StudioProductionRead } from "./production-read.ts";
import { studioShotElementStartItems, type StudioShotStartItem } from "./shot-elements.ts";
import { loadStudioShotElementRegistry } from "./shot-element-registry.ts";

/** Resolve the current authored design, not the compiled plan's intentionally stripped copy. */
export function studioBoundShotStarts(read: StudioProductionRead, shotId: string, options: { readonly stillAttemptsRemaining?: number; readonly takeAttempts?: number } = {}): readonly StudioShotStartItem[] | undefined {
 const artifact = read.view.state.artifacts.get(`shot-contract/${shotId}`);
 // Productions predating shot contracts retain their existing compiled-plan pricing.
 if (artifact === undefined) return undefined;
 const checked = validateShotContract(artifact.content);
 if (!checked.valid || checked.value.id !== shotId || read.plan === null) throw new StateValueIntegrityError("the priced shot contract is unavailable or invalid");
 return studioShotElementStartItems(checked.value, loadStudioShotElementRegistry(), read.view.state.policy, read.plan.fps, options);
}
