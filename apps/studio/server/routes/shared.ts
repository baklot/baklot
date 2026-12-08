import { artifactIdSchema, creativeStationSchema, digestSchema } from "../../../../packages/core/src/studio/common.ts";
import { sharedAssetDefinitionOf } from "../../../../packages/core/src/studio/shared-assets.ts";
import { studioAssetRefSchema, studioProjectIdSchema, type StudioAssetRef } from "../../../../packages/core/src/studio/asset-ref.ts";
import { studioProjectChain, studioProjectKindSchema } from "../../../../packages/core/src/studio/projects.ts";
import type { Json, StateDatabase, StateTransaction } from "../../../../packages/pipeline/src/hosted/production-state.ts";
import { studioArtifactRevisionPath, type StudioPerson, type StudioRuntime } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import { assertStudioAccessCurrent, studioAccessOf, StudioAccessRefused, type StudioAccess } from "../../../../packages/pipeline/src/hosted/studio/access.ts";
import { readStudioProductionLibrary, readStudioProductionLibraryMedia, StudioProductionLibraryChanged, StudioProductionLibraryKindRefused, type StudioLibraryStageScope } from "../../../../packages/pipeline/src/hosted/studio/production-library.ts";
import { loadStudioArtifacts } from "../../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { captureStudioAudioConsent, studioAudioReviewConsent } from "../../../../packages/pipeline/src/hosted/studio/audio/consent.ts";
import { STUDIO_MEDIA_TYPES, studioGrantedMediaFrom } from "../../../../packages/pipeline/src/hosted/studio/media-store.ts";
import { createStudioProject, readStudioPlacement, readStudioProjects, StudioProjectRefused } from "../../../../packages/pipeline/src/hosted/studio/projects.ts";
import { acceptStudioSharedProposal, proposeStudioShareUp, readStudioAssetState, retryStudioSharedRecompiles, StudioSharedRefused, withdrawStudioAssetNote } from "../../../../packages/pipeline/src/hosted/studio/shared-change.ts";
import { askStudioSharedChange, createStudioSharedAsset, readStudioSharedWork, readStudioSharedWorkBrief, sendBackStudioSharedWork, studioSharedAssetOfKind, StudioSharedWorkRefused } from "../../../../packages/pipeline/src/hosted/studio/shared-work.ts";
import { STUDIO_SHARED_ASSET_KINDS, type StudioSharedAssetKind } from "../../../../packages/core/src/studio/shared-request.ts";
import { isStudioProductionArchived } from "../../../../packages/pipeline/src/hosted/studio/production-listing.ts";
import { assertStudioAssetVisible, assertStudioSharedConsent, captureStudioSharedConsent, readStudioAssetView, readStudioProductionShared, readStudioProjectView, readStudioSharedLibrary } from "../../../../packages/pipeline/src/hosted/studio/shared-views.ts";
import { readStudioHomeView, type StudioStageViewOptions } from "../../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { studioViewMediaRefs } from "../../../../packages/pipeline/src/hosted/studio/review-media.ts";
import { readScopedStudioMemberStage, type StudioScopedMemberStageRead } from "../../../../packages/pipeline/src/hosted/studio/scope.ts";
import { StudioStageCallRefused } from "../../../../packages/pipeline/src/hosted/studio/stage-calls.ts";
import { STUDIO_GATE_RELEASE } from "../../../../packages/pipeline/src/hosted/studio/release-data.ts";
import { studioProductionOf, StudioViewRefused } from "../../../../packages/pipeline/src/hosted/studio/views.ts";
import { prepareOwnerAct, recordOwnerAct, StudioOwnerActRefused, type OwnerActChallengeRecord } from "../../../../packages/pipeline/src/hosted/studio/owner-acts.ts";
import { ownerActChallengePath } from "../../../../packages/pipeline/src/hosted/studio/owner-act-paths.ts";
import { makeStudioFreeformAsset, readStudioAssetMaking, storeStudioLibraryUpload, StudioAssetNewRefused, STUDIO_ASSET_MAKE_KIND, STUDIO_LIBRARY_UPLOAD_MAX_BYTES, studioLibraryFilePath, type StudioLibraryFileRecord, type StudioLibraryRightsDeclaration } from "../../../../packages/pipeline/src/hosted/studio/asset-new.ts";
import { consentGrantChoicesCurrent, readConsentGrantChoices } from "../../../../packages/pipeline/src/hosted/studio/consent-grant.ts";
import { recoverStudioMadeAsset } from "../../../../packages/pipeline/src/hosted/studio/asset-result.ts";
import type { AssetScreenView, SharedProject } from "../../web/api-shared.ts";
import { HttpError, type StudioContext, type StudioRouteModule } from "../http.ts";
import { limitsWebAuthnChallenge, studioOwnerActOptions } from "../limits.ts";
import { parseMediaRange } from "../media-range.ts";
import { listAgentGrants } from "../oauth.ts";
import { createStudioAssertionVerifier, hasStudioPasskey, relyingPartyOf } from "../passkeys.ts";
import { serveSharedAssetImage, sharedAssetImage } from "../shared-image.ts";
import { assetScreenView, libraryMediaKey, makingScreenView, queuedScreenView, productionLibraryScreenView, productionSharedScreenView, projectScreenView, sharedLibraryScreenView } from "../shared-screen-views.ts";
import { loadSession, requireBrowserSession, requireSignedInWrite, sessionCookieName, sessionTokenOf, type BrowserSession } from "../session.ts";

const PRODUCTION_ID = /^[A-Za-z0-9_-]{1,100}$/;
const NOTE_ID = /^note_[A-Za-z0-9_-]{1,123}$/;
const PROPOSAL_ID = /^prop_[a-f0-9]{32}$/;
const CHALLENGE_ID = /^[A-Za-z0-9_:-]{1,200}$/;
const TIME_ZONE = /^[A-Za-z0-9_+\-/]{1,64}$/;
const MEDIA_HEX = /^[a-f0-9]{64}$/;
const WHOLE_BODY_LIMIT = 16 * 1024 * 1024;
const STATUS: Readonly<Record<string, number>> = {
 invalid_body: 400, invalid_document: 400, invalid_payload: 400, invalid_kind: 400, note_required: 400,
 not_author: 403, verifier_refused: 403, not_found: 404, not_studio: 404, not_owner: 404,
 view_changed: 409, moved: 409, consumed: 409, below_committed: 409, too_many_runs: 409, notes_open: 409, not_waiting: 409, blocked: 409, too_many_productions: 409, nothing_to_share: 409, not_open: 409, expired: 410,
 unsupported_type: 415, too_large: 413, invalid_file: 400, invalid_name: 400, library_unavailable: 409, kind_not_made: 409, file_required: 409, name_taken: 409, busy: 409, holder_unavailable: 409,
 rights_missing: 409, rights_withdrawn: 409, rights_required: 409, rights_moved: 409, kind_not_here: 409,
};

async function guarded<T>(fn: () => Promise<T>): Promise<T> {
 try { return await fn(); }
 catch (error) {
  if (error instanceof StudioSharedRefused || error instanceof StudioViewRefused || error instanceof StudioOwnerActRefused
   || error instanceof StudioAccessRefused || error instanceof StudioProductionLibraryKindRefused || error instanceof StudioProductionLibraryChanged
   || error instanceof StudioStageCallRefused || error instanceof StudioAssetNewRefused) {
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
/** Match the live session to the request before returning the material read for it. */
async function assertResponseSession(ctx: StudioContext, session: BrowserSession, tx: StateTransaction): Promise<void> {
 const token = sessionTokenOf(ctx.headers, sessionCookieName(ctx.deps.config));
 if (token === undefined) throw new HttpError(401, "unauthenticated");
 const db: StateDatabase = {
  get: tx.get.bind(tx), transaction: (body) => body(tx),
  listActions: async () => { throw new Error("actions are not read by the session response fence"); },
 };
 const current = await loadSession({ ...ctx.deps, db }, token, ctx.deps.clock.now());
 if (current === null || current.accountId !== session.accountId || current.email !== session.email || current.standing !== session.standing) throw new HttpError(401, "unauthenticated");
}

async function sharedResponseSnapshot(rt: StudioRuntime, ctx: StudioContext, session: BrowserSession, items: readonly { readonly asset: StudioAssetRef; readonly version: number }[]): Promise<void> {
 const fences = await captureStudioSharedConsent(rt.db, session.accountId, items);
 await rt.db.transaction(async (tx) => {
  await assertResponseSession(ctx, session, tx);
  await assertStudioSharedConsent(tx, fences, new Date((rt.clock ?? Date.now)()).toISOString());
 });
}

async function librarySnapshot<T>(rt: StudioRuntime, ctx: StudioContext, session: BrowserSession, access: StudioAccess, read: (tx: StateTransaction) => Promise<T>): Promise<T> {
 return rt.db.transaction(async (tx) => {
  await assertResponseSession(ctx, session, tx);
  await assertStudioAccessCurrent(tx, access);
  return read(tx);
 });
}

function delegateLibraryScope(rt: StudioRuntime, ctx: StudioContext, access: StudioAccess): {
 readonly scopeStage: StudioLibraryStageScope;
 readonly urls: ReadonlyMap<string, string>;
 readonly assertCurrent: (tx: StateTransaction) => Promise<void>;
} {
 const urls = new Map<string, string>();
 const checks: StudioScopedMemberStageRead["assertCurrent"][] = [];
 const requested = ctx.url.searchParams.get("tz") ?? "";
 let options: Promise<StudioStageViewOptions> | undefined;
 let grants: Promise<StudioStageViewOptions["reads"]["agentGrants"]> | undefined;
 const readOptions = async (): Promise<StudioStageViewOptions> => ({
  reads: { release: rt.release ?? STUDIO_GATE_RELEASE(), agentGrants: [] },
  hasPasskey: (await hasStudioPasskey(rt.db, access.person.accountId)) !== false,
  timeZone: TIME_ZONE.test(requested) ? requested : "UTC",
 });
 return {
  urls,
  scopeStage: async (stageId) => {
   const read = await readScopedStudioMemberStage(rt, access, stageId, await (options ??= readOptions()),
    () => grants ??= listAgentGrants({ db: rt.db }, access.address.accountId));
   checks.push(read.assertCurrent);
   const refs = studioViewMediaRefs(read.view);
   for (const ref of refs) urls.set(libraryMediaKey(stageId, ref), ref.url);
   return refs;
  },
  assertCurrent: async (tx) => { for (const check of checks) await check(tx); },
 };
}

/** The holder a make's page names: the last node of the project's chain, read the way the make reads it. The owner's own work is implicit and has no stored record. */
async function holderNodeOf(db: StateDatabase, accountId: string, projectId: string) {
  try { return studioProjectChain(await readStudioProjects(db, accountId), projectId).at(-1) ?? null; }
  catch { return null; }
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
     const home = await readStudioHomeView(rt, session.accountId, owner(session.accountId), { reads: { release: rt.release ?? STUDIO_GATE_RELEASE(), agentGrants: grants }, hasPasskey: passkey !== false, timeZone: TIME_ZONE.test(requested) ? requested : "UTC" });
     const view = await readStudioProjectView(rt, session.accountId, owner(session.accountId), ctx.params.projectId ?? "", home);
     await sharedResponseSnapshot(rt, ctx, session, [...view.shared, ...view.inherited]);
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
     await sharedResponseSnapshot(rt, ctx, session, view.groups.flatMap((group) => group.assets));
     ctx.json(200, sharedLibraryScreenView(view));
    });
   },
  },
  {
   method: "GET", path: "/api/studio/projects/:projectId/shared/:type/:key",
   handle: async (ctx) => {
    const session = await requireBrowserSession(ctx);
    // A browser redraw names its session. Refuse the old marker before reading material for a new cookie.
    const marker = ctx.headers["x-csrf-token"];
    if (marker !== undefined && marker !== session.csrfToken) throw new HttpError(403, "csrf_refused");
    await guarded(async () => {
     const asset = assetOf(ctx), person = owner(session.accountId);
     // A journaled recompile that an accept did not finish is replayed each time the page opens, before the page reads the asset.
     // The retry counts no failure and never throws: a recompile that fails or a journal that cannot be read is reported as waiting, and the page still loads.
     const recompile = await retryStudioSharedRecompiles(rt, session.accountId, asset).catch((error: unknown) => {
      console.error("studio: shared recompile retry unavailable", error instanceof Error ? error.message : String(error));
      return { waiting: 1, reason: "The shared change's recompile record could not be read." };
     });
     if (recompile.reason !== null) console.error("studio: shared recompile waiting", recompile.reason);
     await recoverStudioMadeAsset(rt.db, session.accountId, asset, rt.clock ?? Date.now).catch(() => null);
     const hasPasskey = (await hasStudioPasskey(rt.db, session.accountId)) !== false;
     const making = await readStudioAssetMaking(rt.db, session.accountId, asset);
     let reply: AssetScreenView;
     let consentItems: { asset: StudioAssetRef; version: number }[] = [];
     try {
      const view = await readStudioAssetView(rt, session.accountId, person, asset);
      consentItems = view.versions.map(({ version }) => ({ asset, version }));
      const image = await sharedAssetImage(rt, session.accountId, view);
      reply = assetScreenView(view, hasPasskey, image, session.accountId, recompile.waiting);
     } catch (error) {
      if (!(error instanceof StudioSharedRefused) || error.code !== "not_found") throw error;
      // The asset has no version yet, so its page is its make or the request queued for the assistant; the holder is read from the project list.
      const node = await holderNodeOf(rt.db, session.accountId, asset.projectId);
      if (node === null) throw error;
      const holderRow: SharedProject = { projectId: node.projectId, kind: node.kind, title: node.title, kindWord: `${node.kind.charAt(0).toUpperCase()}${node.kind.slice(1)}`, placeName: node.title };
      if (making !== null) {
       const fileRecord = await rt.db.get<StudioLibraryFileRecord>(studioLibraryFilePath(session.accountId, making.record.file.artifactId));
       reply = makingScreenView(session.accountId, asset, holderRow, making, fileRecord?.name ?? null, hasPasskey);
      } else {
       const queued = (await readStudioSharedWork(rt.db, session.accountId, asset)).find((work) => work.kind === "make");
       if (queued === undefined) throw error;
       reply = queuedScreenView(session.accountId, asset, holderRow, await readStudioSharedWorkBrief(rt.db, session.accountId, queued), hasPasskey);
      }
     }
     await sharedResponseSnapshot(rt, ctx, session, consentItems);
     ctx.json(200, reply);
    });
   },
  },
  {
   method: "GET", path: "/api/studio/projects/:projectId/shared/:type/:key/media/:hex",
   handle: async (ctx) => {
    if (ctx.signal.aborted) return;
    const session = await requireBrowserSession(ctx), asset = assetOf(ctx);
    const hex = ctx.params.hex ?? "", productions = ctx.url.searchParams.getAll("production");
    // A picture is addressed by its production, or by none: a holder with no film yet shows its pictures by the layer grant alone.
    if (!MEDIA_HEX.test(hex) || productions.length > 1 || (productions.length === 1 && !PRODUCTION_ID.test(productions[0]!))) throw new HttpError(404, "not_found");
    const address = productions.length === 0 ? null : { accountId: session.accountId, productionId: productions[0]! };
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
      await sendBackStudioSharedWork(rt, session.accountId, owner(session.accountId), { asset, proposalId: state.pending.proposalId, viewDigest });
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
     await assertStudioAssetVisible(rt.db, session.accountId, asset);
     ctx.json(200, { noteId: (await askStudioSharedChange(rt, session.accountId, owner(session.accountId), { asset, viewDigest, body: body.body as string })).noteId });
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
     const consentSnapshot = await captureStudioAudioConsent(rt.db, address);
     const view = await readStudioProductionShared(rt, address, owner(session.accountId));
     const artifacts = await loadStudioArtifacts(rt.db, address);
     const refs = artifacts.filter((item) => item.content !== null && (item.type === "series-state" || sharedAssetDefinitionOf(item.type) !== undefined))
      .map(({ artifactId, revision, digest }) => ({ artifactId, revision, digest }));
     const sharedFences = await captureStudioSharedConsent(rt.db, session.accountId, view.groups.flatMap((group) => group.assets));
     await rt.db.transaction(async (tx) => {
      await assertResponseSession(ctx, session, tx);
      await assertStudioSharedConsent(tx, sharedFences, new Date((rt.clock ?? Date.now)()).toISOString());
      if (!(await studioAudioReviewConsent(tx, address, new Date((rt.clock ?? Date.now)()).toISOString(), consentSnapshot, { refs, digests: [] })).covered) throw new HttpError(409, "view_changed");
     });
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
     const isOwner = access.viewer.kind === "owner";
     const delegate = isOwner ? null : delegateLibraryScope(rt, ctx, access);
     const view = await readStudioProductionLibrary(rt, access.address, ctx.url.searchParams.get("kind"), delegate?.scopeStage);
     const items = await librarySnapshot(rt, ctx, session, access, async (tx) => {
      await view.assertCurrent(tx);
      if (delegate === null) return view.items;
      await delegate.assertCurrent(tx);
      const { accountId, productionId } = access.address;
      const checked = await Promise.all(view.items.map(async (item) => {
       const [revision, stored] = await Promise.all([
        tx.get<{ readonly digest: string }>(studioArtifactRevisionPath(accountId, productionId, item.artifactId, item.revision)),
        studioGrantedMediaFrom(tx, access.address, item.digest, false),
       ]);
       return revision?.digest === item.digest && stored !== null && stored.bytes === item.bytes
        && stored.mediaType === item.mediaType && stored.durationSeconds === item.durationSeconds ? item : null;
      }));
      return checked.filter((item) => item !== null);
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
     const consentSnapshot = await captureStudioAudioConsent(rt.db, access.address);
     // The store's stat/read permit the owner's F4 layer fallback.
     const assertMediaCurrent = () => librarySnapshot(rt, ctx, session, access, async (tx) => {
      if (!(await studioAudioReviewConsent(tx, access.address, new Date((rt.clock ?? Date.now)()).toISOString(), consentSnapshot, { refs: [descriptor], digests: [descriptor.digest] })).covered) throw new HttpError(404, "not_found");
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
   method: "GET", path: "/api/studio/productions/:id/consent",
   handle: async (ctx) => {
    const session = await requireBrowserSession(ctx);
    const address = await guarded(() => addressOf(rt, ctx, session.accountId));
    const choices = await readConsentGrantChoices(rt.db, address);
    const current = await rt.db.transaction(async (tx) => { await assertResponseSession(ctx, session, tx); return consentGrantChoicesCurrent(tx, choices); });
    if (!current) throw new HttpError(409, "moved");
    ctx.json(200, { guests: choices.guests, places: choices.places, active: choices.active });
   },
  },
  {
   method: "POST", path: "/api/studio/productions/:id/consent/options",
   handle: async (ctx) => {
    const session = await requireSignedInWrite(ctx);
    const address = await guarded(() => addressOf(rt, ctx, session.accountId));
    const body = bodyOf(ctx, ["kind", "projectId", "subject", "evidence", "commercialUse", "expires"]);
    if (body.kind !== "consent" || typeof body.projectId !== "string" || typeof body.subject !== "string"
      || typeof body.evidence !== "string" || (body.commercialUse !== "allowed" && body.commercialUse !== "prohibited")
      || (body.expires !== undefined && typeof body.expires !== "string")) throw new HttpError(400, "invalid_body");
    await guarded(async () => {
     const prepared = await prepareOwnerAct(rt.db, session.accountId, { actor: owner(session.accountId), act: {
      kind: "grant_consent", productionId: address.productionId, projectId: body.projectId, subject: body.subject,
      evidence: body.evidence, commercialUse: body.commercialUse, ...(body.expires === undefined ? {} : { expires: body.expires }),
     } }, await studioOwnerActOptions(ctx.deps, sessionTokenOf(ctx.headers, sessionCookieName(ctx.deps.config))));
     ctx.json(200, { challengeId: prepared.challengeId, webAuthnChallenge: limitsWebAuthnChallenge(prepared), expiresAt: prepared.challenge.expiresAt });
    });
   },
  },
  {
   method: "POST", path: "/api/studio/productions/:id/consent",
   handle: async (ctx) => {
    const session = await requireSignedInWrite(ctx), address = await guarded(() => addressOf(rt, ctx, session.accountId));
    const body = bodyOf(ctx, ["challengeId", "response"]);
    if (typeof body.challengeId !== "string" || !CHALLENGE_ID.test(body.challengeId) || body.response === undefined) throw new HttpError(400, "invalid_body");
    await guarded(async () => {
     const challenge = await rt.db.get<OwnerActChallengeRecord>(ownerActChallengePath(session.accountId, body.challengeId as string));
     if (challenge === null || challenge.act.kind !== "grant_consent" || challenge.act.productionId !== address.productionId) throw new HttpError(404, "not_found");
     const actor = owner(session.accountId);
     const record = await recordOwnerAct(rt.db, session.accountId, { challengeId: body.challengeId as string, actor, response: body.response as Json }, {
      ...await studioOwnerActOptions(ctx.deps, sessionTokenOf(ctx.headers, sessionCookieName(ctx.deps.config))),
      verifier: createStudioAssertionVerifier({ db: rt.db, rp: relyingPartyOf(ctx.deps.config), person: actor }),
     });
     ctx.json(200, { ok: true, grant: record.after });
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
     const prepared = await prepareOwnerAct(rt.db, session.accountId, { actor: owner(session.accountId), act: { kind: "withdraw_rights_grant", layer: { kind: "project", projectId: asset.projectId }, recordId: asset.key } }, await studioOwnerActOptions(ctx.deps, sessionTokenOf(ctx.headers, sessionCookieName(ctx.deps.config))));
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
     await recordOwnerAct(rt.db, session.accountId, { challengeId: body.challengeId as string, actor, response: body.response as Json }, { ...await studioOwnerActOptions(ctx.deps, sessionTokenOf(ctx.headers, sessionCookieName(ctx.deps.config))), verifier: createStudioAssertionVerifier({ db: rt.db, rp: relyingPartyOf(ctx.deps.config), person: actor }) });
     ctx.json(200, { ok: true });
    });
   },
  },
  {
   method: "POST", path: "/api/studio/library/files", bodyLimit: STUDIO_LIBRARY_UPLOAD_MAX_BYTES + 1024,
   handle: async (ctx) => {
    const session = await requireSignedInWrite(ctx);
    let name: string;
    try { name = decodeURIComponent(String(ctx.headers["x-file-name"] ?? "")); }
    catch { throw new HttpError(400, "invalid_name"); }
    const declaredType = String(ctx.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
    // What the owner says about the rights to the picture, and the place it is added for: with neither, the picture is refused, not kept.
    const basis = ctx.headers["x-rights-basis"], holderId = ctx.headers["x-holder-id"], where = ctx.headers["x-rights-where"];
    let rights: StudioLibraryRightsDeclaration | null = null;
    if (typeof basis === "string" && typeof holderId === "string") {
     let note: string | null = null;
     try { note = typeof where === "string" ? decodeURIComponent(where) : null; }
     catch { throw new HttpError(400, "invalid_body"); }
     rights = { holderId, basis: basis as StudioLibraryRightsDeclaration["basis"], where: note, commercialEditing: ctx.headers["x-rights-commercial"] === "true" };
    }
    await guarded(async () => {
     const ownerFence = (await studioOwnerActOptions(ctx.deps, sessionTokenOf(ctx.headers, sessionCookieName(ctx.deps.config)))).ownerFence;
     if (ownerFence === undefined) throw new Error("the owner fence is missing");
     const file = await storeStudioLibraryUpload(rt, session.accountId, { name, declaredType, bytes: ctx.body }, owner(session.accountId), ownerFence, rights);
     ctx.json(200, { file: { artifactId: file.artifactId, digest: file.digest, mediaType: file.mediaType, bytes: file.bytes, name: file.name } });
    });
   },
  },
  {
   method: "POST", path: "/api/studio/shared/make",
   handle: async (ctx) => {
    const session = await requireSignedInWrite(ctx), body = bodyOf(ctx, ["token", "holderId", "kind", "name", "words", "file"]);
    const file = body.file as Record<string, unknown> | null | undefined;
    // The studio makes a character from a reference image itself. Every other kind is work for the person's connected assistant.
    const hosted = body.kind === STUDIO_ASSET_MAKE_KIND;
    if (hosted && body.file === null) throw new HttpError(409, "file_required");
    if (typeof body.token !== "string" || typeof body.holderId !== "string" || !studioProjectIdSchema.safeParse(body.holderId).success
     || typeof body.kind !== "string" || typeof body.name !== "string" || typeof body.words !== "string"
     || (file !== null && (typeof file !== "object" || typeof file.artifactId !== "string" || typeof file.digest !== "string"
      || !artifactIdSchema.safeParse(file.artifactId).success || !digestSchema.safeParse(file.digest).success))) throw new HttpError(400, "invalid_body");
    await guarded(async () => {
     if (!hosted) {
      const kind = body.kind as string, name = body.name as string, words = (body.words as string).trim();
      const asset = STUDIO_SHARED_ASSET_KINDS.includes(kind as StudioSharedAssetKind) ? studioSharedAssetOfKind(kind, body.holderId as string, name) : null;
      if (asset === null) throw new StudioAssetNewRefused("kind_not_made", "The studio does not make this kind of shared asset yet.");
      let files: { name: string; digest: string; mediaType: string; bytes: number }[] = [];
      if (file !== null && file !== undefined) {
       const record = await rt.db.get<StudioLibraryFileRecord>(studioLibraryFilePath(session.accountId, file.artifactId as string));
       if (record === null || record.digest !== file.digest) throw new StudioAssetNewRefused("file_required", "Add the client's files first.");
       files = [{ name: record.name, digest: record.digest, mediaType: record.mediaType, bytes: record.bytes }];
      }
      try {
       const made = await createStudioSharedAsset(rt, session.accountId, owner(session.accountId), { asset, kind: kind as StudioSharedAssetKind, name, words: words === "" ? null : words, files });
       ctx.json(200, { asset, actionId: null, requestId: made.requestId, workId: made.work.workId });
      } catch (error) {
       // The page already words these four refusals; the work's own codes become the ones it knows.
       if (error instanceof StudioSharedWorkRefused) throw new StudioAssetNewRefused(error.code === "name_empty" ? "invalid_name" : error.code === "files_needed" ? "file_required" : error.code === "not_built" ? "kind_not_made" : error.code === "kind_not_here" ? "kind_not_here" : "invalid_body", error.message);
       throw error;
      }
      return;
     }
     const ownerFence = (await studioOwnerActOptions(ctx.deps, sessionTokenOf(ctx.headers, sessionCookieName(ctx.deps.config)))).ownerFence;
     if (ownerFence === undefined) throw new Error("the owner fence is missing");
     const made = await makeStudioFreeformAsset(rt, session.accountId, {
      token: body.token as string, holderId: body.holderId as string, kind: body.kind as string, name: body.name as string, words: body.words as string,
      file: { artifactId: (file as Record<string, unknown>).artifactId as string, digest: (file as Record<string, unknown>).digest as string },
     }, owner(session.accountId), ownerFence);
     ctx.json(200, made);
    });
   },
  },
  {
   method: "POST", path: "/api/studio/shared/fee/:actionId/prepare",
   handle: async (ctx) => {
    const session = await requireSignedInWrite(ctx), actionId = ctx.params.actionId ?? "";
    const body = bodyOf(ctx, ["decision", "revision", "maximumMicros"]);
    if ((body.decision !== "approve" && body.decision !== "decline") || typeof body.revision !== "number" || !Number.isSafeInteger(body.revision) || body.revision < 1
     || typeof body.maximumMicros !== "number" || !Number.isSafeInteger(body.maximumMicros) || body.maximumMicros < 1 || actionId.length < 1 || actionId.length > 500) throw new HttpError(400, "invalid_body");
    await guarded(async () => {
     const act = { kind: body.decision === "approve" ? "approve_asset_fee" as const : "decline_asset_fee" as const, actionId, revision: body.revision as number, maximumMicros: body.maximumMicros as number };
     const prepared = await prepareOwnerAct(rt.db, session.accountId, { actor: owner(session.accountId), act }, await studioOwnerActOptions(ctx.deps, sessionTokenOf(ctx.headers, sessionCookieName(ctx.deps.config))));
     ctx.json(200, { challengeId: prepared.challengeId, webAuthnChallenge: limitsWebAuthnChallenge(prepared), expiresAt: prepared.challenge.expiresAt });
    });
   },
  },
  {
   method: "POST", path: "/api/studio/shared/fee/:actionId/record",
   handle: async (ctx) => {
    const session = await requireSignedInWrite(ctx), actionId = ctx.params.actionId ?? "";
    const body = bodyOf(ctx, ["challengeId", "response"]);
    if (typeof body.challengeId !== "string" || !CHALLENGE_ID.test(body.challengeId) || body.response === undefined) throw new HttpError(400, "invalid_body");
    await guarded(async () => {
     const challengeId = body.challengeId as string;
     const challenge = await rt.db.get<OwnerActChallengeRecord>(ownerActChallengePath(session.accountId, challengeId));
     const act = challenge?.act;
     if (act === undefined || (act.kind !== "approve_asset_fee" && act.kind !== "decline_asset_fee") || act.actionId !== actionId) throw new HttpError(404, "not_found");
     const actor = owner(session.accountId);
     await recordOwnerAct(rt.db, session.accountId, { challengeId, actor, response: body.response as Json }, { ...await studioOwnerActOptions(ctx.deps, sessionTokenOf(ctx.headers, sessionCookieName(ctx.deps.config))), verifier: createStudioAssertionVerifier({ db: rt.db, rp: relyingPartyOf(ctx.deps.config), person: actor }) });
     ctx.json(200, { decision: act.kind === "approve_asset_fee" ? "approved" : "declined" });
    });
   },
  },
 ];
 return routes.map((route) => ({ ...route, bearerRefusalStatus: 401 as const }));
}
