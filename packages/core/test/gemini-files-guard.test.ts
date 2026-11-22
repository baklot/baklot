import { describe, expect, test } from "bun:test";
import { geminiFilesRequest, SpendRefused, withHostedExecution, type ArmFreeSend, type FetchImpl, type GeminiFilesOperation } from "../src/spend-authority.ts";

const ORIGIN = "https://generativelanguage.googleapis.com";
const KEY = "test-key-never-log";
const arm = (authorize: () => Promise<void> = async () => { }): ArmFreeSend => async () => ({ authorize, signal: () => AbortSignal.timeout(30_000), complete: async () => { } });

describe("Gemini Files free-operation guard", () => {
 test("only start, finalize, file-state and delete pass with the key in a header and redirects disabled", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const fake: FetchImpl = async (url, init) => { calls.push({ url: String(url), init: init! }); return new Response("{}", { status: 200 }); };
  let checks = 0;
  const check = async () => { checks++; };
  await withHostedExecution(async () => {
   await geminiFilesRequest({ kind: "start", bytes: 3, mediaType: "video/mp4" }, KEY, arm(check), check, fake);
   await geminiFilesRequest({ kind: "upload", uploadUrl: `${ORIGIN}/upload/v1beta/files?upload_id=test%2Ftoken%3D&upload_protocol=resumable`, bytes: new Uint8Array([1, 2, 3]) }, KEY, arm(check), check, fake);
   await geminiFilesRequest({ kind: "get", name: "files/file-1" }, KEY, arm(check), check, fake);
   await geminiFilesRequest({ kind: "delete", name: "files/file-1" }, KEY, arm(check), check, fake);
  });
  expect(calls.map(({ url, init }) => [init.method, new URL(url).pathname])).toEqual([["POST", "/upload/v1beta/files"], ["POST", "/upload/v1beta/files"], ["GET", "/v1beta/files/file-1"], ["DELETE", "/v1beta/files/file-1"]]);
  expect(new URL(calls[1]!.url).searchParams.get("upload_id")).toBe("test/token=");
  expect(checks).toBe(8);
  for (const { url, init } of calls) {
   expect(init.redirect).toBe("error");
   expect(new Headers(init.headers).get("x-goog-api-key")).toBe(KEY);
   expect(url).not.toContain(KEY);
  }
 });

 test("a generate path, other hosts, file listing, non-file paths and query credentials are refused without a request", async () => {
  let calls = 0;
  const fake: FetchImpl = async () => { calls++; return new Response(null); };
  const invalid: GeminiFilesOperation[] = [
   { kind: "upload", uploadUrl: `${ORIGIN}/v1beta/models/test:generateContent`, bytes: new Uint8Array([1]) },
   { kind: "upload", uploadUrl: "https://example.com/upload/v1beta/files?upload_id=test", bytes: new Uint8Array([1]) },
   { kind: "upload", uploadUrl: `${ORIGIN}/upload/v1beta/files?key=secret`, bytes: new Uint8Array([1]) },
   { kind: "upload", uploadUrl: `${ORIGIN}/upload/v1beta/files/other/path`, bytes: new Uint8Array([1]) },
   { kind: "get", name: "files" },
   { kind: "delete", name: "files/../models" },
   { kind: "start", mediaType: "application/json", bytes: 2 },
   { kind: "patch", name: "files/file-1" } as unknown as GeminiFilesOperation,
  ];
  for (const operation of invalid) {
   await expect(withHostedExecution(() => geminiFilesRequest(operation, KEY, arm(), async () => { }, fake))).rejects.toBeInstanceOf(SpendRefused);
  }
  await expect(geminiFilesRequest({ kind: "get", name: "files/file-1" }, KEY, arm(), async () => { }, fake)).rejects.toBeInstanceOf(SpendRefused);
  expect(calls).toBe(0);
 });

 test("authorization lost after finalize never causes an unguarded DELETE", async () => {
  const methods: string[] = [];
  const fake: FetchImpl = async (_url, init) => {
   methods.push(init?.method ?? "GET");
   return new Response(JSON.stringify({ file: { name: "files/file-1" } }), { status: 200 });
  };
  let checks = 0;
  const moved = async () => { if (++checks === 2) throw new Error("lease moved"); };
  await expect(withHostedExecution(() => geminiFilesRequest({ kind: "upload", uploadUrl: `${ORIGIN}/upload/v1beta/files?upload_id=test`, bytes: new Uint8Array([1]) }, KEY, arm(moved), moved, fake))).rejects.toThrow("lease moved");
  expect(methods).toEqual(["POST"]);
 });

 test("refusal at the wire edge sends no request", async () => {
  let requests = 0;
  const fake: FetchImpl = async () => { requests++; return new Response(null); };
  await expect(withHostedExecution(() => geminiFilesRequest({ kind: "delete", name: "files/file-1" }, KEY, arm(async () => { throw new Error("hold"); }), async () => { }, fake))).rejects.toThrow("hold");
  expect(requests).toBe(0);
 });
});
