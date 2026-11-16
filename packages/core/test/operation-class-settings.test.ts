import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { BACKLOT_OPERATION_CLASS_SETTINGS_SCHEMA_SHA256, operationCapFor, validateOperationClassSettings } from "../src/operation-class-settings.ts";
import { operationClassSettingsPath, readOperationClassSettingsInTransaction } from "../../pipeline/src/hosted/operation-class-settings.ts";
import { hostedAccountKey, StateConflict, type StateTransaction } from "../../pipeline/src/hosted/production-state.ts";
import { readJson, repoPath, runFixtureDirectory, schemaIdOf, validatorFor, type Mirror } from "./contracts/harness.ts";

/** Phase E contract D: the per-class operation caps document (DISPATCH.md section 6, E3). */

const SCHEMA = "contracts/studio/operation-class-settings.schema.json";
const FIXTURES = "contracts/studio/operation-class-settings";
const ACCOUNT = "acct-caps-1";

const mirror: Mirror = (value) => validateOperationClassSettings(value);
runFixtureDirectory(SCHEMA, { mirror });

const fixtureNames = readdirSync(repoPath(FIXTURES)).sort();
const invalidNames = fixtureNames.filter((name) => name.startsWith("invalid-"));

/** A read-only transaction over fixed documents, which is all the reader needs. */
function transactionOver(documents: Record<string, unknown>): StateTransaction {
  return {
    get: async <T>(path: string): Promise<T | null> => (path in documents ? (documents[path] as T) : null),
    create: () => {
      throw new Error("the reader does not write");
    },
    set: () => {
      throw new Error("the reader does not write");
    },
    delete: () => {
      throw new Error("the reader does not write");
    },
  };
}

describe("operation class settings", () => {
  test("the schema sha256 equals BACKLOT_OPERATION_CLASS_SETTINGS_SCHEMA_SHA256", () => {
    const digest = createHash("sha256").update(readFileSync(repoPath(SCHEMA))).digest("hex");
    expect(digest).toBe(BACKLOT_OPERATION_CLASS_SETTINGS_SCHEMA_SHA256);
  });

  test("the mirror rejects every invalid fixture the schema rejects", () => {
    const validate = validatorFor(schemaIdOf(SCHEMA));
    const schemaRejected = invalidNames.filter((name) => !validate(readJson(`${FIXTURES}/${name}`)));
    expect(schemaRejected).toEqual(invalidNames);
    for (const name of schemaRejected) {
      expect({ name, valid: validateOperationClassSettings(readJson(`${FIXTURES}/${name}`)).valid }).toEqual({ name, valid: false });
    }
  });

  test("operationCapFor is set for a capped class and unset otherwise", () => {
    const parsed = validateOperationClassSettings(readJson(`${FIXTURES}/valid-synthetic.json`));
    if (!parsed.valid) throw new Error("the valid fixture is refused");
    expect(operationCapFor(parsed.settings, "shot-still")).toEqual({ kind: "set", maxOperationMicroUsd: 1500000 });
    expect(operationCapFor(parsed.settings, "score")).toEqual({ kind: "unset" });
    expect(operationCapFor(null, "shot-still")).toEqual({ kind: "unset" });
  });

  test("the settings path sits beside settings/providers and is keyed like it", () => {
    expect(operationClassSettingsPath(ACCOUNT)).toBe(`hostedAccounts/${hostedAccountKey(ACCOUNT)}/settings/operation-classes`);
  });

  test("the reader returns null when the document is absent", async () => {
    expect(await readOperationClassSettingsInTransaction(transactionOver({}), ACCOUNT)).toBeNull();
  });

  test("the reader returns the settings a valid document holds", async () => {
    const document = readJson(`${FIXTURES}/valid-synthetic.json`);
    const tx = transactionOver({ [operationClassSettingsPath(ACCOUNT)]: document });
    const parsed = validateOperationClassSettings(document);
    if (!parsed.valid) throw new Error("the valid fixture is refused");
    expect(await readOperationClassSettingsInTransaction(tx, ACCOUNT)).toEqual(parsed.settings);
  });

  test("the reader throws a state conflict on an invalid document", async () => {
    const document = readJson(`${FIXTURES}/invalid-zero-cap.json`);
    const tx = transactionOver({ [operationClassSettingsPath(ACCOUNT)]: document });
    await expect(readOperationClassSettingsInTransaction(tx, ACCOUNT)).rejects.toBeInstanceOf(StateConflict);
    await expect(readOperationClassSettingsInTransaction(tx, ACCOUNT)).rejects.toThrow("invalid operation class settings");
  });
});
