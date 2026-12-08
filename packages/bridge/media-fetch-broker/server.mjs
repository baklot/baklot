import { createServer } from 'node:http2';
import { request as httpsRequest } from 'node:https';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import { downloadDocument } from './document.mjs';
import { validateExtractorLimits } from './limited-child.mjs';

function addressNumber(address, family) {
 if (family === 4) return address.split('.').reduce((value, octet) => (value << 8n) | BigInt(octet), 0n);
 // isIP validates syntax first. Convert an IPv4 tail before expanding ::.
 let value = address;
 if (value.includes('.')) {
  const split = value.lastIndexOf(':'), ipv4 = value.slice(split + 1);
  if (isIP(ipv4) !== 4) throw new Error('invalid IPv4 tail');
  const n = addressNumber(ipv4, 4);
  value = `${value.slice(0, split + 1)}${(n >> 16n).toString(16)}:${(n & 65535n).toString(16)}`;
 }
 const parts = value.split('::');
 if (parts.length > 2) throw new Error('invalid IPv6 address');
 const left = parts[0] ? parts[0].split(':') : [];
 const right = parts.length === 2 && parts[1] ? parts[1].split(':') : [];
 const missing = 8 - left.length - right.length;
 if ((parts.length === 1 && missing !== 0) || (parts.length === 2 && missing < 1)) throw new Error('invalid IPv6 address');
 return [...left, ...Array(missing).fill('0'), ...right].reduce((n, part) => (n << 16n) | BigInt(`0x${part}`), 0n);
}
const deniedV4 = [
 ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
 ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
 ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
].map(([address, prefix]) => [addressNumber(address, 4), BigInt(32 - prefix)]);
const deniedV6 = [
 ['::', 128], ['::1', 128], ['::ffff:0:0', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48],
 ['100::', 64], ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
].map(([address, prefix]) => [addressNumber(address, 6), BigInt(128 - prefix)]);

export function isPublicAddress(address) {
 if (typeof address !== 'string' || address.includes('%')) return false;
 const family = isIP(address);
 if (!family) return false;
 try {
  const value = addressNumber(address, family), denied = family === 4 ? deniedV4 : deniedV6;
  if (family === 6 && value >> 125n !== 1n) return false;
  return !denied.some(([network, shift]) => value >> shift === network >> shift);
 } catch { return false; }
}

/** Policy is deployment configuration, never supplied by the request. */
export function parsePolicies(raw) {
 let value;
 try { value = JSON.parse(raw); } catch { throw new Error('invalid broker policy'); }
 if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid broker policy');
 const result = Object.create(null);
 for (const [provider, item] of Object.entries(value)) {
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(provider) || !item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).some(k => !['hosts', 'maxBytes', 'types', 'archive'].includes(k)) || !Array.isArray(item.hosts) || item.hosts.length === 0 || !Number.isSafeInteger(item.maxBytes) || item.maxBytes < 1 || item.maxBytes > 536_870_912) throw new Error('invalid broker policy');
  const hosts = item.hosts.map(host => {
   if (typeof host !== 'string' || host !== host.toLowerCase() || host.length > 253 || isIP(host) || !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host)) throw new Error('invalid broker host');
   return host;
  });
  if (new Set(hosts).size !== hosts.length) throw new Error('duplicate broker host');
  let types;
  if (item.types !== undefined) {
   if (!Array.isArray(item.types) || item.types.length < 1 || item.types.length > 16 || item.types.some(type => !validMediaType(type)) || new Set(item.types).size !== item.types.length) throw new Error('invalid broker types');
   types = new Set(item.types);
  }
  if (item.archive !== undefined && (item.archive !== 'glb' || !types?.has('application/zip') || !types.has('model/gltf-binary'))) throw new Error('invalid broker archive');
  result[provider] = { hosts: new Set(hosts), maxBytes: item.maxBytes, ...(types ? { types } : {}), ...(item.archive ? { archive: item.archive } : {}) };
 }
 return result;
}
const mediaTypePattern = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;
function validMediaType(type) {
 return typeof type === 'string' && type.length <= 127 && mediaTypePattern.test(type);
}
/** A request may narrow a route's media types to a subset. It never widens them. */
export function policyForRequest(policies, body) {
 if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('invalid request');
 const keys = Object.keys(body).sort().join(',');
 if (keys !== 'provider,url' && keys !== 'provider,types,url') throw new Error('invalid request');
 if (typeof body.provider !== 'string' || typeof body.url !== 'string' || body.url.length > 8192) throw new Error('invalid request');
 if (!Object.prototype.hasOwnProperty.call(policies, body.provider)) throw new Error('invalid request');
 const policy = policies[body.provider];
 if (keys === 'provider,url') return { policy, url: body.url };
 const { types } = body;
 if (!Array.isArray(types) || types.length < 1 || types.length > 16 || types.some(type => !validMediaType(type) || !policy.types?.has(type)) || new Set(types).size !== types.length) throw new Error('invalid request');
 return { policy: { ...policy, types: new Set(types) }, url: body.url };
}

function validateUrl(value, policy) {
 let url;
 try { url = new URL(value); } catch { throw new Error('invalid URL'); }
 if (url.protocol !== 'https:' || url.username || url.password || url.hash || (url.port && url.port !== '443') || !policy.hosts.has(url.hostname) || isIP(url.hostname)) throw new Error('URL refused');
 return url;
}
export async function openPublic(url, timeoutMs, resolve, signal, requester, accept = 'image/*,video/*,audio/*,application/octet-stream') {
 signal.throwIfAborted();
 const addresses = await Promise.race([
  resolve(url.hostname, { all: true, verbatim: true }),
  new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('upstream timeout')), { once: true })),
 ]);
 if (!Array.isArray(addresses) || !addresses.length || addresses.some(item => !item || !isPublicAddress(item.address) || isIP(item.address) !== item.family)) throw new Error('DNS refused');
 const chosen = addresses[0];
 return new Promise((resolveResponse, reject) => {
  const req = requester(url, { method: 'GET', agent: false, signal, family: chosen.family, autoSelectFamily: false, servername: url.hostname, headers: { accept, 'accept-encoding': 'identity' }, lookup: (_host, options, callback) => options?.all ? callback(null, [{ address: chosen.address, family: chosen.family }]) : callback(null, chosen.address, chosen.family) }, resolveResponse);
  req.setTimeout(timeoutMs, () => req.destroy(new Error('upstream timeout')));
  req.on('error', reject); req.end();
 });
}

const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
 for (let bit = 0; bit < 8; bit++) value = (value & 1) ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
 return value >>> 0;
});
function crc32(bytes) {
 let crc = 0xffffffff;
 for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255];
 return (crc ^ 0xffffffff) >>> 0;
}
function requireRange(bytes, offset, length, limit = bytes.length) {
 if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset + length > limit || limit > bytes.length) throw new Error('archive size refused');
}
function checkExtra(bytes) {
 for (let offset = 0; offset < bytes.length;) {
  requireRange(bytes, offset, 4);
  const id = bytes.readUInt16LE(offset), length = bytes.readUInt16LE(offset + 2);
  requireRange(bytes, offset + 4, length);
  if (id === 1) throw new Error('ZIP64 refused');
  offset += 4 + length;
 }
}
function checkGlb(bytes) {
 if (bytes.length < 24 || bytes.readUInt32LE(0) !== 0x46546c67 || bytes.readUInt32LE(4) !== 2 || bytes.readUInt32LE(8) !== bytes.length) throw new Error('GLB header refused');
 const size = bytes.readUInt32LE(12);
 if (size < 4 || size % 4 || size > bytes.length - 20 || bytes.readUInt32LE(16) !== 0x4e4f534a) throw new Error('GLB JSON chunk refused');
 let json;
 try { json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(20, 20 + size))); } catch { throw new Error('GLB JSON chunk refused'); }
 if (!json || typeof json !== 'object' || Array.isArray(json) || json.asset?.version !== '2.0') throw new Error('GLB JSON chunk refused');
 let offset = 20 + size;
 while (offset < bytes.length) {
  if (offset + 8 > bytes.length) throw new Error('GLB chunk refused');
  const length = bytes.readUInt32LE(offset);
  if (length % 4 || offset + 8 + length > bytes.length || bytes.readUInt32LE(offset + 4) === 0x4e4f534a) throw new Error('GLB chunk refused');
  offset += 8 + length;
 }
}
function checkImage(bytes, type) {
 if (type === 'image/png' && (bytes.length < 8 || !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))) throw new Error('image type refused');
 if (type === 'image/jpeg' && (bytes.length < 3 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff)) throw new Error('image type refused');
 if (type === 'image/webp' && (bytes.length < 12 || bytes.readUInt32LE(0) !== 0x46464952 || bytes.readUInt32LE(8) !== 0x50424557 || bytes.readUInt32LE(4) + 8 !== bytes.length)) throw new Error('image type refused');
}

/** Read a bounded ZIP in memory. Names never become filesystem paths. */
function extractGlbArchive(bytes, maxBytes) {
 let end = -1;
 for (let offset = bytes.length - 22; offset >= Math.max(0, bytes.length - 65_557); offset--) {
  if (bytes.readUInt32LE(offset) === 0x06054b50 && offset + 22 + bytes.readUInt16LE(offset + 20) === bytes.length) { end = offset; break; }
 }
 if (end < 0 || (end >= 20 && bytes.readUInt32LE(end - 20) === 0x07064b50)) throw new Error('ZIP64 or archive directory refused');
 const disk = bytes.readUInt16LE(end + 4), directoryDisk = bytes.readUInt16LE(end + 6), diskEntries = bytes.readUInt16LE(end + 8), entries = bytes.readUInt16LE(end + 10);
 const directorySize = bytes.readUInt32LE(end + 12), directoryOffset = bytes.readUInt32LE(end + 16);
 if (disk || directoryDisk || diskEntries !== entries || entries < 1 || entries > 64 || directorySize === 0xffffffff || directoryOffset === 0xffffffff || directoryOffset + directorySize !== end) throw new Error('archive directory refused');
 let cursor = directoryOffset, expandedTotal = 0, glb = null;
 const ranges = [];
 for (let index = 0; index < entries; index++) {
  requireRange(bytes, cursor, 46, end);
  if (bytes.readUInt32LE(cursor) !== 0x02014b50) throw new Error('archive directory refused');
  const madeBy = bytes.readUInt16LE(cursor + 4), flags = bytes.readUInt16LE(cursor + 8), method = bytes.readUInt16LE(cursor + 10), expectedCrc = bytes.readUInt32LE(cursor + 16);
  const compressed = bytes.readUInt32LE(cursor + 20), expanded = bytes.readUInt32LE(cursor + 24), nameLength = bytes.readUInt16LE(cursor + 28), extraLength = bytes.readUInt16LE(cursor + 30), commentLength = bytes.readUInt16LE(cursor + 32);
  const startDisk = bytes.readUInt16LE(cursor + 34), attributes = bytes.readUInt32LE(cursor + 38), local = bytes.readUInt32LE(cursor + 42);
  if ((flags & ~0x080e) !== 0 || (method !== 0 && method !== 8) || startDisk || compressed === 0xffffffff || expanded === 0xffffffff || local === 0xffffffff) throw new Error('archive entry refused');
  if ((madeBy >>> 8) === 3 && ((attributes >>> 16) & 0xf000) === 0xa000) throw new Error('archive link refused');
  requireRange(bytes, cursor + 46, nameLength + extraLength + commentLength, end);
  const nameBytes = bytes.subarray(cursor + 46, cursor + 46 + nameLength);
  let name;
  try { name = new TextDecoder('utf-8', { fatal: true }).decode(nameBytes); } catch { throw new Error('archive name refused'); }
  if (!name || name.startsWith('/') || /^[a-z]:/i.test(name) || name.includes('..') || name.includes('\\') || name.includes('\0')) throw new Error('archive name refused');
  checkExtra(bytes.subarray(cursor + 46 + nameLength, cursor + 46 + nameLength + extraLength));
  cursor += 46 + nameLength + extraLength + commentLength;
  if (expanded > maxBytes || expandedTotal + expanded > maxBytes || (expanded && (!compressed || expanded > compressed * 200)) || (method === 0 && compressed !== expanded)) throw new Error('archive size or ratio refused');
  expandedTotal += expanded;
  requireRange(bytes, local, 30, directoryOffset);
  if (bytes.readUInt32LE(local) !== 0x04034b50 || bytes.readUInt16LE(local + 6) !== flags || bytes.readUInt16LE(local + 8) !== method) throw new Error('archive local header refused');
  const localNameLength = bytes.readUInt16LE(local + 26), localExtraLength = bytes.readUInt16LE(local + 28);
  requireRange(bytes, local + 30, localNameLength + localExtraLength, directoryOffset);
  if (!bytes.subarray(local + 30, local + 30 + localNameLength).equals(nameBytes)) throw new Error('archive name refused');
  checkExtra(bytes.subarray(local + 30 + localNameLength, local + 30 + localNameLength + localExtraLength));
  const localCrc = bytes.readUInt32LE(local + 14), localCompressed = bytes.readUInt32LE(local + 18), localExpanded = bytes.readUInt32LE(local + 22);
  if (flags & 8) {
   if ((localCrc !== 0 && localCrc !== expectedCrc) || (localCompressed !== 0 && localCompressed !== compressed) || (localExpanded !== 0 && localExpanded !== expanded)) throw new Error('archive local header refused');
  } else if (localCrc !== expectedCrc || localCompressed !== compressed || localExpanded !== expanded) throw new Error('archive local header refused');
  const start = local + 30 + localNameLength + localExtraLength;
  requireRange(bytes, start, compressed, directoryOffset);
  let finish = start + compressed;
  if (flags & 8) {
   requireRange(bytes, finish, 12, directoryOffset);
   if (bytes.readUInt32LE(finish) === 0x08074b50) { requireRange(bytes, finish, 16, directoryOffset); finish += 4; }
   if (bytes.readUInt32LE(finish) !== expectedCrc || bytes.readUInt32LE(finish + 4) !== compressed || bytes.readUInt32LE(finish + 8) !== expanded) throw new Error('archive descriptor refused');
   finish += 12;
  }
  if (ranges.some(([from, to]) => local < to && finish > from)) throw new Error('archive overlap refused');
  ranges.push([local, finish]);
  let contents;
  if (method === 0) contents = bytes.subarray(start, start + compressed);
  else {
   try {
    const result = inflateRawSync(bytes.subarray(start, start + compressed), { maxOutputLength: Math.max(1, expanded), info: true });
    if (result.engine.bytesWritten !== compressed) throw new Error('trailing data');
    contents = result.buffer;
   } catch { throw new Error('archive compression refused'); }
  }
  if (contents.length !== expanded || crc32(contents) !== expectedCrc) throw new Error('archive CRC or size refused');
  if (/\.glb$/i.test(name)) {
   if (glb !== null) throw new Error('archive GLB count refused');
   glb = contents;
  }
 }
 if (cursor !== end || glb === null) throw new Error('archive GLB count refused');
 checkGlb(glb);
 return glb;
}

/** Downloads to a task-owned file and verifies size/hash before a client sees bytes. */
export async function downloadMedia({ url: rawUrl, policy, timeoutMs, destination, resolve = lookup, requester = httpsRequest }) {
 if (!policy || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 600_000) throw new Error('broker not configured');
 const signal = AbortSignal.timeout(timeoutMs);
 let value = rawUrl;
 for (let redirects = 0; redirects <= 3; redirects++) {
  const url = validateUrl(value, policy);
  const response = await openPublic(url, timeoutMs, resolve, signal, requester, policy.types ? [...policy.types].join(',') : undefined);
  const status = response.statusCode ?? 0;
  if ([301, 302, 303, 307, 308].includes(status)) {
   const location = response.headers.location; response.destroy();
   if (!location || redirects === 3) throw new Error('redirect refused');
   value = new URL(location, url).toString();
   continue;
  }
  if (status !== 200) { response.destroy(); throw new Error('upstream failed'); }
  const header = response.headers['content-length'];
  if (header !== undefined && (!/^\d+$/.test(header) || Number(header) > policy.maxBytes)) { response.destroy(); throw new Error('upstream size refused'); }
  if (response.headers['content-encoding'] && String(response.headers['content-encoding']).toLowerCase() !== 'identity') { response.destroy(); throw new Error('upstream content encoding refused'); }
  const type = String(response.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  const allowed = policy.types ? policy.types.has(type) : /^(?:image|video|audio)\/[a-z0-9.+-]+$/.test(type) || type === 'application/octet-stream';
  if (!allowed || (type === 'application/zip' && policy.archive !== 'glb')) { response.destroy(); throw new Error('upstream media type refused'); }
  const hash = createHash('sha256'); let bytes = 0;
  const bound = new Transform({
   transform(chunk, _encoding, callback) {
    bytes += chunk.length;
    if (bytes > policy.maxBytes) return callback(new Error('upstream size refused'));
    hash.update(chunk); callback(null, chunk);
   }
  });
  await pipeline(response, bound, createWriteStream(destination, { flags: 'wx', mode: 0o600 }), { signal });
  if (bytes < 1 || (header !== undefined && bytes !== Number(header))) throw new Error('upstream length mismatch');
  if (type === 'application/zip') {
   const glb = extractGlbArchive(await readFile(destination), policy.maxBytes);
   signal.throwIfAborted();
   await writeFile(destination, glb, { mode: 0o600, signal });
   return { digest: `sha256:${createHash('sha256').update(glb).digest('hex')}`, bytes: glb.length, mediaType: 'model/gltf-binary' };
  }
  if (type === 'model/gltf-binary' || (policy.types && ['image/png', 'image/jpeg', 'image/webp'].includes(type))) {
   const content = await readFile(destination);
   if (type === 'model/gltf-binary') checkGlb(content);
   else checkImage(content, type);
  }
  signal.throwIfAborted();
  return { digest: `sha256:${hash.digest('hex')}`, bytes, mediaType: type };
 }
 throw new Error('redirect refused');
}

export function createBroker({ policies, timeoutMs, documentPolicy = null }) {
 return createServer(async (req, res) => {
  if (req.method !== 'POST' || (req.url !== '/fetch' && (req.url !== '/fetch-document' || !documentPolicy))) { res.writeHead(404); res.end(); return; }
  const inputDeadline = setTimeout(() => req.destroy(), 10_000);
  let dir;
  try {
   const chunks = []; let count = 0;
   for await (const chunk of req) { count += chunk.length; if (count > 16_384) throw new Error('invalid request'); chunks.push(chunk); }
   clearTimeout(inputDeadline);
   const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
   if (req.url === '/fetch-document') {
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).join(',') !== 'url' || typeof body.url !== 'string' || body.url.length > 8192) throw new Error('invalid request');
    const result = await downloadDocument({ url: body.url, policy: documentPolicy, timeoutMs, open: openPublic });
    const response = Buffer.from(JSON.stringify(result));
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': response.length, 'cache-control': 'no-store' });
    res.end(response); return;
   }
   const { policy, url } = policyForRequest(policies, body);
   dir = await mkdtemp(join(tmpdir(), 'backlot-broker-'));
   const path = join(dir, 'media');
   const result = await downloadMedia({ url, policy, timeoutMs, destination: path });
   res.writeHead(200, { 'content-type': result.mediaType, 'content-length': result.bytes, 'x-backlot-digest': result.digest, 'cache-control': 'no-store' });
   await pipeline(createReadStream(path), res);
  } catch {
   if (!res.destroyed && !res.headersSent) { res.writeHead(400, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(req.url === '/fetch-document' ? '{\"error\":\"document_fetch_refused\"}' : '{\"error\":\"media_fetch_refused\"}'); }
   else if (!res.destroyed) res.destroy();
  } finally { clearTimeout(inputDeadline); if (dir) await rm(dir, { recursive: true, force: true }); }
 });
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
 const raw = process.env.BACKLOT_FETCH_POLICIES;
 const timeout = process.env.BACKLOT_FETCH_TIMEOUT_MS;
 if (!raw || !timeout || !/^\d+$/.test(timeout)) throw new Error('broker policy and timeout configuration required');
 const policies = parsePolicies(raw), timeoutMs = Number(timeout);
 if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 600_000) throw new Error('invalid broker timeout');
 const names = ['BACKLOT_DOCUMENT_MAX_BYTES', 'BACKLOT_DOCUMENT_MAX_TEXT_BYTES', 'BACKLOT_DOCUMENT_EXTRACTOR_AS_BYTES', 'BACKLOT_DOCUMENT_EXTRACTOR_DATA_BYTES', 'BACKLOT_DOCUMENT_EXTRACTOR_HEAP_MB', 'BACKLOT_DOCUMENT_EXTRACTOR_CPU_SECONDS', 'BACKLOT_DOCUMENT_EXTRACTOR_WALL_MS'];
 const values = names.map(name => process.env[name]);
 let documentPolicy = null;
 if (values.some(value => value !== undefined)) {
  if (values.some(value => !value || !/^[1-9][0-9]*$/.test(value))) throw new Error('incomplete document policy');
  const [maxBytes, maxTextBytes, addressSpaceBytes, dataBytes, heapMb, cpuSeconds, wallMs] = values.map(Number);
  if (![maxBytes, maxTextBytes].every(value => Number.isSafeInteger(value) && value >= 1 && value <= 16 * 1024 * 1024)) throw new Error('invalid document policy');
  const extractorLimits = { addressSpaceBytes, dataBytes, heapMb, cpuSeconds, wallMs };
  validateExtractorLimits(extractorLimits);
  documentPolicy = { maxBytes, maxTextBytes, extractorLimits };
 }
 const port = Number(process.env.PORT ?? '8080');
 createBroker({ policies, timeoutMs, documentPolicy }).listen(port, '0.0.0.0');
}
