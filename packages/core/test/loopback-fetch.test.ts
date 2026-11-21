import { describe, expect, test } from "bun:test";
import { bindLoopbackFetch } from "./loopback-fetch.ts";

describe("bound deterministic loopback transport", () => {
 test("forwards the exact request bytes, headers and query without changing the global guard", async () => {
  const requests: { path: string; search: string; header: string | null; bytes: number[] }[] = [];
  const server = Bun.serve({
   hostname: "127.0.0.1", port: 0, async fetch(request) {
    const url = new URL(request.url);
    requests.push({ path: url.pathname, search: url.search, header: request.headers.get("x-proof"), bytes: [...new Uint8Array(await request.arrayBuffer())] });
    return new Response("ok");
   }
  });
  try {
   const globalGuard = globalThis.fetch;
   const bound = bindLoopbackFetch("https://api.openai.com", server.url);
   expect(globalThis.fetch).toBe(globalGuard);
   if ((globalThis as Record<string, unknown>)["__BACKLOT_DETERMINISTIC_FETCH_GUARD__"]) {
    expect(() => globalThis.fetch("https://example.invalid/")).toThrow("Network access prohibited");
   }
   const bytes = new Uint8Array([0, 1, 127, 128, 255]);
   const request = new Request("https://api.openai.com//input_tokens?value=a%2Fb", { method: "POST", headers: { "x-proof": "exact" }, body: bytes });
   const response = await bound(request, { proxy: "http://127.0.0.1:1" } as RequestInit & { proxy: string });
   expect(await response.text()).toBe("ok");
   expect(requests).toEqual([{ path: "//input_tokens", search: "?value=a%2Fb", header: "exact", bytes: [...bytes] }]);
   expect(globalThis.fetch).toBe(globalGuard);
  } finally { server.stop(true); }
 });

 test("rejects other hosts and loopback origins and never follows a redirect", async () => {
  const requests: string[] = [];
  const server = Bun.serve({
   hostname: "127.0.0.1", port: 0, fetch(request) {
    const path = new URL(request.url).pathname;
    requests.push(path);
    return path === "/redirect" ? new Response(null, { status: 302, headers: { location: "/redirect-target" } }) : new Response("unexpected");
   }
  });
  try {
   expect(() => bindLoopbackFetch("https://api.openai.com/path", server.url)).toThrow("invalid fake vendor origin");
   expect(() => bindLoopbackFetch("https://other.invalid", server.url)).toThrow("invalid fake vendor origin");
   expect(() => bindLoopbackFetch("https://api.openai.com", "http://localhost:1/")).toThrow("invalid loopback test origin");
   expect(() => bindLoopbackFetch("https://api.openai.com", "http://127.0.0.1:1/not-an-origin")).toThrow("invalid loopback test origin");
   const bound = bindLoopbackFetch("https://api.openai.com", server.url);
   expect(() => bound("http://api.openai.com/v1/responses")).toThrow("unexpected fake vendor origin");
   expect(() => bound("https://user:secret@api.openai.com/v1/responses")).toThrow("unexpected fake vendor origin");
   expect(() => bound("https://api.openai.com/v1/responses#fragment")).toThrow("unexpected fake vendor origin");
   expect(() => bound(server.url)).toThrow("unexpected fake vendor origin");
   expect(() => bound("https://generativelanguage.googleapis.com/v1beta/files")).toThrow("unexpected fake vendor origin");
   expect(() => bound("https://api.openai.com:444/v1/responses")).toThrow("unexpected fake vendor origin");
   expect(requests).toEqual([]);
   await expect(bound("https://api.openai.com/redirect", { redirect: "follow" })).rejects.toThrow();
   expect(requests).toEqual(["/redirect"]);
  } finally { server.stop(true); }
 });

 test("propagates aborts without retrying the socket request", async () => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let requests = 0;
  const server = Bun.serve({
   hostname: "127.0.0.1", port: 0, async fetch() {
    requests++;
    entered.resolve();
    await release.promise;
    return new Response("late");
   }
  });
  try {
   const bound = bindLoopbackFetch("https://api.openai.com", server.url);
   const controller = new AbortController();
   const request = new Request("https://api.openai.com/blocked", { signal: controller.signal });
   const pending = bound(request);
   await Promise.race([entered.promise, pending.then(() => { throw new Error("request did not reach loopback"); })]);
   controller.abort();
   await expect(pending).rejects.toThrow();
   expect(requests).toBe(1);
  } finally { release.resolve(); server.stop(true); }
 });

 test("leaves the response stream open until the loopback server closes it", async () => {
  const release = Promise.withResolvers<void>();
  const server = Bun.serve({
   hostname: "127.0.0.1", port: 0, fetch() {
    return new Response(new ReadableStream({
     start(controller) {
      controller.enqueue(new TextEncoder().encode("first"));
      void release.promise.then(() => { controller.enqueue(new TextEncoder().encode("second")); controller.close(); });
     }
    }));
   }
  });
  try {
   const bound = bindLoopbackFetch("https://generativelanguage.googleapis.com", server.url);
   const response = await bound("https://generativelanguage.googleapis.com/v1beta/files/test");
   if (!response.body) throw new Error("response stream missing");
   const reader = response.body.getReader();
   const decoder = new TextDecoder();
   let first = "";
   while (first.length < 5) {
    const part = await reader.read();
    if (part.done) throw new Error("response closed before first bytes");
    first += decoder.decode(part.value, { stream: true });
   }
   expect(first).toBe("first");
   let finished = false;
   const rest = (async () => {
    let value = "";
    for (; ;) {
     const part = await reader.read();
     if (part.done) break;
     value += decoder.decode(part.value, { stream: true });
    }
    finished = true;
    return value + decoder.decode();
   })();
   await Promise.resolve();
   expect(finished).toBe(false);
   release.resolve();
   expect(await rest).toBe("second");
  } finally { release.resolve(); server.stop(true); }
 });
});
