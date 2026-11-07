import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { downloadDocument, extractHtml } from './document.mjs';
import { openPublic } from './server.mjs';

const extractorLimits = { addressSpaceBytes: 8_589_934_592, dataBytes: 536_870_912, heapMb: 96, cpuSeconds: 3, wallMs: 10_000 };
const policy = { maxBytes: 4096, maxTextBytes: 4096, extractorLimits }, timeoutMs = 10_000;
const hash = bytes => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
function requester(replies, seen) {
 return (url, options, callback) => {
  const req = new EventEmitter(); req.setTimeout = () => req; req.destroy = error => { if (error) req.emit('error', error); };
  req.end = () => options.lookup(url.hostname, {}, (error, address, family) => {
   if (error) return req.emit('error', error);
   seen.push({ host: url.hostname, address, family, headers: options.headers });
   const reply = replies.shift(), res = Readable.from(reply.chunks ?? []);
   res.statusCode = reply.status; res.headers = reply.headers ?? {}; callback(res);
  });
  return req;
 };
}
const publicDns = async () => [{ address: '8.8.8.8', family: 4 }];

describe('public document acquisition', () => {
 it('captures actual HTML bytes and non-executed text with bound digests', { skip: process.platform !== 'linux' }, async () => {
  const raw = Buffer.from('<html><head><script>steal()</script></head><body><h1>Source &amp; title</h1><p>Evidence text.</p><p hidden>secret</p></body></html>');
  const seen = [];
  const result = await downloadDocument({ url: 'https://docs.example.org/a', policy, timeoutMs, open: openPublic, resolve: publicDns, requester: requester([{ status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'content-length': String(raw.length) }, chunks: [raw] }], seen) });
  assert.equal(result.rawDigest, hash(raw)); assert.equal(Buffer.from(result.rawBase64, 'base64').compare(raw), 0);
  assert.match(result.text, /Source & title/); assert.match(result.text, /Evidence text/); assert.doesNotMatch(result.text, /steal|secret/);
  assert.equal(result.textDigest, hash(Buffer.from(result.text))); assert.equal(result.textBytes, Buffer.byteLength(result.text));
  assert.equal(seen[0].address, '8.8.8.8'); assert.equal(seen[0].headers.authorization, undefined); assert.equal(seen[0].headers.cookie, undefined);
 });
 it('rejects mixed DNS, private redirect, credential URL and non-HTTPS before connection', async () => {
  let connected = 0;
  await assert.rejects(downloadDocument({ url: 'https://docs.example.org/a', policy, timeoutMs, open: openPublic, resolve: async () => [{ address: '8.8.8.8', family: 4 }, { address: '169.254.169.254', family: 4 }], requester: () => { connected++; throw Error('unexpected'); } }), /DNS refused/);
  assert.equal(connected, 0);
  const seen = [];
  await assert.rejects(downloadDocument({ url: 'https://docs.example.org/a', policy, timeoutMs, open: openPublic, resolve: async name => [{ address: name === 'docs.example.org' ? '8.8.8.8' : '127.0.0.1', family: 4 }], requester: requester([{ status: 302, headers: { location: 'https://next.example.org/x' } }], seen) }), /DNS refused/);
  assert.equal(seen.length, 1);
  for (const url of ['http://docs.example.org/a', 'https://user:pass@docs.example.org/a', 'https://127.0.0.1/a', 'https://docs.example.org/a#secret']) await assert.rejects(downloadDocument({ url, policy, timeoutMs, open: openPublic, resolve: publicDns, requester: () => { throw Error('unexpected'); } }), /URL refused/);
 });
 it('rejects oversized, unsupported, compressed, invalid UTF-8 and script-only sources', async () => {
  const cases = [
   { headers: { 'content-type': 'application/pdf' }, chunks: [Buffer.from('x')], error: /media type/ },
   { headers: { 'content-type': 'text/html', 'content-encoding': 'gzip' }, chunks: [Buffer.from('x')], error: /encoding/ },
   { headers: { 'content-type': 'text/plain' }, chunks: [Buffer.from([0xff])], error: /encoding/ },
   { headers: { 'content-type': 'text/plain', 'content-length': '4097' }, chunks: [], error: /size/ },
  ];
  for (const item of cases) await assert.rejects(downloadDocument({ url: 'https://docs.example.org/a', policy, timeoutMs, open: openPublic, resolve: publicDns, requester: requester([{ status: 200, headers: item.headers, chunks: item.chunks }], []) }), item.error);
 });
 it('enforces parser nesting and extracted-text limits while parsing', { skip: process.platform !== 'linux' }, async () => {
  const deep = Buffer.from('<div>'.repeat(257) + 'text' + '</div>'.repeat(257));
  await assert.rejects(downloadDocument({ url: 'https://docs.example.org/a', policy, timeoutMs, open: openPublic, resolve: publicDns, requester: requester([{ status: 200, headers: { 'content-type': 'text/html' }, chunks: [deep] }], []) }), /extractor/);
  const text = Buffer.from('<p>' + 'a'.repeat(200) + '</p>');
  await assert.rejects(downloadDocument({ url: 'https://docs.example.org/a', policy: { maxBytes: 1000, maxTextBytes: 100, extractorLimits }, timeoutMs, open: openPublic, resolve: publicDns, requester: requester([{ status: 200, headers: { 'content-type': 'text/html' }, chunks: [text] }], []) }), /extractor/);
 });
 it('refuses malformed attribute-dense input and honors an interrupted deadline', { skip: process.platform !== 'linux' }, async () => {
  assert.equal(await extractHtml('<p>ok</p>', 4096, AbortSignal.timeout(10_000), extractorLimits), 'ok');
  const dense = '<p a\"=\">\" ' + Array.from({ length: 50_000 }, (_, i) => `b${i}`).join(' ') + '>text</p>';
  await assert.rejects(extractHtml(dense, 1_000_000, AbortSignal.timeout(10_000), extractorLimits), /extractor/);
  await assert.rejects(extractHtml('<p ' + 'x'.repeat(2100), 4096, AbortSignal.timeout(10_000), extractorLimits), /extractor/);
  const controller = new AbortController();
  setImmediate(() => controller.abort(new Error('deadline reached')));
  await assert.rejects(extractHtml('<p>' + 'x'.repeat(100_000) + '</p>', 200_000, controller.signal, extractorLimits), /cancelled|deadline reached/);
 });
 it('refuses an HTML shell with only script and noscript content', { skip: process.platform !== 'linux' }, async () => {
  await assert.rejects(downloadDocument({ url: 'https://docs.example.org/a', policy, timeoutMs, open: openPublic, resolve: publicDns, requester: requester([{ status: 200, headers: { 'content-type': 'text/html' }, chunks: [Buffer.from('<script>run()</script><noscript>Please enable JavaScript</noscript>')] }], []) }), /extractor|extraction/);
 });
});
