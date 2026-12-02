import type { StudioGateRelease } from "../../../../../core/src/studio/gate-release.ts";
import { hostedProductionPath, type Production, type StateDatabase, type StateTransaction } from "../../production-state.ts";
import { isImportedState } from "../imported-kind.ts";
import { isStudioState } from "../kind.ts";
import { parseStudioIndex, studioIndexPath } from "../production-index.ts";
import { buildStudioAuditExport } from "./archive.ts";
import { checkStudioAuditExportMedia } from "./archive-check.ts";
import type { StudioStoredBytes } from "./stored-bytes.ts";
import { listStudioDeliveryWork } from "./work.ts";

const NOTHING_WRITTEN = "the recovery drill writes nothing";
const ACCOUNT_PAGE = 200;
const LISTED = 5;
const DETAIL_LIMIT = 160;

function readOnlyTransaction(tx: StateTransaction): StateTransaction {
  return {
    get: (path) => tx.get(path),
    create: () => { throw new Error(NOTHING_WRITTEN); },
    set: () => { throw new Error(NOTHING_WRITTEN); },
    delete: () => { throw new Error(NOTHING_WRITTEN); },
  };
}

/** The database the drill reads: every read passes through, and any set, create or delete throws `the recovery drill writes nothing`. */
export function readOnlyStudioDatabase(db: StateDatabase): StateDatabase {
  return {
    get: (path) => db.get(path),
    listActions: (accountKey, productionId) => db.listActions(accountKey, productionId),
    transaction: (body) => db.transaction((tx) => body(readOnlyTransaction(tx))),
  };
}

export interface StudioRecoveryDrillInput {
  readonly db: StateDatabase;
  readonly bytes: StudioStoredBytes;
  /** One page of account ids after the given one, at most `limit` (200). */
  readonly accounts: (after: string | null, limit: number) => Promise<readonly string[]>;
  readonly release: StudioGateRelease;
  readonly timeZone: string;
  readonly print: (line: string) => void;
}
export interface StudioRecoveryDrillResult {
  readonly ok: boolean;
  readonly productions: number;
  readonly failed: number;
  readonly records: number;
  readonly files: number;
  readonly bytes: number;
}

/** One printable token: whitespace and control characters become `_`. */
const token = (value: string): string => value.replace(/[\s\u0000-\u001f\u007f]/g, "_");
const detailOf = (error: unknown): string => {
  const name = error instanceof Error ? error.name : "Error";
  const message = error instanceof Error ? error.message.replace(/[\s\u0000-\u001f\u007f]+/g, " ").trim() : "";
  return `${name}: ${message}`.slice(0, DETAIL_LIMIT);
};
const listed = (items: readonly string[]): string => items.length <= LISTED ? items.join(", ") : `${items.slice(0, LISTED).join(", ")} and ${items.length - LISTED} more`;

interface ProductionOutcome {
  readonly problems: readonly string[];
  readonly records: number;
  readonly files: number;
  readonly bytes: number;
}
const NONE: Omit<ProductionOutcome, "problems"> = { records: 0, files: 0, bytes: 0 };

/**
 * Rebuilds and checks the audit export of every production in the database it is given, and reads nothing else of the world: the database is
 * the restored copy, and `bytes` reads the live bucket without signing or writing. A production is good when every record its heads name
 * exists, its history chain and pages verify (the builder throws otherwise), every media digest its records name resolves in the bucket to
 * exactly those bytes, and the file of each finished export it holds does too. Nothing here writes: the caller hands it a read-only database.
 */
export async function runStudioRecoveryDrill(input: StudioRecoveryDrillInput): Promise<StudioRecoveryDrillResult> {
  const { db, bytes } = input;
  let productions = 0, failed = 0, records = 0, files = 0, fileBytes = 0;

  const drill = async (accountId: string, productionId: string): Promise<ProductionOutcome> => {
    const address = { accountId, productionId };
    const name = token(productionId);
    let production: Production | null;
    try { production = await db.get<Production>(hostedProductionPath(accountId, productionId)); }
    catch (error) { return { ...NONE, problems: [`the production record cannot be read (${detailOf(error)})`] }; }
    if (production === null) return { ...NONE, problems: ["the account's index names it and its record is not there"] };
    if (isImportedState(production.state)) { input.print(`STUDIO DRILL ${name}: imported, not exported`); return { ...NONE, problems: [] }; }
    if (!isStudioState(production.state)) return { ...NONE, problems: ["it is not a studio production"] };

    let built;
    try { built = await buildStudioAuditExport(db, address, { release: input.release }); }
    catch (error) { return { ...NONE, problems: [`the export cannot be rebuilt (${detailOf(error)})`] }; }
    const problems: string[] = [];
    if (built.request.missing.length > 0) problems.push(`${built.request.missing.length} of ${built.request.expected} records the heads name are missing: ${listed(built.request.missing)}`);
    let check;
    try { check = await checkStudioAuditExportMedia(bytes, built.value); }
    catch (error) { return { ...NONE, problems: [...problems, `the stored files cannot be read (${detailOf(error)})`] }; }
    if (check.missing.length > 0) problems.push(`${check.missing.length} stored files are not in the bucket: ${listed(check.missing)}`);
    if (check.mismatched.length > 0) problems.push(`${check.mismatched.length} stored files do not match their digests: ${listed(check.mismatched)}`);

    const day = (at: string): string => new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: input.timeZone });
    const notes: string[] = [];
    try {
      const exports = (await listStudioDeliveryWork(db, address)).filter((record) => record.kind === "export" && record.state === "finished" && record.outputs?.kind === "export");
      let equal: string | null = null;
      let differs: string | null = null;
      const seen = new Set<string>();
      for (const record of exports) {
        const outputs = record.outputs;
        if (outputs?.kind !== "export") continue;
        const when = day(record.finishedAt ?? record.updatedAt);
        if (outputs.digest === built.digest) equal = `export equals audit export ${outputs.number} made ${when}`;
        else differs = `export differs from audit export ${outputs.number} made ${when}: the production was changed after it was made`;
        if (seen.has(outputs.digest)) continue;
        seen.add(outputs.digest);
        const found = await bytes.stat(outputs.digest);
        if (found === null) problems.push(`audit export ${outputs.number} is not in the bucket`);
        else if (found.bytes !== outputs.bytes || await bytes.hash(outputs.digest, found.generation) !== outputs.digest) problems.push(`audit export ${outputs.number} does not match its digest`);
      }
      if (equal !== null) notes.push(equal);
      else if (differs !== null) notes.push(differs);
    } catch (error) { problems.push(`its delivery work cannot be read (${detailOf(error)})`); }

    if (problems.length === 0) {
      input.print(`STUDIO DRILL ${name}: ${built.counts.records} records, ${check.files} files match their digests, export ${built.digest}`);
      for (const note of notes) input.print(`STUDIO DRILL ${name}: ${note}`);
    }
    return { problems, records: built.counts.records, files: check.files, bytes: check.bytes };
  };

  let after: string | null = null;
  for (; ;) {
    const page: readonly string[] = await input.accounts(after, ACCOUNT_PAGE);
    for (const accountId of page) {
      let index: readonly { readonly productionId: string }[];
      try {
        const stored = await db.get<unknown>(studioIndexPath(accountId));
        index = stored === null ? [] : parseStudioIndex(stored);
      } catch (error) {
        productions++; failed++;
        input.print(`STUDIO DRILL ${token(accountId)}: FAILED: the account's production index cannot be read (${detailOf(error)})`);
        continue;
      }
      for (const { productionId } of index) {
        productions++;
        const outcome = await drill(accountId, productionId);
        records += outcome.records; files += outcome.files; fileBytes += outcome.bytes;
        if (outcome.problems.length > 0) {
          failed++;
          for (const problem of outcome.problems) input.print(`STUDIO DRILL ${token(productionId)}: FAILED: ${problem}`);
        }
      }
    }
    if (page.length < ACCOUNT_PAGE) break;
    after = page[page.length - 1]!;
  }
  if (productions === 0) input.print("STUDIO DRILL: FAILED: the restored database lists no production, so nothing was proven");
  return { ok: productions > 0 && failed === 0, productions, failed, records, files, bytes: fileBytes };
}
