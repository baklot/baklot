import { describe, expect, test } from "bun:test";
import { assertFirestoreDocumentPath } from "../../src/hosted/firestore-path.ts";
import { adaptFirestoreTransaction, FirestoreStateDatabase } from "../../src/hosted/firestore-state.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedActionPath, hostedProductionPath } from "../../src/hosted/production-state.ts";
import { importedIndexPath, importedProductionIdOf, importedRecordIdOf, importedRecordPath, importedStageHeadPath } from "../../src/hosted/studio/imported.ts";
import { importReportPath, newImportId } from "../../src/hosted/studio/import/write.ts";
import { studioEditorialMakeConfirmationPath } from "../../src/hosted/studio/call-budget.ts";
import { studioDecisionPricePath } from "../../src/hosted/studio/decision-price.ts";
import { finishingStatusPath } from "../../src/hosted/studio/editorial/finishing-candidates.ts";
import { editorialRenderPath } from "../../src/hosted/studio/editorial/render-read.ts";
import { studioListeningAcceptancePath } from "../../src/hosted/studio/audio/acceptance-order.ts";
import { studioAudioPlanProvenancePath } from "../../src/hosted/studio/audio/plan-provenance.ts";
import { studioTranscriptionJobsPath } from "../../src/hosted/studio/audio/transcription-work.ts";
import { studioIndexPath } from "../../src/hosted/studio/production-index.ts";
import { STUDIO_STAGE_MODULES } from "../../src/hosted/studio/stages/index.ts";

const address = { accountId: "acct_path_owner", productionId: importedProductionIdOf("repository\ndocs/plans/x") };

describe("what Firestore accepts as a document path", () => {
  test("is an even number of segments, none empty, dotted or reserved", () => {
    for (const good of ["a/b", "hostedAccounts/k/productions/p", "hostedAccounts/k/productions/p/imported/index"]) expect(() => assertFirestoreDocumentPath(good)).not.toThrow();
    for (const bad of ["", "a", "a/b/c", "a/b/c/d/e/f/g", "a//b", "a/b/", "/a/b", "a/.", "a/..", "a/__id__", `a/${"x".repeat(1501)}`]) expect([bad.slice(0, 30), (() => { try { assertFirestoreDocumentPath(bad); return "accepted"; } catch { return "rejected"; } })()]).toEqual([bad.slice(0, 30), "rejected"]);
  });

  test("the memory store refuses what Firestore refuses, on every read and write", async () => {
    const db = new MemoryStateDatabase();
    await expect(db.get("a/b/c")).rejects.toThrow("even number");
    await expect(db.transaction(async (tx) => { await tx.get("a/b/c"); })).rejects.toThrow("even number");
    for (const write of ["create", "set", "delete"] as const) {
      await expect(db.transaction(async (tx) => { if (write === "delete") tx.delete("a/b/c"); else tx[write]("a/b/c", { x: 1 }); })).rejects.toThrow("even number");
    }
    await db.transaction(async (tx) => { tx.set("a/b", { x: 1 }); });
    expect(await db.get("a/b")).toEqual({ x: 1 });
  });

  test("the deployed adapter checks the path before it reaches the Firestore client", async () => {
    const touched: string[] = [];
    const firestore = { doc: (path: string) => { touched.push(path); return { get: async () => ({ exists: false }) }; } } as never;
    await expect(new FirestoreStateDatabase(firestore).get("a/b/c")).rejects.toThrow("even number");
    const tx = adaptFirestoreTransaction(firestore, { get: async () => ({ exists: false }), create: () => {}, set: () => {}, delete: () => {} } as never);
    await expect(tx.get("a/b/c")).rejects.toThrow("even number");
    expect(() => tx.set("a/b/c", {})).toThrow("even number");
    expect(touched).toEqual([]);
  });
});

describe("every document path the import and imported modules construct is a Firestore document path", () => {
  test("production, index, stage heads, records, listing, report and the other document paths", () => {
    const paths = [
      hostedProductionPath(address.accountId, address.productionId),
      hostedActionPath(address.accountId, "act_1"),
      importedIndexPath(address),
      studioIndexPath(address.accountId),
      importReportPath(newImportId()),
      importedRecordPath(address, importedRecordIdOf("source", "a".repeat(64))),
      ...Object.keys(STUDIO_STAGE_MODULES).map((stageId) => importedStageHeadPath(address, stageId as never)),
    ];
    expect(paths.length).toBeGreaterThan(15);
    for (const path of paths) expect(() => assertFirestoreDocumentPath(path)).not.toThrow();
  });

  test("decision prices use one Firestore document for each stage and call", () => {
    for (const call of ["accept", "send_back", "choose"] as const) {
      const path = studioDecisionPricePath(address, "sources", call);
      expect(path).toEndWith(`/decisionPrices/sources-${call}`);
      expect(() => assertFirestoreDocumentPath(path)).not.toThrow();
    }
  });

  test("the audio and editorial paths these stages add are Firestore document paths, including a render id that needs encoding", () => {
    const digest = `sha256:${"a".repeat(64)}`;
    const paths = [
      studioListeningAcceptancePath(address),
      studioAudioPlanProvenancePath(address, 3, digest),
      studioTranscriptionJobsPath(address),
      studioEditorialMakeConfirmationPath(address, "work_1"),
      finishingStatusPath(address),
      editorialRenderPath(address, "render_0123456789abcdef0123456789abcdef"),
      editorialRenderPath(address, "a/b c\nrender"),
    ];
    for (const path of paths) expect(() => assertFirestoreDocumentPath(path), path).not.toThrow();
  });
});
