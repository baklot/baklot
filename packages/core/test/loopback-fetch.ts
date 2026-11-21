import { PAID_ENDPOINTS, type FetchImpl } from "../src/spend-authority.ts";

// This module is loaded by the test preload before it installs the global network guard.
const nativeFetch = globalThis.fetch.bind(globalThis);
const supportedOrigins = new Set(PAID_ENDPOINTS.filter((endpoint) => endpoint.id === "openai.responses" || endpoint.id === "gemini.files").map((endpoint) => `https://${endpoint.host}`));

/** Send a single fake vendor origin only to this test's exact IPv4 loopback origin. */
export function bindLoopbackFetch(vendorOrigin: string, loopbackOrigin: URL | string): FetchImpl {
 const vendor = new URL(vendorOrigin);
 if (!supportedOrigins.has(vendor.origin)
  || vendor.username || vendor.password || vendor.pathname !== "/" || vendor.search || vendor.hash) {
  throw new Error("invalid fake vendor origin");
 }
 const loopback = new URL(loopbackOrigin);
 if (loopback.protocol !== "http:" || loopback.hostname !== "127.0.0.1" || !loopback.port
  || loopback.username || loopback.password || loopback.pathname !== "/" || loopback.search || loopback.hash) {
  throw new Error("invalid loopback test origin");
 }
 const allowedOrigin = vendor.origin, localOrigin = loopback.origin;
 return (input, init) => {
  const source = new URL(input instanceof Request ? input.url : String(input));
  if (source.origin !== allowedOrigin || source.username || source.password || source.hash) throw new Error("unexpected fake vendor origin");
  // Bun's HTTP client collapses multiple leading slashes; never silently change a request target.
  if (source.pathname.startsWith("//")) throw new Error("double-leading-slash request targets are unsupported");
  const target = new URL(localOrigin);
  target.pathname = source.pathname;
  target.search = source.search;
  const original = input instanceof Request ? input : null;
  const method = init?.method ?? original?.method;
  const headers = init?.headers ?? original?.headers;
  const body = init?.body === undefined ? original?.body : init.body;
  const signal = init?.signal === undefined ? original?.signal : init.signal;
  // Ignore caller-supplied socket options and ambient HTTP_PROXY/ALL_PROXY.
  const options = {
   ...(method === undefined ? {} : { method }),
   ...(headers === undefined ? {} : { headers }),
   ...(body === undefined ? {} : { body }),
   ...(signal === undefined ? {} : { signal }),
   ...(body instanceof ReadableStream ? { duplex: "half" as const } : {}),
   proxy: false as const,
   redirect: "error" as const,
  };
  return nativeFetch(target, options);
 };
}
