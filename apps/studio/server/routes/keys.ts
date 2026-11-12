import type { StudioRouteModule } from "../http.ts";
import { keyStatuses, prepareKeyRemove, prepareKeySave, recordKeyRemove, recordKeySave } from "../keys.ts";
import { relyingPartyOf } from "../passkeys.ts";
import type { StudioPerson } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import { readBrowserSession, refusals, stepReply, writeBrowserSession } from "./browser-act.ts";
import type { PasskeySessionOf } from "./passkeys.ts";

function personOf(accountId: string): StudioPerson {
 return { kind: "person", accountId };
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
    ctx.json(200, { keys: await keyStatuses(ctx.deps, session.accountId) });
   },
  },
  {
   method: "POST",
   path: "/account/keys/save/options",
   handle: async (ctx) => {
    const session = await writeBrowserSession(ctx, sessionOf);
    const prepared = await refusals(() => prepareKeySave(ctx.deps, personOf(session.accountId), ctx.readJson()));
    ctx.json(200, stepReply(prepared));
   },
  },
  {
   method: "POST",
   path: "/account/keys/save",
   handle: async (ctx) => {
    const session = await writeBrowserSession(ctx, sessionOf);
    const saved = await refusals(() => recordKeySave(ctx.deps, relyingPartyOf(ctx.deps.config), personOf(session.accountId), ctx.readJson()));
    ctx.json(200, saved);
   },
  },
  {
   method: "POST",
   path: "/account/keys/remove/options",
   handle: async (ctx) => {
    const session = await writeBrowserSession(ctx, sessionOf);
    const prepared = await refusals(() => prepareKeyRemove(ctx.deps, personOf(session.accountId), ctx.readJson()));
    ctx.json(200, stepReply(prepared));
   },
  },
  {
   method: "POST",
   path: "/account/keys/remove",
   handle: async (ctx) => {
    const session = await writeBrowserSession(ctx, sessionOf);
    const removed = await refusals(() => recordKeyRemove(ctx.deps, relyingPartyOf(ctx.deps.config), personOf(session.accountId), ctx.readJson()));
    ctx.json(200, removed);
   },
  },
 ];
}
