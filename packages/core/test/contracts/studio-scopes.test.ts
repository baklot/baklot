import { describe, expect, test } from "bun:test";
import { STUDIO_SCOPES_SCHEMA_SHA256, validateStudioScopes, type StudioScopes } from "../../src/studio/scopes.ts";
import { readJson, validatorFor } from "./harness.ts";
import { runMirrorAgreement, zodMirror } from "./mirror-agreement.ts";

runMirrorAgreement("contracts/studio/scopes.schema.json", zodMirror(validateStudioScopes), STUDIO_SCOPES_SCHEMA_SHA256);

const fixture = (): StudioScopes => structuredClone(readJson("contracts/studio/scopes/valid-agency.json") as StudioScopes);

describe("scope mirror cross-record invariants", () => {
 test("rejects duplicate ids and client names regardless of case", () => {
  const scopes = fixture();
  scopes.clients.push({ ...scopes.clients[0]!, clientId: "c_bbbbbbbbbbbbbbbbbbbbbbbbbb", name: "tellgarrow lamps" });
  expect(validateStudioScopes(scopes).valid).toBe(false);
  scopes.clients[1]!.name = "Another client";
  scopes.clients[1]!.clientId = scopes.clients[0]!.clientId;
  expect(validateStudioScopes(scopes).valid).toBe(false);
 });

 test("rejects duplicate series ids and titles within a client, but permits titles across clients", () => {
  const scopes = fixture();
  scopes.series.push({ ...scopes.series[0]!, seriesId: "another-series", title: "desk lamp study" });
  expect(validateStudioScopes(scopes).valid).toBe(false);
  scopes.series[1]!.clientId = "own";
  expect(validateStudioScopes(scopes).valid).toBe(true);
  scopes.series[1]!.seriesId = scopes.series[0]!.seriesId;
  expect(validateStudioScopes(scopes).valid).toBe(false);
 });

 test("rejects missing clients, missing series, and series attached to a different client", () => {
  const scopes = fixture();
  scopes.series[0]!.clientId = "c_bbbbbbbbbbbbbbbbbbbbbbbbbb";
  expect(validateStudioScopes(scopes).valid).toBe(false);
  scopes.series[0]!.clientId = "own";
  expect(validateStudioScopes(scopes).valid).toBe(false);
  scopes.placements[0]!.seriesId = "unknown";
  expect(validateStudioScopes(scopes).valid).toBe(false);
  scopes.placements[0]!.seriesId = null;
  scopes.placements[0]!.clientId = "c_bbbbbbbbbbbbbbbbbbbbbbbbbb";
  expect(validateStudioScopes(scopes).valid).toBe(false);
 });

 test("rejects repeated productions and out-of-order placements", () => {
  const scopes = fixture();
  scopes.placements.push({ ...scopes.placements[0]! });
  expect(validateStudioScopes(scopes).valid).toBe(false);
  scopes.placements[1]!.productionId = "studio-aaa";
  expect(validateStudioScopes(scopes).valid).toBe(false);
  scopes.placements.reverse();
  expect(validateStudioScopes(scopes).valid).toBe(true);
 });

 test("schema and mirror agree on client whitespace and Unicode length", () => {
  const schema = validatorFor("https://backlot.local/contracts/studio/scopes.schema.json");
  const scopes = fixture();
  for (const name of [" Name", "Name ", "Name\n", " ", "😀".repeat(121)]) {
   scopes.clients[0]!.name = name;
   expect(schema(scopes)).toBe(false);
   expect(validateStudioScopes(scopes).valid).toBe(false);
  }
  scopes.clients[0]!.name = "😀".repeat(120);
  expect(schema(scopes)).toBe(true);
  expect(validateStudioScopes(scopes).valid).toBe(true);
 });
});
