import { creativeStationSchema } from "../../../../packages/core/src/studio/common.ts";
import { studioAssetRefSchema, type StudioAssetRef } from "../../../../packages/core/src/studio/asset-ref.ts";
import { studioProjectKindSchema } from "../../../../packages/core/src/studio/projects.ts";
import type { Json, StateDatabase, StateTransaction } from "../../../../packages/pipeline/src/hosted/production-state.ts";
import { studioArtifactPointerPath, studioArtifactRevisionPath, studioDigest, studioReviewHeadPath, type StudioPerson, type StudioRuntime } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import { assertStudioAccessCurrent, studioAccessOf, StudioAccessRefused, type StudioAccess } from "../../../../packages/pipeline/src/hosted/studio/access.ts";
import { readStudioProductionLibrary, readStudioProductionLibraryMedia, StudioProductionLibraryKindRefused, type StudioProductionLibraryItem } from "../../../../packages/pipeline/src/hosted/studio/production-library.ts";
import { STUDIO_MEDIA_TYPES, studioGrantedMediaFrom } from "../../../../packages/pipeline/src/hosted/studio/media-store.ts";
import { createStudioProject, readStudioPlacement, StudioProjectRefused } from "../../../../packages/pipeline/src/hosted/studio/projects.ts";
import { acceptStudioSharedProposal, pinStudioAssetNote, proposeStudioShareUp, readStudioAssetState, sendBackStudioSharedProposal, StudioSharedRefused, withdrawStudioAssetNote } from "../../../../packages/pipeline/src/hosted/studio/shared-change.ts";
import { isStudioProductionArchived } from "../../../../packages/pipeline/src/hosted/studio/production-listing.ts";
import { readStudioAssetView, readStudioProductionShared, readStudioProjectView, readStudioSharedLibrary } from "../../../../packages/pipeline/src/hosted/studio/shared-views.ts";
import { readStudioHomeView, type StudioStageViewOptions } from "../../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { studioViewMediaRefs } from "../../../../packages/pipeline/src/hosted/studio/review-media.ts";
import { readScopedStudioStageView, scopedStudioTimelineOptions } from "../../../../packages/pipeline/src/hosted/studio/scope.ts";
import { StudioStageCallRefused } from "../../../../packages/pipeline/src/hosted/studio/stage-calls.ts";
import { STUDIO_GATE_RELEASE } from "../../../../packages/pipeline/src/hosted/studio/release-data.ts";
import { studioProductionOf, StudioViewRefused } from "../../../../packages/pipeline/src/hosted/studio/views.ts";
import { prepareOwnerAct, recordOwnerAct, StudioOwnerActRefused, type OwnerActChallengeRecord } from "../../../../packages/pipeline/src/hosted/studio/owner-acts.ts";
import { ownerActChallengePath } from "../../../../packages/pipeline/src/hosted/studio/owner-act-paths.ts";
import { HttpError, type StudioContext, type StudioRouteModule } from "../http.ts";
import { limitsWebAuthnChallenge, studioOwnerActOptions } from "../limits.ts";
import { parseMediaRange } from "../media-range.ts";
import { listAgentGrants } from "../oauth.ts";
import { createStudioAssertionVerifier, hasStudioPasskey, relyingPartyOf } from "../passkeys.ts";
import { serveSharedAssetImage, sharedAssetImage } from "../shared-image.ts";
import { assetScreenView, libraryMediaKey, productionLibraryScreenView, productionSharedScreenView, projectScreenView, sharedLibraryScreenView } from "../shared-screen-views.ts";
import { loadSession, requireBrowserSession, requireSignedInWrite, sessionCookieName, sessionTokenOf, type BrowserSession } from "../session.ts";

const PRODUCTION_ID = /^[A-Za-z0-9_-]{1,100}$/;
const NOTE_ID = /^note_[A-Za-z0-9_-]{1,123}$/;
const PROPOSAL_ID = /^prop_[a-f0-9]{32}$/;
const CHALLENGE_ID = /^[A-Za-z0-9_-]{1,200}$/;
const TIME_ZONE = /^[A-Za-z0-9_+\-/]{1,64}$/;
const MEDIA_HEX = /^[a-f0-9]{64}$/;
const WHOLE_BODY_LIMIT = 16 * 1024 * 1024;
const STATUS: Readonly<Record<string, number>> = {
 invalid_body: 400, invalid_document: 400, invalid_payload: 400, invalid_kind: 400, note_required: 400,
 not_author: 403, verifier_refused: 403, not_found: 404, not_studio: 404, not_owner: 404,
 view_changed: 409, moved: 409, consumed: 409, below_committed: 409, too_many_runs: 409, notes_open: 409, not_waiting: 409, blocked: 409, too_many_productions: 409, nothing_to_share: 409, not_open: 409, expired: 410,
};

async function guarded<T>(fn: () => Promise<T>): Promise<T> {
 try { return await fn(); }
 catch (error) {
  if (error instanceof StudioSharedRefused || error instanceof StudioViewRefused || error instanceof StudioOwnerActRefused || error instanceof StudioAccessRefused || error instanceof StudioProductionLibraryKindRefused) {
   const status = STATUS[error.code];
   if (status !== undefined) throw new HttpError(status, error.code === "not_studio" ? "not_found" : error.code);
  }
  throw error;
 }
}
function bodyOf(ctx: StudioContext, allowed: readonly string[]): Record<string, unknown> {
 const body = ctx.readJson();
 if (body === null || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((key) => !allowed.includes(key))) throw new HttpError(400, "invalid_body");
 return body as Record<string, unknown>;
}
function digestOf(body: Record<string, unknown>): string {
 const digest = body.viewDigest;
 if (typeof digest !== "string" || digest.length < 1 || digest.length > 2000) throw new HttpError(400, "invalid_body");
 return digest;
}
function assetOf(ctx: StudioContext, type?: "rights"): StudioAssetRef {
 const asset = studioAssetRefSchema.safeParse({ projectId: ctx.params.projectId, type: type ?? ctx.params.type, key: ctx.params.key });
 if (!asset.success) throw new HttpError(404, "not_found");
 return asset.data;
}
async function addressOf(rt: StudioRuntime, ctx: StudioContext, accountId: string): Promise<{ readonly accountId: string; readonly productionId: string }> {
 const productionId = ctx.params.id ?? "";
 if (!PRODUCTION_ID.test(productionId)) throw new HttpError(404, "not_found");
 const address = { accountId, productionId };
 await studioProductionOf(rt.db, address);
 if (await isStudioProductionArchived(rt.db, address)) throw new HttpError(404, "not_found");
 return address;
}
function owner(accountId: string): StudioPerson { return { kind: "person", accountId }; }

/** Delegates can read the library of their invited production, but no other member or project page. */
async function libraryAccess(rt: StudioRuntime, ctx: StudioContext, session: BrowserSession): Promise<StudioAccess> {
 const productionId = ctx.params.id ?? "";
 if (!PRODUCTION_ID.test(productionId)) throw new HttpError(404, "not_found");
 const access = await studioAccessOf(rt.db, session, productionId);
 if (access.viewer.kind === "member" && access.viewer.role !== "delegate") throw new HttpError(404, "not_found");
 return access;
}
async function librarySnapshot<T>(rt: StudioRuntime, ctx: StudioContext, session: BrowserSession, access: StudioAccess, read: (tx: StateTransaction) => Promise<T>): Promise<T> {
 const token = sessionTokenOf(ctx.headers, sessionCookieName(ctx.deps.config));
 if (token === undefined) throw new HttpError(401, "unauthenticated");
 return rt.db.transaction(async (tx) => {
  const db: StateDatabase = {
   get: tx.get.bind(tx), transaction: (body) => body(tx),
   listActions: async () => { throw new Error("actions are not read by the library response fence"); },
  };
  const current = await loadSession({ ...ctx.deps, db }, token, ctx.deps.clock.now());
  if (current === null || current.accountId !== session.accountId || current.email !== session.email || current.standing !== session.standing) throw new HttpError(401, "unauthenticated");
  await assertStudioAccessCurrent(tx, access);
  return read(tx);
 });
}

/** The options a member's scoped stage reads use, built as the stage and stage media routes build them. */
async function stageOptionsOf(rt: StudioRuntime, access: StudioAccess, ctx: StudioContext): Promise<StudioStageViewOptions> {
 const [agentGrants, passkey] = await Promise.all([listAgentGrants({ db: rt.db }, access.address.accountId), hasStudioPasskey(rt.db, access.person.accountId)]);
 const requested = ctx.url.searchParams.get("tz") ?? "";
 return scopedStudioTimelineOptions(rt, access, { reads: { release: rt.release ?? STUDIO_GATE_RELEASE, agentGrants }, hasPasskey: passkey !== false, timeZone: TIME_ZONE.test(requested) ? requested : "UTC" });
}

/**
 * A delegate's Library rows: only a revision their own scoped stage view shows, matched on its exact artifact, revision and
 * digest before any row metadata is used, and played from the stage media URL that view authorized. The raw program a
 * review copy was made from is not a stage ref, so it stays the owner's; the review copy plays on its stage.
 */
async function delegateLibrary(rt: StudioRuntime, ctx: StudioContext, access: StudioAccess, items: readonly StudioProductionLibraryItem[]): Promise<{ readonly rows: readonly StudioProductionLibraryItem[]; readonly urls: ReadonlyMap<string, string>; readonly reviewHead: unknown }> {
 const reviewHead = await rt.db.get(studioReviewHeadPath(access.address.accountId, access.address.productionId));
 const options = await stageOptionsOf(rt, access, ctx);
 const ownerAgentGrants = (accountId: string) => listAgentGrants({ db: rt.db }, accountId);
 const shown = new Map<string, string>();
 for (const stageId of new Set(items.flatMap((item) => item.stage === null ? [] : [item.stage.id]))) {
  const refs = await readScopedStudioStageView(rt, access, stageId, options, ownerAgentGrants).then(studioViewMediaRefs, (error: unknown) => {
   if (error instanceof StudioAccessRefused) return [];
   if (error instanceof StudioStageCallRefused && error.code === "view_changed") throw new StudioSharedRefused("view_changed", "This changed. Reload and try again.");
   throw error;
  });
  for (const ref of refs) shown.set(JSON.stringify([stageId, ref.artifactId, ref.revision, ref.digest]), ref.url);
 }
 const urls = new Map<string, string>(), rows: StudioProductionLibraryItem[] = [];
 for (const item of items) {
  if (item.stage === null) continue;
  const url = shown.get(JSON.stringify([item.stage.id, item.media.artifactId, item.media.revision, item.media.digest]));
  if (url === undefined) continue;
  urls.set(libraryMediaKey(item.media), url);
  rows.push(item);
 }
 return { rows, urls, reviewHead };
}

/** All project addresses belong to the session account. A member never gets an owner's project records. */
export function studioSharedRoutes(rt: StudioRuntime): StudioRouteModule {
 const routes: StudioRouteModule = [
  {
   method: "POST", path: "/api/studio/projects",
   handle: async (ctx) => {
    const session = await requireSignedInWrite(ctx);
    const body = bodyOf(ctx, ["createToken", "parent", "kind", "title", "label", "plannedEpisodes"]);
    const kind = studioProjectKindSchema.safeParse(body.kind);
    if (!kind.success || typeof body.createToken !== "string" || typeof body.title !== "string" ||
     !(body.parent === null || typeof body.parent === "string") || (body.label !== undefined && typeof body.label !== "string") ||
     (body.plannedEpisodes !== undefined && (typeof body.plannedEpisodes !== "number" || !Number.isSafeInteger(body.plannedEpisodes)))) throw new HttpError(400, "invalid_body");
    try {
     ctx.json(200, await createStudioProject(rt, session.accountId, owner(session.accountId), {
      createToken: body.createToken, parent: body.parent, kind: kind.data, title: body.title,
      ...(typeof body.label === "string" ? { label: body.label } : {}), ...(typeof body.plannedEpisodes === "number" ? { plannedEpisodes: body.plannedEpisodes } : {}),
     }));
    } catch (error) {
     if (error instanceof StudioProjectRefused) {
      const status = ["title_taken", "too_many", "already_placed", "conflict"].includes(error.code) ? 409 : 400;
      ctx.json(status, { error: error.code }); return;
     }
     throw error;
    }
   },
  },
  {
   method: "GET", path: "/api/studio/projects/:projectId",
   handle: async (ctx) => {
    const session = await requireBrowserSession(ctx);
    await guarded(async () => {
     const grants = await listAgentGrants({ db: rt.db }, session.accountId);
     const passkey = await hasStudioPasskey(rt.db, session.accountId);
     const requested = ctx.url.searchParams.get("tz") ?? "";
     const home = await readStudioHomeView(rt, session.accountId, owner(session.accountId), { reads: { release: rt.release ?? STUDIO_GATE_RELEASE, agentGrants: grants }, hasPasskey: passkey !== false, timeZone: TIME_ZONE.test(requested) ? requested : "UTC" });
     const view = await readStudioProjectView(rt, session.accountId, owner(session.accountId), ctx.params.projectId ?? "", home);
     ctx.json(200, projectScreenView(view));
    });
   },
  },
  {
   method: "GET", path: "/api/studio/projects/:projectId/shared",
   handle: async (ctx) => {
    const session = await requireBrowserSession(ctx);
    await guarded(async () => {
     const view = await readStudioSharedLibrary(rt, session.accountId, owner(session.accountId), ctx.params.projectId ?? "", ctx.url.searchParams.get("kind") ?? "All", ctx.url.searchParams.get("where") ?? "All");
     ctx.json(200, sharedLibraryScreenView(view));
    });
   },
  },
  {
   method: "GET", path: "/api/studio/projects/:projectId/shared/:type/:key",
   handle: async (ctx) => {
    const session = await requireBrowserSession(ctx);
    await guarded(async () => {
     const view = await readStudioAssetView(rt, session.accountId, owner(session.accountId), assetOf(ctx));
     const [hasPasskey, image] = await Promise.all([hasStudioPasskey(rt.db, session.accountId), sharedAssetImage(rt, session.accountId, view)]);
     ctx.json(200, assetScreenView(view, hasPasskey !== false, image, session.accountId));
    });
   },
  },
  {
   method: "GET", path: "/api/studio/projects/:projectId/shared/:type/:key/media/:hex",
   handle: async (ctx) => {
    if (ctx.signal.aborted) return;
    const session = await requireBrowserSession(ctx), asset = assetOf(ctx);
    const hex = ctx.params.hex ?? "", productions = ctx.url.searchParams.getAll("production");
    if (!MEDIA_HEX.test(hex) || productions.length !== 1 || !PRODUCTION_ID.test(productions[0]!)) throw new HttpError(404, "not_found");
    const address = { accountId: session.accountId, productionId: productions[0]! };
    await guarded(() => serveSharedAssetImage(rt, ctx, session, asset, address, `sha256:${hex}`));
   },
  },
  {
   method: "POST", path: "/api/studio/projects/:projectId/shared/:type/:key/calls",
   handle: async (ctx) => {
    const session = await requireSignedInWrite(ctx), asset = assetOf(ctx), body = bodyOf(ctx, ["viewDigest", "call", "proposalId", "acceptDigest"]);
    const viewDigest = digestOf(body);
    if (body.call !== "accept" && body.call !== "send_back") throw new HttpError(400, "invalid_body");
    // Accept is bound to the proposal and the impact the owner was shown. Send back needs only the asset state.
    const accepting = body.call === "accept";
    if (accepting ? typeof body.proposalId !== "string" || !PROPOSAL_ID.test(body.proposalId) || typeof body.acceptDigest !== "string" || body.acceptDigest.length < 1 || body.acceptDigest.length > 2000
     : body.proposalId !== undefined || body.acceptDigest !== undefined) throw new HttpError(400, "invalid_body");
    await guarded(async () => {
     if (accepting) {
      await acceptStudioSharedProposal(rt, session.accountId, owner(session.accountId), { asset, proposalId: body.proposalId as string, viewDigest, acceptDigest: body.acceptDigest as string });
     } else {
      const state = await readStudioAssetState(rt.db, session.accountId, asset);
      if (state.pending === null) throw new StudioSharedRefused("not_waiting", "There is nothing to make a call on yet.");
      await sendBackStudioSharedProposal(rt, session.accountId, owner(session.accountId), { asset, proposalId: state.pending.proposalId, viewDigest });
     }
     ctx.json(200, { ok: true });
    });
   },
  },
  {
   method: "POST", path: "/api/studio/projects/:projectId/shared/:type/:key/notes",
   handle: async (ctx) => {
    const session = await requireSignedInWrite(ctx), asset = assetOf(ctx), body = bodyOf(ctx, ["viewDigest", "body"]);
    const viewDigest = digestOf(body);
    if (typeof body.body !== "string" || body.body.length === 0 || [...body.body].length > 2000) throw new HttpError(400, "invalid_body");
    await guarded(async () => {
     await readStudioAssetView(rt, session.accountId, owner(session.accountId), asset);
     ctx.json(200, await pinStudioAssetNote(rt, session.accountId, owner(session.accountId), { asset, viewDigest, body: body.body as string }));
    });
   },
  },
  {
   method: "POST", path: "/api/studio/projects/:projectId/shared/:type/:key/notes/:noteId/withdraw",
   handle: async (ctx) => {
    const session = await requireSignedInWrite(ctx), asset = assetOf(ctx), noteId = ctx.params.noteId ?? "";
    if (!NOTE_ID.test(noteId)) throw new HttpError(404, "not_found");
    const body = bodyOf(ctx, []);
    if (Object.keys(body).length) throw new HttpError(400, "invalid_body");
    await guarded(async () => { await withdrawStudioAssetNote(rt, session.accountId, owner(session.accountId), { asset, noteId }); ctx.json(200, { ok: true }); });
   },
  },
  {
   method: "GET", path: "/api/studio/productions/:id/shared",
   handle: async (ctx) => {
    const session = await requireBrowserSession(ctx);
    await guarded(async () => {
     const address = await addressOf(rt, ctx, session.accountId);
     if (await readStudioPlacement(rt.db, address) === null) throw new HttpError(409, "unplaced");
     const view = await readStudioProductionShared(rt, address, owner(session.accountId));
     ctx.json(200, productionSharedScreenView(view));
    });
   },
  },
  {
   method: "POST", path: "/api/studio/productions/:id/shared/share",
   handle: async (ctx) => {
    const session = await requireSignedInWrite(ctx), body = bodyOf(ctx, ["stageId", "viewDigest", "projectId"]);
    const stage = creativeStationSchema.safeParse(body.stageId), viewDigest = digestOf(body);
    if (!stage.success || (body.projectId !== undefined && typeof body.projectId !== "string")) throw new HttpError(400, "invalid_body");
    await guarded(async () => {
     const address = await addressOf(rt, ctx, session.accountId);
     ctx.json(200, await proposeStudioShareUp(rt, address, owner(session.accountId), { stageId: stage.data, viewDigest, ...(typeof body.projectId === "string" ? { projectId: body.projectId } : {}) }));
    });
   },
  },
  {
   method: "GET", path: "/api/studio/productions/:id/library",
   handle: async (ctx) => {
    const session = await requireBrowserSession(ctx, { members: true });
    await guarded(async () => {
     const access = await libraryAccess(rt, ctx, session);
     const view = await readStudioProductionLibrary(rt, access.address, ctx.url.searchParams.get("kind"));
     const isOwner = access.viewer.kind === "owner";
     const delegate = isOwner ? null : await delegateLibrary(rt, ctx, access, view.items);
     const items = await librarySnapshot(rt, ctx, session, access, async (tx) => {
      if (delegate === null) return view.items;
      const { accountId, productionId } = access.address;
      if (studioDigest(await tx.get(studioReviewHeadPath(accountId, productionId))) !== studioDigest(delegate.reviewHead)) throw new StudioSharedRefused("view_changed", "This changed. Reload and try again.");
      const rows: StudioProductionLibraryItem[] = [];
      for (const item of delegate.rows) {
       const pointer = await tx.get(studioArtifactPointerPath(accountId, productionId, item.artifactId));
       const record = await tx.get<{ readonly digest?: unknown }>(studioArtifactRevisionPath(accountId, productionId, item.artifactId, item.revision));
       const stored = await studioGrantedMediaFrom(tx, access.address, item.media.digest, false);
       if (pointer === null || record?.digest !== item.media.digest || stored === null || stored.bytes !== item.bytes || stored.mediaType !== item.mediaType) continue;
       rows.push(item);
      }
      return rows;
     });
     ctx.json(200, productionLibraryScreenView({ ...view, items }, isOwner, delegate?.urls));
    });
   },
  },
  {
   method: "GET", path: "/api/studio/productions/:id/library/media/:hex",
   handle: async (ctx) => {
    if (ctx.signal.aborted) return;
    const session = await requireBrowserSession(ctx, { members: true }), hex = ctx.params.hex ?? "";
    const artifacts = ctx.url.searchParams.getAll("artifact"), revisions = ctx.url.searchParams.getAll("revision");
    if (!MEDIA_HEX.test(hex) || artifacts.length !== 1 || revisions.length !== 1 || !/^[1-9][0-9]{0,8}$/.test(revisions[0]!)) {
     throw new HttpError(404, "not_found");
    }
    const descriptor = { artifactId: artifacts[0]!, revision: Number(revisions[0]), digest: `sha256:${hex}` };
    await guarded(async () => {
     const access = await libraryAccess(rt, ctx, session), store = rt.media?.store;
     // A delegate plays only the stage media URLs their Library rows name; this route serves the owner's indexed revisions.
     if (access.viewer.kind !== "owner" || store === undefined) throw new HttpError(404, "not_found");
     const media = await readStudioProductionLibraryMedia(rt, access.address, descriptor);
     if (media === null || !STUDIO_MEDIA_TYPES.some((type) => type === media.mediaType)) throw new HttpError(404, "not_found");
     // The store's stat/read permit the owner's F4 layer fallback.
     const assertMediaCurrent = () => librarySnapshot(rt, ctx, session, access, async (tx) => {
      const current = await studioGrantedMediaFrom(tx, access.address, descriptor.digest, true);
      if (current === null || current.bytes !== media.bytes || current.mediaType !== media.mediaType) throw new HttpError(404, "not_found");
     });
     await assertMediaCurrent();
     if (ctx.signal.aborted) return;
     const header = ctx.headers.range, range = Array.isArray(header) ? "invalid" : parseMediaRange(header, media.bytes);
     if (range === "invalid" || (range === null && media.bytes > WHOLE_BODY_LIMIT)) {
      ctx.send(416, { "content-range": `bytes */${media.bytes}`, "cache-control": "private, no-store" }, "");
      return;
     }
     const selected = range ?? { start: 0, end: media.bytes - 1 };
     const bytes = await store.readRange(access.address, descriptor.digest, selected, ctx.signal);
     if (ctx.signal.aborted) return;
     if (bytes === null || bytes.byteLength !== selected.end - selected.start + 1) throw new HttpError(404, "not_found");
     const current = await readStudioProductionLibraryMedia(rt, access.address, descriptor);
     if (current === null || current.mediaType !== media.mediaType || current.bytes !== media.bytes) throw new HttpError(404, "not_found");
     await assertMediaCurrent();
     if (ctx.signal.aborted) return;
     ctx.send(range === null ? 200 : 206, {
      "content-type": media.mediaType, "content-length": String(bytes.byteLength), "accept-ranges": "bytes", "cache-control": "private, no-store",
      ...(range === null ? {} : { "content-range": `bytes ${selected.start}-${selected.end}/${media.bytes}` }),
     }, bytes);
    });
   },
  },
  {
   method: "POST", path: "/api/studio/projects/:projectId/shared/rights/:key/withdraw/options",
   handle: async (ctx) => {
    const session = await requireSignedInWrite(ctx), asset = assetOf(ctx, "rights");
    const body = bodyOf(ctx, []);
    if (Object.keys(body).length) throw new HttpError(400, "invalid_body");
    await guarded(async () => {
     await readStudioAssetView(rt, session.accountId, owner(session.accountId), asset);
     const prepared = await prepareOwnerAct(rt.db, session.accountId, { actor: owner(session.accountId), act: { kind: "withdraw_rights_grant", layer: { kind: "project", projectId: asset.projectId }, recordId: asset.key } }, studioOwnerActOptions(ctx.deps, sessionTokenOf(ctx.headers, sessionCookieName(ctx.deps.config))));
     ctx.json(200, { challengeId: prepared.challengeId, webAuthnChallenge: limitsWebAuthnChallenge(prepared), expiresAt: prepared.challenge.expiresAt });
    });
   },
  },
  {
   method: "POST", path: "/api/studio/projects/:projectId/shared/rights/:key/withdraw",
   handle: async (ctx) => {
    const session = await requireSignedInWrite(ctx), asset = assetOf(ctx, "rights"), body = bodyOf(ctx, ["challengeId", "response"]);
    if (typeof body.challengeId !== "string" || !CHALLENGE_ID.test(body.challengeId) || body.response === undefined) throw new HttpError(400, "invalid_body");
    await guarded(async () => {
     const challenge = await rt.db.get<OwnerActChallengeRecord>(ownerActChallengePath(session.accountId, body.challengeId as string));
     if (challenge === null || challenge.act.kind !== "withdraw_rights_grant" || challenge.act.layer.kind !== "project" || challenge.act.layer.projectId !== asset.projectId || challenge.act.recordId !== asset.key) throw new HttpError(404, "not_found");
     const actor = owner(session.accountId);
     await recordOwnerAct(rt.db, session.accountId, { challengeId: body.challengeId as string, actor, response: body.response as Json }, { ...studioOwnerActOptions(ctx.deps, sessionTokenOf(ctx.headers, sessionCookieName(ctx.deps.config))), verifier: createStudioAssertionVerifier({ db: rt.db, rp: relyingPartyOf(ctx.deps.config), person: actor }) });
     ctx.json(200, { ok: true });
    });
   },
  },
 ];
 return routes.map((route) => ({ ...route, bearerRefusalStatus: 401 as const }));
}
