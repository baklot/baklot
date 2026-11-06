import { createHash } from "node:crypto";
import { connect, constants } from "node:http2";
import { GoogleAuth } from "google-auth-library";

/** Provider response URLs are sent only to the server-configured, IAM-protected
 * byte broker. The broker alone applies provider host and DNS policy. */
export function createHostedMediaDownloader(options: { serviceUrl: string; maxBytes: number; timeoutMs: number; assertLeaseActive: () => void }) {
 const url = new URL(options.serviceUrl);
 if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash || !Number.isSafeInteger(options.maxBytes) || options.maxBytes < 1 || options.maxBytes > 536_870_912 || !Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1000 || options.timeoutMs > 600_000) throw new Error("Invalid media fetch broker configuration");
 const audience = url.origin;
 const auth = new GoogleAuth();
 return async (provider: string, mediaUrl: string): Promise<{ bytes: Uint8Array; mediaType: string }> => {
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(provider) || typeof mediaUrl !== "string" || mediaUrl.length > 8192) throw new Error("Invalid provider media request");
  options.assertLeaseActive();
  const idClient = await auth.getIdTokenClient(audience);
  const token = await idClient.idTokenProvider.fetchIdToken(audience);
  if (!token || /[\r\n]/.test(token)) throw new Error("Media fetch broker authentication failed");
  options.assertLeaseActive();
  const session = connect(audience);
  session.on("error", () => { });
  const request = session.request({ ":method": "POST", ":path": "/fetch", authorization: `Bearer ${token}`, "content-type": "application/json" });
  let status = 0, mediaType = "", digest = "";
  request.on("response", headers => { status = Number(headers[":status"]); mediaType = String(headers["content-type"] ?? ""); digest = String(headers["x-backlot-digest"] ?? ""); });
  const timer = setTimeout(() => { request.close(constants.NGHTTP2_CANCEL); session.destroy(); }, options.timeoutMs);
  try {
   request.end(JSON.stringify({ provider, url: mediaUrl }));
   const chunks: Buffer[] = []; const hash = createHash("sha256"); let count = 0;
   for await (const chunk of request) {
    const bytes = Buffer.from(chunk); count += bytes.length;
    if (count > options.maxBytes) throw new Error("Media fetch response exceeds limit");
    hash.update(bytes); chunks.push(bytes);
   }
   if (status !== 200 || count < 1 || !/^sha256:[0-9a-f]{64}$/.test(digest) || `sha256:${hash.digest("hex")}` !== digest || (!/^(?:image|audio|video)\/[a-z0-9.+-]+$/.test(mediaType) && mediaType !== "application/octet-stream")) throw new Error("Media fetch response invalid");
   options.assertLeaseActive();
   return { bytes: Buffer.concat(chunks, count), mediaType };
  } finally { clearTimeout(timer); request.close(); session.close(); }
 };
}
