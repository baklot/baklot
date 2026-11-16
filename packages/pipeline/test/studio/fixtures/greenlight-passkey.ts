/**
 * The passkey stand-in for the greenlight tests (test-only, Phase D slice M4). The verifier accepts only a response that names
 * the challenge's WebAuthn form (L56), user verification, and this credential. Anything else throws, which the review engine
 * reports as invalid_assertion. No WebAuthn library and no network.
 */
import type { StudioReviewChallenge } from "../../../../core/src/studio/review.ts";
import type { Json } from "../../../src/hosted/production-state.ts";
import type { StudioAssertionVerifier } from "../../../src/hosted/studio/contract.ts";
import { studioWebAuthnChallenge } from "../../../src/hosted/studio/greenlight.ts";

/** The credential the test passkey stands for. */
export const TEST_CREDENTIAL = "credential-studio-test-passkey";

/** The response shape the test verifier reads. */
interface PasskeyAssertion {
  readonly challenge: string;
  readonly credentialId: string;
  readonly userVerified: boolean;
}

/** The verifier a test hands the greenlight record. */
export const testPasskeyVerifier: StudioAssertionVerifier = {
  async verify({ challenge, response }) {
    const assertion = response as unknown as PasskeyAssertion;
    if (assertion.challenge !== studioWebAuthnChallenge(challenge as unknown as StudioReviewChallenge)) throw new Error("the assertion names another challenge");
    if (assertion.userVerified !== true) throw new Error("user verification was not performed");
    if (assertion.credentialId !== TEST_CREDENTIAL) throw new Error("the credential is not known");
    return { credentialId: assertion.credentialId };
  },
};

/** The browser's response to a prepared challenge, with overrides for the refusal tests. */
export function passkeyResponse(prepared: { readonly challenge: StudioReviewChallenge }, overrides: Partial<PasskeyAssertion> = {}): Json {
  const assertion: PasskeyAssertion = { challenge: studioWebAuthnChallenge(prepared.challenge), credentialId: TEST_CREDENTIAL, userVerified: true, ...overrides };
  return assertion as unknown as Json;
}
