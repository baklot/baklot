import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../src/hosted/memory-state.ts";
import { prepareHostedEpisodeAdmission, publishHostedSeriesSnapshot, verifyPreparedHostedEpisodeAdmissionInTransaction, type PreparedHostedEpisodeAdmission } from "../src/hosted/plan-episode-authority.ts";

describe("episode admission authority", () => {
 test("requires authenticated explicit standalone declaration and rejects forged prepared refs", async () => {
  const db = new MemoryStateDatabase();
  await expect(prepareHostedEpisodeAdmission({ db, actor: "other", accountId: "owner", productionId: "film", declaration: { kind: "standalone" } })).rejects.toThrow();
  await expect(prepareHostedEpisodeAdmission({ db, actor: "owner", accountId: "owner", productionId: "film", declaration: {} })).rejects.toThrow();
  const prepared = await prepareHostedEpisodeAdmission({ db, actor: "owner", accountId: "owner", productionId: "film", declaration: { kind: "standalone" } });
  await db.transaction((tx) => verifyPreparedHostedEpisodeAdmissionInTransaction(tx, prepared));
  const forged = { ...prepared } as PreparedHostedEpisodeAdmission;
  await expect(db.transaction((tx) => verifyPreparedHostedEpisodeAdmissionInTransaction(tx, forged))).rejects.toThrow();
 });
 test("resolves owner series snapshot and detects a concurrent series edit before admission", async () => {
  const db = new MemoryStateDatabase();
  const series = { schemaVersion: 1, episodes: [{ id: "one" }], canonKeys: [], intro: null };
  await publishHostedSeriesSnapshot({ db, actor: "owner", accountId: "owner", seriesId: "series", expectedVersion: 0, series });
  await expect(prepareHostedEpisodeAdmission({ db, actor: "other", accountId: "other", productionId: "film", declaration: { kind: "series", seriesId: "series", episodeId: "one", trace: null } })).rejects.toThrow();
  const prepared = await prepareHostedEpisodeAdmission({ db, actor: "owner", accountId: "owner", productionId: "film", declaration: { kind: "series", seriesId: "series", episodeId: "one", trace: null } });
  await publishHostedSeriesSnapshot({ db, actor: "owner", accountId: "owner", seriesId: "series", expectedVersion: 1, series: { ...series, episodes: [...series.episodes, { id: "two" }] } });
  await expect(db.transaction((tx) => verifyPreparedHostedEpisodeAdmissionInTransaction(tx, prepared))).rejects.toThrow();
 });
});
