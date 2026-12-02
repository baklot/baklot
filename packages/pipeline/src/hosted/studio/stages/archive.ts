import { createHash } from "node:crypto";
import { artifactTypeSchema } from "../../../../../core/src/studio/common.ts";
import type { DeliveryWork, ExportOutputs } from "../../../../../core/src/studio/delivery-work.ts";
import { validateStudioPointer, validateStudioRevision, type StudioPointer, type StudioRevision } from "../../../../../core/src/studio/revision.ts";
import type { StateDatabase } from "../../production-state.ts";
import type { StudioAddress } from "../controller-core.ts";
import { studioArtifactIndexPath, studioArtifactPointerPath, studioArtifactRevisionPath, type StudioArtifactIndex } from "../contract.ts";
import { readStudioDeliveryLinkItems } from "../delivery/links.ts";
import { readStudioReleaseState } from "../delivery/release.ts";
import { readStudioWorkFence } from "../resume-hold.ts";
import { loadStudioStageRegistry } from "../stage-registry.ts";
import {
  STUDIO_DELIVERY_MEMBER_WHY, STUDIO_DELIVERY_NO_SIGNER_WHY, studioNothingMade, studioStagePatternMatches,
  type StudioDeliveryExport, type StudioDeliveryFile, type StudioStageFile, type StudioStageMeasurement, type StudioStageStatus,
} from "../stage-view.ts";
import type { StudioStageModule } from "./generic.ts";

type FinishedExport = DeliveryWork & { readonly outputs: ExportOutputs };
interface LedgerRow {
  readonly artifactId: string;
  readonly revision: number;
  /** The digest of the revision, or null when the record could not be read. */
  readonly digest: string | null;
  readonly createdAt: string | null;
  readonly what: string;
}

/** The export a person reads back for its file list is bounded: the page reads it whole. */
const EXPORT_READ_LIMIT = 64 * 1024 * 1024;
const CHUNK = 25;
const NONE_YET = "No audit export has been made yet.";
const BEING_MADE = "The audit export is being made.";
const NOT_STARTED = "The studio could not start making the audit export. Make again starts it.";
const MATCHES = "Every archived file matches its digest.";
const NAMED_LIMIT = 5;

const lessThan = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const grouped = (value: number): string => value.toLocaleString("en-US");
const twelve = (digest: string): string => digest.replace(/^sha256:/, "").slice(0, 12);

function formatter(options: Intl.DateTimeFormatOptions, timeZone: string): Intl.DateTimeFormat {
  try { return new Intl.DateTimeFormat("en-GB", { ...options, timeZone: timeZone || "UTC" }); }
  catch { return new Intl.DateTimeFormat("en-GB", { ...options, timeZone: "UTC" }); }
}
const dayOf = (iso: string, timeZone: string): string => formatter({ day: "numeric", month: "long" }, timeZone).format(new Date(iso));
const dayYearOf = (iso: string, timeZone: string): string => formatter({ day: "numeric", month: "long", year: "numeric" }, timeZone).format(new Date(iso));
const timeOf = (iso: string, timeZone: string): string => formatter({ hour: "2-digit", minute: "2-digit", hourCycle: "h23" }, timeZone).format(new Date(iso));

async function inChunks<T, R>(items: readonly T[], read: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let start = 0; start < items.length; start += CHUNK) out.push(...await Promise.all(items.slice(start, start + CHUNK).map(read)));
  return out;
}

/**
 * One row per revision of every artifact, in stage registry order, then artifact id, then revision. A revision whose record cannot be read keeps
 * its row (no digest, no date): the Archive is where damage is shown, so it never fails to open on it.
 */
async function ledgerOf(db: StateDatabase, address: StudioAddress): Promise<readonly LedgerRow[]> {
  const registry = loadStudioStageRegistry();
  const owners = registry.inPhaseOrder;
  const ownerOf = (artifactId: string): number => owners.findIndex((stage) =>
    stage.artifacts.primary === artifactId || stage.artifacts.patterns.some((pattern) => studioStagePatternMatches(artifactId, pattern)));
  const humanized = (type: string): string => { const words = type.replace(/-/g, " "); return words.charAt(0).toUpperCase() + words.slice(1); };
  const found: { artifactId: string; type: string }[] = [];
  for (const type of artifactTypeSchema.options) {
    const index = await db.get<StudioArtifactIndex>(studioArtifactIndexPath(address.accountId, address.productionId, type));
    if (index === null) continue;
    for (const artifactId of Object.keys(index.entries)) found.push({ artifactId, type });
  }
  const pointers = await inChunks(found, async (item) => {
    const stored = await db.get<StudioPointer>(studioArtifactPointerPath(address.accountId, address.productionId, item.artifactId));
    return { ...item, revisions: stored !== null && validateStudioPointer(stored).valid ? stored.revision : 0 };
  });
  const wanted = pointers.flatMap((item) => Array.from({ length: item.revisions }, (_, index) => ({ ...item, revision: index + 1 })));
  const rows = await inChunks(wanted, async (item): Promise<LedgerRow & { readonly order: number }> => {
    const record = await db.get<StudioRevision>(studioArtifactRevisionPath(address.accountId, address.productionId, item.artifactId, item.revision));
    const readable = record !== null && validateStudioRevision(record).valid && record.artifactId === item.artifactId && record.revision === item.revision;
    const order = ownerOf(item.artifactId);
    return {
      artifactId: item.artifactId, revision: item.revision, digest: readable ? record.digest : null, createdAt: readable ? record.createdAt : null,
      what: order < 0 ? humanized(item.type) : owners[order]!.label, order: order < 0 ? Number.MAX_SAFE_INTEGER : order,
    };
  });
  rows.sort((a, b) => a.order - b.order || lessThan(a.artifactId, b.artifactId) || a.revision - b.revision);
  return rows;
}

/** The export records of a production, oldest first, and the finished ones, newest (highest number) first. */
async function exportsOf(db: StateDatabase, address: StudioAddress): Promise<{ readonly all: readonly DeliveryWork[]; readonly finished: readonly FinishedExport[] }> {
  // Delivery work imports the stage registry, so loading it eagerly creates a registry cycle (as package.ts does).
  const { listStudioDeliveryWork } = await import("../delivery/work.ts");
  const all = (await listStudioDeliveryWork(db, address)).filter((record) => record.kind === "export");
  const finished = all.filter((record): record is FinishedExport => record.state === "finished" && record.outputs?.kind === "export")
    .sort((a, b) => b.outputs.number - a.outputs.number);
  return { all, finished };
}

/** Files that do not match their digest or are not in the bucket, in the Digest check's own words. */
function failingDigests(check: ExportOutputs["check"]): readonly string[] {
  return [...check.mismatched, ...check.missing];
}
function digestLineOf(count: number): string {
  return count === 0 ? MATCHES : count === 1 ? "1 archived file does not match its digest." : `${count} archived files do not match their digest.`;
}
function askedLineOf(outputs: ExportOutputs, at: string, timeZone: string): string {
  const missing = outputs.check.request.missing.length;
  if (missing === 0) return `The export holds every record the production had at ${timeOf(at, timeZone)} on ${dayOf(at, timeZone)}.`;
  return missing === 1 ? "1 record the production holds is missing from the export." : `${missing} records the production holds are missing from the export.`;
}
const failedOutputs = (outputs: ExportOutputs): boolean => failingDigests(outputs.check).length > 0 || outputs.check.request.missing.length > 0;
const madeAt = (record: DeliveryWork): string => record.finishedAt ?? record.updatedAt;

/** The digest to the first (record, version) that holds it, so a failing file is named by what the production calls it. */
function namesOf(ledger: readonly LedgerRow[]): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  for (const row of ledger) if (row.digest !== null && !names.has(row.digest)) names.set(row.digest, `${row.artifactId}, version ${row.revision}`);
  return names;
}
function checkLineOf(outputs: ExportOutputs, names: ReadonlyMap<string, string>): string | undefined {
  const digests = failingDigests(outputs.check);
  if (digests.length === 0) return undefined;
  const named = digests.slice(0, NAMED_LIMIT).map((digest) => names.get(digest) ?? twelve(digest));
  const more = digests.length - named.length;
  return `${digestLineOf(digests.length).slice(0, -1)}: ${named.join("; ")}${more > 0 ? `; and ${more} more` : ""}.`;
}

/** Why this export was made, from the first record that asked for its inputs: a release, or the owner. A restart (Make again) has the reason of the attempt it restarts. */
function reasonOf(record: DeliveryWork, all: readonly DeliveryWork[]): "for the release" | "on request" {
  const first = all.find((candidate) => candidate.inputDigest === record.inputDigest) ?? record;
  return first.startedBy.kind === "decision" ? "for the release" : "on request";
}

type ExportState = "none" | "running" | "stale" | "failed" | "finished";
async function exportState(db: StateDatabase, address: StudioAddress, now: number): Promise<{ readonly state: ExportState; readonly work: DeliveryWork | null }> {
  // Delivery work imports the stage registry, so loading it eagerly creates a registry cycle (as package.ts does).
  const { readLatestStudioDeliveryWork, studioDeliveryWorkRetryable } = await import("../delivery/work.ts");
  const work = await readLatestStudioDeliveryWork(db, address, "export");
  if (work === null) return { state: "none", work };
  if (work.state === "failed") return { state: "failed", work };
  if (work.state === "finished") return { state: "finished", work };
  const epoch = work.state === "superseded" ? null : (await readStudioWorkFence(db, address)).epoch;
  return { state: studioDeliveryWorkRetryable(work, now, epoch) ? "stale" : "running", work };
}

function failureLine(work: DeliveryWork): string {
  const failure = work.failure;
  switch (failure?.code) {
    case "export_too_large": return "It would be larger than 512 MB.";
    case "records_missing": return "The production kept changing while it was read. Make again starts it.";
    case "store_failed": return "The studio could not store a file.";
    default: return failure?.detail ?? "The studio's media tool did not answer.";
  }
}

/** The media list of a finished export, read back from its stored file; empty when the file is large, absent or not what was recorded. */
async function exportMedia(rt: Parameters<NonNullable<StudioStageModule["details"]>>[0]["rt"], address: StudioAddress, outputs: ExportOutputs): Promise<readonly { readonly digest: string; readonly bytes: number; readonly mediaType: string }[]> {
  if (!rt.media || outputs.bytes < 1 || outputs.bytes > EXPORT_READ_LIMIT) return [];
  try {
    const stored = await rt.media.store.stat(address, outputs.digest);
    if (stored === null || stored.bytes !== outputs.bytes) return [];
    const bytes = await rt.media.store.readRange(address, outputs.digest, { start: 0, end: outputs.bytes - 1 });
    if (bytes === null || bytes.byteLength !== outputs.bytes) return [];
    if (`sha256:${createHash("sha256").update(bytes).digest("hex")}` !== outputs.digest) return [];
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as { readonly media?: unknown };
    if (!Array.isArray(parsed.media)) return [];
    return parsed.media.flatMap((item): { digest: string; bytes: number; mediaType: string }[] => {
      const entry = item as { digest?: unknown; bytes?: unknown; mediaType?: unknown };
      return typeof entry.digest === "string" && /^sha256:[0-9a-f]{64}$/.test(entry.digest) && typeof entry.bytes === "number" && Number.isSafeInteger(entry.bytes) && entry.bytes >= 0 && typeof entry.mediaType === "string"
        ? [{ digest: entry.digest, bytes: entry.bytes, mediaType: entry.mediaType }] : [];
    });
  } catch { return []; }
}

function toolsOf(latest: FinishedExport | null, timeZone: string): StudioStageMeasurement[] {
  const sha: Pick<StudioStageMeasurement, "lead" | "tool"> = { lead: "Digest check", tool: "Checked with SHA-256" };
  const record = (instrument: string) => ({ instrument, check: null, planRevision: null, notRequiredFor: null });
  if (latest === null) {
    return [{ ...sha, value: NONE_YET, status: "pending", detail: { command: "SHA-256 of each archived file", input: [], sha256: "", values: null, ran: null, ranWhen: null, note: null, record: record("audit-export-digest") } }];
  }
  const outputs = latest.outputs;
  const failing = failingDigests(outputs.check).length;
  const at = madeAt(latest);
  return [
    {
      ...sha, value: digestLineOf(failing), status: failing === 0 ? "passed" : "failed",
      detail: {
        command: "SHA-256 of each archived file", input: [`${grouped(outputs.counts.files)} files, ${grouped(outputs.counts.fileBytes)} bytes`], sha256: outputs.digest,
        values: { export: `Audit export ${outputs.number}`, mismatched: outputs.check.mismatched.length, missing: outputs.check.missing.length },
        ran: at, ranWhen: null, note: null, record: record("audit-export-digest"),
      },
    },
    {
      lead: "As asked", value: askedLineOf(outputs, at, timeZone), tool: "Checked against the production's records", status: outputs.check.request.missing.length === 0 ? "passed" : "failed",
      detail: {
        command: null, input: [`Audit export ${outputs.number}`], sha256: outputs.digest,
        values: { records: outputs.check.request.found, expected: outputs.check.request.expected, missing: outputs.check.request.missing.length },
        ran: at, ranWhen: null, note: null, record: record("audit-export-records"),
      },
    },
  ];
}

export const stage: StudioStageModule = {
  async made(ctx) {
    const ledger = await ledgerOf(ctx.rt.db, ctx.address);
    if (ledger.length === 0) return studioNothingMade();
    const newest = ledger.reduce<string | null>((latest, row) => (row.createdAt !== null && (latest === null || row.createdAt > latest) ? row.createdAt : latest), null);
    return {
      kind: "document",
      madeBy: newest === null ? { maker: { kind: "unknown", label: "Maker not recorded" }, at: null } : { maker: { kind: "system", label: "the archive, as each version is made" }, at: newest },
      blocks: [{
        type: "archive",
        rows: ledger.map((row) => ({
          what: row.what, version: row.revision, date: row.createdAt === null ? null : dayYearOf(row.createdAt, ctx.timeZone),
          digest: row.digest === null ? "Not recorded" : twelve(row.digest), record: row.artifactId,
        })),
      }],
    };
  },
  async status(ctx) {
    const { finished } = await exportsOf(ctx.db, ctx.address);
    const latest = finished[0];
    if (latest === undefined || !failedOutputs(latest.outputs)) return null;
    return { stamp: "failed", word: "Failed", line: "A check did not pass.", links: [], engine: null } satisfies StudioStageStatus;
  },
  async details(ctx) {
    const { rt, address } = ctx;
    const now = (rt.clock ?? Date.now)();
    const owner = ctx.person.accountId === address.accountId;
    const [{ all, finished }, current, release] = await Promise.all([exportsOf(rt.db, address), exportState(rt.db, address, now), readStudioReleaseState(rt.db, address)]);
    const latest = finished[0] ?? null;
    const failing = finished.some((record) => failingDigests(record.outputs.check).length > 0);
    const media = latest === null ? [] : await exportMedia(rt, address, latest.outputs);
    // The ledger is read only to name files: the export's failing ones, and the files of its media list.
    const names = failing || media.length > 0 ? namesOf(await ledgerOf(rt.db, address)) : new Map<string, string>();
    const links = owner ? await readStudioDeliveryLinkItems(rt.db, address, { fileKeys: null, kind: "export", now, timeZone: ctx.timeZone }) : [];
    const linkable = owner && rt.delivery?.signer != null;
    const files: StudioDeliveryFile[] = finished.map((record) => ({
      key: `export:${record.workId}`, label: `Audit export ${record.outputs.number}`, format: "JSON", size: `${grouped(record.outputs.bytes)} bytes`, digest: record.outputs.digest, linkable,
    }));
    const exports: StudioDeliveryExport[] = finished.map((record) => {
      const at = madeAt(record);
      const checkLine = checkLineOf(record.outputs, names);
      return {
        number: record.outputs.number, workId: record.workId, fileKey: `export:${record.workId}`,
        line: `Audit export ${record.outputs.number}, made ${dayOf(at, ctx.timeZone)} at ${timeOf(at, ctx.timeZone)} ${reasonOf(record, all)}.`,
        digestLine: digestLineOf(failingDigests(record.outputs.check).length), ...(checkLine === undefined ? {} : { checkLine }),
        askedLine: askedLineOf(record.outputs, at, ctx.timeZone),
        links: links.filter((link) => link.fileKey === `export:${record.workId}`),
      };
    });
    const waiting = current.state === "running" ? BEING_MADE : current.state === "stale" ? NOT_STARTED
      : current.state === "failed" && current.work !== null ? `The audit export could not be made: ${failureLine(current.work)}` : null;
    const again = owner && (current.state === "failed" || current.state === "stale") && current.work !== null && waiting !== null
      ? { kind: "export" as const, line: waiting, workId: current.work.workId } : null;
    const stageFiles: StudioStageFile[] = media.map((item) => ({ name: names.get(item.digest) ?? `${item.mediaType} ${twelve(item.digest)}`, bytes: item.bytes, sha256: item.digest }));
    return {
      tools: toolsOf(latest, ctx.timeZone),
      files: stageFiles,
      delivery: {
        release: { line: "", current: release.state === "current" }, files, links, owner, timeline: null, again,
        exportable: owner && (current.state === "none" || current.state === "failed" || current.state === "finished"),
        note: latest === null ? null : `Kept: ${grouped(latest.outputs.counts.files)} files, ${grouped(latest.outputs.counts.fileBytes)} bytes. Nothing is deleted: no retention rule is set.`,
        why: !owner ? STUDIO_DELIVERY_MEMBER_WHY.archive : finished.length === 0 ? (waiting ?? NONE_YET) : rt.delivery?.signer == null ? STUDIO_DELIVERY_NO_SIGNER_WHY : null,
        archive: { exports, line: waiting ?? (finished.length === 0 ? NONE_YET : null) },
      },
    };
  },
};
