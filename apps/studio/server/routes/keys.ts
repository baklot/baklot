import { HttpError, type StudioRouteModule } from "../http.ts";
import { keyStatuses, prepareKeyRemove, prepareKeySave, recordKeyRemove, recordKeySave, recordProofKey, testStudioKey } from "../keys.ts";
import { relyingPartyOf } from "../passkeys.ts";
import type { StudioPerson } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import { readBrowserSession, refusals, stepReply, writeBrowserSession } from "./browser-act.ts";
import { sessionCookieName, sessionTokenOf } from "../session.ts";
import type { PasskeySessionOf } from "./passkeys.ts";

function personOf(accountId: string): StudioPerson {
 return { kind: "person", accountId };
}

/** Never put an unexpected vault, verifier or provider error in the request log. */
async function keyAction<T>(action: () => Promise<T>): Promise<T> {
 try {
  return await refusals(action);
 } catch (error) {
  if (error instanceof HttpError) throw error;
  throw new HttpError(500, "internal_error");
 }
}

/**
 * Provider-key routes (L81). Each state-changing route is a browser act: the Origin, the CSRF token and a session, and no
 * MCP bearer token (refused first). Save and remove are two requests each: the options route prepares the passkey step, the
 * record route verifies it and seals or revokes. No route returns a key value.
 */
export function keysRoutes(sessionOf: PasskeySessionOf): StudioRouteModule {
 return [
  {
   method: "GET",
   path: "/account/keys",
   handle: async (ctx) => {
    const session = await readBrowserSession(ctx, sessionOf);
    ctx.json(200, { keys: await keyAction(() => keyStatuses(ctx.deps, session.accountId)) });
   },
  },
  {
   method: "POST",
   path: "/account/keys/save/options",
   handle: async (ctx) => {
    const session = await writeBrowserSession(ctx, sessionOf);
    const prepared = await keyAction(() => prepareKeySave(ctx.deps, personOf(session.accountId), ctx.readJson()));
    ctx.json(200, stepReply(prepared));
   },
  },
  {
   method: "POST",
   path: "/account/keys/save",
   handle: async (ctx) => {
    const session = await writeBrowserSession(ctx, sessionOf);
    const saved = await keyAction(() => recordKeySave(ctx.deps, relyingPartyOf(ctx.deps.config), personOf(session.accountId), ctx.readJson()));
    // SR1-PROOF-KEY-PROVENANCE: a key an operator (proof) session saves is recorded against that session. Paid work on a proof
    // account is admitted only for a key so recorded, so a key saved any other way, or by an earlier run, is never spent on.
    const token = sessionTokenOf(ctx.headers, sessionCookieName(ctx.deps.config));
    if (session.operatorIssued) {
     if (token === undefined) throw new HttpError(401, "unauthenticated");
     await keyAction(() => recordProofKey(ctx.deps, session.accountId, token, saved));
    }
    ctx.json(200, saved);
   },
  },
  {
   method: "POST",
   path: "/account/keys/test",
   handle: async (ctx) => {
    const session = await writeBrowserSession(ctx, sessionOf);
    const result = await keyAction(() => testStudioKey(ctx.deps, session.accountId, ctx.readJson()));
    if (result.status === "recorded") ctx.json(200, { probe: result.probe });
    else if (result.status === "rate_limited") ctx.json(429, { error: "rate_limited", message: "Wait a minute before testing this key again." });
    else if (result.status === "not_testable") ctx.json(400, { error: "not_testable" });
    else if (result.status === "key_missing") ctx.json(404, { error: "key_missing" });
    else ctx.json(409, { error: "key_changed" });
   },
  },
  {
   method: "POST",
   path: "/account/keys/remove/options",
   handle: async (ctx) => {
    const session = await writeBrowserSession(ctx, sessionOf);
    const prepared = await keyAction(() => prepareKeyRemove(ctx.deps, personOf(session.accountId), ctx.readJson()));
    ctx.json(200, stepReply(prepared));
   },
  },
  {
   method: "POST",
   path: "/account/keys/remove",
   handle: async (ctx) => {
    const session = await writeBrowserSession(ctx, sessionOf);
    const removed = await keyAction(() => recordKeyRemove(ctx.deps, relyingPartyOf(ctx.deps.config), personOf(session.accountId), ctx.readJson()));
    ctx.json(200, removed);
   },
  },
 ];
}
