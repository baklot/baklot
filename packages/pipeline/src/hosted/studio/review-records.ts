import { validateReviewVersion, type StudioReviewVersion } from "../../../../core/src/studio/review.ts";
import { StateValueIntegrityError } from "../state-values.ts";
import { studioReviewVersionPath, studioReviewVersionStatePath } from "./contract.ts";
import type { StudioAddress, StudioReader } from "./controller-core.ts";
import type { STUDIO_REVIEW_HEAD_FORMAT, STUDIO_REVIEW_VERSION_STATE_FORMAT } from "./kind.ts";

/** The review head at `<production>/review/head`. `current` maps each subject key to the version current for it. */
export interface StudioReviewHead {
 readonly format: typeof STUDIO_REVIEW_HEAD_FORMAT;
 readonly productionId: string;
 readonly sequence: number;
 readonly nextVersion: number;
 readonly current: Readonly<Record<string, number>>;
}

/** The state of one review version at `<production>/reviewVersionStates/<pad20(v)>`. */
export interface StudioReviewVersionState {
 readonly format: typeof STUDIO_REVIEW_VERSION_STATE_FORMAT;
 readonly version: number;
 readonly openedAtProductionRevision: number;
 readonly decisionIds: readonly string[];
 /** Still rounds only: the candidate still artifact of each judged shot, by shot id (S8 decision 3). */
 readonly candidates?: Readonly<Record<string, string>>;
}

/** One review version and its state, read by number through any reader. Null when the version does not exist. */
export async function readStudioReviewVersion(reader: StudioReader, address: StudioAddress, number: number): Promise<{ readonly version: StudioReviewVersion; readonly state: StudioReviewVersionState } | null> {
 const stored = await reader.get<unknown>(studioReviewVersionPath(address.accountId, address.productionId, number));
 const state = await reader.get<StudioReviewVersionState>(studioReviewVersionStatePath(address.accountId, address.productionId, number));
 if (stored === null || state === null) return null;
 const checked = validateReviewVersion(stored);
 if (!checked.valid) throw new StateValueIntegrityError(`invalid studio review version ${number}`);
 return { version: checked.value, state };
}
