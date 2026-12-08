import { OPERATION_CLASSES, OPERATION_CLASS_IDS, type OperationClass } from "../../../packages/core/src/operation-classes.ts";
import { creativeStationSchema, type CreativeStation } from "../../../packages/core/src/studio/common.ts";
import type { StudioReviewChallenge } from "../../../packages/core/src/studio/review.ts";
import type { Json } from "../../../packages/pipeline/src/hosted/production-state.ts";
import type { StudioPerson } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { studioWebAuthnChallenge } from "../../../packages/pipeline/src/hosted/studio/greenlight.ts";
import type { LimitsForm } from "../../../packages/pipeline/src/hosted/studio/limits-view.ts";
import { ownerActChallengePath } from "../../../packages/pipeline/src/hosted/studio/owner-act-paths.ts";
import { personAccountAuthority, prepareOwnerAct, recordOwnerAct, StudioOwnerActRefused, type OwnerAct, type OwnerActChallengeRecord, type OwnerActOptions, type OwnerActRecord, type OwnerLimitEntry, type PreparedOwnerAct } from "../../../packages/pipeline/src/hosted/studio/owner-acts.ts";
import { studioProductionOf } from "../../../packages/pipeline/src/hosted/studio/views.ts";
import { isStudioProductionArchived } from "../../../packages/pipeline/src/hosted/studio/production-listing.ts";
import type { StudioServerDeps } from "./deps.ts";
import { accountPath, type StudioAccountRecord } from "./identity.ts";
import { FormRefused, microsOf, objectOf, stringOf } from "./forms.ts";
import { createStudioAssertionVerifier, type PasskeyRelyingParty } from "./passkeys.ts";
import { loadSession, readOwnerSessionFrom, type LiveSession } from "./session.ts";
import { studioStandingOf } from "./standing.ts";

const EMPTY_LIMITS_FORM = "set at least one limit";

const PRODUCTION_ID = /^[A-Za-z0-9_-]{1,100}$/;

/**
 * The only fields the limits form takes. Budgets belong to productions: there is no account or shared library budget to
 * set, so a retired field, like any other key, is refused before anything is read or prepared.
 */
const LIMITS_FORM_FIELDS: ReadonlySet<string> = new Set(["productionId", "productionBudgetMicros", "stageBudgets", "caps"]);

function optionalMicros(value: unknown, field: string, minimum: number): number | null {
 return value === undefined || value === null ? null : microsOf(value, field, minimum);
}

export function parseLimitsForm(input: unknown): LimitsForm {
 const body = objectOf(input, "the limits form");
 const unknown = Object.keys(body).find((key) => !LIMITS_FORM_FIELDS.has(key));
 if (unknown !== undefined) throw new FormRefused("invalid_payload", `unknown field ${unknown}`);
 const productionId = body.productionId === undefined || body.productionId === null ? null : stringOf(body.productionId, "productionId");
 if (productionId !== null && !PRODUCTION_ID.test(productionId)) throw new FormRefused("invalid_payload", "invalid productionId");
 const stages: Partial<Record<CreativeStation, number>> = {};
 const caps: Partial<Record<OperationClass, number>> = {};
 for (const [id, value] of Object.entries(body.stageBudgets == null ? {} : objectOf(body.stageBudgets, "stageBudgets"))) {
  const stage = creativeStationSchema.safeParse(id);
  if (!stage.success) throw new FormRefused("invalid_payload", "unknown stage");
  const amount = optionalMicros(value, "stage budget", 0);
  if (amount !== null) stages[stage.data] = amount;
 }
 for (const [id, value] of Object.entries(body.caps == null ? {} : objectOf(body.caps, "caps"))) {
  if (!Object.hasOwn(OPERATION_CLASSES, id)) throw new FormRefused("invalid_payload", "unknown job");
  const amount = optionalMicros(value, "cap", 1);
  if (amount !== null) caps[id as OperationClass] = amount;
 }
 const form: LimitsForm = {
  productionId,
  productionBudgetMicros: optionalMicros(body.productionBudgetMicros, "productionBudgetMicros", 0),
  stageBudgets: stages,
  caps,
 };
 if (productionId === null && (form.productionBudgetMicros !== null || Object.keys(stages).length > 0)) {
  throw new FormRefused("invalid_payload", "a production is required for production and stage budgets");
 }
 if (form.productionBudgetMicros === null && Object.keys(stages).length === 0 && Object.keys(caps).length === 0) {
  throw new FormRefused("invalid_payload", EMPTY_LIMITS_FORM);
 }
 return form;
}

/** One passkey act binds every submitted target: the production's budget, its stage budgets and the caps per request. */
export function limitsAct(form: LimitsForm): Extract<OwnerAct, { kind: "set_limit"; targets: readonly OwnerLimitEntry[] }> {
 const targets: OwnerLimitEntry[] = [];
 if (form.productionId !== null) {
  if (form.productionBudgetMicros !== null) targets.push({ target: { kind: "production", productionId: form.productionId }, limitMicros: form.productionBudgetMicros });
  for (const [stationId, limitMicros] of Object.entries(form.stageBudgets)) {
   if (limitMicros !== undefined) targets.push({ target: { kind: "station", productionId: form.productionId, stationId }, limitMicros });
  }
 }
 for (const operationClass of OPERATION_CLASS_IDS) {
  const maxOperationMicroUsd = form.caps[operationClass];
  if (maxOperationMicroUsd !== undefined) targets.push({ operationClass, maxOperationMicroUsd });
 }
 return { kind: "set_limit", targets, studioOnly: true };
}

/** Rechecks the owner's live account and standing inside preparation and commit transactions. */
export async function studioOwnerActOptions(deps: StudioServerDeps, sessionToken?: string | LiveSession, target?: { readonly productionId?: string; readonly challengeId?: string }): Promise<OwnerActOptions> {
 const expected = sessionToken === undefined ? null : typeof sessionToken === "string" ? (deps.databaseUid === undefined ? await loadSession(deps, sessionToken, deps.clock.now()) : null) : sessionToken;
 return {
  authority: personAccountAuthority,
  clock: () => deps.clock.now(),
  ownerFence: async (tx, accountId, actor) => {
   if (actor.kind !== "person" || actor.accountId !== accountId) return false;
   if (sessionToken !== undefined && (expected === null || expected.accountId !== accountId || !await readOwnerSessionFrom(deps, tx, expected))) return false;
   if (sessionToken === undefined) {
    if (deps.databaseUid !== undefined) return false;
    const account = await tx.get<StudioAccountRecord>(accountPath(accountId));
    if (account?.format !== "studio-account-v1" || typeof account.email !== "string"
     || await studioStandingOf(deps.config, tx, account.email) !== "owner") return false;
   }
   const ids = new Set<string>();
   if (target?.productionId !== undefined) ids.add(target.productionId);
   if (target?.challengeId !== undefined) {
    const challenge = await tx.get<OwnerActChallengeRecord>(ownerActChallengePath(accountId, target.challengeId));
    if (challenge === null || challenge.act.kind !== "set_limit" || !("targets" in challenge.act)) return false;
    for (const entry of challenge.act.targets) if ("target" in entry) ids.add(entry.target.productionId);
   }
   for (const productionId of ids) if (await isStudioProductionArchived(tx, { accountId, productionId })) return false;
   return true;
  },
 };
}

export async function prepareLimits(deps: StudioServerDeps, person: StudioPerson, input: unknown, sessionToken?: string | LiveSession): Promise<PreparedOwnerAct> {
 const form = parseLimitsForm(input);
 if (form.productionId !== null) await studioProductionOf(deps.db, { accountId: person.accountId, productionId: form.productionId });
 return prepareOwnerAct(deps.db, person.accountId, { actor: person, act: limitsAct(form) }, await studioOwnerActOptions(deps, sessionToken, form.productionId === null ? undefined : { productionId: form.productionId }));
}

export async function recordLimits(deps: StudioServerDeps, rp: PasskeyRelyingParty, person: StudioPerson, input: unknown, sessionToken?: string | LiveSession): Promise<OwnerActRecord> {
 const body = objectOf(input, "the limits request");
 const challengeId = stringOf(body.challengeId, "challengeId");
 if (body.response === undefined) throw new FormRefused("invalid_payload", "response is required");
 const challenge = await deps.db.get<OwnerActChallengeRecord>(ownerActChallengePath(person.accountId, challengeId));
 if (challenge === null || challenge.act.kind !== "set_limit") throw new StudioOwnerActRefused("not_found", "no limits challenge");
 const response: Json = body.response as Json;
 return recordOwnerAct(deps.db, person.accountId, { challengeId, actor: person, response }, { ...await studioOwnerActOptions(deps, sessionToken, { challengeId }), verifier: createStudioAssertionVerifier({ db: deps.db, rp, person }) });
}

export function limitsWebAuthnChallenge(prepared: PreparedOwnerAct): string {
 return studioWebAuthnChallenge(prepared.challenge as unknown as StudioReviewChallenge);
}
