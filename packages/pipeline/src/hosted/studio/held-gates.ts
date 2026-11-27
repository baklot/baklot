import { digestSchema, engineGateSchema, unitKindSchema } from "../../../../core/src/studio/common.ts";
import { StateConflict, type Action } from "../production-state.ts";
import { studioUnitOf, type StudioGateActionPayload } from "./contract.ts";
import { STUDIO_GATE_ACTION_FORMAT, STUDIO_GATE_ACTION_KIND } from "./kind.ts";
import { studioReleaseScope, type StudioReviewedResumeAct } from "./resume-hold.ts";

// Static imports only: controller-core.ts imports this module, and every instrument's implementation closure reaches controller-core.ts.

const BINDING_DIGESTS = ["artifactDigest", "inputDigest", "rubricDigest", "configDigest", "controlDigest", "implementationDigest"] as const;
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0 && Buffer.byteLength(value, "utf8") <= 500;
/** A digest as the engine writes one, `sha256:` and 64 lowercase hex digits: the schema every other reader of a binding or plan digest uses. */
const digest = (value: unknown): value is string => digestSchema.safeParse(value).success;

/**
 * The payload of a stored Studio gate action, or null when it is not what the controller writes for one: the format, an authority a gate
 * can have, a unit the studio knows and the kind it carries, a gate the engine names, a cost the instruments use, the binding with every
 * digest, and the plan revision and digest the gate was admitted against. A digest is a sha256 digest, not any text. The store hands
 * actions back without checking their payload, so the lease fields of an action say nothing about what it is until the payload does.
 * This is the one check the hold's classifier and the Resume preview share, so what one calls a gate the other does too.
 */
export function parseStudioGateActionPayload(payload: unknown): StudioGateActionPayload | null {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return null;
  const gate = payload as Record<string, unknown>;
  if (gate.format !== STUDIO_GATE_ACTION_FORMAT || (gate.authority !== "agent" && gate.authority !== "instrument")) return null;
  if (!text(gate.unitId) || !unitKindSchema.safeParse(gate.unitKind).success || !engineGateSchema.safeParse(gate.gate).success) return null;
  const unit = studioUnitOf(gate.unitId);
  if (unit === null || unit.kind !== gate.unitKind) return null;
  if (gate.cost !== undefined && gate.cost !== "free" && gate.cost !== "judged") return null;
  const binding = gate.binding;
  if (binding === null || typeof binding !== "object" || Array.isArray(binding) || BINDING_DIGESTS.some((name) => !digest((binding as Record<string, unknown>)[name]))) return null;
  if (!Number.isSafeInteger(gate.planRevision) || (gate.planRevision as number) < 0 || !digest(gate.planDigest)) return null;
  return payload as StudioGateActionPayload;
}

/**
 * A held gate that has never run. It is pending, unclaimed, unpaid and unbound, an earlier hold or release created it, and the current release
 * does not name it, so nothing can start it before a later Resume lists it. With no claim there is no provider operation or liability, so it
 * does not serialize work the owner already authorized. Everything else keeps serializing: a running or claimed action, a lease that expired
 * with its outcome unknown, a paid or bound action, a listed gate, a pre-hold production, and any record this cannot classify, a payload
 * that parseStudioGateActionPayload does not accept among them. Elapsed time and lease expiry are never evidence.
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
  const authority = parseStudioGateActionPayload(action.payload)?.authority ?? null;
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

/**
 * The production driver found an action it cannot clear outstanding, so its call decided nothing and its act or obligation must be delivered
 * again. It is a follow-on waiting like the reviewed one, but its journal entry or obligation is kept due again after a pause
 * (`STUDIO_WAITING_RETRY_MS`) so the sweep goes on and nothing churns; the reviewed follow-on keeps its entry exactly as it was.
 */
export class StudioProductionWaiting extends StudioFollowOnWaiting {
  constructor() {
    super();
    this.name = "StudioProductionWaiting";
    this.message = "the production is waiting for work it cannot clear";
  }
}

/** How long a kept production act or obligation waits before it is delivered again, so it never churns. */
export const STUDIO_WAITING_RETRY_MS = 15_000;

/** The owner already authorized this blocker: a gate the release names, or other work created under the current epoch, still pending or running. */
export function studioAuthorizedInFlight(action: Action, epoch: string | null, namedGate: boolean): boolean {
  if (action.status !== "pending" && action.status !== "running") return false;
  if (action.kind === STUDIO_GATE_ACTION_KIND) return namedGate;
  try { return studioReleaseScope(action, epoch) === null; } catch (error) { if (error instanceof StateConflict) return false; throw error; }
}
