import type { StudioReviewChallenge } from "../../../packages/core/src/studio/review.ts";
import type { Json } from "../../../packages/pipeline/src/hosted/production-state.ts";
import type { StudioPerson } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { studioWebAuthnChallenge } from "../../../packages/pipeline/src/hosted/studio/greenlight.ts";
import { ownerActChallengePath } from "../../../packages/pipeline/src/hosted/studio/owner-act-paths.ts";
import { prepareOwnerAct, recordOwnerAct, StudioOwnerActRefused, type OwnerActChallengeRecord, type OwnerActRecord, type PreparedOwnerAct } from "../../../packages/pipeline/src/hosted/studio/owner-acts.ts";
import type { StudioServerDeps } from "./deps.ts";
import { FormRefused, microsOf, objectOf, stringOf } from "./forms.ts";
import { studioOwnerActOptions } from "./limits.ts";
import { createStudioAssertionVerifier, type PasskeyRelyingParty } from "./passkeys.ts";
import type { LiveSession } from "./session.ts";

const FIELDS: ReadonlySet<string> = new Set(["checksBudgetMicros"]);

/** The Checks budget form takes one integer micro-USD ceiling. The page converts dollars (up to six decimals) to micro-USD. */
export function parseChecksBudgetForm(input: unknown): number {
 const body = objectOf(input, "the Checks budget form");
 const unknown = Object.keys(body).find((key) => !FIELDS.has(key));
 if (unknown !== undefined) throw new FormRefused("invalid_payload", `unknown field ${unknown}`);
 if (body.checksBudgetMicros === undefined || body.checksBudgetMicros === null) throw new FormRefused("invalid_payload", "checksBudgetMicros is required");
 return microsOf(body.checksBudgetMicros, "checksBudgetMicros", 0);
}

/** Prepares the passkey challenge that sets the Checks budget. The caller has already confirmed the person may check. */
export async function prepareChecksBudget(deps: StudioServerDeps, person: StudioPerson, input: unknown, sessionToken?: string | LiveSession): Promise<PreparedOwnerAct> {
 const limitMicros = parseChecksBudgetForm(input);
 return prepareOwnerAct(deps.db, person.accountId, { actor: person, act: { kind: "set_checks_budget", limitMicros } }, await studioOwnerActOptions(deps, sessionToken));
}

/** Records the signed challenge: the budget row and the owner act commit together, or not at all. */
export async function recordChecksBudget(deps: StudioServerDeps, rp: PasskeyRelyingParty, person: StudioPerson, input: unknown, sessionToken?: string | LiveSession): Promise<OwnerActRecord> {
 const body = objectOf(input, "the Checks budget request");
 const challengeId = stringOf(body.challengeId, "challengeId");
 if (body.response === undefined) throw new FormRefused("invalid_payload", "response is required");
 const challenge = await deps.db.get<OwnerActChallengeRecord>(ownerActChallengePath(person.accountId, challengeId));
 if (challenge === null || challenge.act.kind !== "set_checks_budget") throw new StudioOwnerActRefused("not_found", "no Checks budget challenge");
 const response: Json = body.response as Json;
 return recordOwnerAct(deps.db, person.accountId, { challengeId, actor: person, response }, { ...await studioOwnerActOptions(deps, sessionToken), verifier: createStudioAssertionVerifier({ db: deps.db, rp, person }) });
}

export function checksBudgetWebAuthnChallenge(prepared: PreparedOwnerAct): string {
 return studioWebAuthnChallenge(prepared.challenge as unknown as StudioReviewChallenge);
}
