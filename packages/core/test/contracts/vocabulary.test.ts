import { describe, expect, test } from "bun:test";
import { expectRejected, readJson, runFixtureDirectory, schemaIdOf } from "./harness";

/** Slice A1 (DISPATCH.md section 4): vocabulary data files, their schemas, fixtures and the key-set checks. */

const COMMON = "contracts/studio/common.schema.json";
const STATUS_DATA = "contracts/status-reasons.json";
const REFUSALS_DATA = "contracts/change-refusals.json";
const CLASSES_DATA = "contracts/operation-classes.json";
const ROLES_DATA = "contracts/roles.json";
const STATUS_SCHEMA = "contracts/status-reasons.schema.json";
const REFUSALS_SCHEMA = "contracts/change-refusals.schema.json";
const CLASSES_SCHEMA = "contracts/operation-classes.schema.json";
const ROLES_SCHEMA = "contracts/roles.schema.json";

const ACTIONS = [
  "read_production",
  "comment",
  "resolve_feedback",
  "edit_authoring_document",
  "edit_editorial_document",
  "open_change_request",
  "accept_proposal",
  "operate_paid_operation",
  "decide_approval",
  "decide_screening",
  "edit_routing",
  "change_budget_or_cap",
  "write_provider_key",
  "revoke_provider_key",
  "manage_membership",
  "clear_breach_or_write_off",
  "import_production",
  "read_shared_assets",
  "edit_shared_assets",
  "withdraw_rights_grant",
];

interface StatusData {
  schemaVersion: number;
  reasons: Record<string, { statuses: string[]; meaning: string; engineSource: string }>;
}
interface RefusalData {
  schemaVersion: number;
  refusals: Record<string, { detectedBy: { layer: string; rule: string; serverValidation?: number }[]; message: string; pointsTo: string }>;
  findings: unknown[];
}
interface ClassData {
  schemaVersion: number;
  classes: Record<
    string,
    {
      serviceCapabilities: string[];
      spendClass: string;
      owningStation: { kind: string; station?: string };
      routedByPrice: boolean;
      launchProviders: string[];
      requiredCapabilities: string[];
    }
  >;
  findings: unknown[];
}
interface RolesData {
  schemaVersion: number;
  roles: Record<string, { scope: string; grantableAtLaunch: boolean; purpose: string }>;
  actions: Record<string, { grants: Record<string, string>; browserOnly: boolean; passkey: boolean }>;
  exclusions: { role: string; excludes: string[]; scope: string }[];
  findings: unknown[];
}
interface CommonDefinitions {
  $defs: Record<string, { enum?: string[] }>;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function need<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`missing ${what}`);
  return value;
}

function sorted(values: string[]): string[] {
  return [...values].sort();
}

function commonEnum(name: string): string[] {
  const common = readJson(COMMON) as CommonDefinitions;
  const defs = common.$defs;
  return [...need(defs[name]?.enum, `common enum ${name}`)];
}

runFixtureDirectory(STATUS_SCHEMA);
runFixtureDirectory(REFUSALS_SCHEMA);
runFixtureDirectory(CLASSES_SCHEMA);
runFixtureDirectory(ROLES_SCHEMA);

describe("A1 key sets equal the common enums exactly", () => {
  test("28 status reasons", () => {
    const data = readJson(STATUS_DATA) as StatusData;
    expect(commonEnum("statusReasonCode")).toHaveLength(28);
    expect(sorted(Object.keys(data.reasons))).toEqual(sorted(commonEnum("statusReasonCode")));
  });

  test("16 refusals", () => {
    const data = readJson(REFUSALS_DATA) as RefusalData;
    expect(commonEnum("refusalCode")).toHaveLength(16);
    expect(sorted(Object.keys(data.refusals))).toEqual(sorted(commonEnum("refusalCode")));
  });

  test("17 operation classes", () => {
    const data = readJson(CLASSES_DATA) as ClassData;
    expect(commonEnum("operationClass")).toHaveLength(17);
    expect(sorted(Object.keys(data.classes))).toEqual(sorted(commonEnum("operationClass")));
  });

  test("7 roles", () => {
    const data = readJson(ROLES_DATA) as RolesData;
    expect(commonEnum("role")).toHaveLength(7);
    expect(sorted(Object.keys(data.roles))).toEqual(sorted(commonEnum("role")));
  });

  test("every role has a grant on every action, including shared asset actions", () => {
    const data = readJson(ROLES_DATA) as RolesData;
    expect(sorted(Object.keys(data.actions))).toEqual(sorted(ACTIONS));
    for (const action of ACTIONS) {
      expect(sorted(Object.keys(need(data.actions[action], action).grants))).toEqual(sorted(commonEnum("role")));
    }
  });
});

describe("A1 facts the spec states", () => {
  test("upstream_not_passed maps to pending and stale", () => {
    const data = readJson(STATUS_DATA) as StatusData;
    expect(need(data.reasons["upstream_not_passed"], "upstream_not_passed").statuses).toEqual(["pending", "stale"]);
  });

  test("gate-instrument is not routed by price, and change-interpretation is routed by price on gemini and openai (L76)", () => {
    const data = readJson(CLASSES_DATA) as ClassData;
    expect(need(data.classes["gate-instrument"], "gate-instrument").routedByPrice).toBe(false);
    expect(need(data.classes["change-interpretation"], "change-interpretation").routedByPrice).toBe(true);
    expect(need(data.classes["change-interpretation"], "change-interpretation").launchProviders).toEqual(["gemini", "openai"]);
  });

  test("editing, 3D and reading classes are owned by the requesting station", () => {
    const data = readJson(CLASSES_DATA) as ClassData;
    const requesting = Object.entries(data.classes)
      .filter(([, record]) => record.owningStation.kind === "requesting")
      .map(([name]) => name);
    expect(sorted(requesting)).toEqual(["agent-authoring", "change-interpretation", "gate-instrument", "model-3d", "model-review", "shot-edit", "still-edit"]);
  });

  test("the screener exclusion names the owner and the approver", () => {
    const data = readJson(ROLES_DATA) as RolesData;
    expect(data.exclusions).toEqual([{ role: "screener", excludes: ["owner", "approver"], scope: "production" }]);
  });

  test("sensitive browser actions require a passkey", () => {
    const data = readJson(ROLES_DATA) as RolesData;
    for (const action of ["write_provider_key", "change_budget_or_cap", "decide_approval", "decide_screening", "withdraw_rights_grant"]) {
      const record = need(data.actions[action], action);
      expect({ action, browserOnly: record.browserOnly, passkey: record.passkey }).toEqual({ action, browserOnly: true, passkey: true });
    }
  });

  test("shared asset actions keep their scoped grants and withdrawal requires a passkey", () => {
    const actions = (readJson(ROLES_DATA) as RolesData).actions;
    expect(actions["read_shared_assets"]).toEqual({
      grants: { owner: "yes", approver: "bound_material", screener: "bound_material", delegate: "bound_material", director: "bound_material", editor: "bound_material", agent: "bound_material" },
      browserOnly: false,
      passkey: false,
    });
    expect(actions["edit_shared_assets"]).toEqual({
      grants: { owner: "yes", approver: "no", screener: "no", delegate: "no", director: "no", editor: "no", agent: "proposes" },
      browserOnly: false,
      passkey: false,
    });
    expect(actions["withdraw_rights_grant"]).toEqual({
      grants: { owner: "yes", approver: "no", screener: "no", delegate: "no", director: "no", editor: "no", agent: "no" },
      browserOnly: true,
      passkey: true,
    });
  });
});

describe("A1 inline mutations, each one a single rule", () => {
  test("a status listed twice is rejected by uniqueItems", () => {
    const value = clone(readJson(STATUS_DATA) as StatusData);
    need(value.reasons["upstream_not_passed"], "upstream_not_passed").statuses = ["pending", "pending"];
    expectRejected(schemaIdOf(STATUS_SCHEMA), value, { instancePath: "/reasons/upstream_not_passed/statuses", keyword: "uniqueItems" });
  });

  test("an unknown reason code is rejected by propertyNames", () => {
    const value = clone(readJson(STATUS_DATA) as StatusData);
    value.reasons["made_up"] = need(value.reasons["not_started"], "not_started");
    expectRejected(schemaIdOf(STATUS_SCHEMA), value, { instancePath: "/reasons", keyword: "propertyNames" });
  });

  test("a missing reason code is rejected by required", () => {
    const value = clone(readJson(STATUS_DATA) as StatusData);
    delete value.reasons["gate_failed"];
    expectRejected(schemaIdOf(STATUS_SCHEMA), value, { instancePath: "/reasons", keyword: "required" });
  });

  test("an unknown refusal code is rejected by propertyNames", () => {
    const value = clone(readJson(REFUSALS_DATA) as RefusalData);
    value.refusals["made_up"] = need(value.refusals["expired"], "expired");
    expectRejected(schemaIdOf(REFUSALS_SCHEMA), value, { instancePath: "/refusals", keyword: "propertyNames" });
  });

  test("a refusal with no detection is rejected by minItems", () => {
    const value = clone(readJson(REFUSALS_DATA) as RefusalData);
    need(value.refusals["unsupported"], "unsupported").detectedBy = [];
    expectRejected(schemaIdOf(REFUSALS_SCHEMA), value, { instancePath: "/refusals/unsupported/detectedBy", keyword: "minItems" });
  });

  test("an interpreter detection that carries a server validation number is rejected by the if/then rule", () => {
    const value = clone(readJson(REFUSALS_DATA) as RefusalData);
    need(need(value.refusals["unsupported"], "unsupported").detectedBy[0], "unsupported detection").serverValidation = 2;
    expectRejected(schemaIdOf(REFUSALS_SCHEMA), value, { instancePath: "/refusals/unsupported/detectedBy/0", keyword: "if" });
  });

  test("a server validation number outside 1 to 8 is rejected by maximum", () => {
    const value = clone(readJson(REFUSALS_DATA) as RefusalData);
    need(need(value.refusals["canon_conflict"], "canon_conflict").detectedBy[0], "canon detection").serverValidation = 0;
    expectRejected(schemaIdOf(REFUSALS_SCHEMA), value, { instancePath: "/refusals/canon_conflict/detectedBy/0/serverValidation", keyword: "minimum" });
  });

  test("an unknown service capability is rejected by enum", () => {
    const value = clone(readJson(CLASSES_DATA) as ClassData);
    need(value.classes["poc-study"], "poc-study").serviceCapabilities = ["picture"];
    expectRejected(schemaIdOf(CLASSES_SCHEMA), value, { instancePath: "/classes/poc-study/serviceCapabilities/0", keyword: "enum" });
  });

  test("classes cannot require text-only video or 3D generation", () => {
    for (const capability of ["textToVideo", "textTo3d"]) {
      const value = clone(readJson(CLASSES_DATA) as ClassData);
      need(value.classes["shot-video"], "shot-video").requiredCapabilities = [capability];
      expectRejected(schemaIdOf(CLASSES_SCHEMA), value, { instancePath: "/classes/shot-video/requiredCapabilities/0", keyword: "not" });
    }
  });

  test("a fixed owning station that is not a creative station is rejected by enum", () => {
    const value = clone(readJson(CLASSES_DATA) as ClassData);
    need(value.classes["poc-study"], "poc-study").owningStation = { kind: "fixed", station: "poc" };
    expectRejected(schemaIdOf(CLASSES_SCHEMA), value, { instancePath: "/classes/poc-study/owningStation/station", keyword: "enum" });
  });

  test("a fixed owning station with no station is rejected by oneOf", () => {
    const value = clone(readJson(CLASSES_DATA) as ClassData);
    need(value.classes["poc-study"], "poc-study").owningStation = { kind: "fixed" };
    expectRejected(schemaIdOf(CLASSES_SCHEMA), value, { instancePath: "/classes/poc-study/owningStation", keyword: "oneOf" });
  });

  test("a launch provider listed twice is rejected by uniqueItems", () => {
    const value = clone(readJson(CLASSES_DATA) as ClassData);
    need(value.classes["board-study"], "board-study").launchProviders = ["fal", "fal"];
    expectRejected(schemaIdOf(CLASSES_SCHEMA), value, { instancePath: "/classes/board-study/launchProviders", keyword: "uniqueItems" });
  });

  test("a grant outside the vocabulary is rejected by enum", () => {
    const value = clone(readJson(ROLES_DATA) as RolesData);
    need(value.actions["comment"], "comment").grants["owner"] = "maybe";
    expectRejected(schemaIdOf(ROLES_SCHEMA), value, { instancePath: "/actions/comment/grants/owner", keyword: "enum" });
  });

  test("a grant set missing one role is rejected by required", () => {
    const value = clone(readJson(ROLES_DATA) as RolesData);
    delete need(value.actions["comment"], "comment").grants["agent"];
    expectRejected(schemaIdOf(ROLES_SCHEMA), value, { instancePath: "/actions/comment/grants", keyword: "required" });
  });

  test("a role repeated in an exclusion is rejected by uniqueItems", () => {
    const value = clone(readJson(ROLES_DATA) as RolesData);
    need(value.exclusions[0], "exclusion").excludes = ["owner", "owner"];
    expectRejected(schemaIdOf(ROLES_SCHEMA), value, { instancePath: "/exclusions/0/excludes", keyword: "uniqueItems" });
  });

  test("an unknown role is rejected by propertyNames", () => {
    const value = clone(readJson(ROLES_DATA) as RolesData);
    value.roles["made_up"] = need(value.roles["owner"], "owner");
    expectRejected(schemaIdOf(ROLES_SCHEMA), value, { instancePath: "/roles", keyword: "propertyNames" });
  });

  test("a missing action is rejected by required", () => {
    const value = clone(readJson(ROLES_DATA) as RolesData);
    delete value.actions["import_production"];
    expectRejected(schemaIdOf(ROLES_SCHEMA), value, { instancePath: "/actions", keyword: "required" });
  });
});
