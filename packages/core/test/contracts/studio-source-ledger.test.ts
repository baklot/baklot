import { describe, expect, test } from "bun:test";
import { STUDIO_SOURCE_LEDGER_SCHEMA_SHA256, validateStudioSourceLedger, type StudioSourceLedgerRecord } from "../../src/studio/source-ledger.ts";
import { readJson, schemaIdOf, validatorFor } from "./harness.ts";
import { runMirrorAgreement, zodMirror } from "./mirror-agreement.ts";

const SCHEMA = "contracts/studio/source-ledger.schema.json";
const FIXTURE = "contracts/studio/source-ledger/valid-two-kinds.json";
runMirrorAgreement(SCHEMA, zodMirror(validateStudioSourceLedger), STUDIO_SOURCE_LEDGER_SCHEMA_SHA256);

function ledger(): StudioSourceLedgerRecord {
  const result = validateStudioSourceLedger(readJson(FIXTURE));
  if (!result.valid) throw new Error(`invalid source ledger fixture: ${JSON.stringify(result.failures)}`);
  return result.value;
}

function accept(value: unknown): void {
  const schema = validatorFor(schemaIdOf(SCHEMA));
  expect(schema(value)).toBe(true);
  expect(validateStudioSourceLedger(value).valid).toBe(true);
}

function reject(value: unknown, instancePath: string, keyword: string, field: string): void {
  const schema = validatorFor(schemaIdOf(SCHEMA));
  expect(schema(value)).toBe(false);
  expect(schema.errors?.some((error) => error.instancePath === instancePath && error.keyword === keyword)).toBe(true);
  const mirror = validateStudioSourceLedger(value);
  expect(mirror.valid).toBe(false);
  if (!mirror.valid) expect(mirror.failures.some((failure) => failure.field === field)).toBe(true);
}

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Assert<T extends true> = T;
const rightsAreClosed: Assert<Equal<StudioSourceLedgerRecord["sources"][number]["rights"], "covered" | "rights_missing" | "rights_withdrawn">> = true;
const matchedIsRequired: Assert<Equal<StudioSourceLedgerRecord["files"][number]["matched"], boolean>> = true;

describe("source ledger contract", () => {
  test("the fixture round-trips explicit matches and mismatches without normalizing them", () => {
    const input = readJson(FIXTURE);
    const result = validateStudioSourceLedger(input);
    expect(result.valid).toBe(true);
    if (!result.valid) return;
    expect(input).toEqual(result.value);
    expect(result.value.files.map((item) => item.matched)).toEqual([true, false]);
    expect(rightsAreClosed && matchedIsRequired).toBe(true);
  });

  test("absent rows and files remain absent rather than acquiring fabricated data", () => {
    const value = { ...ledger(), rows: [], files: [], sources: [] };
    accept(value);
    const result = validateStudioSourceLedger(value);
    if (!result.valid) throw new Error("empty ledger was rejected");
    expect(result.value).toEqual(value);
  });

  test("missing matches and unknown properties are refused at every object boundary", () => {
    const value = ledger();
    const { matched: _matched, ...unmatchedFile } = value.files[0]!;
    reject({ ...value, files: [unmatchedFile] }, "/files/0", "required", "files[0].matched");
    reject({ ...value, extra: true }, "", "additionalProperties", "value");
    reject({ ...value, rows: [{ ...value.rows[0]!, extra: true }] }, "/rows/0", "additionalProperties", "rows[0]");
    reject({ ...value, files: [{ ...value.files[0]!, extra: true }] }, "/files/0", "additionalProperties", "files[0]");
    reject({ ...value, sources: [{ ...value.sources[0]!, extra: true }] }, "/sources/0", "additionalProperties", "sources[0]");
  });

  test("rights are explicit and limited to the three supported states", () => {
    const value = ledger();
    for (const rights of ["covered", "rights_missing", "rights_withdrawn"] as const) {
      accept({ ...value, sources: [{ ...value.sources[0]!, rights }] });
    }
    reject({ ...value, sources: [{ ...value.sources[0]!, rights: "unknown" }] }, "/sources/0/rights", "enum", "sources[0].rights");
    reject({ ...value, sources: [{ ...value.sources[0]!, artifactId: "take/SH01/1" }] }, "/sources/0/artifactId", "pattern", "sources[0].artifactId");
  });

  test("rows use known kinds and unique, bounded, explicitly named makers", () => {
    const value = ledger();
    const first = value.rows[0]!;
    for (const what of ["Sketches", "Stills", "Takes", "Narration lines", "Music cues", "Sound effects", "Source files", "Picture clips in the cut", "Sound clips in the cut"] as const) {
      accept({ ...value, rows: [{ ...first, what }] });
    }
    reject({ ...value, rows: [{ ...first, what: "Other" }] }, "/rows/0/what", "enum", "rows[0].what");
    reject({ ...value, rows: [{ ...first, count: -1 }] }, "/rows/0/count", "minimum", "rows[0].count");
    reject({ ...value, rows: [{ ...first, madeWith: ["Model"] }] }, "/rows/0/madeWith/0", "pattern", "rows[0].madeWith[0]");
    reject({ ...value, rows: [{ ...first, madeWith: ["Model, Provider", "Model, Provider"] }] }, "/rows/0/madeWith", "uniqueItems", "rows[0].madeWith");
    const makers = Array.from({ length: 21 }, (_, index) => `Model ${index}, Provider`);
    accept({ ...value, rows: [{ ...first, madeWith: makers.slice(0, 20) }] });
    reject({ ...value, rows: [{ ...first, madeWith: makers }] }, "/rows/0/madeWith", "maxItems", "rows[0].madeWith");
  });

  test("file evidence requires valid digest, revision, byte count and check time", () => {
    const value = ledger();
    const first = value.files[0]!;
    reject({ ...value, files: [{ ...first, digest: "sha256:bad" }] }, "/files/0/digest", "pattern", "files[0].digest");
    reject({ ...value, files: [{ ...first, revision: 0 }] }, "/files/0/revision", "minimum", "files[0].revision");
    reject({ ...value, files: [{ ...first, bytes: -1 }] }, "/files/0/bytes", "minimum", "files[0].bytes");
    reject({ ...value, files: [{ ...first, checkedAt: "not-a-time" }] }, "/files/0/checkedAt", "pattern", "files[0].checkedAt");
    reject({ ...value, files: [{ ...first, matched: null }] }, "/files/0/matched", "type", "files[0].matched");
  });

  test("the ledger holds at most 5,000 file records", () => {
    const value = ledger();
    const files = Array.from({ length: 5001 }, () => value.files[0]!);
    accept({ ...value, files: files.slice(0, 5000) });
    reject({ ...value, files }, "/files", "maxItems", "files");
  });
});
