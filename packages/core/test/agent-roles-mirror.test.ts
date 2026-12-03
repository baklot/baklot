import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import {
  STUDIO_AGENT_ROLE_IDS,
  STUDIO_AGENT_ROLES,
  STUDIO_AGENT_ROLES_DATA_SHA256,
  STUDIO_AGENT_ROLES_SCHEMA_SHA256,
  studioAgentRolesDefValidators,
  validateStudioAgentRoles,
} from "../src/studio/agent-roles.ts";
import { readJson, repoPath } from "./contracts/harness.ts";
import { runMirrorAgreement, zodMirror } from "./contracts/mirror-agreement.ts";

const DATA = "contracts/studio/agent-roles/valid-roles.json";
const SCHEMA = "contracts/studio/agent-roles.schema.json";

runMirrorAgreement(SCHEMA, zodMirror(validateStudioAgentRoles, studioAgentRolesDefValidators), STUDIO_AGENT_ROLES_SCHEMA_SHA256);

describe("studio agent roles mirror", () => {
  test("the role data equals the runtime mirror", () => {
    const data = readJson(DATA) as { schemaVersion: number; roles: unknown };
    expect(data.schemaVersion).toBe(1);
    expect(data.roles).toStrictEqual(STUDIO_AGENT_ROLES);
  });

  test("the seventeen role ids are in data-file order", () => {
    const data = readJson(DATA) as { roles: Record<string, unknown> };
    expect(STUDIO_AGENT_ROLE_IDS).toHaveLength(17);
    expect<readonly string[]>([...STUDIO_AGENT_ROLE_IDS]).toEqual(Object.keys(data.roles));
  });

  test("the data sha256 equals the mirror pin", () => {
    const digest = createHash("sha256").update(readFileSync(repoPath(DATA))).digest("hex");
    expect(digest).toBe(STUDIO_AGENT_ROLES_DATA_SHA256);
  });
});
