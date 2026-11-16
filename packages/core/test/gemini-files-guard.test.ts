import { describe, expect, spyOn, test } from "bun:test";
import { geminiFilesRequest, SpendRefused, withHostedExecution, type FetchImpl, type GeminiFilesOperation } from "../src/spend-authority.ts";

const ORIGIN = "https://generativelanguage.googleapis.com";
const KEY = "test-key-never-log";
const authorize = async () => {};

describe("Gemini Files free-operation guard", () => {
 test("only start, finalize, file-state and delete pass with the key in a header and redirects disabled", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const fake: FetchImpl = async (url, init) => { calls.push({ url: String(url), init: init! }); return new Response("{}", { status: 200 }); };
  let checks = 0;
  const check = async () => { checks++; };
  await withHostedExecution(async () => {
   await geminiFilesRequest({ kind: "start", bytes: 3, mediaType: "video/mp4" }, KEY, check, fake);
   await geminiFilesRequest({ kind: "upload", uploadUrl: `${ORIGIN}/upload/v1beta/files?upload_id=test%2Ftoken%3D&upload_protocol=resumable`, bytes: new Uint8Array([1, 2, 3]) }, KEY, check, fake);
   await geminiFilesRequest({ kind: "get", name: "files/file-1" }, KEY, check, fake);
   await geminiFilesRequest({ kind: "delete", name: "files/file-1" }, KEY, check, fake);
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
   await expect(withHostedExecution(() => geminiFilesRequest(operation, KEY, authorize, fake))).rejects.toBeInstanceOf(SpendRefused);
  }
  await expect(geminiFilesRequest({ kind: "get", name: "files/file-1" }, KEY, authorize, fake)).rejects.toBeInstanceOf(SpendRefused);
  expect(calls).toBe(0);
 });

 test("if authority changes after upload, the created resource is deleted before the refusal", async () => {
  const methods: string[] = [];
  const fake: FetchImpl = async (_url, init) => {
   methods.push(init?.method ?? "GET");
   return init?.method === "DELETE" ? new Response("{}", { status: 200 }) : new Response(JSON.stringify({ file: { name: "files/file-1" } }), { status: 200 });
  };
  let checks = 0;
  const moved = async () => { if (++checks === 2) throw new Error("lease moved"); };
  await expect(withHostedExecution(() => geminiFilesRequest({ kind: "upload", uploadUrl: `${ORIGIN}/upload/v1beta/files?upload_id=test`, bytes: new Uint8Array([1]) }, KEY, moved, fake))).rejects.toThrow("lease moved");
  expect(methods).toEqual(["POST", "DELETE"]);
 });

 test("a failed cleanup cannot replace an upload authorization failure", async () => {
  const methods: string[] = [];
  const fake: FetchImpl = async (_url, init) => {
   methods.push(init?.method ?? "GET");
   return init?.method === "DELETE" ? new Response(null, { status: 500 }) : new Response(JSON.stringify({ file: { name: "files/file-1" } }), { status: 200 });
  };
  let checks = 0;
  const moved = async () => { if (++checks === 2) throw new Error("lease moved"); };
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  try {
   await expect(withHostedExecution(() => geminiFilesRequest({ kind: "upload", uploadUrl: `${ORIGIN}/upload/v1beta/files?upload_id=test`, bytes: new Uint8Array([1]) }, KEY, moved, fake))).rejects.toThrow("lease moved");
   expect(methods).toEqual(["POST", "DELETE"]);
   expect(warning.mock.calls).toEqual([[JSON.stringify({ event: "studio_model_file_cleanup_failed", count: 1 })]]);
   expect(JSON.stringify(warning.mock.calls)).not.toContain(KEY);
  } finally { warning.mockRestore(); }
 });
});
