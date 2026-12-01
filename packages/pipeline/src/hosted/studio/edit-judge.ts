import type { SoundEdit } from "../../../../core/src/studio/documents/sound-edit.ts";
import type { Timeline } from "../../../../core/src/studio/documents/timeline.ts";

/**
 * The port through which a process judges a cut's edit validity (decision L31). Assembly's own build is the judge
 * (`checkEditValidity`, which runs `buildTimeline`), and the studio engine never imports assembly: the facade's import closure
 * may not reach it (front-door.test.ts). So the process injects the judge, as it injects the measure port, and `StudioRuntime`
 * carries it. This module holds types only: the production port's type closure may not reach the instrument registry
 * (gate-release-generate.test.ts), so the contract lives beside `contract.ts` and not under `instruments/`.
 */

/** The plan as the cut is built to it: its frame rate and, for each shot, the length and the handles its take is asked to have. */
export type EditPlan = {
 readonly fps: number;
 readonly shots: readonly { readonly id: string; readonly targetFrames: number; readonly handleFrames: number }[];
};

/** A take at its revision and content digest, as the timeline places it and as it was accepted. */
export type EditArtifactRef = { readonly artifactId: string; readonly revision: number; readonly digest: string };

/** A passage that has resolved: the shots of its segments in order, and the digest the resolve produced. A cut places a passage by that digest. */
export type EditResolvedPassage = { readonly segments: readonly string[]; readonly digest: string };

/** What the judge reads: the cut's validated documents and the accepted take of each shot, by shot id, and the passages that have resolved. */
export type EditJudgeInput = {
 readonly plan: EditPlan;
 readonly timeline: Timeline;
 readonly soundEdit: SoundEdit;
 readonly accepted: ReadonlyMap<string, EditArtifactRef>;
 readonly passages?: ReadonlyMap<string, EditResolvedPassage>;
};

/** What the judge found, in the words of each check. Each list is the messages of the failures that check owns. */
export type EditJudgement = {
 /** The words of a passage the cut places: the build refuses a passage, so the cut holds rather than fails. Null when there is none. */
 readonly unsupported: string | null;
 readonly builds: readonly string[];
 readonly handles: readonly string[];
 readonly placed: readonly string[];
 /** A placed item is not in the plan, so the timeline was not built and its build says nothing. */
 readonly unbuilt: boolean;
};

/** Assembly's own build over a cut. The process injects it; it is pure and reads nothing else. */
export type EditJudge = (input: EditJudgeInput) => EditJudgement;
