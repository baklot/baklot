import { describe, expect, test } from "bun:test";
import { STUDIO_SOURCE_LEDGER_SCHEMA_SHA256, validateStudioSourceLedger } from "../../src/studio/source-ledger.ts";
import { readJson } from "./harness.ts";
import { runMirrorAgreement, zodMirror } from "./mirror-agreement.ts";

runMirrorAgreement("contracts/studio/source-ledger.schema.json", zodMirror(validateStudioSourceLedger), STUDIO_SOURCE_LEDGER_SCHEMA_SHA256);

describe("source ledger cross-record checks", () => {
  test("round-trips the two kinds and preserves a failed digest check", () => {
    const parsed = validateStudioSourceLedger(readJson("contracts/studio/source-ledger/valid-two-kinds.json"));
    if (!parsed.valid) throw new Error("the source ledger fixture is invalid");
    const files = parsed.value.files.map((file, index) => index === 0 ? { ...file, matched: false } : file);
    const result = validateStudioSourceLedger({ ...parsed.value, files });
    expect(result.valid).toBe(true);
    if (result.valid) expect(result.value.files[0]?.matched).toBe(false);
  });

  test("rejects duplicate kinds and files, orphaned rights, and unassessed source files", () => {
    const parsed = validateStudioSourceLedger(readJson("contracts/studio/source-ledger/valid-two-kinds.json"));
    if (!parsed.valid) throw new Error("the source ledger fixture is invalid");
    const ledger = parsed.value;
    expect(validateStudioSourceLedger({ ...ledger, rows: [...ledger.rows, ledger.rows[0]] }).valid).toBe(false);
    expect(validateStudioSourceLedger({ ...ledger, files: [...ledger.files, ledger.files[0]] }).valid).toBe(false);
    expect(validateStudioSourceLedger({ ...ledger, sources: [{ artifactId: "source/other", rights: "covered" }] }).valid).toBe(false);
    expect(validateStudioSourceLedger({ ...ledger, sources: [] }).valid).toBe(false);
  });
});
