import { describe, expect, test } from "bun:test";
import { deliveryWorkHeadSchema, deliveryWorkId, deliveryWorkSchema } from "../../src/studio/delivery-work.ts";
import { deliveryLinkHeadSchema } from "../../src/studio/delivery-link.ts";
import { readJson } from "./harness.ts";

const valid = readJson("contracts/studio/delivery-work/valid-masters.json") as Record<string, unknown>;
describe("delivery work invariants", () => {
 test("identity uses canonical array and changes on every input", () => {
  const digest = `sha256:${"1".repeat(64)}`;
  const id = deliveryWorkId("production-1", "masters", digest, 1);
  expect(id).toMatch(/^dw_[0-9a-f]{64}$/);
  expect(id).not.toBe(deliveryWorkId("production-1", "masters", digest, 2));
  expect(id).not.toBe(deliveryWorkId("production-1", "package", digest, 1));
  expect(id).toBe(deliveryWorkId("production-1", "masters", digest, 1, null));
  expect(id).not.toBe(deliveryWorkId("production-1", "masters", digest, 1, "epoch-1"));
  expect(deliveryWorkId("production-1", "masters", digest, 1, "epoch-1")).not.toBe(deliveryWorkId("production-1", "masters", digest, 1, "epoch-2"));
 });
 test("launch outcome is optional for older records and accepts only booleans", () => {
  expect(deliveryWorkSchema.safeParse({ ...valid, launchAccepted: false }).success).toBe(true);
  const { launchAccepted: _launchAccepted, ...legacy } = valid;
  expect(deliveryWorkSchema.safeParse(legacy).success).toBe(true);
  expect(deliveryWorkSchema.safeParse({ ...valid, launchAccepted: "false" }).success).toBe(false);
 });
 test("resume provenance is accepted while unknown provenance is rejected", () => {
  const startedBy = valid.startedBy as Record<string, unknown>;
  expect(deliveryWorkSchema.safeParse(readJson("contracts/studio/delivery-work/valid-resume.json")).success).toBe(true);
  expect(deliveryWorkSchema.safeParse({ ...valid, startedBy: { ...startedBy, kind: "resume", id: "hold-1" } }).success).toBe(true);
  expect(deliveryWorkSchema.safeParse({ ...valid, startedBy: { ...startedBy, kind: "unknown", id: "hold-1" } }).success).toBe(false);
 });
 test("epoch is optional on older records and accepts a string or null", () => {
  expect(deliveryWorkSchema.safeParse(valid).success).toBe(true);
  expect(deliveryWorkSchema.safeParse({ ...valid, epoch: null }).success).toBe(true);
  expect(deliveryWorkSchema.safeParse({ ...valid, epoch: "epoch-1" }).success).toBe(true);
  expect(deliveryWorkSchema.safeParse({ ...valid, epoch: 42 }).success).toBe(false);
 });
 test("finished requires outputs and no failure, failed requires failure", () => {
  expect(deliveryWorkSchema.safeParse({ ...valid, outputs: null }).success).toBe(false);
  expect(deliveryWorkSchema.safeParse({ ...valid, failure: { code: "program_missing", detail: "missing", deliverableId: null } }).success).toBe(false);
  expect(deliveryWorkSchema.safeParse({ ...valid, state: "failed", failure: null }).success).toBe(false);
 });
 test("heads reject invalid ids and oversized work lists", () => {
  expect(deliveryWorkHeadSchema.safeParse({ format: "studio-delivery-work-head-v1", workIds: Array(2001).fill(`dw_${"1".repeat(64)}`), latest: { masters: null, package: null, export: null } }).success).toBe(false);
  expect(deliveryLinkHeadSchema.safeParse({ format: "studio-delivery-links-head-v1", linkIds: ["invalid"] }).success).toBe(false);
 });
});
