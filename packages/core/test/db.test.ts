import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { openDatabase } from "../src/db.ts";
import type { OmniDatabase } from "../src/db.ts";
import type {
  ArtifactDigest,
  CanonVersion,
  DepartmentId,
  RubricVersion,
  ShotId,
} from "../src/domain.ts";

const ART1 = "sha256:art1" as ArtifactDigest;
const CTX1 = "sha256:ctx1" as ArtifactDigest;
const C1 = "c1" as CanonVersion;
const R1 = "r1" as RubricVersion;
const SHOT1 = "shot_1" as ShotId;
const SHOT2 = "shot_2" as ShotId;
describe("OmniDatabase verdict persistence and mapping", () => {
  let db: OmniDatabase;

  beforeEach(() => {
    db = openDatabase(":memory:");
  });

  afterEach(() => {
    db.close();
  });

  const VALID_VERDICT_ROW = {
    id: "v_valid_1",
    artifact_digest: ART1,
    context_digest: CTX1,
    canon_version: C1,
    rubric_version: R1,
    shot_ids: JSON.stringify([SHOT1, SHOT2]),
    status: "pass" as const,
    checks: JSON.stringify([
      {
        department: "lighting",
        result: "pass",
        criterion: "key_light",
        evidenceStart: 0,
        evidenceEnd: 2.5,
        reason: "key light consistent",
      },
    ]),
    evaluation_offset_frames: 0,
    evaluation_frames: 72,
    evaluator: "semantic-evaluator",
    evaluator_version: "2026.03",
    cost_cents: 12,
    raw_response: "{}",
    created_at: "2026-09-09T00:00:00Z",
  };

  test("maps a valid stored verdict row to a Verdict with evaluatorVersion and parsed JSON", () => {
    db.insertVerdict(VALID_VERDICT_ROW);
    const verdicts = db.getVerdictsForArtifact("sha256:art1");
    expect(verdicts).toHaveLength(1);

    const v = verdicts[0]!;
    expect(v.artifactDigest).toBe(ART1);
    expect(v.contextDigest).toBe(CTX1);
    expect(v.canonVersion).toBe(C1);
    expect(v.rubricVersion).toBe(R1);
    expect(v.shotIds).toEqual([SHOT1, SHOT2]);
    expect(v.status).toBe("pass");
    expect(v.evaluator).toBe("semantic-evaluator");
    expect(v.evaluatorVersion).toBe("2026.03");
    expect(v.evaluationOffsetFrames).toBe(0);
    expect(v.evaluationFrames).toBe(72);
    expect(v.costCents).toBe(12);
    expect(v.createdAt).toBe("2026-09-09T00:00:00Z");
    expect(v.checks).toHaveLength(1);
    expect(v.checks[0]!.department).toBe("lighting" as DepartmentId);
    expect(v.checks[0]!.result).toBe("pass");
    expect(v.checks[0]!.criterion).toBe("key_light");
    expect(v.checks[0]!.evidenceStart).toBe(0);
    expect(v.checks[0]!.evidenceEnd).toBe(2.5);
    expect(v.checks[0]!.reason).toBe("key light consistent");
  });

  test("rejects a malformed stored verdict with unparseable shot_ids JSON", () => {
    db.insertVerdict({
      ...VALID_VERDICT_ROW,
      id: "v_bad_shot_json",
      artifact_digest: "sha256:bad_shot",
      shot_ids: "{not-valid-json",
    });

    expect(() => db.getVerdictsForArtifact("sha256:bad_shot")).toThrow(
      /shot_ids is not valid JSON/
    );
  });

  test("rejects a malformed stored verdict when shot_ids is not an array", () => {
    db.insertVerdict({
      ...VALID_VERDICT_ROW,
      id: "v_shot_not_array",
      artifact_digest: "sha256:not_array",
      shot_ids: JSON.stringify({ shot: "shot_1" }),
    });

    expect(() => db.getVerdictsForArtifact("sha256:not_array")).toThrow(
      /shot_ids must be a JSON array/
    );
  });

  test("rejects a malformed stored verdict with empty string in shot_ids", () => {
    db.insertVerdict({
      ...VALID_VERDICT_ROW,
      id: "v_empty_shot_id",
      artifact_digest: "sha256:empty_shot",
      shot_ids: JSON.stringify([""]),
    });

    expect(() => db.getVerdictsForArtifact("sha256:empty_shot")).toThrow(
      /shot_ids\[0\] must be a non-empty string/
    );
  });

  test("rejects a malformed stored verdict with unparseable checks JSON", () => {
    db.insertVerdict({
      ...VALID_VERDICT_ROW,
      id: "v_bad_checks_json",
      artifact_digest: "sha256:bad_checks",
      checks: "not-json",
    });

    expect(() => db.getVerdictsForArtifact("sha256:bad_checks")).toThrow(
      /checks is not valid JSON/
    );
  });

  test("rejects a malformed stored verdict when checks contains an invalid department", () => {
    db.insertVerdict({
      ...VALID_VERDICT_ROW,
      id: "v_invalid_dept",
      artifact_digest: "sha256:bad_dept",
      checks: JSON.stringify([
        {
          department: "INVALID DEPARTMENT WITH SPACES",
          result: "pass",
          reason: "ok",
        },
      ]),
    });

    expect(() => db.getVerdictsForArtifact("sha256:bad_dept")).toThrow(
      /checks\[0\]\.department is invalid/
    );
  });

  test("rejects a malformed stored verdict when checks contains an invalid result", () => {
    db.insertVerdict({
      ...VALID_VERDICT_ROW,
      id: "v_invalid_result",
      artifact_digest: "sha256:bad_result",
      checks: JSON.stringify([
        {
          department: "lighting",
          result: "maybe",
          reason: "unclear",
        },
      ]),
    });

    expect(() => db.getVerdictsForArtifact("sha256:bad_result")).toThrow(
      /checks\[0\]\.result is invalid/
    );
  });

  test("rejects a malformed stored verdict when checks contains a non-string reason", () => {
    db.insertVerdict({
      ...VALID_VERDICT_ROW,
      id: "v_invalid_reason",
      artifact_digest: "sha256:bad_reason",
      checks: JSON.stringify([
        {
          department: "lighting",
          result: "pass",
          reason: 12345,
        },
      ]),
    });

    expect(() => db.getVerdictsForArtifact("sha256:bad_reason")).toThrow(
      /checks\[0\]\.reason must be a string/
    );
  });

  test("rejects a malformed stored verdict with invalid status", () => {
    db.db.exec("PRAGMA ignore_check_constraints = ON;");
    db.db.prepare(`
      INSERT INTO verdict (
        id, artifact_digest, context_digest, canon_version, rubric_version,
        shot_ids, status, checks, evaluation_offset_frames, evaluation_frames,
        evaluator, evaluator_version, cost_cents, raw_response, created_at
      ) VALUES (
        'v_bad_status', 'sha256:bad_status', 'sha256:ctx', 'c1', 'r1',
        '["s1"]', 'invalid_status', '[]', 0, 0, 'eval', '1.0', 0, '{}', '2026-01-01'
      )
    `).run();
    db.db.exec("PRAGMA ignore_check_constraints = OFF;");

    expect(() => db.getVerdictsForArtifact("sha256:bad_status")).toThrow(
      /status must be 'pass', 'reject', or 'inconclusive'/
    );
  });
});
