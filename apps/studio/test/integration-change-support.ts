import { expect } from "bun:test";
import type { StudioLocalStack, StudioLocalStackOptions } from "../server/local-stack.ts";
import { startStudioLocalStack } from "../server/local-stack.ts";
import { SIGN_IN_SUBJECT } from "../server/sign-in-mail.ts";
import { seedLocalStarterProduction } from "../proof/local-starter.ts";
import type { StateDatabase } from "../../../packages/pipeline/src/hosted/production-state.ts";
import type { StudioStageView } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { sha256Hex } from "./browser-acts.ts";
import { testBundleDirectory } from "./bundle.ts";
import { LISTED, OTHER_LISTED, sessionSetCookie, tokenOf } from "./sign-in-harness.ts";
import { SoftwareAuthenticator } from "./software-authenticator.ts";
import { loopbackRequest, type LoopbackResponse } from "./support.ts";
import { OPENAI_FAKE_API_KEY } from "../../../packages/providers/test/wire-fakes/openai.ts";
import { GEMINI_FAKE_API_KEY } from "../../../packages/providers/test/wire-fakes/gemini.ts";

/**
 * The loopback setup the change tests share: sign in, enroll a passkey, save both provider keys, set the limits, create a
 * production and request a change. Every paid request is answered by the local wire fakes (the OpenAI and Gemini fakes the
 * local stack mounts), so nothing leaves loopback. The keys are fake; their plaintext is checked to reach no record.
 */

export { LISTED, OTHER_LISTED };
export const TITLE = "Summer card";
export const OPENAI_KEY = OPENAI_FAKE_API_KEY;
export const GEMINI_KEY = GEMINI_FAKE_API_KEY;
export const LITERAL_OLD = "Morning reaches the harbor.";
export const LITERAL_NEW = "Evening reaches the harbor.";
export const LITERAL_TEXT = `Replace "${LITERAL_OLD}" with "${LITERAL_NEW}"`;

export interface Session {
 readonly cookie: string;
 readonly csrf: string;
 readonly accountId: string;
}

export interface SendInput {
 readonly cookie?: string;
 readonly csrf?: string;
 readonly origin?: string;
 readonly json?: unknown;
 readonly authorization?: string;
}


export interface Proposal {
 readonly proposalId: string;
 readonly status: string;
 readonly diff: readonly { readonly op: string; readonly path: string }[];
 readonly interpreterLine: string | null;
}

/** Starts the studio on the local stack with its text wire fakes mounted. Pass the first instance's db and vault master to restart. */
export function startChangeStack(options: { readonly db?: StateDatabase; readonly accounts: readonly string[]; readonly vaultMaster?: Uint8Array; readonly inspectionSpawn?: NonNullable<StudioLocalStackOptions["inspectionSpawn"]>; readonly testOnlySimulatedHoldWriterCutover?: NonNullable<StudioLocalStackOptions["testOnlySimulatedHoldWriterCutover"]> }): Promise<StudioLocalStack> {
 return testBundleDirectory().then((bundleDir) => startStudioLocalStack({ ...options, bundleDir }));
}

export function send(stack: StudioLocalStack, method: string, path: string, input: SendInput = {}): Promise<LoopbackResponse> {
 const headers: Record<string, string> = { origin: input.origin ?? stack.origin };
 if (input.cookie !== undefined) headers["cookie"] = input.cookie;
 if (input.csrf !== undefined) headers["x-csrf-token"] = input.csrf;
 if (input.authorization !== undefined) headers["authorization"] = input.authorization;
 const body = input.json === undefined ? undefined : Buffer.from(JSON.stringify(input.json), "utf8");
 if (body !== undefined) {
  headers["content-type"] = "application/json";
  headers["content-length"] = String(body.length);
 }
 return loopbackRequest(stack.port, { method, path, headers, body });
}

/** A parsed JSON reply. The caller narrows the value it reads; a reply that is not JSON fails the test here. */
export function jsonOf(res: LoopbackResponse): unknown {
 return JSON.parse(res.body);
}

/** A string field of a JSON reply, read through Reflect.get. A reply without it fails the test. */
export function textOf(res: LoopbackResponse, name: string): string {
 const value = Reflect.get(objectOf(jsonOf(res)), name);
 if (typeof value !== "string") throw new Error(`the reply has no ${name}: ${res.status}`);
 return value;
}

function objectOf(value: unknown): object {
 if (typeof value !== "object" || value === null) throw new Error("the reply is not an object");
 return value;
}

/**
 * The code in the sign-in mail the request just made. An invited address's mail follows its 202 (sign-in.ts), so this waits
 * until it is captured. Only mail captured after `sentAfter` counts: an earlier mail to the address holds a code the server
 * has since replaced. The only place a test reads a code from.
 */
async function codeOf(stack: StudioLocalStack, email: string, sentAfter: number): Promise<string> {
 const deadline = Date.now() + 5_000;
 for (; ;) {
  const latest = stack.resend.messages().slice(sentAfter).filter((item) => item.to === email && item.subject === SIGN_IN_SUBJECT).at(-1);
  const code = latest === undefined ? undefined : /\b([0-9]{8})\b/.exec(latest.text)?.[1];
  if (code !== undefined) return code;
  if (Date.now() >= deadline) throw new Error("no sign-in code was delivered");
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, 5);
  await promise;
 }
}

/** Signs an address in with the captured code and reads the session the way the browser does, from GET /auth/session. */
export async function signIn(stack: StudioLocalStack, email: string): Promise<Session> {
 const sentAfter = stack.resend.messages().length;
 const requested = await send(stack, "POST", "/auth/code", { json: { email } });
 expect(requested.status).toBe(202);
 const verified = await send(stack, "POST", "/auth/verify", { json: { email, code: await codeOf(stack, email, sentAfter) } });
 expect(verified.status).toBe(200);
 const setCookie = sessionSetCookie(verified);
 if (setCookie === undefined) throw new Error("no session cookie");
 const cookie = `baklot-studio=${tokenOf(setCookie)}`;
 const current = await send(stack, "GET", "/auth/session", { cookie });
 expect(current.status).toBe(200);
 return { cookie, csrf: textOf(current, "csrfToken"), accountId: textOf(current, "accountId") };
}

/** Enrolls a passkey for the session the way the browser does, and returns the authenticator that signs later steps. */
export async function enrollPasskey(stack: StudioLocalStack, session: Session): Promise<SoftwareAuthenticator> {
 const begun = await send(stack, "POST", "/account/passkeys/options", { ...session, json: {} });
 expect(begun.status).toBe(200);
 const options: unknown = Reflect.get(objectOf(jsonOf(begun)), "options");
 const challenge: unknown = Reflect.get(objectOf(options), "challenge");
 if (typeof challenge !== "string") throw new Error("the enrollment reply has no challenge");
 const authenticator = new SoftwareAuthenticator();
 const response = authenticator.register({ challenge, rpId: stack.deps.config.relyingPartyId, origin: stack.origin });
 const done = await send(stack, "POST", "/account/passkeys/verify", { ...session, json: { challengeId: textOf(begun, "challengeId"), response } });
 expect(done.status).toBe(200);
 return authenticator;
}

/** Saves one provider key: prepares the passkey step for the key's digest, signs it, then posts the key with the assertion. */
export async function saveKey(stack: StudioLocalStack, session: Session, auth: SoftwareAuthenticator, provider: "openai" | "gemini", key: string): Promise<LoopbackResponse> {
 const begun = await send(stack, "POST", "/account/keys/save/options", { ...session, json: { provider, keyDigest: sha256Hex(key) } });
 expect(begun.status).toBe(200);
 const step = { stepId: textOf(begun, "stepId"), webAuthnChallenge: textOf(begun, "webAuthnChallenge") };
 const response = auth.assert({ challenge: step.webAuthnChallenge, rpId: stack.deps.config.relyingPartyId, origin: stack.origin });
 return send(stack, "POST", "/account/keys/save", { ...session, json: { stepId: step.stepId, provider, key, response } });
}

/** Sets the three limits as one passkey-confirmed owner act: the production, the pages stage and the change cap. */
export async function setLimits(stack: StudioLocalStack, session: Session, auth: SoftwareAuthenticator, productionId: string): Promise<LoopbackResponse> {
 const form = {
  productionId,
  productionBudgetMicros: 2_000_000,
  stageBudgets: { pages: 1_000_000 },
  caps: { "change-interpretation": 500_000 },
 };
 const begun = await send(stack, "POST", "/account/limits/options", { ...session, json: form });
 expect(begun.status).toBe(200);
 const response = auth.assert({ challenge: textOf(begun, "webAuthnChallenge"), rpId: stack.deps.config.relyingPartyId, origin: stack.origin });
 return send(stack, "POST", "/account/limits", { ...session, json: { challengeId: textOf(begun, "challengeId"), response } });
}

/**
 * The starter production, seeded into the stack's store for the session's
 * account under the given create token. Not a create through the route: ordinary creation is a commission
 * (support.ts commissionBody). An account holds one starter; a second production in one account is a real commission.
 */
export function createProduction(stack: StudioLocalStack, session: Session, createToken: string): Promise<string> {
 return seedLocalStarterProduction(stack, session.accountId, TITLE, createToken);
}

export async function pagesOf(stack: StudioLocalStack, session: Session, productionId: string): Promise<StudioStageView> {
 const pages = await send(stack, "GET", `/api/studio/productions/${productionId}/stages/pages`, { cookie: session.cookie });
 expect(pages.status).toBe(200);
 return JSON.parse(pages.body) as StudioStageView;
}

/** Quotes the script revision the person sees without sending it to a model. */
export function quoteChange(stack: StudioLocalStack, session: Session, productionId: string, artifactId: string, baseRevision: number, text: string): Promise<LoopbackResponse> {
 return send(stack, "POST", `/api/studio/productions/${productionId}/changes`, { ...session, json: { stageId: "pages", artifactId, baseRevision, text } });
}

/** Sends the separately confirmed quote. */
export function sendQuotedChange(stack: StudioLocalStack, session: Session, productionId: string, requestId: string): Promise<LoopbackResponse> {
 return send(stack, "POST", `/api/studio/productions/${productionId}/requests/${requestId}/send`, { ...session, json: {} });
}

/** Requests and sends a script change for tests whose setup needs the proposal. */
export async function requestChange(stack: StudioLocalStack, session: Session, productionId: string, artifactId: string, baseRevision: number, text: string): Promise<LoopbackResponse> {
 const quoted = await quoteChange(stack, session, productionId, artifactId, baseRevision, text);
 if (quoted.status !== 200 || Reflect.get(objectOf(jsonOf(quoted)), "kind") !== "quoted") return quoted;
 return sendQuotedChange(stack, session, productionId, textOf(quoted, "requestId"));
}

export async function proposalOf(stack: StudioLocalStack, session: Session, productionId: string, proposalId: string): Promise<Proposal> {
 const reply = await send(stack, "GET", `/api/studio/productions/${productionId}/proposals/${proposalId}`, { cookie: session.cookie });
 expect(reply.status).toBe(200);
 return JSON.parse(reply.body) as Proposal;
}

/** The whole set-up that makes a request reach the interpreter: both keys, the limits, a production. Returns its id. */
export async function readyProduction(stack: StudioLocalStack, session: Session, auth: SoftwareAuthenticator, createToken: string): Promise<string> {
 expect((await saveKey(stack, session, auth, "openai", OPENAI_KEY)).status).toBe(200);
 expect((await saveKey(stack, session, auth, "gemini", GEMINI_KEY)).status).toBe(200);
 const productionId = await createProduction(stack, session, createToken);
 expect((await setLimits(stack, session, auth, productionId)).status).toBe(200);
 return productionId;
}
