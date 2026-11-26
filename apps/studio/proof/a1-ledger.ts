import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { StateConflict, type StateDatabase, type StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { FirestoreStateDatabase } from "../../../packages/pipeline/src/hosted/firestore-state.ts";

/**
 * A1's ledger: the one place the paid proof's $100 is accounted (PROGRAM.md A1: up to $100 in total across every paid proof
 * run, one deliberate run of each paid route, then one short production end to end on the deployed studio).
 *
 * The ledger is one document, `studioProof/a1`, in the deployed studio's database: `{ format, limitMicros, entries }`. Its
 * limit is code, not a setting: a document whose limit is not A1_LIMIT_MICROS is refused, so no edit of the document raises
 * what a run may reserve. Its database is deployment configuration, not input: the one `google_firestore_database` Terraform
 * names `studio`, read by studioDeployedDatabase. A dispatcher cannot choose another database in the project and be granted a
 * second $100, and a ledger whose open entry names another database is refused wherever it is read.
 *
 * Every paid proof run reserves its cap here before its first real call and settles afterwards. One reservation is open at a
 * time: a run that died leaves its reservation open and counting against the limit, and no other run reserves until it is
 * settled (the workflow's settle job, re-run). The preflight refuses an open reservation first, and then refuses when spent
 * plus the new cap exceed the limit.
 *
 * Reserving and settling are one transaction each over the whole document, so two runs cannot both fit into the same room.
 * The document is append-only: entries are only ever added. Nothing here ever creates the document by accident: `openA1Ledger`
 * is an explicit operator act, and every other operation refuses while the document is absent, so a run pointed at the wrong
 * database finds no ledger instead of minting a second $100.
 *
 * This module reads and writes only that document, and it is run only by the workflow jobs that hold the cloud identity. The
 * jobs that hold vendor keys never import it with a database.
 */

export const A1_LEDGER_PATH = "studioProof/a1";
export const A1_LEDGER_FORMAT = "studio-proof-a1-v1";
/** A1's total, 100,000,000 micro-USD. proof-policy.ts and deployed.ts name the same figure; a test pins all three together. */
export const A1_LIMIT_MICROS = 100_000_000;
/** The most entries one ledger holds. A run adds two; a document this large is a defect, not a ledger. */
export const A1_MAX_ENTRIES = 1000;
export const A1_SETTLEMENT_FORMAT = "studio-proof-a1-settlement-v1";

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const LABEL = /^[a-z][a-z0-9-]{0,39}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const DATABASE = /^(?:\(default\)|[a-z][a-z0-9-]{2,61}[a-z0-9])$/;
const GCP_PROJECT = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const ACTOR = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}(?:\[bot\])?$/;

export type A1RefusalCode =
  | "invalid"
  | "not_open"
  | "limit_mismatch"
  | "over_limit"
  | "reservation_open"
  | "wrong_database"
  | "duplicate_reservation"
  | "reservation_unknown"
  | "already_settled"
  | "attempt_mismatch"
  | "too_many_entries"
  | "invalid_settlement";

export class A1Refused extends Error {
  constructor(readonly code: A1RefusalCode, message: string) {
    super(message);
    this.name = "A1Refused";
  }
}

export interface A1OpenEntry {
  readonly kind: "open";
  readonly database: string;
  readonly by: string;
  readonly at: string;
}
export interface A1ReserveEntry {
  readonly kind: "reserve";
  readonly id: string;
  readonly label: string;
  readonly runId: string;
  readonly capMicros: number;
  /** The attempt of the dispatch that made the reservation. Only the settle job of that same attempt can show that the run sent nothing. */
  readonly attempt: number;
  readonly at: string;
}
/**
 * How a reservation was closed. `run` is a settlement from the run's own evidence. `no-run-evidence` is the whole cap, the
 * conservative reading of any run that left none. `run-not-started` is zero, and is allowed only from the settle job of the very
 * attempt that made the reservation, which saw the run job skipped before it could send: a skip seen from another attempt says
 * nothing about what an earlier attempt sent.
 */
export type A1SettleBasis = "run" | "no-run-evidence" | "run-not-started";
export interface A1SettleEntry {
  readonly kind: "settle";
  readonly id: string;
  /** What the run cost at most: what settled plus what was still reserved when it ended. The whole cap when the run left no evidence. */
  readonly spentMicros: number;
  readonly basis: A1SettleBasis;
  /** The digest of the run's evidence document, or null when the run left none. */
  readonly evidence: string | null;
  /** True when the run cost more than it reserved. The money is gone either way, so the ledger records it. */
  readonly overrun: boolean;
  readonly at: string;
}
export type A1Entry = A1OpenEntry | A1ReserveEntry | A1SettleEntry;

export interface A1Ledger {
  readonly format: typeof A1_LEDGER_FORMAT;
  readonly limitMicros: number;
  readonly entries: readonly A1Entry[];
}

export interface A1OpenReservation {
  readonly id: string;
  readonly label: string;
  readonly runId: string;
  readonly capMicros: number;
  readonly at: string;
}

export interface A1Standing {
  readonly limitMicros: number;
  readonly spentMicros: number;
  readonly openMicros: number;
  /** The limit less what settled and what is reserved. Negative once a run overran what was left. */
  readonly remainingMicros: number;
  readonly open: readonly A1OpenReservation[];
  readonly entries: number;
}

const money = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
/** A workflow attempt: a whole number from 1 to 99999, the range the attempt text of a step is held to. */
const attemptNumber = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= 99_999;
/** A plain map as the document comes back: an object literal or JSON's, or the null-prototype map the Firestore codec reads. */
const plain = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};
const instant = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;

function invalid(reason: string): never {
  throw new A1Refused("invalid", `the A1 ledger is not valid: ${reason}`);
}
function exactKeys(value: Record<string, unknown>, keys: readonly string[], what: string): void {
  const names = Object.keys(value).sort();
  const wanted = [...keys].sort();
  if (names.length !== wanted.length || names.some((name, index) => name !== wanted[index])) invalid(`${what} has fields ${names.join(", ")} instead of ${wanted.join(", ")}`);
}

/** The deployment's own configuration of the studio's database: where Terraform declares it. */
const DEPLOYMENT_FILE = new URL("../../../infra/studio/firestore.tf", import.meta.url);
const STUDIO_DATABASE_RESOURCE = /resource\s+"google_firestore_database"\s+"studio"\s*\{/;

/**
 * The studio's deployed database, from the Terraform that creates it: the `name` of its one `google_firestore_database "studio"`
 * resource, read at the block's own depth. A1's $100 is an allowance in this database and no other, so the name is never an
 * input: the workflow takes none, and this answer is what every ledger step opens, reads and settles. A file that declares no
 * such resource, or no single name for it, refuses.
 */
export function studioDeployedDatabase(read: () => string = () => readFileSync(DEPLOYMENT_FILE, "utf8")): string {
  const text = read();
  const head = STUDIO_DATABASE_RESOURCE.exec(text);
  if (head === null) throw new A1Refused("wrong_database", "the deployment configuration declares no studio database for A1");
  const names: string[] = [];
  let depth = 1;
  for (const line of text.slice(head.index + head[0].length).split("\n")) {
    const here = depth;
    for (const character of line) {
      if (character === "{") depth++;
      else if (character === "}") depth--;
    }
    const named = here === 1 ? /^\s*name\s*=\s*"([^"]*)"\s*(?:#.*)?$/.exec(line) : null;
    if (named !== null) names.push(named[1]!);
    if (depth < 1) break;
  }
  const [only] = names;
  if (names.length !== 1 || only === undefined || !DATABASE.test(only)) throw new A1Refused("wrong_database", "the deployment configuration names no single valid database for the studio");
  return only;
}

/** Micro-USD as dollars: at least cents, and every digit of a smaller amount. 15000000 is $15.00 and 6100 is $0.0061. */
export function a1Dollars(micros: number): string {
  if (!Number.isSafeInteger(micros)) throw new RangeError("micro-USD must be a whole number");
  const sign = micros < 0 ? "-" : "";
  const magnitude = Math.abs(micros);
  const whole = Math.floor(magnitude / 1_000_000);
  const fraction = String(magnitude % 1_000_000).padStart(6, "0").replace(/0+$/, "").padEnd(2, "0");
  return `${sign}$${whole}.${fraction}`;
}

/**
 * Reads the document strictly. Anything this does not recognise refuses the whole ledger: a ledger that cannot be read cannot
 * say how much room is left, so nothing may reserve against it.
 */
export function parseA1Ledger(value: unknown, deployed: string = studioDeployedDatabase()): A1Ledger {
  if (!plain(value)) invalid("it is not an object");
  exactKeys(value, ["format", "limitMicros", "entries"], "the document");
  if (value["format"] !== A1_LEDGER_FORMAT) invalid(`its format is not ${A1_LEDGER_FORMAT}`);
  if (value["limitMicros"] !== A1_LIMIT_MICROS) throw new A1Refused("limit_mismatch", `the A1 ledger's limit is not ${A1_LIMIT_MICROS} micro-USD, A1's total`);
  const raw = value["entries"];
  if (!Array.isArray(raw) || raw.length < 1) invalid("it has no entries");
  if (raw.length > A1_MAX_ENTRIES) throw new A1Refused("too_many_entries", `the A1 ledger holds more than ${A1_MAX_ENTRIES} entries`);
  const entries: A1Entry[] = [];
  const reservations = new Map<string, A1ReserveEntry>();
  const settled = new Set<string>();
  raw.forEach((item: unknown, index: number) => {
    if (!plain(item)) invalid(`entry ${index} is not an object`);
    const kind = item["kind"];
    if (kind === "open") {
      if (index !== 0) invalid("an open entry that is not the first");
      exactKeys(item, ["kind", "database", "by", "at"], "the open entry");
      if (typeof item["database"] !== "string" || !DATABASE.test(item["database"]) || typeof item["by"] !== "string" || !ACTOR.test(item["by"]) || !instant(item["at"])) invalid("the open entry names no database, actor and time");
      if (item["database"] !== deployed) throw new A1Refused("wrong_database", `the A1 ledger was opened in ${item["database"]}, and the studio's deployed database is ${deployed}`);
      entries.push({ kind: "open", database: item["database"], by: item["by"], at: item["at"] });
      return;
    }
    if (index === 0) invalid("the first entry is not the open entry");
    if (kind === "reserve") {
      exactKeys(item, ["kind", "id", "label", "runId", "capMicros", "attempt", "at"], `entry ${index}`);
      const { id, label, runId, capMicros, attempt, at } = item;
      if (typeof id !== "string" || !ID.test(id) || typeof label !== "string" || !LABEL.test(label) || typeof runId !== "string" || !ID.test(runId) || !money(capMicros) || capMicros < 1 || !attemptNumber(attempt) || !instant(at)) invalid(`entry ${index} is not a reservation`);
      if (reservations.has(id)) throw new A1Refused("duplicate_reservation", `reservation ${id} appears twice`);
      const entry: A1ReserveEntry = { kind: "reserve", id, label, runId, capMicros, attempt, at };
      reservations.set(id, entry);
      entries.push(entry);
      return;
    }
    if (kind === "settle") {
      exactKeys(item, ["kind", "id", "spentMicros", "basis", "evidence", "overrun", "at"], `entry ${index}`);
      const { id, spentMicros, basis, evidence, overrun, at } = item;
      if (typeof id !== "string" || !money(spentMicros) || (basis !== "run" && basis !== "no-run-evidence" && basis !== "run-not-started") ||
        (evidence !== null && (typeof evidence !== "string" || !DIGEST.test(evidence))) || typeof overrun !== "boolean" || !instant(at)) invalid(`entry ${index} is not a settlement`);
      const reservation = reservations.get(id);
      if (reservation === undefined) throw new A1Refused("reservation_unknown", `entry ${index} settles ${id}, which was never reserved`);
      if (settled.has(id)) throw new A1Refused("already_settled", `reservation ${id} is settled twice`);
      if (overrun !== spentMicros > reservation.capMicros) invalid(`entry ${index} misstates whether ${id} overran its cap`);
      if (basis === "run" && evidence === null) invalid(`entry ${index} settles ${id} from a run but cites no evidence`);
      settled.add(id);
      entries.push({ kind: "settle", id, spentMicros, basis, evidence, overrun, at });
      return;
    }
    invalid(`entry ${index} has an unknown kind`);
  });
  return { format: A1_LEDGER_FORMAT, limitMicros: A1_LIMIT_MICROS, entries };
}

/** What has settled, what is reserved and what is left. The ledger must already have passed parseA1Ledger. */
export function a1Standing(ledger: A1Ledger): A1Standing {
  let spentMicros = 0;
  const open = new Map<string, A1OpenReservation>();
  for (const entry of ledger.entries) {
    if (entry.kind === "reserve") open.set(entry.id, { id: entry.id, label: entry.label, runId: entry.runId, capMicros: entry.capMicros, at: entry.at });
    else if (entry.kind === "settle") {
      spentMicros += entry.spentMicros;
      open.delete(entry.id);
    }
  }
  const openMicros = [...open.values()].reduce((sum, item) => sum + item.capMicros, 0);
  if (!Number.isSafeInteger(spentMicros + openMicros)) invalid("its totals are not whole micro-USD");
  return { limitMicros: ledger.limitMicros, spentMicros, openMicros, remainingMicros: ledger.limitMicros - spentMicros - openMicros, open: [...open.values()], entries: ledger.entries.length };
}

/**
 * The preflight: no other run's reservation is still open, and the cap fits when spent plus the cap stay within the limit. It
 * reads the standing it is given and writes nothing, so a dry run and a reservation use the same arithmetic. An open
 * reservation is refused before the arithmetic: a run that died left money unaccounted, and settling it comes first.
 */
export function a1Preflight(standing: A1Standing, capMicros: number): void {
  if (!money(capMicros) || capMicros < 1) throw new A1Refused("invalid", "the cap to reserve must be a positive whole number of micro-USD");
  const [first] = standing.open;
  if (first !== undefined) {
    throw new A1Refused("reservation_open", `reservation ${first.id} (${a1Dollars(first.capMicros)}, reserved ${first.at}) is still open: settle it, by re-running its settle job, before another run reserves`);
  }
  if (standing.spentMicros + standing.openMicros + capMicros > standing.limitMicros) {
    throw new A1Refused("over_limit", `A1 has ${a1Dollars(Math.max(standing.remainingMicros, 0))} left (${a1Dollars(standing.spentMicros)} spent and ${a1Dollars(standing.openMicros)} reserved of ${a1Dollars(standing.limitMicros)}), which is less than this run's cap of ${a1Dollars(capMicros)}`);
  }
}

async function readIn(tx: Pick<StateTransaction, "get">): Promise<A1Ledger> {
  const stored = await tx.get<unknown>(A1_LEDGER_PATH);
  if (stored === null) throw new A1Refused("not_open", "the A1 ledger has not been opened in this database");
  return parseA1Ledger(stored);
}

/** Writes the whole document back with one more entry, after the checks the caller made in the same transaction. */
function append(tx: StateTransaction, ledger: A1Ledger, entry: A1Entry): void {
  if (ledger.entries.length + 1 > A1_MAX_ENTRIES) throw new A1Refused("too_many_entries", `the A1 ledger already holds ${ledger.entries.length} entries`);
  tx.set<A1Ledger>(A1_LEDGER_PATH, { format: A1_LEDGER_FORMAT, limitMicros: A1_LIMIT_MICROS, entries: [...ledger.entries, entry] });
}

/** The ledger as it is, or null while it is not open. A document that is there and not valid refuses. */
export async function readA1Ledger(db: Pick<StateDatabase, "get">): Promise<A1Ledger | null> {
  const stored = await db.get<unknown>(A1_LEDGER_PATH);
  return stored === null ? null : parseA1Ledger(stored);
}

/** The standing of the ledger, or a refusal while it is not open. */
export async function readA1Standing(db: Pick<StateDatabase, "get">): Promise<A1Standing> {
  const ledger = await readA1Ledger(db);
  if (ledger === null) throw new A1Refused("not_open", "the A1 ledger has not been opened in this database");
  return a1Standing(ledger);
}

export interface A1OpenInput {
  readonly database: string;
  readonly by: string;
  readonly now: number;
}
/**
 * The operator's act that grants the paid proof its $100: it creates the document. It never replaces one, so opening a ledger
 * that is already open reports that and changes nothing, and a document that is there but wrong refuses.
 */
export async function openA1Ledger(db: StateDatabase, input: A1OpenInput): Promise<{ readonly outcome: "opened" | "already_open"; readonly standing: A1Standing }> {
  if (!DATABASE.test(input.database) || !ACTOR.test(input.by) || !Number.isSafeInteger(input.now) || input.now < 0) throw new A1Refused("invalid", "opening the ledger needs a database, the actor and the time");
  const deployed = studioDeployedDatabase();
  if (input.database !== deployed) throw new A1Refused("wrong_database", `the A1 ledger opens in the studio's deployed database ${deployed}, not ${input.database}`);
  return db.transaction(async (tx) => {
    const stored = await tx.get<unknown>(A1_LEDGER_PATH);
    if (stored !== null) return { outcome: "already_open" as const, standing: a1Standing(parseA1Ledger(stored, deployed)) };
    const ledger: A1Ledger = { format: A1_LEDGER_FORMAT, limitMicros: A1_LIMIT_MICROS, entries: [{ kind: "open", database: input.database, by: input.by, at: new Date(input.now).toISOString() }] };
    tx.create<A1Ledger>(A1_LEDGER_PATH, ledger);
    return { outcome: "opened" as const, standing: a1Standing(ledger) };
  });
}

export interface A1ReserveInput {
  readonly id: string;
  readonly label: string;
  readonly runId: string;
  readonly capMicros: number;
  /** The attempt of the dispatch making the reservation, recorded in the ledger so a later settle step can tell whether it is the same attempt. */
  readonly attempt: number;
  readonly now: number;
}
/** What a reservation came to: the ledger's standing, and whether this very reservation was already open as asked for, so that nothing was written. */
export interface A1Reserved {
  readonly standing: A1Standing;
  readonly repeated: boolean;
}

/**
 * The id of the reservation the first attempt of a dispatch makes: its label and the run's own number, which every job and every
 * attempt of one dispatch shares. The reserve step makes the reservation under it and the settle step looks it up by deriving it,
 * so settling never depends on what the reserve step managed to publish before its runner died.
 */
export function a1ReservationIdFor(label: string, runId: string, attempt = "1"): string {
  if (!LABEL.test(label) || !/^[1-9][0-9]{0,19}$/.test(runId) || !/^[1-9][0-9]{0,4}$/.test(attempt)) throw new A1Refused("invalid", "a reservation id needs a label and the run and attempt numbers as whole numbers");
  return `${label}-${runId}-${attempt}`;
}

/**
 * Reserves one run's cap before its first real call. The preflight and the write are one transaction, so a run that does not
 * fit writes nothing and a run that fits holds its room against every run that starts after it. Asking again for the reservation
 * that is already open, with the same label, run, attempt and cap, is the same reservation: a step that committed and died before
 * it could say so is repeated and writes nothing. Any other use of an id that was made is refused.
 */
export async function reserveA1(db: StateDatabase, input: A1ReserveInput): Promise<A1Reserved> {
  if (!ID.test(input.id) || !LABEL.test(input.label) || !ID.test(input.runId) || !attemptNumber(input.attempt) || !Number.isSafeInteger(input.now) || input.now < 0) throw new A1Refused("invalid", "a reservation needs an id, a label, the run, its attempt and the time");
  return db.transaction(async (tx) => {
    const ledger = await readIn(tx);
    const before = a1Standing(ledger);
    const made = ledger.entries.find((entry): entry is A1ReserveEntry => entry.kind === "reserve" && entry.id === input.id);
    if (made !== undefined) {
      if (before.open.some((item) => item.id === input.id) && made.label === input.label && made.runId === input.runId && made.attempt === input.attempt && made.capMicros === input.capMicros) return { standing: before, repeated: true };
      throw new A1Refused("duplicate_reservation", `reservation ${input.id} already exists`);
    }
    a1Preflight(before, input.capMicros);
    const entry: A1ReserveEntry = { kind: "reserve", id: input.id, label: input.label, runId: input.runId, capMicros: input.capMicros, attempt: input.attempt, at: new Date(input.now).toISOString() };
    append(tx, ledger, entry);
    return { standing: a1Standing({ ...ledger, entries: [...ledger.entries, entry] }), repeated: false };
  });
}

export interface A1SettleInput {
  readonly id: string;
  readonly spentMicros: number;
  readonly basis: A1SettleBasis;
  readonly evidence: string | null;
  /** The attempt of the settle step. Zero spend (`run-not-started`) is recorded only when it is the attempt that made the reservation. */
  readonly attempt?: number;
  readonly now: number;
}
/** Closes one open reservation at what the run cost at most. The money is recorded even when it passed the cap. */
export async function settleA1(db: StateDatabase, input: A1SettleInput): Promise<{ readonly standing: A1Standing; readonly overrun: boolean }> {
  if (!ID.test(input.id) || !money(input.spentMicros) || (input.basis !== "run" && input.basis !== "no-run-evidence" && input.basis !== "run-not-started") ||
    (input.evidence !== null && !DIGEST.test(input.evidence)) || (input.basis === "run" && input.evidence === null) || (input.attempt !== undefined && !attemptNumber(input.attempt)) ||
    !Number.isSafeInteger(input.now) || input.now < 0) {
    throw new A1Refused("invalid", "a settlement needs the reservation, what the run cost, how that is known and the time");
  }
  return db.transaction(async (tx) => {
    const ledger = await readIn(tx);
    const reservation = ledger.entries.find((entry): entry is A1ReserveEntry => entry.kind === "reserve" && entry.id === input.id);
    if (reservation === undefined) throw new A1Refused("reservation_unknown", `reservation ${input.id} was never made`);
    if (ledger.entries.some((entry) => entry.kind === "settle" && entry.id === input.id)) throw new A1Refused("already_settled", `reservation ${input.id} is already settled`);
    // Zero spend is a claim that nothing was sent, and only the attempt that made the reservation can see its own run skipped.
    if (input.basis === "run-not-started" && input.attempt !== reservation.attempt) {
      throw new A1Refused("attempt_mismatch", `reservation ${input.id} was made in attempt ${reservation.attempt}, so ${input.attempt === undefined ? "a settle step that names no attempt" : `attempt ${input.attempt}`} cannot show that its run sent nothing; it is settled at its whole cap`);
    }
    const overrun = input.spentMicros > reservation.capMicros;
    const entry: A1SettleEntry = { kind: "settle", id: input.id, spentMicros: input.spentMicros, basis: input.basis, evidence: input.evidence, overrun, at: new Date(input.now).toISOString() };
    append(tx, ledger, entry);
    return { standing: a1Standing({ ...ledger, entries: [...ledger.entries, entry] }), overrun };
  });
}

/** What a finished run tells the ledger: the one small document the run writes beside its evidence. */
export interface A1Settlement {
  readonly format: typeof A1_SETTLEMENT_FORMAT;
  readonly reservationId: string;
  readonly spentMicros: number;
  readonly heldMicros: number;
  readonly evidence: string;
}
/**
 * Reads a run's settlement summary strictly and returns what to settle at: what settled plus what was still reserved. The run
 * that wrote it is untrusted for this purpose beyond its arithmetic, so the reservation it names must be the one being
 * settled, and nothing else in the file is read.
 */
export function parseA1Settlement(raw: unknown, expectedReservation: string): A1Settlement {
  const refuse = (reason: string): never => { throw new A1Refused("invalid_settlement", `the run's settlement is not valid: ${reason}`); };
  if (!plain(raw)) return refuse("it is not an object");
  exactKeys(raw, ["format", "reservationId", "spentMicros", "heldMicros", "evidence"], "the settlement");
  if (raw["format"] !== A1_SETTLEMENT_FORMAT) return refuse(`its format is not ${A1_SETTLEMENT_FORMAT}`);
  if (raw["reservationId"] !== expectedReservation) return refuse("it names another reservation");
  const { spentMicros, heldMicros, evidence } = raw;
  if (!money(spentMicros) || !money(heldMicros) || !Number.isSafeInteger(spentMicros + heldMicros)) return refuse("its amounts are not whole micro-USD");
  if (typeof evidence !== "string" || !DIGEST.test(evidence)) return refuse("it cites no evidence digest");
  return { format: A1_SETTLEMENT_FORMAT, reservationId: expectedReservation, spentMicros, heldMicros, evidence };
}

export type A1Mode = "standing" | "open" | "reserve" | "settle";
/** The modes the command takes: `database` only names the deployed database, before any identity is used, and touches no store. */
export type A1CliMode = A1Mode | "database";
export type A1RunResult = "success" | "failure" | "cancelled" | "skipped";
type Env = Readonly<Record<string, string | undefined>>;

/** What a step of the workflow gets back: the lines it printed and the values it hands to later jobs. */
export interface A1Outcome {
  readonly lines: readonly string[];
  readonly outputs: Readonly<Record<string, string>>;
  /** The refusal, when the step must fail. The lines above are still printed. */
  readonly refusal: A1Refused | null;
}

function required(env: Env, name: string): string {
  const value = env[name]?.trim();
  if (value === undefined || value === "") throw new A1Refused("invalid", `${name} is not set`);
  return value;
}

function standingLine(standing: A1Standing): string {
  return `A1 ledger: limit ${a1Dollars(standing.limitMicros)}, spent ${a1Dollars(standing.spentMicros)}, reserved ${a1Dollars(standing.openMicros)} in ${standing.open.length} open, remaining ${a1Dollars(standing.remainingMicros)}`;
}

/** The studio's deployed database. An environment that names another database is refused, never followed. */
export function a1PinnedDatabase(env: Env): string {
  const deployed = studioDeployedDatabase();
  const named = env["STUDIO_FIRESTORE_DATABASE"]?.trim();
  if (named !== undefined && named !== "" && named !== deployed) throw new A1Refused("wrong_database", `STUDIO_FIRESTORE_DATABASE names ${named}, and A1 lives in the studio's deployed database ${deployed} and no other`);
  return deployed;
}

/**
 * One ledger step of the paid-routes workflow, from its environment. `standing` reads (and, given a cap, checks that it would
 * fit); `open` is the operator's grant; `reserve` runs before the vendor-key job and records the attempt it ran in; `settle` runs
 * after it, from the run's settlement summary when there is one and otherwise at the most the run could have cost. The
 * reservation `settle` closes is the one named, or else the one the run's own number gives (a1ReservationIdFor): the reserve step
 * may have committed and died before it published its id, so the settle job does not wait for it, and a run that reserved nothing
 * leaves nothing to settle. Without a usable summary it charges the whole cap. It charges nothing only when it is the settle job of
 * the attempt that made the reservation and sees the run job skipped: a settle job of a later attempt sees that attempt's skip, and
 * a rerun skips the run job whatever an earlier attempt sent.
 */
export async function runA1Mode(db: StateDatabase, mode: A1Mode, env: Env, now: number): Promise<A1Outcome> {
  const lines: string[] = [];
  const outputs: Record<string, string> = {};
  try {
    const database = a1PinnedDatabase(env);
    if (mode === "open") {
      const opened = await openA1Ledger(db, { database, by: required(env, "A1_ACTOR"), now });
      lines.push(opened.outcome === "opened" ? `A1 ledger: opened in ${database}, limit ${a1Dollars(opened.standing.limitMicros)}` : "A1 ledger: already open, nothing changed");
      lines.push(standingLine(opened.standing));
      return { lines, outputs, refusal: null };
    }
    if (mode === "standing") {
      const standing = await readA1Standing(db);
      lines.push(standingLine(standing));
      for (const item of standing.open) lines.push(`A1 ledger: open reservation ${item.id} for ${item.label}, ${a1Dollars(item.capMicros)}, reserved ${item.at}`);
      const cap = env["A1_CAP_MICROS"]?.trim();
      if (cap !== undefined && cap !== "") {
        a1Preflight(standing, Number(cap));
        lines.push(`A1 preflight: a cap of ${a1Dollars(Number(cap))} fits within the ${a1Dollars(standing.remainingMicros)} that is left`);
      }
      outputs["remaining_micros"] = String(standing.remainingMicros);
      return { lines, outputs, refusal: null };
    }
    if (mode === "reserve") {
      const runId = required(env, "A1_RUN_ID");
      const attempt = required(env, "A1_RUN_ATTEMPT");
      const label = required(env, "A1_LABEL");
      if (!/^[1-9][0-9]{0,19}$/.test(runId) || !/^[1-9][0-9]{0,4}$/.test(attempt)) throw new A1Refused("invalid", "the run and attempt numbers must be whole numbers");
      const cap = Number(required(env, "A1_CAP_MICROS"));
      const id = a1ReservationIdFor(label, runId, attempt);
      const reserved = await reserveA1(db, { id, label, runId, capMicros: cap, attempt: Number(attempt), now });
      lines.push(reserved.repeated ? `A1 ledger: ${a1Dollars(cap)} was already reserved as ${id} for this run; nothing was written` : `A1 ledger: reserved ${a1Dollars(cap)} as ${id} before the first call`);
      lines.push(standingLine(reserved.standing));
      outputs["reservation_id"] = id;
      outputs["reserved_micros"] = String(cap);
      return { lines, outputs, refusal: null };
    }
    // A reservation is named by the caller, or, as the workflow's settle job does, by the run it was made for: the reserve step may
    // have committed and died before it published its id, and a run that reserved nothing then has nothing to settle.
    const named = env["A1_RESERVATION_ID"]?.trim() ?? "";
    const id = named !== "" ? named : a1ReservationIdFor(required(env, "A1_LABEL"), required(env, "A1_RUN_ID"));
    const result = required(env, "A1_RUN_RESULT") as A1RunResult;
    if (result !== "success" && result !== "failure" && result !== "cancelled" && result !== "skipped") throw new A1Refused("invalid", "A1_RUN_RESULT must be success, failure, cancelled or skipped");
    // The attempt this settle step runs in. Only the zero reading needs it, so a step that names none can still close a reservation, at its cap.
    const attemptText = env["A1_RUN_ATTEMPT"]?.trim() ?? "";
    if (attemptText !== "" && !/^[1-9][0-9]{0,4}$/.test(attemptText)) throw new A1Refused("invalid", "A1_RUN_ATTEMPT must be a whole number");
    const attempt = attemptText === "" ? undefined : Number(attemptText);
    const ledger = await readA1Ledger(db);
    const reservation = ledger?.entries.find((entry): entry is A1ReserveEntry => entry.kind === "reserve" && entry.id === id);
    if (reservation === undefined) {
      if (named !== "") throw new A1Refused("reservation_unknown", `reservation ${id} was never made`);
      lines.push(`A1 ledger: no reservation ${id} was made for this run, so there is nothing to settle`);
      return { lines, outputs, refusal: null };
    }

    const file = env["A1_SETTLEMENT_FILE"]?.trim();
    let spent: number;
    let basis: A1SettleBasis;
    let evidence: string | null = null;
    let parsed: A1Settlement | null = null;
    if (file !== undefined && file !== "") {
      try {
        parsed = parseA1Settlement(JSON.parse(readFileSync(file, "utf8")) as unknown, id);
      } catch (error) {
        // A summary that cannot be read is no evidence: fall to the conservative reading and say why.
        lines.push(`A1 ledger: the run's settlement could not be used (${error instanceof A1Refused ? error.message : "unreadable"})`);
      }
    }
    if (parsed !== null) {
      spent = parsed.spentMicros + parsed.heldMicros;
      basis = "run";
      evidence = parsed.evidence;
    } else if (result === "skipped" && attempt !== undefined && attempt === reservation.attempt) {
      // This is the attempt that made the reservation, and its own run job was skipped before it could send: nothing was sent.
      spent = 0;
      basis = "run-not-started";
    } else {
      // A run that left no usable evidence may have spent anything up to its cap. That includes a skip seen from another attempt:
      // a rerun skips the run job whatever an earlier attempt sent, so it proves nothing.
      spent = reservation.capMicros;
      basis = "no-run-evidence";
      if (result === "skipped") lines.push(`A1 ledger: this settle step is attempt ${attempt ?? "unknown"} and ${id} was reserved in attempt ${reservation.attempt}, so a skipped run job shows nothing about what the run sent; the whole cap of ${a1Dollars(spent)} is charged`);
    }
    const settled = await settleA1(db, { id, spentMicros: spent, basis, evidence, ...(attempt === undefined ? {} : { attempt }), now });
    lines.push(`A1 ledger: settled ${id} at ${a1Dollars(spent)} (${basis}${settled.overrun ? ", over its cap" : ""})`);
    lines.push(standingLine(settled.standing));
    outputs["spent_micros"] = String(spent);
    return { lines, outputs, refusal: null };
  } catch (error) {
    if (!(error instanceof A1Refused)) throw error;
    lines.push(`A1 ledger REFUSED (${error.code}): ${error.message}`);
    return { lines, outputs, refusal: error };
  }
}

/** Unset or empty means the read-only standing, so a bare run never writes. Anything that is not a mode name is refused. */
export function a1ModeFrom(value: string | undefined): A1CliMode {
  const mode = value === undefined || value.trim() === "" ? "standing" : value.trim();
  if (mode !== "standing" && mode !== "open" && mode !== "reserve" && mode !== "settle" && mode !== "database") throw new A1Refused("invalid", "A1_MODE must be standing, open, reserve, settle or database");
  return mode;
}

async function main(): Promise<void> {
  const env = process.env;
  const databaseId = a1PinnedDatabase(env);
  const mode = a1ModeFrom(env["A1_MODE"]);
  if (mode === "database") {
    console.log(`A1 ledger: the studio's deployed database is ${databaseId}`);
    return;
  }
  const projectId = env["STUDIO_GCP_PROJECT"]?.trim();
  if (projectId === undefined || !GCP_PROJECT.test(projectId)) throw new A1Refused("invalid", "a valid STUDIO_GCP_PROJECT is required");
  const requirePipeline = createRequire(new URL("../../../packages/pipeline/package.json", import.meta.url));
  const { Firestore } = requirePipeline("@google-cloud/firestore") as {
    Firestore: new (options: { projectId: string; databaseId: string }) => ConstructorParameters<typeof FirestoreStateDatabase>[0];
  };
  const firestore = new Firestore({ projectId, databaseId });
  try {
    console.log(`A1 ledger: mode ${mode} in ${databaseId}`);
    const outcome = await runA1Mode(new FirestoreStateDatabase(firestore), mode, env, Date.now());
    for (const line of outcome.lines) console.log(line);
    const outputFile = env["GITHUB_OUTPUT"]?.trim();
    if (outputFile !== undefined && outputFile !== "") for (const [name, value] of Object.entries(outcome.outputs)) appendFileSync(outputFile, `${name}=${value}\n`);
    const resultFile = env["A1_OUT"]?.trim();
    if (resultFile !== undefined && resultFile !== "") writeFileSync(resultFile, `${JSON.stringify({ mode, lines: outcome.lines, outputs: outcome.outputs, refused: outcome.refusal?.code ?? null })}\n`);
    if (outcome.refusal !== null) process.exitCode = 1;
  } finally {
    await firestore.terminate();
  }
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    // A StateConflict is the store refusing a write; anything else is a defect. Neither carries a credential.
    console.error(error instanceof A1Refused || error instanceof StateConflict ? `A1 ledger REFUSED: ${error.message}` : "A1 ledger: the store could not be reached");
    process.exitCode = 1;
  });
}
