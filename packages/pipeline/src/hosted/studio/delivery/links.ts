import { randomBytes } from "node:crypto";
import { deliveryLinkFileKeySchema, deliveryLinkHeadSchema, DELIVERY_LINK_HEAD_MAX, validateDeliveryLink, type DeliveryLink, type DeliveryLinkHead } from "../../../../../core/src/studio/delivery-link.ts";
import { validateDeliveryWork } from "../../../../../core/src/studio/delivery-work.ts";
import { validateBrief } from "../../../../../core/src/studio/documents/brief.ts";
import { validateCurrentDeliveryManifest, type CurrentDeliveryManifest } from "../../../../../core/src/studio/documents/delivery-manifest.ts";
import { validateMasterSpec, type MasterSpec } from "../../../../../core/src/studio/documents/master-spec.ts";
import { hostedProductionPath, type StateDatabase, type StateTransaction } from "../../production-state.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import { studioAudioDigestConsent } from "../audio/consent.ts";
import { readStudioArtifact } from "../artifact-store.ts";
import { nowOf, type StudioAddress } from "../controller-core.ts";
import { studioArtifactPointerPath, studioDigest, type StudioPerson, type StudioRuntime } from "../contract.ts";
import { studioSharedFreezePath } from "../shared-freeze-path.ts";
import type { StudioDeliveryLinkItem } from "../stage-view.ts";
import { readStudioRelease, type StudioReleaseRead } from "./release.ts";
import { studioMasterFilename } from "./sidecars.ts";

/** How long a link works once it is made. The owner may be offered a choice later. */
export const STUDIO_DELIVERY_LINK_TTL_MS = 3_600_000;
/** How long the storage address a link opens to lives. Stopping a link takes effect on the next open. */
export const STUDIO_DELIVERY_REDIRECT_TTL_MS = 300_000;
export const STUDIO_DELIVERY_LINK_LIMIT = DELIVERY_LINK_HEAD_MAX;
const ITEM_LIMIT = 50;

export type StudioDeliveryRefusal = "not_found" | "not_released" | "release_moved" | "file_not_released" | "file_unverified"
  | "signer_unavailable" | "link_limit" | "link_stopped" | "export_running" | "nothing_to_make_again";
/** The refusal carries a fixed code and nothing else: no file name, digest or address reaches its message. */
export class StudioDeliveryRefused extends Error {
  constructor(readonly code: StudioDeliveryRefusal) { super(code); this.name = "StudioDeliveryRefused"; }
}

export interface StudioReleasedFile {
  readonly key: string; readonly label: string; readonly format: string; readonly digest: string;
  readonly bytes: number; readonly mediaType: string; readonly filename: string;
}

const SOUND_FORMATS = { m4a: "M4A (AAC)", mp3: "MP3", wav: "WAV" } as const;
const SOUND_MEDIA_TYPES = { m4a: "audio/mp4", mp3: "audio/mpeg", wav: "audio/wav" } as const;

/**
 * The files a current delivery manifest releases, in the order the page lists them: each master with its sidecars, then the handoff. A master is
 * named from the title as the master tool names it, a sidecar and the handoff by the name the manifest stores. `specs` holds each deliverable's
 * master specification by deliverable id.
 */
export function studioReleasedFiles(manifest: CurrentDeliveryManifest, title: string, specs: ReadonlyMap<string, MasterSpec>): readonly StudioReleasedFile[] {
  const files: StudioReleasedFile[] = [];
  for (const [id, output] of Object.entries(manifest.outputs)) {
    const spec = specs.get(id);
    if (output.kind === "sound" && spec?.kind !== "sound") throw new StateValueIntegrityError("the released sound specification is missing");
    const master = output.kind === "picture" || spec?.kind !== "sound"
      ? { extension: "mp4" as const, format: output.kind === "picture" ? `MP4 (H.264, AAC), ${output.raster.width} by ${output.raster.height}` : "MP4", mediaType: "video/mp4" }
      : { extension: spec.container, format: SOUND_FORMATS[spec.container], mediaType: SOUND_MEDIA_TYPES[spec.container] };
    files.push({ key: `master:${id}`, label: `The ${id} master`, format: master.format, digest: output.master.digest, bytes: output.master.byteCount, mediaType: master.mediaType, filename: studioMasterFilename(title, id, master.extension) });
    const sidecars = output.kind === "picture"
      ? [["captions", "Captions for the", output.captions]] as const
      : [["transcript", "The transcript of the", output.transcript], ["chapters", "Chapters for the", output.chapters]] as const;
    for (const [kind, label, file] of sidecars) {
      if (file === null) continue;
      files.push({ key: `${kind}:${id}`, label: `${label} ${id} master`, format: file.mediaType === "text/vtt" ? "WebVTT" : "Podcast chapters (JSON)", digest: file.digest, bytes: file.byteCount, mediaType: file.mediaType, filename: file.name });
    }
  }
  files.push({ key: "handoff", label: "The handoff", format: "OpenTimelineIO with its media (.otioz)", digest: manifest.handoff.digest, bytes: manifest.handoff.byteCount, mediaType: "application/zip", filename: manifest.handoff.name });
  return files;
}

/** The released files of one manifest revision, or null when that revision is not a current-shape manifest or is not the manifest the release names. */
export async function readStudioReleasedFiles(db: StateDatabase, address: StudioAddress, manifest: { readonly revision: number; readonly digest: string }): Promise<readonly StudioReleasedFile[] | null> {
  const record = await readStudioArtifact(db, { ...address, artifactId: "delivery-manifest", revision: manifest.revision });
  if (record === null || record.revision.digest !== manifest.digest) return null;
  const parsed = validateCurrentDeliveryManifest(record.content);
  if (!parsed.valid) return null;
  const brief = validateBrief((await readStudioArtifact(db, { ...address, artifactId: "brief" }))?.content);
  if (!brief.valid) throw new StateValueIntegrityError("the released files need a valid brief");
  const specs = new Map<string, MasterSpec>();
  await Promise.all(Object.entries(parsed.value.outputs).map(async ([id, output]) => {
    const spec = validateMasterSpec((await readStudioArtifact(db, { ...address, artifactId: output.specification.artifactId, revision: output.specification.revision }))?.content);
    if (spec.valid) specs.set(id, spec.value);
  }));
  return studioReleasedFiles(parsed.value, brief.value.title, specs);
}

export function studioDeliveryLinkPath(productionId: string, linkId: string): string {
  return `/api/studio/productions/${productionId}/delivery/links/${linkId}`;
}

type Reader = Pick<StateTransaction, "get">;
/** Where a production's link head and each link record live. The audit export reads the same documents by these. */
export const studioDeliveryLinkHeadPath = (address: StudioAddress): string => `${hostedProductionPath(address.accountId, address.productionId)}/deliveryLinks/head`;
export const studioDeliveryLinkRecordPath = (address: StudioAddress, linkId: string): string => `${studioDeliveryLinkHeadPath(address)}/records/${linkId}`;
const workRecordPath = (address: StudioAddress, workId: string) => `${hostedProductionPath(address.accountId, address.productionId)}/deliveryWork/head/records/${workId}`;
const LINK_ID = /^link_[0-9a-f]{24}$/;

async function readHead(reader: Reader, address: StudioAddress): Promise<DeliveryLinkHead> {
  const value = await reader.get<unknown>(studioDeliveryLinkHeadPath(address));
  if (value === null) return { format: "studio-delivery-links-head-v1", linkIds: [] };
  const checked = deliveryLinkHeadSchema.safeParse(value);
  if (!checked.success) throw new StateValueIntegrityError("delivery links head is invalid");
  return checked.data;
}
async function readRecord(reader: Reader, address: StudioAddress, linkId: string): Promise<DeliveryLink | null> {
  if (!LINK_ID.test(linkId)) return null;
  const value = await reader.get<unknown>(studioDeliveryLinkRecordPath(address, linkId));
  if (value === null) return null;
  const checked = validateDeliveryLink(value);
  if (!checked.valid || checked.value.linkId !== linkId || checked.value.productionId !== address.productionId) throw new StateValueIntegrityError("delivery link record is invalid");
  return checked.value;
}

/** What a release stands on: the shared freeze record and the manifest pointer. If either moves, the release the link was verified for may not hold. */
async function releaseFence(reader: Reader, address: StudioAddress): Promise<string> {
  const freeze = await reader.get<unknown>(studioSharedFreezePath(address));
  const pointer = await reader.get<unknown>(studioArtifactPointerPath(address.accountId, address.productionId, "delivery-manifest"));
  return studioDigest({ freeze, pointer });
}

interface ExportFile { readonly file: StudioReleasedFile; readonly export: { readonly number: number; readonly workId: string } }
async function readFinishedExport(reader: Reader, address: StudioAddress, workId: string): Promise<ExportFile | null> {
  const value = await reader.get<unknown>(workRecordPath(address, workId));
  if (value === null) return null;
  const checked = validateDeliveryWork(value);
  if (!checked.valid) throw new StateValueIntegrityError("delivery work record is invalid");
  const work = checked.value;
  if (work.workId !== workId || work.productionId !== address.productionId) throw new StateValueIntegrityError("delivery work identity differs");
  if (work.kind !== "export" || work.state !== "finished" || work.outputs?.kind !== "export") return null;
  const done = work.outputs;
  return { export: { number: done.number, workId }, file: { key: `export:${workId}`, label: `Audit export ${done.number}`, format: "JSON", digest: done.digest, bytes: done.bytes, mediaType: "application/json", filename: done.name } };
}

/** A port failure is the signer being unavailable. Its own message is dropped: a signing error may carry an address. */
async function viaSigner<T>(call: () => Promise<T>): Promise<T> {
  try { return await call(); } catch { throw new StudioDeliveryRefused("signer_unavailable"); }
}

/**
 * Makes a link to one released file, or to one finished export, for its owner. In order: the file must be released (or the export finished), the
 * stored object must hold exactly the manifest's bytes at one generation, and the signer must read that generation and hash it to the file's
 * digest. The record is created in one transaction that rereads what the release stands on. No storage address is made, kept or returned.
 */
export async function mintStudioDeliveryLink(rt: StudioRuntime, address: StudioAddress, input: { readonly person: StudioPerson; readonly fileKey: string }): Promise<{ readonly link: DeliveryLink; readonly path: string }> {
  if (input.person.accountId !== address.accountId) throw new StudioDeliveryRefused("not_found");
  if (!deliveryLinkFileKeySchema.safeParse(input.fileKey).success) throw new StudioDeliveryRefused("file_not_released");
  const exportWorkId = input.fileKey.startsWith("export:") ? input.fileKey.slice("export:".length) : null;
  let release: StudioReleaseRead | null = null;
  let baseline: string | null = null;
  let chosen: StudioReleasedFile | undefined;
  let exported: ExportFile["export"] | null = null;
  if (exportWorkId === null) {
    const before = await rt.db.transaction((tx) => releaseFence(tx, address));
    release = await readStudioRelease(rt.db, address);
    if (release === null) throw new StudioDeliveryRefused("not_released");
    baseline = await rt.db.transaction((tx) => releaseFence(tx, address));
    if (baseline !== before) throw new StudioDeliveryRefused("release_moved");
    const files = await readStudioReleasedFiles(rt.db, address, release.manifest);
    if (files === null) throw new StudioDeliveryRefused("release_moved");
    chosen = files.find((item) => item.key === input.fileKey);
  } else {
    const finished = await rt.db.transaction((tx) => readFinishedExport(tx, address, exportWorkId));
    chosen = finished?.file;
    exported = finished?.export ?? null;
  }
  if (chosen === undefined) throw new StudioDeliveryRefused("file_not_released");
  const file: StudioReleasedFile = chosen;
  const stored = await rt.media?.store.stat(address, file.digest);
  if (!stored || stored.bytes !== file.bytes) throw new StudioDeliveryRefused("file_unverified");
  const signer = rt.delivery?.signer;
  if (!signer) throw new StudioDeliveryRefused("signer_unavailable");
  const seen = await viaSigner(() => signer.stat(file.digest));
  if (seen === null || seen.bytes !== file.bytes) throw new StudioDeliveryRefused("file_unverified");
  if (await viaSigner(() => signer.hash(file.digest, seen.generation)) !== file.digest) throw new StudioDeliveryRefused("file_unverified");
  const now = nowOf(rt);
  const link: DeliveryLink = {
    schemaVersion: 1, format: "studio-delivery-link-v1", linkId: `link_${randomBytes(12).toString("hex")}`, productionId: address.productionId,
    file: { key: file.key, label: file.label, digest: file.digest, bytes: file.bytes, mediaType: file.mediaType, generation: seen.generation, filename: file.filename },
    release: release === null ? null : { decisionId: release.decisionId, manifest: { revision: release.manifest.revision, digest: release.manifest.digest } },
    export: exported, madeBy: { kind: "person", accountId: input.person.accountId },
    madeAt: new Date(now).toISOString(), expiresAt: new Date(now + STUDIO_DELIVERY_LINK_TTL_MS).toISOString(), revoked: null,
  };
  const checked = validateDeliveryLink(link);
  if (!checked.valid) throw new StateValueIntegrityError("a delivery link was made that its contract refuses");
  await rt.db.transaction(async (tx) => {
    if (baseline !== null && await releaseFence(tx, address) !== baseline) throw new StudioDeliveryRefused("release_moved");
    if (exportWorkId !== null && (await readFinishedExport(tx, address, exportWorkId))?.file.digest !== file.digest) throw new StudioDeliveryRefused("file_not_released");
    const head = await readHead(tx, address);
    if (head.linkIds.length >= STUDIO_DELIVERY_LINK_LIMIT) throw new StudioDeliveryRefused("link_limit");
    tx.create(studioDeliveryLinkRecordPath(address, link.linkId), checked.value);
    tx.set(studioDeliveryLinkHeadPath(address), { format: head.format, linkIds: [...head.linkIds, link.linkId] });
  });
  return { link: checked.value, path: studioDeliveryLinkPath(address.productionId, link.linkId) };
}

/**
 * The storage address a live link opens to now: a short-lived one pinned to the generation the link was verified at. Writes nothing and does not
 * rehash: the generation pin is what guarantees the verified bytes. The caller has already established that the viewer is the owner.
 */
export async function openStudioDeliveryLink(rt: StudioRuntime, address: StudioAddress, input: { readonly linkId: string }): Promise<{ readonly url: string }> {
  const link = await readRecord(rt.db, address, input.linkId);
  if (link === null) throw new StudioDeliveryRefused("not_found");
  const now = nowOf(rt);
  const expiresAt = Date.parse(link.expiresAt);
  if (link.revoked !== null || now >= expiresAt) throw new StudioDeliveryRefused("link_stopped");
  // The store still serves the file: its grant stands and it is the size the link was made for, and the recording consent the store's own reads ask about still covers it.
  const stored = await rt.media?.store.stat(address, link.file.digest);
  if (!stored || stored.bytes !== link.file.bytes) throw new StudioDeliveryRefused("file_unverified");
  if (!(await studioAudioDigestConsent(rt.db, address, link.file.digest, () => nowOf(rt))).covered) throw new StudioDeliveryRefused("file_unverified");
  const signer = rt.delivery?.signer;
  if (!signer) throw new StudioDeliveryRefused("signer_unavailable");
  const seen = await viaSigner(() => signer.stat(link.file.digest));
  if (seen === null || seen.generation !== link.file.generation || seen.bytes !== link.file.bytes) throw new StudioDeliveryRefused("file_unverified");
  const url = await viaSigner(() => signer.sign({ digest: link.file.digest, generation: link.file.generation, filename: link.file.filename, mediaType: link.file.mediaType, expiresAtMs: Math.min(now + STUDIO_DELIVERY_REDIRECT_TTL_MS, expiresAt) }));
  return { url };
}

/** Stops a link for good, once: a link already stopped keeps the time and person of the first stop. */
export async function stopStudioDeliveryLink(rt: StudioRuntime, address: StudioAddress, input: { readonly person: StudioPerson; readonly linkId: string }): Promise<DeliveryLink> {
  if (input.person.accountId !== address.accountId) throw new StudioDeliveryRefused("not_found");
  const at = new Date(nowOf(rt)).toISOString();
  return rt.db.transaction(async (tx) => {
    const link = await readRecord(tx, address, input.linkId);
    if (link === null) throw new StudioDeliveryRefused("not_found");
    if (link.revoked !== null) return link;
    const stopped = validateDeliveryLink({ ...link, revoked: { at, by: { kind: "person", accountId: input.person.accountId } } });
    if (!stopped.valid) throw new StateValueIntegrityError("a stopped delivery link was made that its contract refuses");
    tx.set(studioDeliveryLinkRecordPath(address, link.linkId), stopped.value);
    return stopped.value;
  });
}

/** A label opens a sentence in the files list and sits mid-sentence in the links list: "The 16x9 master" reads "the 16x9 master" there. An export keeps its name. */
function inSentence(label: string): string {
  return label.startsWith("Audit export") ? label : `${label.charAt(0).toLowerCase()}${label.slice(1)}`;
}

function formatter(options: Intl.DateTimeFormatOptions, timeZone: string): Intl.DateTimeFormat {
  try { return new Intl.DateTimeFormat("en-GB", { ...options, timeZone: timeZone || "UTC" }); }
  catch { return new Intl.DateTimeFormat("en-GB", { ...options, timeZone: "UTC" }); }
}

/** The owner's list: newest first, at most 50, each with its state at `now` and the sentence the page prints. A live item carries the studio path, never a storage address. */
export async function readStudioDeliveryLinkItems(db: StateDatabase, address: StudioAddress, input: {
  readonly fileKeys: ReadonlySet<string> | null; readonly now: number; readonly timeZone: string; readonly kind?: "release" | "export";
}): Promise<readonly StudioDeliveryLinkItem[]> {
  const head = await db.transaction((tx) => readHead(tx, address));
  const day = formatter({ day: "numeric", month: "long" }, input.timeZone);
  const time = formatter({ hour: "2-digit", minute: "2-digit", hourCycle: "h23" }, input.timeZone);
  const items: StudioDeliveryLinkItem[] = [];
  const newest = [...head.linkIds].reverse();
  for (let start = 0; start < newest.length && items.length < ITEM_LIMIT; start += ITEM_LIMIT) {
    const records = await db.transaction(async (tx) => Promise.all(newest.slice(start, start + ITEM_LIMIT).map(async (linkId) => {
      const record = await readRecord(tx, address, linkId);
      if (record === null) throw new StateValueIntegrityError("a delivery link the head names is missing");
      return record;
    })));
    for (const link of records) {
      if (input.fileKeys !== null && !input.fileKeys.has(link.file.key)) continue;
      if (input.kind !== undefined && (link.release === null) !== (input.kind === "export")) continue;
      const stopped = link.revoked !== null, expired = !stopped && input.now >= Date.parse(link.expiresAt);
      const state = stopped ? "stopped" : expired ? "expired" : "live";
      const made = `You made a link to ${inSentence(link.file.label)} on ${day.format(new Date(link.madeAt))} at ${time.format(new Date(link.madeAt))}.`;
      const end = link.revoked !== null ? `You stopped it at ${time.format(new Date(link.revoked.at))}.`
        : expired ? `It stopped working at ${time.format(new Date(link.expiresAt))}.` : `It works until ${time.format(new Date(link.expiresAt))}.`;
      items.push({ linkId: link.linkId, fileKey: link.file.key, state, line: `${made} ${end}`, path: state === "live" ? studioDeliveryLinkPath(address.productionId, link.linkId) : null });
      if (items.length === ITEM_LIMIT) break;
    }
  }
  return items;
}
