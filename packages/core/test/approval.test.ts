import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runApprovePlates } from "../../cli/src/approve-plates.ts";
import {
  ApprovalStore,
  assertPlateApproved,
  createPlateApproval,
  PlateApprovalMismatchError,
  PlateDigestMismatchError,
  PlateNotApprovedError,
  UnapprovedPlateError,
  type PlateApproval,
} from "../src/approval.ts";

describe("Plate approval gate", () => {
  let tmpDir: string;
  let storeFile: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "plate-approval-test-"));
    storeFile = path.join(tmpDir, "approvals.json");
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error in test temp dir
    }
  });

  describe("assertPlateApproved", () => {
    it("throws UnapprovedPlateError when shot has no approved plate", () => {
      const store = new ApprovalStore(storeFile);
      expect(() => {
        assertPlateApproved("S01", "sha256:1111111111111111111111111111111111111111111111111111111111111111", store);
      }).toThrow(UnapprovedPlateError);

      try {
        assertPlateApproved("S01", "sha256:1111111111111111111111111111111111111111111111111111111111111111", store);
      } catch (err) {
        expect(err).toBeInstanceOf(UnapprovedPlateError);
        expect((err as UnapprovedPlateError).shotId).toBe("S01");
        expect((err as Error).message).toContain("S01");
      }
    });

    it("passes and returns the approval record when the plate digest matches", () => {
      const store = new ApprovalStore(storeFile);
      const digestA = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const approval = createPlateApproval({
        shotId: "S01",
        plateDigest: digestA,
        canonVersion: "1.0.0",
        approver: "reviewer@backlot.test",
        reviewAnswers: {
          "starlink-identity": true,
          "cable-attached": true,
        },
      });

      store.append(approval);

      const result = assertPlateApproved("S01", digestA, store);
      expect(result).toBeDefined();
      expect(result.shotId).toBe("S01");
      expect(result.plateDigest).toBe(digestA);
      expect(result.reviewAnswers["cable-attached"]).toBe(true);
    });

    it("throws PlateDigestMismatchError naming both digests when animating plate B after approving plate A", () => {
      const store = new ApprovalStore(storeFile);
      const digestA = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const digestB = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

      store.append(
        createPlateApproval({
          shotId: "S02",
          plateDigest: digestA,
          canonVersion: "1.0.0",
          approver: "reviewer@backlot.test",
          reviewAnswers: { "proportions-realistic": true },
        })
      );

      // Attempt to animate plate B
      expect(() => {
        assertPlateApproved("S02", digestB, store);
      }).toThrow(PlateDigestMismatchError);

      try {
        assertPlateApproved("S02", digestB, store);
        expect.unreachable("Should have thrown PlateDigestMismatchError");
      } catch (err) {
        expect(err).toBeInstanceOf(PlateDigestMismatchError);
        expect(err).toBeInstanceOf(PlateApprovalMismatchError);
        expect(err).toBeInstanceOf(UnapprovedPlateError);

        const mismatch = err as PlateDigestMismatchError;
        expect(mismatch.shotId).toBe("S02");
        expect(mismatch.expectedDigest).toBe(digestA);
        expect(mismatch.actualDigest).toBe(digestB);

        // Crucial: error message MUST name shot and both digests
        expect(mismatch.message).toContain("S02");
        expect(mismatch.message).toContain(digestA);
        expect(mismatch.message).toContain(digestB);
      }
    });

    it("accepts a raw array of approvals as store", () => {
      const digest = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";
      const approvals: PlateApproval[] = [
        createPlateApproval({
          shotId: "S03",
          plateDigest: digest,
          approver: "reviewer",
        }),
      ];

      const result = assertPlateApproved("S03", digest, approvals);
      expect(result.shotId).toBe("S03");
      expect(result.plateDigest).toBe(digest);

      expect(() => {
        assertPlateApproved("S03", "sha256:different", approvals);
      }).toThrow(PlateDigestMismatchError);

      expect(() => {
        assertPlateApproved("S99", digest, approvals);
      }).toThrow(UnapprovedPlateError);
    });

    it("throws on empty shot ID or plate digest", () => {
      const store = new ApprovalStore(storeFile);
      expect(() => assertPlateApproved("", "sha256:valid", store)).toThrow(UnapprovedPlateError);
      expect(() => assertPlateApproved("S01", "", store)).toThrow(UnapprovedPlateError);
    });
  });

  describe("ApprovalStore persistence and append-only invariants", () => {
    it("approvals survive a reload of the store", () => {
      const store1 = new ApprovalStore(storeFile);
      const digest1 = "sha256:1111111111111111111111111111111111111111111111111111111111111111";
      const approval1 = createPlateApproval({
        shotId: "S01",
        plateDigest: digest1,
        canonVersion: "1.0.0",
        approver: "reviewer1",
        reviewAnswers: { "matte-white-face": true },
      });

      store1.append(approval1);

      // Open a fresh store instance pointing to the same file
      const store2 = new ApprovalStore(storeFile);
      const retrieved = store2.getApproval("S01");
      expect(retrieved).toBeDefined();
      expect(retrieved?.plateDigest).toBe(digest1);
      expect(retrieved?.approver).toBe("reviewer1");
      expect(retrieved?.reviewAnswers["matte-white-face"]).toBe(true);

      // Verify store1.reload() also returns identical records
      const reloaded = store1.reload();
      expect(reloaded).toHaveLength(1);
      expect(reloaded[0]?.plateDigest).toBe(digest1);
    });

    it("never loses an earlier approval when a new one is appended", () => {
      const store = new ApprovalStore(storeFile);

      const digest1 = "sha256:1111111111111111111111111111111111111111111111111111111111111111";
      const digest2 = "sha256:2222222222222222222222222222222222222222222222222222222222222222";
      const digest3 = "sha256:3333333333333333333333333333333333333333333333333333333333333333";

      store.append(createPlateApproval({ shotId: "S01", plateDigest: digest1, approver: "rev1" }));
      expect(store.getAll()).toHaveLength(1);

      store.append(createPlateApproval({ shotId: "S02", plateDigest: digest2, approver: "rev2" }));
      expect(store.getAll()).toHaveLength(2);

      store.append(createPlateApproval({ shotId: "S03", plateDigest: digest3, approver: "rev3" }));
      expect(store.getAll()).toHaveLength(3);

      // Re-read directly from disk via fresh instance
      const reloadedStore = new ApprovalStore(storeFile);
      const all = reloadedStore.getAll();
      expect(all).toHaveLength(3);

      expect(all[0]?.shotId).toBe("S01");
      expect(all[0]?.plateDigest).toBe(digest1);

      expect(all[1]?.shotId).toBe("S02");
      expect(all[1]?.plateDigest).toBe(digest2);

      expect(all[2]?.shotId).toBe("S03");
      expect(all[2]?.plateDigest).toBe(digest3);

      // Confirm all three shots pass their assertions
      assertPlateApproved("S01", digest1, reloadedStore);
      assertPlateApproved("S02", digest2, reloadedStore);
      assertPlateApproved("S03", digest3, reloadedStore);
    });

    it("re-approving a shot retains earlier approvals in audit history while updating latest", () => {
      const store = new ApprovalStore(storeFile);
      const take1 = "sha256:take111111111111111111111111111111111111111111111111111111111111";
      const take2 = "sha256:take222222222222222222222222222222222222222222222222222222222222";

      store.append(createPlateApproval({ shotId: "S01", plateDigest: take1, approver: "rev1" }));
      expect(store.getApproval("S01")?.plateDigest).toBe(take1);

      // Re-approve shot S01 with take 2
      store.append(createPlateApproval({ shotId: "S01", plateDigest: take2, approver: "rev2" }));

      // Latest approval is now take 2
      expect(store.getApproval("S01")?.plateDigest).toBe(take2);

      // Audit history preserves both approvals
      const history = store.getByShot("S01");
      expect(history).toHaveLength(2);
      expect(history[0]?.plateDigest).toBe(take1);
      expect(history[1]?.plateDigest).toBe(take2);

      // Animating take 2 succeeds; animating obsolete take 1 now fails
      assertPlateApproved("S01", take2, store);
      expect(() => assertPlateApproved("S01", take1, store)).toThrow(PlateDigestMismatchError);
    });

    it("rejects approval append without shotId or plateDigest", () => {
      const store = new ApprovalStore(storeFile);
      expect(() => {
        store.append({
          shotId: "",
          plateDigest: "sha256:abc",
          canonVersion: "1.0",
          approver: "test",
          approvedAt: new Date().toISOString(),
          reviewAnswers: {},
        });
      }).toThrow("shotId is required");

      expect(() => {
        store.append({
          shotId: "S01",
          plateDigest: "",
          canonVersion: "1.0",
          approver: "test",
          approvedAt: new Date().toISOString(),
          reviewAnswers: {},
        });
      }).toThrow("plateDigest is required");
    });
  });

  describe("Failure-proof gate verification: rejecting real historical defects", () => {
    it("proves the gate rejects a regression where deformed plate was swapped into an approved shot", () => {
      // Defect context from actual review:
      // "the last version of this was fine, proportions were all wrong here, and looks completely unrealistic"
      // Shot S02 was originally approved with correct proportions (plate A).
      // A subsequent unreviewed regeneration produced plate B with warped proportions.
      const store = new ApprovalStore(storeFile);
      const approvedValidPlate = "sha256:starlink_mini_square_face_1_15_ratio_valid_plate";
      const deformedRegressedPlate = "sha256:deformed_elongated_proportions_1_7x_stretched";

      store.append(
        createPlateApproval({
          shotId: "S02",
          plateDigest: approvedValidPlate,
          canonVersion: "1.0.0",
          approver: "director@backlot.test",
          reviewAnswers: {
            "proportions-realistic": true,
            "cable-attached-low-port": true,
          },
        })
      );

      // The valid plate must pass
      const passed = assertPlateApproved("S02", approvedValidPlate, store);
      expect(passed.plateDigest).toBe(approvedValidPlate);

      // The regressed deformed plate MUST fail the gate
      expect(() => {
        assertPlateApproved("S02", deformedRegressedPlate, store);
      }).toThrow(PlateDigestMismatchError);
    });

    it("proves the gate rejects unapproved solar panel plate (defect: 'thats not a starlink')", () => {
      // Defect context:
      // "thats not a starlink, nor where the cable would connect" (a solar panel was rendered)
      const store = new ApprovalStore(storeFile);
      const solarPanelPlate = "sha256:solar_panel_with_photovoltaic_cells_defect";

      expect(() => {
        assertPlateApproved("S01", solarPanelPlate, store);
      }).toThrow(UnapprovedPlateError);
    });
  });

  describe("approve-plates CLI and contact sheet generation", () => {
    let platesDir: string;

    beforeEach(() => {
      platesDir = path.join(tmpDir, "plates");
      fs.mkdirSync(platesDir, { recursive: true });

      // Generate 3 throwaway candidate plates using ffmpeg
      execFileSync("ffmpeg", [
        "-y",
        "-f",
        "lavfi",
        "-i",
        "color=c=red:s=640x360:d=1",
        "-vframes",
        "1",
        "-update",
        "1",
        path.join(platesDir, "S01.png"),
      ]);
      execFileSync("ffmpeg", [
        "-y",
        "-f",
        "lavfi",
        "-i",
        "color=c=green:s=640x360:d=1",
        "-vframes",
        "1",
        "-update",
        "1",
        path.join(platesDir, "S02.png"),
      ]);
      execFileSync("ffmpeg", [
        "-y",
        "-f",
        "lavfi",
        "-i",
        "color=c=blue:s=640x360:d=1",
        "-vframes",
        "1",
        "-update",
        "1",
        path.join(platesDir, "S03.png"),
      ]);
    });

    it("builds a non-empty contact sheet and machine-readable review sheet", () => {

      const contactSheetPath = path.join(tmpDir, "contact-sheet.png");
      const reviewSheetPath = path.join(tmpDir, "review-sheet.json");

      const result = runApprovePlates({
        platesDir,
        storePath: path.join(tmpDir, "approvals.json"),
        contactSheetPath,
        reviewSheetPath,
        canonVersion: "1.0.0",
      });

      // Verify contact sheet actually exists and is non-empty
      expect(fs.existsSync(contactSheetPath)).toBe(true);
      const sheetStat = fs.statSync(contactSheetPath);
      expect(sheetStat.size).toBeGreaterThan(0);

      // Verify machine-readable review sheet
      expect(fs.existsSync(reviewSheetPath)).toBe(true);
      const reviewData = JSON.parse(fs.readFileSync(reviewSheetPath, "utf8"));

      expect(reviewData.shots).toHaveLength(3);
      expect(reviewData.summary.totalShots).toBe(3);
      expect(reviewData.summary.unapprovedProductShots).toEqual(["S01", "S02", "S03"]);
      expect(reviewData.summary.gatePassed).toBe(false);
      expect(result.gatePassed).toBe(false);

      // Each shot must list human questions from constraint ledger
      for (const shot of reviewData.shots) {
        expect(shot.humanQuestions.length).toBeGreaterThan(0);
        expect(shot.humanQuestions[0].id).toBeDefined();
        expect(shot.humanQuestions[0].question).toBeDefined();
      }
    });

    it("supports approving a subset and reporting which shots remain unapproved", () => {

      const storePath = path.join(tmpDir, "approvals.json");
      const contactSheetPath = path.join(tmpDir, "contact-sheet.png");
      const reviewSheetPath = path.join(tmpDir, "review-sheet.json");

      // Approve only S01
      const res1 = runApprovePlates({
        platesDir,
        storePath,
        contactSheetPath,
        reviewSheetPath,
        canonVersion: "1.0.0",
        approveShots: ["S01"],
      });

      expect(res1.approvedCount).toBe(1);
      expect(res1.unapprovedCount).toBe(2);
      expect(res1.unapprovedShots).toEqual(["S02", "S03"]);
      expect(res1.gatePassed).toBe(false);

      // Approve S02 and S03
      const res2 = runApprovePlates({
        platesDir,
        storePath,
        contactSheetPath,
        reviewSheetPath,
        canonVersion: "1.0.0",
        approveShots: ["S02", "S03"],
      });

      expect(res2.approvedCount).toBe(3);
      expect(res2.unapprovedCount).toBe(0);
      expect(res2.unapprovedShots).toEqual([]);
      expect(res2.gatePassed).toBe(true);
    });

    it("exits non-zero when run as CLI process if any product shot is unapproved", () => {
      const cliPath = path.resolve(import.meta.dir, "../../cli/src/approve-plates.ts");

      // Run against unapproved plates directory: must exit with code 1
      const runFail = spawnSync("bun", ["run", cliPath, platesDir, "--canon-version", "1.0.0"], {
        encoding: "utf8",
      });
      expect(runFail.status).toBe(1);
      expect(runFail.stdout).toContain("Pipeline Gate:        FAILED");
      expect(runFail.stdout).toContain("S01");

      // Approve all plates via CLI: must exit with code 0
      const runPass = spawnSync("bun", ["run", cliPath, platesDir, "--canon-version", "1.0.0", "--approve-all"], {
        encoding: "utf8",
      });
      expect(runPass.status).toBe(0);
      expect(runPass.stdout).toContain("Pipeline Gate:        PASSED");
    });

    it("refuses with a clear error when canonVersion is absent", () => {
      const contactSheetPath = path.join(tmpDir, "contact-sheet.png");
      const reviewSheetPath = path.join(tmpDir, "review-sheet.json");

      // Direct function call
      expect(() => {
        runApprovePlates({
          platesDir,
          storePath: path.join(tmpDir, "approvals.json"),
          contactSheetPath,
          reviewSheetPath,
          canonVersion: "",
        });
      }).toThrow("canonVersion");

      // CLI invocation without --canon-version
      const cliPath = path.resolve(import.meta.dir, "../../cli/src/approve-plates.ts");
      const runNoCanon = spawnSync("bun", ["run", cliPath, platesDir], {
        encoding: "utf8",
      });
      expect(runNoCanon.status).toBe(1);
      expect(runNoCanon.stderr).toContain("Missing canonVersion");
    });
  });
});
