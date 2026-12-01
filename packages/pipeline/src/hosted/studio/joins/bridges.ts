import type { StudioGateRelease } from "../../../../../core/src/studio/gate-release.ts";
import type { StateDatabase } from "../../production-state.ts";
import { StudioControllerRefused, type StudioAddress } from "../controller-core.ts";
import { loadStudioBindingState } from "../controller.ts";
import { studioCheckStanding } from "../control-standing.ts";
import type { StudioStartFrame } from "../contract.ts";
import { studioEvidenceNodes } from "../graph.ts";

/**
 * A generated bridge never spends while its continuity check is unarmed (L-IJ 3.5, 12 section 4.2). Two guards keep it from it:
 * `makeStudioBridge` answers held before anything is queued, and admission refuses any generation that carries an end frame
 * (admission.ts). The bridge's own unit holds in the run on its required, unarmed composite check.
 */
export const STUDIO_BRIDGE_INSTRUMENT = "bridge-continuity-composite";

/** The words the page and the unit's line give for a held bridge. */
export const STUDIO_BRIDGE_HELD_LINE =
  "Generated bridges are held. The studio has no route that makes one and sends nothing for it, whatever its check says. Ask for a cut, a dissolve or a match instead.";

export type StudioBridgeTransition = { readonly from: string; readonly to: string; readonly prompt?: string; readonly frames: number };

/**
 * What `makeStudioBridge` answered: the bridge is held and nothing was queued, reserved or sent. `unarmed`: the composite check does not
 * decide for the production's medium. `no_route`: it does decide (committed controls), and the studio has no generation route that takes a
 * bridge target, so there is still nothing to send.
 */
export type StudioBridgeHeld = { readonly held: "unarmed" | "no_route"; readonly line: string };

/**
 * What a bridge is generated from (L-IJ 3.5): the last frame of the shot before and the first frame of the shot after, and the
 * transition's prompt. A bridge request with either frame missing, or with no prompt, is refused.
 */
export type StudioBridgeRequest = {
  readonly operationClass: "shot-video";
  readonly target: { readonly kind: "bridge-take"; readonly from: string; readonly to: string };
  readonly prompt: string;
  readonly startFrame: StudioStartFrame;
  readonly endFrame: StudioStartFrame;
  readonly frames: number;
  readonly requiredCapabilities: readonly ["startFrame", "endFrame"];
};

export function bridgeGenerationRequest(
  transition: StudioBridgeTransition,
  frames: { readonly start?: StudioStartFrame | null; readonly end?: StudioStartFrame | null },
): StudioBridgeRequest {
  if (frames.start == null || frames.end == null) throw new StudioControllerRefused("a bridge is made from the frames on both sides of it", [`${transition.from}~${transition.to} has ${frames.start == null ? "no start frame" : "no end frame"}`]);
  if (transition.prompt === undefined || transition.prompt.trim() === "") throw new StudioControllerRefused("a generated bridge carries a prompt", [`${transition.from}~${transition.to} has none`]);
  return {
    operationClass: "shot-video", target: { kind: "bridge-take", from: transition.from, to: transition.to },
    prompt: transition.prompt, startFrame: frames.start, endFrame: frames.end, frames: transition.frames, requiredCapabilities: ["startFrame", "endFrame"],
  };
}

/**
 * Makes a generated bridge, which this build does not do: the answer is always `held`, with nothing queued, no spend reserved and no
 * request sent. While the composite check does not decide for the production's medium the reason is `unarmed`. A release that arms the
 * check does not make the studio queue one either: the generation queue takes no bridge target in this build, so the reason is `no_route`.
 */
export async function makeStudioBridge(
  db: StateDatabase,
  address: StudioAddress,
  transition: StudioBridgeTransition,
  options: { readonly release: StudioGateRelease },
): Promise<StudioBridgeHeld> {
  const state = await loadStudioBindingState(db, address, options.release);
  const node = studioEvidenceNodes(state).find((item) => item.instrument === STUDIO_BRIDGE_INSTRUMENT);
  if (node === undefined) throw new StudioControllerRefused("the studio's graph holds no bridge continuity check", [STUDIO_BRIDGE_INSTRUMENT]);
  const medium = state.plan.ok ? state.plan.plan.shots.find((shot) => shot.id === transition.from)?.measures?.medium : undefined;
  const standing = medium === undefined ? { holds: "unarmed" as const }
    : studioCheckStanding({ node, medium, release: options.release, confirmed: new Map(), judgeModel: null, judged: false });
  return { held: "holds" in standing ? "unarmed" : "no_route", line: STUDIO_BRIDGE_HELD_LINE };
}
