import { describe, expect, test } from "bun:test";
import { DELIVERY_LINK_SCHEMA_SHA256, deliveryLinkFileKeySchema, deliveryLinkHeadSchema, deliveryLinkSchema, validateDeliveryLink } from "../../src/studio/delivery-link.ts";
import { DELIVERY_WORK_SCHEMA_SHA256, validateDeliveryWork } from "../../src/studio/delivery-work.ts";
import { readJson } from "./harness";
import { runMirrorAgreement, zodMirror } from "./mirror-agreement";

runMirrorAgreement("contracts/studio/delivery-link.schema.json", zodMirror(validateDeliveryLink), DELIVERY_LINK_SCHEMA_SHA256);
runMirrorAgreement("contracts/studio/delivery-work.schema.json", zodMirror(validateDeliveryWork), DELIVERY_WORK_SCHEMA_SHA256);

describe("delivery link refinements", () => {
  const master = () => deliveryLinkSchema.parse(readJson("contracts/studio/delivery-link/valid-master.json"));
  const exported = () => deliveryLinkSchema.parse(readJson("contracts/studio/delivery-link/valid-export.json"));
  test("a record names exactly one of a release and an export", () => {
    expect(validateDeliveryLink(master()).valid).toBe(true);
    expect(validateDeliveryLink(exported()).valid).toBe(true);
    expect(validateDeliveryLink({ ...master(), release: null }).valid).toBe(false);
    expect(validateDeliveryLink({ ...exported(), release: master().release }).valid).toBe(false);
  });
  test("an export key and an export go together", () => {
    expect(validateDeliveryLink({ ...exported(), export: null, release: master().release }).valid).toBe(false);
    expect(validateDeliveryLink({ ...master(), release: null, export: exported().export }).valid).toBe(false);
  });
  test("a stopped link says when and by whom, and a live one says null", () => {
    const stopped = deliveryLinkSchema.parse(readJson("contracts/studio/delivery-link/valid-revoked.json"));
    expect(stopped.revoked).toEqual({ at: "2026-01-01T00:30:00Z", by: { kind: "person", accountId: "person-1" } });
    expect(master().revoked).toBeNull();
    const withoutRevoked: Record<string, unknown> = { ...master() };
    delete withoutRevoked.revoked;
    expect(validateDeliveryLink(withoutRevoked).valid).toBe(false);
  });
  test("the file key grammar", () => {
    const work = `dw_${"0".repeat(64)}`;
    for (const key of ["master:main", "captions:main", "transcript:sound-1", "chapters:a.b_c", "handoff", `export:${work}`]) expect(deliveryLinkFileKeySchema.safeParse(key).success).toBe(true);
    for (const key of ["", "master", "master:", "master:-a", "master:a b", "handoff:main", "export:1", `export:${work}x`, "https://example.org", "Master:main", "master/main"]) expect(deliveryLinkFileKeySchema.safeParse(key).success).toBe(false);
  });
  test("the head holds at most 2000 links", () => {
    const linkIds = (count: number) => Array.from({ length: count }, (_, index) => `link_${index.toString(16).padStart(24, "0")}`);
    expect(deliveryLinkHeadSchema.safeParse({ format: "studio-delivery-links-head-v1", linkIds: linkIds(2000) }).success).toBe(true);
    expect(deliveryLinkHeadSchema.safeParse({ format: "studio-delivery-links-head-v1", linkIds: linkIds(2001) }).success).toBe(false);
  });
});
