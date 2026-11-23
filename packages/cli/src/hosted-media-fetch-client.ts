import { createHash } from "node:crypto";
import { connect, constants } from "node:http2";
import { GoogleAuth } from "google-auth-library";

export type HostedMediaFetchDependencies = {
 readonly getIdToken: (audience: string) => Promise<string>;
} & (
  | { readonly fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>; readonly connect?: never }
  | { readonly connect: typeof connect; readonly fetch?: never }
 );

/** Provider response URLs are sent only to the server-configured, IAM-protected
 * byte broker. The broker alone applies provider host and DNS policy. */
export function createHostedMediaDownloader(
 options: { serviceUrl: string; maxBytes: number; timeoutMs: number; assertLeaseActive: () => void },
 dependencies?: HostedMediaFetchDependencies,
) {
 const url = new URL(options.serviceUrl);
 if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash || !Number.isSafeInteger(options.maxBytes) || options.maxBytes < 1 || options.maxBytes > 536_870_912 || !Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1000 || options.timeoutMs > 600_000) throw new Error("Invalid media fetch broker configuration");
 if (dependencies && (typeof dependencies.getIdToken !== "function" || (typeof dependencies.fetch === "function") === (typeof dependencies.connect === "function"))) throw new Error("Invalid media fetch transport");
 const audience = url.origin;
 const auth = dependencies ? null : new GoogleAuth();
 return async (provider: string, mediaUrl: string, allowedMediaTypes?: readonly string[]): Promise<{ bytes: Uint8Array; mediaType: string }> => {
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(provider) || typeof mediaUrl !== "string" || mediaUrl.length > 8192) throw new Error("Invalid provider media request");
  if (allowedMediaTypes !== undefined && (!Array.isArray(allowedMediaTypes) || allowedMediaTypes.length < 1 || allowedMediaTypes.length > 16 || allowedMediaTypes.some(type => typeof type !== "string" || type.length > 127 || !/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(type)) || new Set(allowedMediaTypes).size !== allowedMediaTypes.length)) throw new Error("Invalid media fetch types");
  options.assertLeaseActive();
  const token = dependencies
   ? await dependencies.getIdToken(audience)
   : await (await auth!.getIdTokenClient(audience)).idTokenProvider.fetchIdToken(audience);
  if (!token || /[\r\n]/.test(token)) throw new Error("Media fetch broker authentication failed");
  options.assertLeaseActive();
  const requestBody = JSON.stringify({ provider, types: allowedMediaTypes === undefined ? undefined : [...allowedMediaTypes], url: mediaUrl });
  let status = 0, mediaType = "", digest = "", declaredLength: string | undefined;
  const receive = async (source: AsyncIterable<Uint8Array>): Promise<{ bytes: Uint8Array; mediaType: string }> => {
   const allowedType = allowedMediaTypes === undefined
    ? /^(?:image|audio|video)\/[a-z0-9.+-]+$/.test(mediaType) || mediaType === "application/octet-stream"
    : allowedMediaTypes.includes(mediaType);
   if (status !== 200 || declaredLength === undefined || !/^\d+$/.test(declaredLength) || !/^sha256:[0-9a-f]{64}$/.test(digest) || !allowedType) throw new Error("Media fetch response invalid");
   const length = Number(declaredLength);
   if (!Number.isSafeInteger(length) || length < 1) throw new Error("Media fetch response invalid");
   if (length > options.maxBytes) throw new Error("Media fetch response exceeds limit");
   const bytes = Buffer.allocUnsafe(length); const hash = createHash("sha256"); let count = 0;
   for await (const chunk of source) {
    if (chunk.byteLength > length - count) throw new Error("Media fetch response invalid");
    bytes.set(chunk, count); hash.update(chunk); count += chunk.byteLength;
   }
   if (count !== length || `sha256:${hash.digest("hex")}` !== digest) throw new Error("Media fetch response invalid");
   options.assertLeaseActive();
   return { bytes, mediaType };
  };
  if (dependencies?.fetch) {
   const controller = new AbortController();
   const timer = setTimeout(() => controller.abort(), options.timeoutMs);
   try {
    const response = await dependencies.fetch(`${audience}/fetch`, {
     method: "POST", redirect: "error", signal: controller.signal,
     headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
     body: requestBody,
    });
    status = response.status; mediaType = response.headers.get("content-type") ?? ""; digest = response.headers.get("x-backlot-digest") ?? "";
    declaredLength = response.headers.get("content-length") ?? undefined;
    if (!response.body) throw new Error("Media fetch response invalid");
    const reader = response.body.getReader();
    async function* chunks(): AsyncGenerator<Uint8Array> {
     for (; ;) {
      const next = await reader.read();
      if (next.done) return;
      yield next.value;
     }
    }
    try { return await receive(chunks()); }
    finally { await reader.cancel().catch(() => { }); reader.releaseLock(); }
   } finally { clearTimeout(timer); }
  }
  const session = (dependencies?.connect ?? connect)(audience);
  session.on("error", () => { });
  const request = session.request({ ":method": "POST", ":path": "/fetch", authorization: `Bearer ${token}`, "content-type": "application/json" });
  request.on("error", () => { });
  const { promise: responseReady, resolve, reject } = Promise.withResolvers<void>();
  request.once("response", headers => {
   status = Number(headers[":status"]); mediaType = String(headers["content-type"] ?? ""); digest = String(headers["x-backlot-digest"] ?? "");
   if (headers["content-length"] !== undefined) declaredLength = String(headers["content-length"]);
   resolve();
  });
  request.once("error", reject);
  request.once("close", () => reject(new Error("Media fetch response invalid")));
  const timer = setTimeout(() => { request.close(constants.NGHTTP2_CANCEL); session.destroy(); }, options.timeoutMs);
  try {
   try { request.end(requestBody); } catch (error) { reject(error); }
   await responseReady;
   return await receive(request);
  } finally { clearTimeout(timer); request.close(); session.close(); }
 };
}
