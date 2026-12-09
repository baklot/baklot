import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { StudioArtifactIndex } from "../../src/hosted/studio/contract.ts";

if (process.env.BAKLOT_JUDGED_GROUP_FIXTURE !== "1") {
 test("judged group quote against the synthetic pack", async () => {
  const child = Bun.spawn({ cmd: [process.execPath, "test", "--preload", resolve(import.meta.dir, "judged-group-quote-preload.ts"), fileURLToPath(import.meta.url)],
   cwd: resolve(import.meta.dir, "../../../.."), env: { ...process.env, BAKLOT_JUDGED_GROUP_FIXTURE: "1" }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`judged group fixture exited ${code}\n${stdout}\n${stderr}`);
 }, 30_000);
} else {
 // The child must load the synthetic instrument pack before importing the engine.
 const { MemoryStateDatabase } = await import("../../src/hosted/memory-state.ts");
 const { seedF3 } = await import("./fixtures/produce-production.ts");
 const { studioRuntime, setOperationCaps } = await import("./fixtures/l-prod-world.ts");
 const { hostedCredentialDocumentId } = await import("../../src/hosted/credential-identity.ts");
 const { hostedArtifactProductionGrantPath } = await import("../../src/hosted/artifact-grants.ts");
 const { readStudioArtifact, writeStudioArtifact } = await import("../../src/hosted/studio/artifact-store.ts");
 const { loadStudioBindingState } = await import("../../src/hosted/studio/controller.ts");
 const { studioArtifactIndexPath, studioArtifactPointerPath, studioArtifactRevisionPath, studioDigest, INTENT_UNIT } = await import("../../src/hosted/studio/contract.ts");
 const { STUDIO_DEPENDENCY_GRAPH } = await import("../../src/hosted/studio/dependency-graph.ts");
 const { studioJudgedReadDigest } = await import("../../src/hosted/studio/instruments/media/judged.ts");
 const { STUDIO_INSTRUMENTS } = await import("../../src/hosted/studio/instruments/index.ts");
 const { loadStudioCheckCalls } = await import("../../src/hosted/studio/control-standing.ts");
 const { studioCheckCallPath, studioCheckCallHeadPath, studioCheckRunPath, studioCheckRunHeadPath } = await import("../../src/hosted/studio/control-sets.ts");
 const { studioMeasurePortOf } = await import("../../../../apps/studio/server/measure-port.ts");
 const { textModelFactsOf } = await import("../../../../apps/studio/server/model-facts.ts");
 const { loadProviderCatalog } = await import("../../src/hosted/provider-catalog.ts");
 const { quoteStudioGateInstruments } = await import("../../src/hosted/studio/loop.ts");

 test("real measure quote prices two revision-bound requests without dispatch", async () => {
  const db = new MemoryStateDatabase();
  const clock = () => Date.UTC(2026, 10, 25);
  const seeded = await seedF3(db, { clock });
  const address = seeded.address;
  const artifact = await readStudioArtifact(db, { ...address, artifactId: "board-study/SH01" });
  if (artifact === null) throw new Error("fixture study missing");
  await db.transaction(async (tx) => {
   const indexPath = studioArtifactIndexPath(address.accountId, address.productionId, artifact.revision.type);
   const index = await tx.get<StudioArtifactIndex>(indexPath);
   if (index === null) throw new Error("fixture index missing");
   tx.set(studioArtifactRevisionPath(address.accountId, address.productionId, artifact.revision.artifactId, 2), { ...artifact.revision, revision: 2, parentRevision: 1, baseDigest: artifact.revision.digest });
   tx.set(studioArtifactRevisionPath(address.accountId, address.productionId, artifact.revision.artifactId, 3), { ...artifact.revision, revision: 3, parentRevision: 2, baseDigest: artifact.revision.digest });
   tx.set(studioArtifactPointerPath(address.accountId, address.productionId, artifact.revision.artifactId), { ...artifact.pointer, revision: 3 });
   tx.set(indexPath, { ...index, entries: { ...index.entries, [artifact.revision.artifactId]: { revision: 3, digest: artifact.revision.digest } } });
   tx.set(`providerCredentials/${hostedCredentialDocumentId(address.accountId, "gemini")}`, { schema: 1, revision: 1, state: "active" });
  });
  await setOperationCaps(db, { "gate-instrument": 100_000 }, 22);
  const routeId = "routing/class/gate-instrument";
  const routeBase = await readStudioArtifact(db, { ...address, artifactId: routeId });
  await writeStudioArtifact(db, { ...address, artifactId: routeId, type: "routing", baseRevision: routeBase?.revision.revision ?? null,
   content: { schemaVersion: 1, scope: { kind: "class", operationClass: "gate-instrument" }, rules: { permitted: [{ provider: "gemini", model: "gemini-3.5-flash-lite" }], mode: "cheapest_eligible", fallback: false, estimates: false } },
   author: { kind: "person", accountId: address.accountId }, origin: "human_edit", summary: "Fixture route", lineage: { from: "human_input" } });
  const instrument = "still-forbidden-text", medium = "image" as const;
  const entry = STUDIO_INSTRUMENTS()[instrument];
  if (entry?.kind !== "media" || !entry.reads?.image) throw new Error("fixture judged read missing");
  const judge = { model: { provider: "gemini", model: "gemini-3.5-flash-lite" }, identity: null, instructionsDigest: studioJudgedReadDigest(entry.reads.image) };
  const original = seeded.release.instruments[instrument];
  const manifestDigest = original?.controls.image;
  if (!original || !manifestDigest) throw new Error("fixture controls missing");
  const checks: [string, ...string[]] = ["text", "logo"];
  const runId = "fixture-judged-run";
  const run = { format: "studio-check-run-v1", instrument, medium, manifestDigest, runId, checks, judge, results: [] };
  const runDigest = studioDigest(run), callId = "fixture-judged-call";
  const recordDigest = studioDigest({ schema: "studio-check-confirmation-v1", instrument, medium, manifestDigest, runId, runDigest, checks, judge });
  const call = { format: "studio-check-call-v1", callId, call: "accept", instrument, medium, manifestDigest, runId, runDigest, checks, judge, recordDigest };
  const release = { ...seeded.release, instruments: { ...seeded.release.instruments, [instrument]: { ...original, armed: { ...original.armed, image: { confirmation: { callId, recordDigest }, checks, judge } } } } };
  await db.transaction(async (tx) => {
   tx.set(studioCheckRunPath(instrument, medium, runId), run);
   tx.set(studioCheckRunHeadPath(instrument, medium, manifestDigest, judge), { runId, runDigest });
   tx.set(studioCheckCallPath(instrument, medium, callId), call);
   tx.set(studioCheckCallHeadPath(instrument, medium, manifestDigest, judge), { callId });
  });
  const catalog = loadProviderCatalog();
  const calls: string[] = [];
  const never = (name: string) => () => { calls.push(name); throw new Error(`unexpected ${name}`); };
  const model = { factsOf: textModelFactsOf, prepare: never("prepare"), count: never("count"), upload: never("upload"), send: never("send") };
  const port = studioMeasurePortOf({ db, release, offers: () => catalog.entries, media: { stat: never("stat"), readRange: never("read") }, worker: { measure: never("worker") }, model: { port: model as never, keys: never("keys"), catalog: () => catalog }, clock, maxClockSkewMs: 0 });
  const rt = { ...studioRuntime(db, release), measure: port, catalog: catalog.entries };
  const state = await loadStudioBindingState(db, address, release);
  const node = STUDIO_DEPENDENCY_GRAPH().evidence.find((item) => item.instrument === instrument && item.unitKind === "intent" && item.gate === "plan");
  if (!node) throw new Error("fixture gate node missing");
  const confirmed = await loadStudioCheckCalls(db, release, catalog.entries);
  const quote = await quoteStudioGateInstruments(rt, address, state, INTENT_UNIT, [node], confirmed, catalog.entries);
  if ("hold" in quote) throw new Error(`unexpected hold: ${quote.hold}`);
  expect(quote.slots).toHaveLength(2);
  expect(quote.slots[0]!.identityDigest).not.toBe(quote.slots[1]!.identityDigest);
  expect(quote.slots[0]!.requestDigest).not.toBe(quote.slots[1]!.requestDigest);
  expect(quote.slots.map((slot) => slot.checks)).toEqual([checks, checks]);
  expect(await db.transaction((tx) => quote.revalidate(tx))).toBe("holds");
  expect(calls).toEqual([]);
  const revisionPath = studioArtifactRevisionPath(address.accountId, address.productionId, artifact.revision.artifactId, 2);
  const namedRevision = await db.get(revisionPath);
  if (namedRevision === null) throw new Error("fixture revision missing");
  await db.transaction(async (tx) => tx.delete(revisionPath));
  expect(await db.transaction((tx) => quote.revalidate(tx))).toBe("moved");
  expect(await quoteStudioGateInstruments(rt, address, state, INTENT_UNIT, [node], confirmed, catalog.entries)).toHaveProperty("hold");
  await db.transaction(async (tx) => tx.set(revisionPath, namedRevision));
  expect(await db.transaction((tx) => quote.revalidate(tx))).toBe("holds");
  await db.transaction(async (tx) => tx.delete(hostedArtifactProductionGrantPath(address.accountId, artifact.revision.digest, address.productionId)));
  expect(await db.transaction((tx) => quote.revalidate(tx))).toBe("moved");
  expect(await quoteStudioGateInstruments(rt, address, state, INTENT_UNIT, [node], confirmed, catalog.entries)).toHaveProperty("hold");
  expect(calls).toEqual([]);
 });
}
