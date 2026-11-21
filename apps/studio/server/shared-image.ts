import type { StudioAssetRef } from "../../../packages/core/src/studio/asset-ref.ts";
import { hasArtifactLayerGrant } from "../../../packages/pipeline/src/hosted/artifact-grants.ts";
import { hostedProductionPath, type Production, type StateDatabase, type StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import type { StudioRuntime } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import type { StudioAddress } from "../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { isStudioState } from "../../../packages/pipeline/src/hosted/studio/kind.ts";
import type { StudioStoredMedia } from "../../../packages/pipeline/src/hosted/studio/media-ports.ts";
import { studioGrantedMediaFrom } from "../../../packages/pipeline/src/hosted/studio/media-store.ts";
import { isStudioProductionArchived } from "../../../packages/pipeline/src/hosted/studio/production-listing.ts";
import { readStudioPlacement, readStudioProjects, studioProjectUsers } from "../../../packages/pipeline/src/hosted/studio/projects.ts";
import { readStudioAssetState, studioAssetPath } from "../../../packages/pipeline/src/hosted/studio/shared-change.ts";
import { readStudioAssetPictures, type StudioAssetPicture, type StudioAssetView } from "../../../packages/pipeline/src/hosted/studio/shared-views.ts";
import type { AssetScreenView, SharedAssetPicture } from "../web/api-shared.ts";
import { HttpError, type StudioContext } from "./http.ts";
import { parseMediaRange } from "./media-range.ts";
import { loadSession, sessionCookieName, sessionTokenOf, type BrowserSession } from "./session.ts";

const PICTURE_HELD = "The image is not available yet.";
const WHOLE_BODY_LIMIT = 16 * 1024 * 1024;

function accepts(picture: StudioAssetPicture, media: StudioStoredMedia | null): media is StudioStoredMedia {
 return media !== null && (media.mediaType === "image/png" || (picture.kind === "still" && (media.mediaType === "image/webp" || media.mediaType === "image/jpeg")));
}

/** An archived production is outside active work, so it never supplies a picture's grant context. */
async function studioProductionActive(tx: StateTransaction, address: StudioAddress): Promise<boolean> {
 const production = await tx.get<Production>(hostedProductionPath(address.accountId, address.productionId));
 return production !== null && isStudioState(production.state) && !await isStudioProductionArchived(tx, address);
}

/** Use F4's production-addressed grant check, narrowed to the asset's exact layer. */
async function grantedPicture(tx: StateTransaction, address: StudioAddress, asset: StudioAssetRef, digest: string): Promise<StudioStoredMedia | null> {
 if (!await hasArtifactLayerGrant(tx, address.accountId, digest, { kind: "project", projectId: asset.projectId })) return null;
 return studioGrantedMediaFrom(tx, address, digest, true);
}

/** A production placed below the asset supplies the context for F4. No route creates or widens a grant. */
export async function sharedAssetImage(rt: StudioRuntime, accountId: string, view: StudioAssetView): Promise<AssetScreenView["image"]> {
 if (view.pictures.length === 0) return null;
 const held = { pictures: [], held: true, line: PICTURE_HELD };
 if (rt.media?.store === undefined) return held;
 return rt.db.transaction(async (tx) => {
  const projects = await readStudioProjects(tx, accountId);
  for (const placement of studioProjectUsers(projects, view.asset.projectId)) {
   const address = { accountId, productionId: placement.productionId };
   if (!await studioProductionActive(tx, address)) continue;
   const byDigest = new Map<string, StudioStoredMedia | null>();
   const pictures: SharedAssetPicture[] = [];
   for (const picture of view.pictures) {
    if (!byDigest.has(picture.digest)) byDigest.set(picture.digest, await grantedPicture(tx, address, view.asset, picture.digest));
    const media = byDigest.get(picture.digest) ?? null;
    if (!accepts(picture, media) || media.bytes > WHOLE_BODY_LIMIT) continue;
    const url = `/api/studio${studioAssetPath(view.asset)}/media/${picture.digest.slice(7)}?${new URLSearchParams({ production: address.productionId })}`;
    pictures.push(picture.kind === "mark" ? { kind: "mark", url, alt: picture.name, background: picture.background, caption: `On ${picture.backgroundName}` }
     : { kind: "still", url, alt: view.name });
   }
   return { pictures, held: pictures.length !== view.pictures.length, line: PICTURE_HELD };
  }
  return held;
 });
}

function notFound(): never { throw new HttpError(404, "not_found"); }

/**
 * Re-read the session, production, placement, selected asset and F4 grant together immediately before sending. The
 * selected pictures come from published values, which are read before the transaction; the transaction then checks the
 * asset state they were read from is still current.
 */
export async function serveSharedAssetImage(rt: StudioRuntime, ctx: StudioContext, session: BrowserSession, asset: StudioAssetRef, address: StudioAddress, digest: string): Promise<void> {
 const store = rt.media?.store;
 if (store === undefined) return notFound();
 const token = sessionTokenOf(ctx.headers, sessionCookieName(ctx.deps.config));
 if (token === undefined) throw new HttpError(401, "unauthenticated");
 const fence = async () => {
  const selected = await readStudioAssetState(rt.db, address.accountId, asset);
  const pictures = await readStudioAssetPictures(rt.db, address.accountId, asset);
  return rt.db.transaction(async (tx) => {
   const db: StateDatabase = {
    get: tx.get.bind(tx), transaction: (body) => body(tx),
    listActions: async () => { throw new Error("actions are not read by the shared image fence"); },
   };
   const current = await loadSession({ ...ctx.deps, db }, token, ctx.deps.clock.now());
   if (current === null || current.accountId !== session.accountId || current.email !== session.email) throw new HttpError(401, "unauthenticated");
   if (current.standing !== "owner" || !await studioProductionActive(tx, address)) return notFound();
   const placement = await readStudioPlacement(tx, address);
   if (placement === null || !placement.chain.some((project) => project.projectId === asset.projectId)) return notFound();
   const media = await grantedPicture(tx, address, asset, digest);
   if (media === null) return notFound();
   if ((await readStudioAssetState(tx, address.accountId, asset)).viewDigest !== selected.viewDigest) return notFound();
   if (!pictures.some((picture) => picture.digest === digest && accepts(picture, media))) return notFound();
   return media;
  });
 };
 const media = await fence();
 if (ctx.signal.aborted) return;
 const header = ctx.headers.range, range = Array.isArray(header) ? "invalid" : parseMediaRange(header, media.bytes);
 if (range === "invalid" || (range === null && media.bytes > WHOLE_BODY_LIMIT)) {
  ctx.send(416, { "content-range": `bytes */${media.bytes}`, "cache-control": "private, no-store" }, "");
  return;
 }
 const selected = range ?? { start: 0, end: media.bytes - 1 };
 const bytes = await store.readRange(address, digest, selected, ctx.signal);
 if (ctx.signal.aborted) return;
 if (bytes === null || bytes.byteLength !== selected.end - selected.start + 1) return notFound();
 const current = await fence();
 if (ctx.signal.aborted) return;
 if (current.bytes !== media.bytes || current.mediaType !== media.mediaType) return notFound();
 ctx.send(range === null ? 200 : 206, {
  "content-type": media.mediaType, "content-length": String(bytes.byteLength), "accept-ranges": "bytes", "cache-control": "private, no-store",
  ...(range === null ? {} : { "content-range": `bytes ${selected.start}-${selected.end}/${media.bytes}` }),
 }, bytes);
}
