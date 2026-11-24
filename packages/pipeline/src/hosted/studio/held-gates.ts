import { StateConflict, type Action } from "../production-state.ts";
import { STUDIO_GATE_ACTION_FORMAT, STUDIO_GATE_ACTION_KIND } from "./kind.ts";
import { studioReleaseScope, type StudioReviewedResumeAct } from "./resume-hold.ts";

// Static imports only: controller-core.ts imports this module, and every instrument's implementation closure reaches controller-core.ts.

/**
 * The authority of a stored gate action whose payload is a Studio gate payload, and null for anything else. This is the shape the
 * Resume preview accepts as a gate. The store hands actions back without checking their payload, so the lease fields of an action
 * say nothing about what it is until the payload does.
 */
function gateAuthority(payload: unknown): "agent" | "instrument" | null {
  if (payload === null || typeof payload !== "object") return null;
  const gate = payload as Record<string, unknown>;
  if (gate.format !== STUDIO_GATE_ACTION_FORMAT || (gate.authority !== "agent" && gate.authority !== "instrument")
    || typeof gate.unitId !== "string" || typeof gate.gate !== "string"
    || gate.binding === null || typeof gate.binding !== "object" || Array.isArray(gate.binding)) return null;
  return gate.authority;
}

/**
 * A held gate that has never run. It is pending, unclaimed, unpaid and unbound, an earlier hold or release created it, and the current release
 * does not name it, so nothing can start it before a later Resume lists it. With no claim there is no provider operation or liability, so it
 * does not serialize work the owner already authorized. Everything else keeps serializing: a running or claimed action, a lease that expired
 * with its outcome unknown, a paid or bound action, a listed gate, a pre-hold production, and any record this cannot classify, a payload
 * that is not a Studio gate payload among them. Elapsed time and lease expiry are never evidence.
 */
export function studioHeldInertGate(action: Action, epoch: string | null, release: StudioReviewedResumeAct | null): boolean {
  if (epoch === null || release === null || action.kind !== STUDIO_GATE_ACTION_KIND || action.status !== "pending") return false;
  if (action.epoch !== 0 || action.owner !== null || action.claimId !== null || action.expiresAtMs !== null || action.paid !== false) return false;
  if (action.workEpoch !== undefined && action.workEpoch !== null) return false;
  if (action.studioWorkId !== undefined || action.studioWorkHandoff !== undefined || action.studioRendererSource !== undefined || action.studioStudySource !== undefined) return false;
  let scope: string | null;
  try { scope = studioReleaseScope(action, epoch); } catch (error) { if (error instanceof StateConflict) return false; throw error; }
  if (scope === null) return false;
  const named = (item: { readonly actionId: string; readonly fingerprint: string }) => item.actionId === action.id && item.fingerprint === action.fingerprint;
  if (release.instrumentGates.some(named) || (release.approvalReads?.some(named) ?? false)) return false;
  const authority = gateAuthority(action.payload);
  if (authority === null) return false;
  // An agent gate is named through its work binding, which this cannot read, so any reviewed agent work keeps it serializing.
  return !(authority === "agent" && release.agentWork.length > 0);
}

/** A reviewed continuation is waiting on the owner's own in-flight work. It keeps its reviewed identity and needs no new Resume. */
export class StudioFollowOnWaiting extends StateConflict {
  constructor() {
    super("reviewed follow-on is waiting for authorized work in flight");
    this.name = "StudioFollowOnWaiting";
  }
}

/** The owner already authorized this blocker: a gate the release names, or other work created under the current epoch, still pending or running. */
export function studioAuthorizedInFlight(action: Action, epoch: string | null, namedGate: boolean): boolean {
  if (action.status !== "pending" && action.status !== "running") return false;
  if (action.kind === STUDIO_GATE_ACTION_KIND) return namedGate;
  try { return studioReleaseScope(action, epoch) === null; } catch (error) { if (error instanceof StateConflict) return false; throw error; }
}
