import { expect } from "bun:test";
import { runProofAgent } from "../proof/agent.ts";
import { consentOverJsonRoute } from "../proof/consent.ts";
import type { StudioLocalStack } from "../server/local-stack.ts";
import { loopbackFetch, sessionChannel } from "./agent-support.ts";
import { LITERAL_TEXT, readyProduction, requestChange, send, textOf, type Session } from "./integration-change-support.ts";
import type { SoftwareAuthenticator } from "./software-authenticator.ts";
import type { LoopbackResponse } from "./support.ts";

/**
 * The shared set-up of the greenlight tests: an accepted change (script revision 2, plan revision 2) whose plan gate the
 * scripted proof agent has assessed, so the greenlight is ready for a decision. Every step goes through the real routes.
 */

/** The greenlight screen's JSON (views.ts StudioGreenlightScreen), as the tests read it. */
export interface GreenlightShown {
  readonly productionId: string;
  readonly state: "waiting" | "decided" | "voided";
  readonly reason: string;
  readonly ready: boolean;
  readonly notReady: readonly string[];
  readonly viewDigest: string | null;
  readonly decider: { readonly mayDecide: boolean; readonly role: string | null };
  readonly decision: {
    readonly decision: "approve" | "reject";
    readonly reason: string | null;
    readonly decidedBy: "you" | "a person";
    readonly credentialId: string;
    readonly challengeId: string;
  } | null;
}

/** The prepare reply: the id to post back, the challenge, and the WebAuthn challenge the browser signs. */
export interface PreparedShown {
  readonly challengeId: string;
  readonly webAuthnChallenge: string;
}

/** A SHA-256 digest that no view has, so a prepare with it is a stale viewing. */
export const STALE_VIEW_DIGEST = `sha256:${"0".repeat(64)}`;

/** The second change the binding-moved test makes: a literal replace of the figure the first change wrote. */
export const SECOND_TEXT = 'Replace "95 percent" with "96 percent"';

/** Creates the production, requests and accepts the change, and has the proof agent assess the plan. Returns the id. */
export async function acceptedProduction(stack: StudioLocalStack, session: Session, auth: SoftwareAuthenticator, createToken: string): Promise<string> {
  const productionId = await readyProduction(stack, session, auth, createToken);
  const requested = await requestChange(stack, session, productionId, "script", 1, LITERAL_TEXT);
  expect(requested.status).toBe(200);
  const accepted = await send(stack, "POST", `/api/studio/productions/${productionId}/proposals/${textOf(requested, "proposalId")}/accept`, { ...session, json: {} });
  expect(accepted.status).toBe(200);
  await assessPlan(stack, session, productionId);
  return productionId;
}

/** The scripted proof agent registers, is granted through the consent, and submits its pass on the bound plan. */
export async function assessPlan(stack: StudioLocalStack, session: Session, productionId: string): Promise<void> {
  const result = await runProofAgent({
    origin: stack.origin,
    productionId,
    consent: consentOverJsonRoute(sessionChannel(stack.port, session.cookie), stack.origin),
    fetch: loopbackFetch(stack.port),
  });
  expect(result.result).toBe("pass");
}

/** The greenlight screen as the signed-in person reads it. Expects a 200. */
export async function greenlightOf(stack: StudioLocalStack, session: Session, productionId: string): Promise<GreenlightShown> {
  const reply = await send(stack, "GET", `/api/studio/productions/${productionId}/greenlight`, { cookie: session.cookie });
  expect(reply.status).toBe(200);
  const shown: GreenlightShown = JSON.parse(reply.body);
  return shown;
}

/** A prepare for the given viewing digest, sent with the session's CSRF token. The reply is returned whatever its status. */
export function prepareWith(stack: StudioLocalStack, session: Session, productionId: string, viewDigest: string, decision?: { readonly value: "approve" | "reject"; readonly reason?: string }): Promise<LoopbackResponse> {
  const json = decision === undefined ? { viewDigest } : { viewDigest, decision };
  return send(stack, "POST", `/api/studio/productions/${productionId}/greenlight/prepare`, { ...session, json });
}

/** A record of one assertion over a prepared challenge. The reply is returned whatever its status. */
export function recordWith(stack: StudioLocalStack, session: Session, productionId: string, challengeId: string, response: unknown): Promise<LoopbackResponse> {
  return send(stack, "POST", `/api/studio/productions/${productionId}/greenlight/record`, { ...session, json: { challengeId, response } });
}

/** The passkey assertion the browser would return for a prepared WebAuthn challenge. */
export function assertionFor(stack: StudioLocalStack, auth: SoftwareAuthenticator, webAuthnChallenge: string, userVerified = true): unknown {
  return JSON.parse(JSON.stringify(auth.assert({ challenge: webAuthnChallenge, rpId: stack.deps.config.relyingPartyId, origin: stack.origin, userVerified })));
}

/** A parsed prepare reply that must be a 200. */
export function preparedOf(reply: LoopbackResponse): PreparedShown {
  expect(reply.status).toBe(200);
  const prepared: PreparedShown = JSON.parse(reply.body);
  return prepared;
}
