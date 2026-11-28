import { describe, expect, test } from "bun:test";
import { STUDIO_IMPORT_REPORT_SCHEMA_SHA256, validateImportReport } from "../src/studio/import-report.ts";
import { readJson, schemaIdOf, validatorFor } from "./contracts/harness.ts";
import { runMirrorAgreement, zodMirror } from "./contracts/mirror-agreement.ts";

const schema = "contracts/studio/import-report.schema.json";
const fixtures = "contracts/studio/import-report";
const mirror = zodMirror(validateImportReport);
runMirrorAgreement(schema, mirror, STUDIO_IMPORT_REPORT_SCHEMA_SHA256);

type Obj = Record<string, unknown>;
const fixture = (name: string): Obj => readJson(`${fixtures}/${name}`) as Obj;

function expectAgreement(value: unknown, valid: boolean): void {
  expect(validatorFor(schemaIdOf(schema))(value)).toBe(valid);
  expect(mirror(value, undefined).valid).toBe(valid);
}

describe("import report", () => {
  test("both source kinds validate, a dry run included", () => {
    expectAgreement(fixture("valid-repository-report.json"), true);
    expectAgreement(fixture("valid-earlier-engine-dry-run.json"), true);
  });

  test("an outcome outside the four is refused by both validators", () => {
    expectAgreement(fixture("invalid-outcome.json"), false);
    const report = fixture("valid-repository-report.json");
    const production = (report["productions"] as Obj[])[0]!;
    for (const outcome of ["created", "unchanged", "updated", "planned"]) expectAgreement({ ...report, productions: [{ ...production, outcome }] }, true);
  });

  test("identifiers, formats, counts and emails are bounded", () => {
    const report = fixture("valid-repository-report.json");
    const production = (report["productions"] as Obj[])[0]!;
    expectAgreement({ ...report, importId: "imp_short" }, false);
    expectAgreement({ ...report, importId: "imp_ABCDEFGHIJKLMNOPQRSTUVWXYZ" }, false);
    expectAgreement({ ...report, format: "studio-import-v2" }, false);
    expectAgreement({ ...report, source: "elsewhere" }, false);
    expectAgreement({ ...report, extra: 1 }, false);
    expectAgreement({ ...report, productions: [{ ...production, productionId: "imp-not-an-id" }] }, false);
    expectAgreement({ ...report, productions: [{ ...production, ownerEmail: "Owner@Example.com" }] }, false);
    expectAgreement({ ...report, productions: [{ ...production, records: -1 }] }, false);
    expectAgreement({ ...report, productions: [{ ...production, title: "" }] }, false);
    expectAgreement({ ...report, refused: [{ source: "a", reason: "" }] }, false);
    expectAgreement({ ...report, owners: [{ email: "owner@example.com", approved: "yes", productions: 1 }] }, false);
    expectAgreement({ ...report, totals: { sources: 1, productions: 1, records: 1, mediaFiles: 1 } }, false);
  });
});
