import type { StudioServerDeps } from "../server/deps.ts";
import { type SignedIn } from "./agent-support.ts";
import { SoftwareAuthenticator } from "./software-authenticator.ts";
import { loopbackRequest, type LoopbackResponse } from "./support.ts";

export async function consentPost(port: number, session: SignedIn, path: string, body: unknown): Promise<LoopbackResponse> {
 return loopbackRequest(port, { method: "POST", path, headers: { cookie: session.cookie, origin: "http://localhost:4317", "x-csrf-token": session.csrf, "content-type": "application/json" }, body: Buffer.from(JSON.stringify(body)) });
}

export async function enrollConsentPasskey(port: number, session: SignedIn, deps: StudioServerDeps): Promise<SoftwareAuthenticator> {
 const begun = await consentPost(port, session, "/account/passkeys/options", {});
 if (begun.status !== 200) throw new Error(`passkey options: ${begun.status} ${begun.body}`);
 const { challengeId, options } = JSON.parse(begun.body) as { challengeId: string; options: { challenge: string } };
 const auth = new SoftwareAuthenticator();
 const response = auth.register({ challenge: options.challenge, rpId: deps.config.relyingPartyId, origin: deps.config.publicOrigin });
 const enrolled = await consentPost(port, session, "/account/passkeys/verify", { challengeId, response });
 if (enrolled.status !== 200) throw new Error(`passkey enrollment: ${enrolled.status} ${enrolled.body}`);
 return auth;
}

export function consentAssertion(auth: SoftwareAuthenticator, deps: StudioServerDeps, challenge: string): unknown {
 return JSON.parse(JSON.stringify(auth.assert({ challenge, rpId: deps.config.relyingPartyId, origin: deps.config.publicOrigin, userVerified: true })));
}

export async function recordAudioConsent(port: number, session: SignedIn, deps: StudioServerDeps, productionId: string, subject: string): Promise<{ useId: string }> {
 const auth = await enrollConsentPasskey(port, session, deps);
 const path = `/api/studio/productions/${encodeURIComponent(productionId)}/consent`;
 const prepared = await consentPost(port, session, `${path}/options`, { kind: "consent", projectId: "own", subject, evidence: "The guest gave recorded consent for this local test.", commercialUse: "allowed" });
 if (prepared.status !== 200) throw new Error(`consent options: ${prepared.status} ${prepared.body}`);
 const { challengeId, webAuthnChallenge } = JSON.parse(prepared.body) as { challengeId: string; webAuthnChallenge: string };
 const recorded = await consentPost(port, session, path, { challengeId, response: consentAssertion(auth, deps, webAuthnChallenge) });
 if (recorded.status !== 200) throw new Error(`consent record: ${recorded.status} ${recorded.body}`);
 const body: unknown = JSON.parse(recorded.body);
 if (typeof body !== "object" || body === null || !("grant" in body) || typeof body.grant !== "object" || body.grant === null || !("useId" in body.grant) || typeof body.grant.useId !== "string") throw new Error("consent record has no grant ID");
 return { useId: body.grant.useId };
}
