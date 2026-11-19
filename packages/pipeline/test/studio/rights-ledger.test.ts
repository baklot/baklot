import { describe, expect, test } from "bun:test";
import type { Principal } from "../../../core/src/studio/common.ts";
import { validateRightsRecord, type RightsRecord } from "../../../core/src/studio/rights.ts";
import { validateStudioProjects } from "../../../core/src/studio/projects.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedProductionPath, StateConflict, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import type { StudioAssertionVerifier } from "../../src/hosted/studio/contract.ts";
import { ownerActConsumedPath, ownerActId, ownerActPath } from "../../src/hosted/studio/owner-act-paths.ts";
import { personAccountAuthority, prepareOwnerAct, recordOwnerAct, StudioOwnerActRefused } from "../../src/hosted/studio/owner-acts.ts";
import { listStudioRights, recordStudioRights, studioRightsCover, studioRightsHistoryPath, studioRightsIndexPath, studioRightsPath, type StudioRightsUse } from "../../src/hosted/studio/rights-ledger.ts";
import type { StudioWriteLayer } from "../../src/hosted/studio/scope-store.ts";
import { studioProjectsPath } from "../../src/hosted/studio/projects.ts";
import { STAGE_REASON_LINES } from "../../src/hosted/studio/stage-view.ts";

const accountId = "rights-owner";
const person = { kind: "person", accountId } as const;
const other = { kind: "person", accountId: "other-owner" } as const;
const agent = { kind: "agent", clientId: "assistant", onBehalfOf: accountId } as const;
const at = "2026-11-15T10:00:00.000Z";
const now = Date.parse("2026-11-16T12:00:00.000Z");
const own = { kind: "project", projectId: "own" } as const;
const clientId = "p_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const campaignId = "p_bbbbbbbbbbbbbbbbbbbbbbbbbb";
const client = { kind: "project", projectId: clientId } as const;
const series = { kind: "project", projectId: "series-a" } as const;
const campaign = { kind: "project", projectId: campaignId } as const;
const production = { kind: "production", productionId: "film-a" } as const;
const otherProduction = { kind: "production", productionId: "film-b" } as const;
const verifier: StudioAssertionVerifier = {
 async verify({ response }) {
  if (response !== "passkey-ok") throw new Error("rejected");
  return { credentialId: "passkey-1" };
 },
};
const options = (time = now) => ({ authority: personAccountAuthority, clock: () => time });
const recordOptions = (time = now) => ({ ...options(time), verifier });

function grant(overrides: Partial<RightsRecord> = {}): RightsRecord {
 return {
  schemaVersion: 1,
  useId: "grant_a",
  kind: "likeness",
  subject: "Presenter",
  scope: "project",
  scopeId: "own",
  evidenceDigest: `sha256:${"a".repeat(64)}`,
  terms: { commercialUse: "allowed", territory: "worldwide", expires: "2028-01-01" },
  recordedBy: person,
  recordedAt: at,
  status: "active",
  withdrawnAt: null,
  withdrawnBy: null,
  cites: null,
  ...overrides,
 };
}

function use(overrides: Partial<RightsRecord> = {}): RightsRecord {
 return grant({ useId: "use_a", scope: "shot", scopeId: "SH01", cites: "grant_a", ...overrides });
}

async function fixture(): Promise<MemoryStateDatabase> {
 const db = new MemoryStateDatabase();
 const scopes = {
  schemaVersion: 1,
  projects: [
   { projectId: clientId, kind: "client", parentId: null, label: null, title: "A client", plannedEpisodes: null, createdAt: at, createdBy: person },
   { projectId: "series-a", kind: "series", parentId: "own", label: null, title: "Series", plannedEpisodes: null, createdAt: at, createdBy: person },
   { projectId: campaignId, kind: "campaign", parentId: clientId, label: null, title: "Campaign", plannedEpisodes: null, createdAt: at, createdBy: person },
  ],
  placements: [
   { productionId: "film-a", projectId: "series-a", placedAt: at, placedBy: person },
   { productionId: "film-b", projectId: campaignId, placedAt: at, placedBy: person },
  ],
 };
 if (!validateStudioProjects(scopes).valid) throw new Error("invalid test projects");
 await db.transaction(async (tx) => {
  tx.create(studioProjectsPath(accountId), scopes);
  tx.create(hostedProductionPath(accountId, "film-a"), { productionId: "film-a" });
  tx.create(hostedProductionPath(accountId, "film-b"), { productionId: "film-b" });
 });
 return db;
}

async function prepare(db: StateDatabase, layer: StudioWriteLayer = own, recordId = "grant_a", time = now, actor: Principal = person) {
 return prepareOwnerAct(db, accountId, { actor, act: { kind: "withdraw_rights_grant", layer, recordId } }, options(time));
}

async function commit(db: StateDatabase, challengeId: string, time = now, actor: Principal = person, response = "passkey-ok") {
 return recordOwnerAct(db, accountId, { challengeId, actor, response }, recordOptions(time));
}

async function refusal(promise: Promise<unknown>): Promise<string> {
 try { await promise; } catch (error) {
  if (error instanceof StudioOwnerActRefused) return error.code;
  throw error;
 }
 throw new Error("expected owner act refusal");
}

/** Holds a write before it enters the shared memory database's serial transaction queue. */
class BeforeTransaction implements StateDatabase {
 readonly arrived = Promise.withResolvers<void>();
 readonly release = Promise.withResolvers<void>();
 constructor(private readonly inner: MemoryStateDatabase) {}
 get<T>(path: string): Promise<T | null> { return this.inner.get<T>(path); }
 listActions(account: string, productionId?: string) { return this.inner.listActions(account, productionId); }
 async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
  this.arrived.resolve();
  await this.release.promise;
  return this.inner.transaction(body);
 }
}

describe("rights ledger", () => {
 test("writes each supported kind as a validated create-only grant and preserves its index", async () => {
  const db = await fixture();
  const kinds: RightsRecord["kind"][] = ["likeness", "voice", "consent", "source_licence", "music_licence"];
  for (const [index, kind] of kinds.entries()) {
   const entry = grant({ useId: `grant_${index}`, kind });
   await recordStudioRights(db, accountId, own, entry);
   expect(validateRightsRecord(await db.get(studioRightsPath(accountId, own, entry.useId))).valid).toBe(true);
  }
  const records = await listStudioRights(db, accountId, [own]);
  expect(records.map((entry) => entry.kind)).toEqual(kinds);
  const before = await db.get(studioRightsPath(accountId, own, "grant_0"));
  await expect(recordStudioRights(db, accountId, own, grant({ useId: "grant_0", subject: "Changed" }))).rejects.toBeInstanceOf(StateConflict);
  expect(await db.get(studioRightsPath(accountId, own, "grant_0"))).toEqual(before);
  expect((await db.get<{ recordIds: string[] }>(studioRightsIndexPath(accountId, own)))?.recordIds).toEqual(kinds.map((_, index) => `grant_${index}`));
 });

 test("refuses invalid, pre-withdrawn, wrong-account and incorrectly scoped records without writes", async () => {
  const db = await fixture();
  const attempts = [
   grant({ useId: "bad_status", status: "withdrawn", withdrawnAt: at, withdrawnBy: person }),
   grant({ useId: "bad_person", recordedBy: other }),
   grant({ useId: "bad_scope", scopeId: clientId }),
   grant({ useId: "bad_time", recordedAt: "2026-02-30T10:00:00Z" }),
  ];
  for (const entry of attempts) {
   await expect(recordStudioRights(db, accountId, own, entry)).rejects.toBeInstanceOf(StateConflict);
   expect(await db.get(studioRightsPath(accountId, own, entry.useId))).toBeNull();
  }
  const invalid = { ...grant({ useId: "bad_schema" }), evidenceDigest: "not-a-digest" };
  await expect(recordStudioRights(db, accountId, own, invalid)).rejects.toThrow("invalid rights record");
  expect(await db.get(studioRightsIndexPath(accountId, own))).toBeNull();
  await expect(recordStudioRights(db, accountId, series, grant({ useId: "wrong_kind", scope: "campaign", scopeId: "series-a" }))).rejects.toBeInstanceOf(StateConflict);
  expect(await db.get(studioRightsIndexPath(accountId, series))).toBeNull();
 });

 test("coverage matches subject, kind, recording time, expiry, commercial use, territory and shot scope", () => {
  const current = grant();
  const ask: StudioRightsUse = { kind: "likeness", subject: "Presenter", at: "2026-11-16T12:00:00.000Z" };
  expect(studioRightsCover([current], ask)).toEqual({ covered: true, grant: current });
  expect(studioRightsCover([], ask)).toEqual({ covered: false, reason: "rights_missing" });
  expect(studioRightsCover([current], { ...ask, kind: "voice" }).covered).toBe(false);
  expect(studioRightsCover([current], { ...ask, subject: "Someone else" }).covered).toBe(false);
  expect(studioRightsCover([current], { ...ask, at: "2026-11-14T12:00:00Z" }).covered).toBe(false);
  expect(studioRightsCover([current], { ...ask, at: "2028-01-01T00:00:00Z" }).covered).toBe(false);
  expect(studioRightsCover([current], { ...ask, at: "2026-02-30T12:00:00Z" }).covered).toBe(false);
  const limited = grant({ terms: { commercialUse: "prohibited", territory: "US", expires: "2027-01-01" } });
  expect(studioRightsCover([limited], ask).covered).toBe(false);
  expect(studioRightsCover([limited], { ...ask, terms: { commercialUse: "allowed", territory: "US" } }).covered).toBe(false);
  expect(studioRightsCover([limited], { ...ask, terms: { commercialUse: "prohibited", territory: "CA" } }).covered).toBe(false);
  expect(studioRightsCover([limited], { ...ask, terms: { commercialUse: "prohibited", territory: "US" } })).toEqual({ covered: true, grant: limited });
  expect(studioRightsCover([limited], { ...ask, terms: { commercialUse: "prohibited", territory: "US", expires: "2027-02-01" } }).covered).toBe(false);
  const shot = grant({ scope: "shot", scopeId: "SH01" });
  expect(studioRightsCover([shot], ask).covered).toBe(false);
  expect(studioRightsCover([shot], { ...ask, scope: "shot", scopeId: "SH02" }).covered).toBe(false);
  expect(studioRightsCover([shot], { ...ask, scope: "shot", scopeId: "SH01" })).toEqual({ covered: true, grant: shot });
 });

 test("a recorded shot use cannot cover a request for a different shot", async () => {
  const db = await fixture();
  const shot = grant({ useId: "shot_grant", scope: "shot", scopeId: "SH01" });
  await recordStudioRights(db, accountId, production, shot);
  await recordStudioRights(db, accountId, production, use({ useId: "shot_use", cites: "shot_grant" }));
  const records = await listStudioRights(db, accountId, [own, series, production]);
  const request: StudioRightsUse = { kind: "likeness", subject: "Presenter", at: "2026-11-16T12:00:00Z", scope: "shot", scopeId: "SH02" };
  expect(studioRightsCover(records, request)).toEqual({ covered: false, reason: "rights_missing" });
  expect(studioRightsCover(records, { ...request, scopeId: "SH01" })).toEqual({ covered: true, grant: shot });
 });

 test("a recorded cue use cannot cover a request for a different cue", async () => {
  const db = await fixture();
  const cue = grant({ useId: "cue_grant", scope: "cue", scopeId: "C01" });
  await recordStudioRights(db, accountId, production, cue);
  await recordStudioRights(db, accountId, production, use({ useId: "cue_use", cites: "cue_grant", scope: "cue", scopeId: "C01" }));
  const records = await listStudioRights(db, accountId, [own, series, production]);
  const request: StudioRightsUse = { kind: "likeness", subject: "Presenter", at: "2026-11-16T12:00:00Z", scope: "cue", scopeId: "C02" };
  expect(studioRightsCover(records, request)).toEqual({ covered: false, reason: "rights_missing" });
  expect(studioRightsCover(records, { ...request, scopeId: "C01" })).toEqual({ covered: true, grant: cue });
 });

 for (const [restriction, terms] of [
  ["commercial use", { commercialUse: "allowed", territory: "US", expires: "2026-12-01" }],
  ["territory", { commercialUse: "prohibited", territory: "CA", expires: "2026-12-01" }],
  ["expiry", { commercialUse: "prohibited", territory: "US", expires: "2027-02-01" }],
 ] as const) {
  test(`a recorded use cannot widen its grant's ${restriction}`, async () => {
   const db = await fixture();
   const limited = grant({ terms: { commercialUse: "prohibited", territory: "US", expires: "2027-01-01" } });
   await recordStudioRights(db, accountId, own, limited);
   await recordStudioRights(db, accountId, production, use({ terms: limited.terms }));
   const records = await listStudioRights(db, accountId, [own, series, production]);
   const request: StudioRightsUse = { kind: "likeness", subject: "Presenter", at: "2026-11-16T12:00:00Z", terms };
   expect(studioRightsCover(records, request)).toEqual({ covered: false, reason: "rights_missing" });
   expect(studioRightsCover(records, { ...request, terms: limited.terms })).toEqual({ covered: true, grant: limited });
  });
 }

 test("a production use cites one active matching grant from its own inherited layers", async () => {
  const db = await fixture();
  await recordStudioRights(db, accountId, own, grant());
  await recordStudioRights(db, accountId, series, grant({ useId: "series_grant", scope: "project", scopeId: "series-a" }));
  await recordStudioRights(db, accountId, client, grant({ useId: "other_client", scopeId: clientId }));
  await recordStudioRights(db, accountId, campaign, grant({ useId: "campaign_grant", scope: "project", scopeId: campaignId }));
  await recordStudioRights(db, accountId, production, use());
  await recordStudioRights(db, accountId, production, use({ useId: "use_series", cites: "series_grant", scope: "cue", scopeId: "C01" }));
  await recordStudioRights(db, accountId, otherProduction, use({ useId: "use_campaign", cites: "campaign_grant" }));
  await recordStudioRights(db, accountId, otherProduction, use({ useId: "use_client", cites: "other_client" }));
  await expect(recordStudioRights(db, accountId, otherProduction, use({ useId: "foreign_root", cites: "grant_a" }))).rejects.toBeInstanceOf(StateConflict);
  expect(await db.get(studioRightsPath(accountId, otherProduction, "foreign_root"))).toBeNull();
  const beforeIndex = await db.get(studioRightsIndexPath(accountId, production));
  for (const entry of [
   use({ useId: "missing", cites: "no_grant" }),
   use({ useId: "foreign", cites: "other_client" }),
   use({ useId: "wrong_subject", subject: "Another person" }),
   use({ useId: "wrong_kind", kind: "voice" }),
   use({ useId: "self_cite", cites: "self_cite" }),
   use({ useId: "too_long", terms: { commercialUse: "allowed", territory: "US", expires: "2029-01-01" } }),
  ]) {
   await expect(recordStudioRights(db, accountId, production, entry)).rejects.toBeInstanceOf(StateConflict);
   expect(await db.get(studioRightsPath(accountId, production, entry.useId))).toBeNull();
  }
  expect(await db.get(studioRightsIndexPath(accountId, production))).toEqual(beforeIndex);
  const records = await listStudioRights(db, accountId, [own, series, production]);
  expect(records.map((entry) => entry.useId)).toEqual(["grant_a", "series_grant", "use_a", "use_series"]);
  expect(records.every((entry) => validateRightsRecord(entry).valid)).toBe(true);
 });

 test("a shot grant covers only that shot and a cited id cannot be ambiguous across layers", async () => {
  const db = await fixture();
  await recordStudioRights(db, accountId, production, grant({ useId: "shot_grant", scope: "shot", scopeId: "SH01" }));
  await recordStudioRights(db, accountId, production, use({ useId: "right_shot", cites: "shot_grant" }));
  await expect(recordStudioRights(db, accountId, production, use({ useId: "wrong_shot", cites: "shot_grant", scopeId: "SH02" }))).rejects.toBeInstanceOf(StateConflict);
  await recordStudioRights(db, accountId, own, grant({ useId: "duplicate" }));
  await recordStudioRights(db, accountId, series, grant({ useId: "duplicate", scope: "project", scopeId: "series-a", subject: "Someone else" }));
  await expect(recordStudioRights(db, accountId, production, use({ useId: "ambiguous", cites: "duplicate" }))).rejects.toBeInstanceOf(StateConflict);
  expect(await db.get(studioRightsPath(accountId, production, "wrong_shot"))).toBeNull();
  expect(await db.get(studioRightsPath(accountId, production, "ambiguous"))).toBeNull();
 });

 test("only an owner with a verified passkey can withdraw, and refused acts change nothing", async () => {
  const db = await fixture();
  const entry = grant();
  await recordStudioRights(db, accountId, own, entry);
  expect(await refusal(prepare(db, own, entry.useId, now, agent))).toBe("not_owner");
  expect(await refusal(prepare(db, own, entry.useId, now, other))).toBe("not_owner");
  expect(await refusal(prepare(db, own, "missing"))).toBe("not_found");
  await recordStudioRights(db, accountId, production, use());
  expect(await refusal(prepare(db, production, "use_a"))).toBe("invalid_payload");
  const prepared = await prepare(db);
  const before = await db.get(studioRightsPath(accountId, own, entry.useId));
  expect(await refusal(commit(db, prepared.challengeId, now, person, "wrong"))).toBe("verifier_refused");
  expect(await refusal(commit(db, prepared.challengeId, now, other))).toBe("not_found");
  expect(await db.get(studioRightsPath(accountId, own, entry.useId))).toEqual(before);
  expect(await db.get(studioRightsHistoryPath(accountId, own, entry.useId, 1))).toBeNull();
  expect(await db.get(ownerActConsumedPath(accountId, prepared.challengeId))).toBeNull();
  expect(await db.get(ownerActPath(accountId, ownerActId(prepared.challengeId)))).toBeNull();
 });

 test("withdrawal keeps the original and every use, and the specified current path reads withdrawn", async () => {
  const db = await fixture();
  const entry = grant();
  const used = use();
  await recordStudioRights(db, accountId, own, entry);
  await recordStudioRights(db, accountId, production, used);
  const before = await db.get<RightsRecord>(studioRightsPath(accountId, own, entry.useId));
  const priorUse = await db.get(studioRightsPath(accountId, production, used.useId));
  const prepared = await prepare(db);
  const act = await commit(db, prepared.challengeId);
  const current = await db.get<RightsRecord>(studioRightsPath(accountId, own, entry.useId));
  const history = await db.get<RightsRecord>(studioRightsHistoryPath(accountId, own, entry.useId, 1));
  expect(current).toEqual({ ...entry, status: "withdrawn", withdrawnAt: new Date(now).toISOString(), withdrawnBy: person });
  expect(validateRightsRecord(current).valid).toBe(true);
  expect(validateRightsRecord(history).valid).toBe(true);
  expect(JSON.stringify(history)).toBe(JSON.stringify(before));
  expect(await db.get(studioRightsPath(accountId, production, used.useId))).toEqual(priorUse);
  expect(act.kind).toBe("withdraw_rights_grant");
  expect(act.credentialId).toBe("passkey-1");
  expect(await refusal(prepare(db, own, entry.useId, now + 1))).toBe("moved");
  expect(await refusal(commit(db, prepared.challengeId))).toBe("consumed");
  expect(await db.get(studioRightsHistoryPath(accountId, own, entry.useId, 2))).toBeNull();
 });

 test("replaying a consumed withdrawal refuses before any write transaction", async () => {
  const db = await fixture();
  await recordStudioRights(db, accountId, own, grant());
  const prepared = await prepare(db);
  await commit(db, prepared.challengeId);
  const paths = [
   studioRightsPath(accountId, own, "grant_a"),
   studioRightsHistoryPath(accountId, own, "grant_a", 1),
   studioRightsHistoryPath(accountId, own, "grant_a", 2),
   studioRightsIndexPath(accountId, own),
   ownerActPath(accountId, ownerActId(prepared.challengeId)),
   ownerActConsumedPath(accountId, prepared.challengeId),
  ];
  const before = await Promise.all(paths.map((path) => db.get(path)));
  const readsOnly: StateDatabase = {
   get: <T>(path: string) => db.get<T>(path),
   listActions: (account, productionId) => db.listActions(account, productionId),
   transaction: async () => { throw new Error("a replay must not enter a write transaction"); },
  };
  expect(await refusal(commit(readsOnly, prepared.challengeId))).toBe("consumed");
  expect(await Promise.all(paths.map((path) => db.get(path)))).toEqual(before);
 });

 test("a withdrawn cited grant holds even when another grant exists, without rewriting the use", async () => {
  const db = await fixture();
  await recordStudioRights(db, accountId, own, grant());
  const used = use();
  await recordStudioRights(db, accountId, production, used);
  const prepared = await prepare(db);
  await commit(db, prepared.challengeId);
  await recordStudioRights(db, accountId, own, grant({ useId: "grant_b" }));
  const records = await listStudioRights(db, accountId, [own, series, production]);
  const ask: StudioRightsUse = { kind: used.kind, subject: used.subject, at: "2026-11-16T12:00:00.000Z" };
  expect(studioRightsCover(records, { ...ask, cites: used.cites, scope: used.scope, scopeId: used.scopeId, terms: used.terms })).toEqual({ covered: false, reason: "rights_withdrawn" });
  expect(studioRightsCover(records, ask)).toEqual({ covered: false, reason: "rights_withdrawn" });
  expect(studioRightsCover(records, { ...ask, cites: "grant_b" }).covered).toBe(true);
  expect(STAGE_REASON_LINES.rights_withdrawn).toBe("A rights grant it relies on was withdrawn.");
  expect(await db.get(studioRightsPath(accountId, production, used.useId))).toEqual(used);
  await expect(recordStudioRights(db, accountId, production, use({ useId: "late_use" }))).rejects.toBeInstanceOf(StateConflict);
  expect(await db.get(studioRightsPath(accountId, production, "late_use"))).toBeNull();
 });

 test("two prepared withdrawals race: one history entry, one moved refusal", async () => {
  const db = await fixture();
  await recordStudioRights(db, accountId, own, grant());
  const first = await prepare(db, own, "grant_a", now);
  const second = await prepare(db, own, "grant_a", now + 1);
  const outcomes = await Promise.allSettled([commit(db, first.challengeId, now + 2), commit(db, second.challengeId, now + 2)]);
  expect(outcomes.filter((item) => item.status === "fulfilled")).toHaveLength(1);
  const rejected = outcomes.find((item) => item.status === "rejected");
  expect(rejected?.status === "rejected" && rejected.reason).toBeInstanceOf(StudioOwnerActRefused);
  expect(rejected?.status === "rejected" && rejected.reason.code).toBe("moved");
  expect(await db.get(studioRightsHistoryPath(accountId, own, "grant_a", 1))).toEqual(grant());
  expect(await db.get(studioRightsHistoryPath(accountId, own, "grant_a", 2))).toBeNull();
  expect((await db.get<RightsRecord>(studioRightsPath(accountId, own, "grant_a")))?.status).toBe("withdrawn");
 });

 test("a withdrawal racing a use cannot admit that use after the withdrawal", async () => {
  const db = await fixture();
  await recordStudioRights(db, accountId, own, grant());
  const blocked = new BeforeTransaction(db);
  const pending = recordStudioRights(blocked, accountId, production, use());
  await blocked.arrived.promise;
  const prepared = await prepare(db);
  await commit(db, prepared.challengeId);
  blocked.release.resolve();
  await expect(pending).rejects.toBeInstanceOf(StateConflict);
  expect(await db.get(studioRightsPath(accountId, production, "use_a"))).toBeNull();
  expect(await db.get(studioRightsIndexPath(accountId, production))).toBeNull();
  expect((await db.get<RightsRecord>(studioRightsPath(accountId, own, "grant_a")))?.status).toBe("withdrawn");
 });

 test("a use committed before withdrawal remains readable and is held afterwards", async () => {
  const db = await fixture();
  await recordStudioRights(db, accountId, own, grant());
  const prepared = await prepare(db);
  const blocked = new BeforeTransaction(db);
  const pending = commit(blocked, prepared.challengeId, now + 1);
  await blocked.arrived.promise;
  await recordStudioRights(db, accountId, production, use());
  blocked.release.resolve();
  await pending;
  const records = await listStudioRights(db, accountId, [own, series, production]);
  expect(await db.get(studioRightsPath(accountId, production, "use_a"))).toEqual(use());
  expect(studioRightsCover(records, { kind: "likeness", subject: "Presenter", at: "2026-11-16T12:00:00Z", cites: "grant_a" })).toEqual({ covered: false, reason: "rights_withdrawn" });
 });
});
