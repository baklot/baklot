import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { runLimitedChild, validateExtractorLimits } from './limited-child.mjs';

export const DOCUMENT_EXTRACTOR_VERSION = 'parse5-sax-text-v2';
const digest = bytes => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
function publicHttps(value) {
 let url;
 try { url = new URL(value); } catch { throw new Error('document URL invalid'); }
 if (url.protocol !== 'https:' || url.username || url.password || url.hash || (url.port && url.port !== '443') || isIP(url.hostname) || url.hostname.length > 253 || !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(url.hostname)) throw new Error('document URL refused');
 return url;
}
function contentType(raw) {
 const parts = String(raw ?? '').split(';'), type = parts.shift().trim().toLowerCase();
 if (type !== 'text/plain' && type !== 'text/html') throw new Error('document media type refused');
 for (const part of parts) {
  const match = part.trim().match(/^charset\s*=\s*"?([^"\s]+)"?$/i);
  if (match && !['utf-8', 'utf8', 'us-ascii'].includes(match[1].toLowerCase())) throw new Error('document charset refused');
 }
 return type;
}
/** Parsing takes place in a separately killed/reaped process with kernel limits.
 * The streaming guard inside that process is defense in depth, not the boundary. */
export async function extractHtml(html, maxTextBytes, signal, limits) {
 const input = Buffer.from(html, 'utf8');
 const result = await runLimitedChild({ moduleUrl: new URL('./document-extractor.mjs', import.meta.url), args: [String(input.length), String(maxTextBytes)], input, maxInputBytes: 16 * 1024 * 1024, maxOutputBytes: maxTextBytes, limits, signal });
 try { return new TextDecoder('utf-8', { fatal: true }).decode(result.bytes); }
 catch { throw new Error('document extracted text encoding invalid'); }
}
/** Public HTTPS text/HTML only. `open` is the broker's pinned-DNS transport;
 * it rejects any mixed/private DNS answer before establishing a connection. */
export async function downloadDocument({ url: requestedUrl, policy, timeoutMs, open, resolve = lookup, requester = httpsRequest }) {
 if (!policy || !Number.isSafeInteger(policy.maxBytes) || policy.maxBytes < 1 || policy.maxBytes > 16 * 1024 * 1024 || !Number.isSafeInteger(policy.maxTextBytes) || policy.maxTextBytes < 1 || policy.maxTextBytes > 16 * 1024 * 1024 || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 600_000 || typeof open !== 'function') throw new Error('document broker not configured');
 validateExtractorLimits(policy.extractorLimits);
 const signal = AbortSignal.timeout(timeoutMs), redirects = [];
 let next = requestedUrl;
 for (let count = 0; count <= 3; count++) {
  const url = publicHttps(next);
  const response = await open(url, timeoutMs, resolve, signal, requester, 'text/html,text/plain');
  const status = response.statusCode ?? 0;
  if ([301, 302, 303, 307, 308].includes(status)) {
   const location = response.headers.location; response.destroy();
   if (!location || count === 3) throw new Error('document redirect refused');
   const target = publicHttps(new URL(location, url).toString());
   redirects.push({ fromUrl: url.toString(), toUrl: target.toString(), status });
   next = target.toString(); continue;
  }
  if (status !== 200) { response.destroy(); throw new Error('document upstream failed'); }
  const header = response.headers['content-length'];
  if (header !== undefined && (!/^\d+$/.test(header) || Number(header) > policy.maxBytes)) { response.destroy(); throw new Error('document size refused'); }
  if (response.headers['content-encoding'] && String(response.headers['content-encoding']).toLowerCase() !== 'identity') { response.destroy(); throw new Error('document content encoding refused'); }
  let mediaType;
  try { mediaType = contentType(response.headers['content-type']); }
  catch (error) { response.destroy(); throw error; }
  const chunks = []; let size = 0;
  for await (const chunk of response) { signal.throwIfAborted(); size += chunk.length; if (size > policy.maxBytes) { response.destroy(); throw new Error('document size refused'); } chunks.push(chunk); }
  if (!size || (header !== undefined && size !== Number(header))) throw new Error('document length mismatch');
  const raw = Buffer.concat(chunks, size);
  let decoded;
  try { decoded = new TextDecoder('utf-8', { fatal: true }).decode(raw); } catch { throw new Error('document encoding refused'); }
  const text = mediaType === 'text/html' ? await extractHtml(decoded, policy.maxTextBytes, signal, policy.extractorLimits) : decoded;
  if (!text.trim() || /\b(?:please\s+)?(?:enable|requires?)\s+javascript\b/i.test(text) && text.trim().length < 256) throw new Error('document extraction unavailable');
  const textBuffer = Buffer.from(text, 'utf8');
  if (!textBuffer.length || textBuffer.length > policy.maxTextBytes) throw new Error('document extracted text size refused');
  return { requestedUrl: publicHttps(requestedUrl).toString(), finalUrl: url.toString(), redirects, responseStatus: 200, mediaType, rawDigest: digest(raw), rawBytes: raw.length, rawBase64: raw.toString('base64'), textDigest: digest(textBuffer), textBytes: textBuffer.length, text, extractorVersion: DOCUMENT_EXTRACTOR_VERSION };
 }
 throw new Error('document redirect refused');
}
