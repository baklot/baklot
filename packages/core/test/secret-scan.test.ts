import { describe, expect, test } from "bun:test";
import { responseContainsCredential } from "../src/secret-scan.ts";

const KEY = "kie-private-credential-for-test";
const escaped = `\\u006b${KEY.slice(1)}`;

describe("provider response credential scanner", () => {
  test("detects literal credentials in raw non-JSON text and raw bytes", () => {
    expect(responseContainsCredential(`provider reflected ${KEY}`, KEY)).toBe(true);
    expect(responseContainsCredential(new TextEncoder().encode(`provider reflected ${KEY}`), KEY)).toBe(true);
    expect(responseContainsCredential("provider failed", KEY)).toBe(false);
    expect(responseContainsCredential(new TextEncoder().encode("provider failed"), KEY)).toBe(false);
    expect(responseContainsCredential(`malformed: "${escaped}`, KEY)).toBe(true);
    expect(responseContainsCredential(new TextEncoder().encode(`malformed: "${escaped}`), KEY)).toBe(true);
  });

  test("detects escapes in a decoded value, a decoded property name and an array", () => {
    expect(responseContainsCredential(`{"error":"${escaped}"}`, KEY)).toBe(true);
    expect(responseContainsCredential(`{"error":{"${escaped}":"present"}}`, KEY)).toBe(true);
    expect(responseContainsCredential(`{"items":[{"error":"${escaped}"}]}`, KEY)).toBe(true);
    expect(responseContainsCredential(`{"error":"kie\\/private-key"}`, "kie/private-key")).toBe(true);
    expect(responseContainsCredential(`{"error":"${KEY.slice(0, 5)}\\u0072${KEY.slice(6)}"}`, KEY)).toBe(true);
  });

  test("detects nested JSON encoded in string values", () => {
    const inner = `{"resultUrls":["https://example.test/movie"],"note":"${escaped}"}`;
    const body = JSON.stringify({ data: { resultJson: inner } });
    expect(body).not.toContain(KEY);
    expect(responseContainsCredential(body, KEY)).toBe(true);
    expect(responseContainsCredential(JSON.stringify({ outer: body }), KEY)).toBe(true);
  });

  test("detects percent-encoded credentials in URLs and nested result JSON", () => {
    const url = `https://cdn.example/media?token=%6b${KEY.slice(1)}`;
    expect(url).not.toContain(KEY);
    expect(responseContainsCredential(url, KEY)).toBe(true);
    expect(responseContainsCredential(JSON.stringify({ resultJson: JSON.stringify({ resultUrls: [url] }) }), KEY)).toBe(true);
    expect(responseContainsCredential("https://cdn.example/media?token=safe%2Fvalue", KEY)).toBe(false);
  });

  test("walks deep JSON without recursive stack overflow", () => {
    const body = `${'{"a":'.repeat(5000)}"${escaped}"${'}'.repeat(5000)}`;
    expect(responseContainsCredential(body, KEY)).toBe(true);
    expect(responseContainsCredential(`${'{"a":'.repeat(5000)}"safe"${'}'.repeat(5000)}`, KEY)).toBe(false);
  });

  test("inspects UTF-8 JSON bytes including a BOM and escaped surrogate pairs", () => {
    const body = new TextEncoder().encode('\ufeff  {"msg":"\\ud800\\udf48secret"}');
    expect(responseContainsCredential(body, "\ud800\udf48secret")).toBe(true);
    expect(responseContainsCredential(body, KEY)).toBe(false);
  });

  test("accepts safe JSON, ordinary strings and malformed non-JSON without changing the source", () => {
    const body = '{"data":{"resultJson":"{\\\"resultUrls\\\":[\\\"https://cdn.example/safe.mp4\\\"]}"},"note":"{not JSON"}';
    const original = new TextEncoder().encode(body);
    expect(responseContainsCredential(body, KEY)).toBe(false);
    expect(responseContainsCredential(original, KEY)).toBe(false);
    expect(new TextDecoder().decode(original)).toBe(body);
    expect(responseContainsCredential('{"broken":', KEY)).toBe(false);
  });

  test("checks binary media without decoding or copying it as JSON", () => {
    const bytes = new Uint8Array([0, 1, ...new TextEncoder().encode(KEY), 0]);
    expect(responseContainsCredential(bytes, KEY)).toBe(true);
    expect(responseContainsCredential(new Uint8Array([0, 1, 2, 3]), KEY)).toBe(false);
    const view = bytes.subarray(2, bytes.length - 1);
    expect(responseContainsCredential(view, KEY)).toBe(true);
  });

  test("fails closed for an absent credential or oversized JSON-shaped bytes", () => {
    expect(responseContainsCredential("any body", "")).toBe(true);
    const oversized = new Uint8Array(1024 * 1024 + 1);
    oversized[0] = 0x7b;
    expect(responseContainsCredential(oversized, KEY)).toBe(true);
  });
});
