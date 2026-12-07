import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { CHANGE_PROPOSAL_SCHEMA_SHA256, validateChangeProposal, validateChangeRequest } from "../../src/studio/change-proposal.ts";
import { readJson, repoPath } from "./harness";
import { runMirrorAgreement, zodMirror } from "./mirror-agreement";

/** Phase D slice B0: the change proposal mirror agrees with contracts/studio/change-proposal.schema.json at every fixture. */

const SCHEMA = "contracts/studio/change-proposal.schema.json";
const FIXTURES = "contracts/studio/change-proposal";

runMirrorAgreement(SCHEMA, zodMirror(validateChangeProposal, { "#/$defs/request": validateChangeRequest }), CHANGE_PROPOSAL_SCHEMA_SHA256, { "valid-request-field.json": "#/$defs/request" });

type Provenance = {
  fixtures: Record<string, { target?: string; rejects?: { layer: string; instancePath: string } }>;
};

/** A JSON Pointer as the mirror writes a failing field: `/operations/0/path` is `operations[0].path`. */
function fieldOfPointer(pointer: string): string {
  return pointer
    .split("/")
    .slice(1)
    .reduce((field, segment) => {
      if (/^\d+$/.test(segment)) return `${field}[${segment}]`;
      return field === "" ? segment : `${field}.${segment}`;
    }, "");
}

if (existsSync(repoPath(`${FIXTURES}/provenance.json`))) describe("each invalid fixture is refused by the mirror at the rule its provenance names", () => {
  const provenance = readJson(`${FIXTURES}/provenance.json`) as Provenance;
  for (const [name, entry] of Object.entries(provenance.fixtures)) {
    if (!name.startsWith("invalid-") || entry.rejects?.layer !== "schema") continue;
    test(name, () => {
      const value = readJson(`${FIXTURES}/${name}`);
      const result = entry.target === "#/$defs/request" ? validateChangeRequest(value) : validateChangeProposal(value);
      expect(result.valid).toBe(false);
      if (result.valid) return;
      const expected = fieldOfPointer(entry.rejects?.instancePath ?? "");
      const hit = result.failures.some(
        (failure) => expected === "" || failure.field === expected || failure.field.startsWith(`${expected}.`) || failure.field.startsWith(`${expected}[`),
      );
      expect(hit).toBe(true);
    });
  }
});
