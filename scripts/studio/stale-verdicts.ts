import { isRecord } from "../../packages/bridge/src/validation.ts";
import { identityPath, normalizeEmail } from "../../apps/studio/server/identity.ts";
import { openFirestoreState } from "../../packages/pipeline/src/hosted/firestore-client.ts";
import { hostedActionPath, hostedProductionPath, type Action, type Production, type StateDatabase } from "../../packages/pipeline/src/hosted/production-state.ts";
import type { WorkflowBinding, WorkflowEvidence } from "../../packages/pipeline/src/hosted/workflow-graph.ts";
import { readStudioProductionView } from "../../packages/pipeline/src/hosted/studio/controller.ts";
import type { StudioAddress } from "../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { studioDigest } from "../../packages/pipeline/src/hosted/studio/contract.ts";
import { isImportedState } from "../../packages/pipeline/src/hosted/studio/imported-kind.ts";
import { isStudioState } from "../../packages/pipeline/src/hosted/studio/kind.ts";
import { parseStudioIndex, studioIndexPath } from "../../packages/pipeline/src/hosted/studio/production-index.ts";
import { STUDIO_GATE_RELEASE } from "../../packages/pipeline/src/hosted/studio/release-data.ts";
import { releaseDrained, releaseIncarnation, studioReleaseKey } from "./live-facts.ts";

/**
 * Lists the free checks whose recorded verdict a deploy's old code may have left wrong on a binding that is live now, so the owner can read them after a deploy.
 * It is read-only: it reads documents and writes none, and it opens no store operation that changes state.
 *
 *   bun scripts/studio/stale-verdicts.ts --project <studio-project> --database studio --accounts a@example.com,b@example.com
 *
 * It refuses (exit 2) unless the store records an incarnation of this checkout's release key and the drained record names that incarnation: before that, the old
 * release can still be writing, so a listing would describe a store that is still changing. For each account's production index it reads the production record
 * first. It skips imported productions and completed or cancelled ones. A record that is missing or cannot be read prints `unreadable` and makes the listing
 * incomplete (exit 2): a production it could not read is never counted as clean. Then, under STUDIO_GATE_RELEASE(), it takes each live free binding of each unit
 * (the binding the release gives the gate now), reads the evidence recorded on it, and joins an `env_blocked` verdict to the `result.detail` of its action.
 *
 *   moved <account> <production> <unit> <gate> <actionId> <recordedAt>        the detail starts with binding_moved
 *   held  <account> <production> <unit> <gate> <actionId> <recordedAt> <detail, 120 characters>    any other env_blocked
 *
 * Exit 1 when it printed any line, 0 when it printed none, 2 when it refused or the listing is incomplete.
 *
 * What a line means. A listed verdict is final for its action id: nothing records that check again, because the action is settled and its id derives from the
 * binding. Only a forward change of that gate's pins clears it: a release whose pins for that gate differ gives the binding a new digest, so a new action id.
 * That change needs an enumerated digest and an affected-gate diff first: name the pins it moves and list every gate whose binding moves with them, before it is
 * made. "No new approval and no spend" is claimed only for the proven cut-lock case, where running the check again needs neither; any other gate is judged by
 * its own diff.
 */

/** What the listing reads of a production's view: the live free bindings of its units, and the evidence its run holds. */
export interface StaleVerdictView {
  readonly evaluation: {
    readonly units: readonly {
      readonly unit: { readonly id: string };
      readonly instrumentBindings: Readonly<Record<string, Partial<Record<"free" | "judged", WorkflowBinding>>>>;
    }[];
  } | null;
  readonly run: { readonly evidence: readonly WorkflowEvidence[] } | null;
}

export interface StaleVerdictsOptions {
  /** The release key this checkout generates. Defaults to the one the deploy passes the verifier (studioReleaseKey). */
  readonly releaseKey?: string;
  /** Reads one production's view under STUDIO_GATE_RELEASE(). Defaults to the controller's own read. */
  readonly view?: (db: StateDatabase, address: StudioAddress) => Promise<StaleVerdictView>;
}

export type StaleVerdicts =
  | { readonly kind: "refused"; readonly reason: string; readonly exitCode: 2 }
  | { readonly kind: "listed"; readonly lines: readonly string[]; readonly incomplete: boolean; readonly exitCode: 0 | 1 | 2 };

const DETAIL_LIMIT = 120;

/** One printable token: whitespace and control characters become `_`, so a line splits on spaces into its fields. */
function token(value: string): string {
  return value.replace(/[\s\u0000-\u001f\u007f]/g, "_");
}

/** A free-text detail on one line, cut at the limit. */
function detailOf(value: string): string {
  const flat = value.replace(/[\s\u0000-\u001f\u007f]+/g, " ").trim();
  return flat.length > DETAIL_LIMIT ? flat.slice(0, DETAIL_LIMIT) : flat;
}

function reasonOf(error: unknown): string {
  return detailOf(error instanceof Error ? error.message : "unknown error");
}

export async function listStaleVerdicts(db: StateDatabase, accounts: readonly string[], options: StaleVerdictsOptions = {}): Promise<StaleVerdicts> {
  const releaseKey = options.releaseKey ?? studioReleaseKey();
  const readView = options.view ?? ((store: StateDatabase, address: StudioAddress) => readStudioProductionView(store, address, STUDIO_GATE_RELEASE()));
  let incarnation: { readonly releaseKey: string; readonly id: string } | null;
  let drained: { readonly incarnation: string } | null;
  try {
    incarnation = await releaseIncarnation(db);
    drained = await releaseDrained(db);
  } catch (error) {
    return { kind: "refused", reason: `the release incarnation and drained records could not be read (${reasonOf(error)})`, exitCode: 2 };
  }
  if (incarnation === null) return { kind: "refused", reason: "the store records no release incarnation", exitCode: 2 };
  if (incarnation.releaseKey !== releaseKey) {
    return { kind: "refused", reason: `the store's release incarnation ${incarnation.id} names ${incarnation.releaseKey}, not the release ${releaseKey} this checkout generates`, exitCode: 2 };
  }
  if (drained === null || drained.incarnation !== incarnation.id) {
    return { kind: "refused", reason: `the deploy's drain step has not recorded incarnation ${incarnation.id} as drained`, exitCode: 2 };
  }

  const lines: string[] = [];
  let incomplete = false;
  const unreadable = (...fields: readonly string[]): void => {
    incomplete = true;
    lines.push(["unreadable", ...fields.map(token)].join(" "));
  };

  for (const email of new Set(accounts.map(normalizeEmail).filter((value) => value !== ""))) {
    let accountId: string;
    let index: readonly { readonly productionId: string }[];
    try {
      const identity = await db.get<unknown>(identityPath(email));
      if (!isRecord(identity) || typeof identity["accountId"] !== "string" || identity["accountId"] === "") { unreadable(email, "-", "identity"); continue; }
      accountId = identity["accountId"];
      const rawIndex = await db.get<unknown>(studioIndexPath(accountId));
      index = rawIndex === null ? [] : parseStudioIndex(rawIndex);
    } catch (error) {
      unreadable(email, "-", `account: ${reasonOf(error)}`);
      continue;
    }
    for (const { productionId } of index) {
      const address: StudioAddress = { accountId, productionId };
      let production: Production | null;
      try {
        production = await db.get<Production>(hostedProductionPath(accountId, productionId));
      } catch (error) {
        unreadable(accountId, productionId, `record: ${reasonOf(error)}`);
        continue;
      }
      if (production === null || !isRecord(production) || typeof production.status !== "string") { unreadable(accountId, productionId, "record"); continue; }
      if (isImportedState(production.state) || production.status === "completed" || production.status === "cancelled") continue;
      if (!isStudioState(production.state)) { unreadable(accountId, productionId, "not a studio production"); continue; }
      let view: StaleVerdictView;
      try {
        view = await readView(db, address);
      } catch (error) {
        unreadable(accountId, productionId, `view: ${reasonOf(error)}`);
        continue;
      }
      for (const evaluated of view.evaluation?.units ?? []) {
        for (const gate of Object.keys(evaluated.instrumentBindings).sort()) {
          const bound = evaluated.instrumentBindings[gate]?.free;
          if (bound === undefined) continue;
          const live = studioDigest(bound);
          const blocked = (view.run?.evidence ?? []).filter((item) => item.unitId === evaluated.unit.id && item.gate === gate && item.authority === "instrument"
            && item.cost === "free" && item.result === "env_blocked" && studioDigest(item.binding) === live);
          for (const evidence of blocked) {
            const where = [accountId, productionId, evaluated.unit.id, gate, evidence.evidenceId] as const;
            let action: Action | null;
            try {
              action = await db.get<Action>(hostedActionPath(accountId, evidence.evidenceId));
            } catch (error) {
              unreadable(...where, `action: ${reasonOf(error)}`);
              continue;
            }
            const detail = isRecord(action) && isRecord(action.result) ? action.result["detail"] : undefined;
            if (typeof detail !== "string") { unreadable(...where, "action"); continue; }
            const printed = [...where, evidence.recordedAt ?? "unknown"].map(token);
            lines.push(detail.startsWith("binding_moved") ? ["moved", ...printed].join(" ") : ["held", ...printed, detailOf(detail)].join(" "));
          }
        }
      }
    }
  }
  return { kind: "listed", lines, incomplete, exitCode: incomplete ? 2 : lines.length > 0 ? 1 : 0 };
}

const PROJECT_ID = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const DATABASE_ID = /^(?:\(default\)|[a-z][a-z0-9-]{2,61}[a-z0-9])$/;
const FLAGS = ["--project", "--database", "--accounts"] as const;

export function parseStaleVerdictsArguments(args: readonly string[]): { readonly project: string; readonly database: string; readonly accounts: readonly string[] } {
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index], value = args[index + 1];
    if (flag === undefined || !(FLAGS as readonly string[]).includes(flag) || value === undefined || value.startsWith("--") || values.has(flag)) throw new Error("expected --project, --database and --accounts, each once, each with a value");
    values.set(flag, value);
  }
  const project = values.get("--project"), database = values.get("--database"), accounts = (values.get("--accounts") ?? "").split(",").map((value) => value.trim()).filter((value) => value !== "");
  if (project === undefined || !PROJECT_ID.test(project)) throw new Error("--project must be the studio Google Cloud project id");
  if (database === undefined || !DATABASE_ID.test(database)) throw new Error("--database must be a database id");
  if (accounts.length === 0) throw new Error("--accounts must name at least one account email");
  return { project, database, accounts };
}

async function main(): Promise<void> {
  const { project, database, accounts } = parseStaleVerdictsArguments(process.argv.slice(2));
  const { db, close } = openFirestoreState(project, database);
  try {
    const result = await listStaleVerdicts(db, accounts);
    if (result.kind === "refused") console.error(`stale verdicts: refused: ${result.reason}`);
    else for (const line of result.lines) console.log(line);
    process.exitCode = result.exitCode;
  } finally {
    await close();
  }
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(`stale verdicts: ${error instanceof Error ? error.message : "failed"}`);
    process.exitCode = 2;
  });
}
