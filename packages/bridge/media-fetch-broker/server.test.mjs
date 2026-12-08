import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http2 from 'node:http2';
import { EventEmitter } from 'node:events';
import { Readable, Writable } from 'node:stream';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { deflateRawSync } from 'node:zlib';
import { createBroker, downloadMedia, isPublicAddress, parsePolicies, policyForRequest } from './server.mjs';

const policy = parsePolicies(JSON.stringify({ 'fal.flux': { hosts: ['cdn.example.com', 'second.example.com'], maxBytes: 8 } }))['fal.flux'];
async function withFile(fn) {
 const dir = await mkdtemp(join(tmpdir(), 'broker-test-'));
 try { return await fn(join(dir, 'output')); } finally { await rm(dir, { recursive: true, force: true }); }
}
function fakeRequester(replies, observations) {
 return (url, options, callback) => {
  const req = new EventEmitter();
  req.setTimeout = () => req;
  req.destroy = error => { if (error) req.emit('error', error); };
  req.end = () => {
   assert.equal(options.autoSelectFamily, false);
   options.lookup(url.hostname, { all: true }, (error, addresses) => {
    assert.ifError(error);
    assert.ok(Array.isArray(addresses) && addresses.length === 1);
   });
   options.lookup(url.hostname, {}, (error, address, family) => {
    if (error) { req.emit('error', error); return; }
    observations.push({ host: url.hostname, address, family, headers: options.headers });
    const reply = replies.shift();
    const response = Readable.from(reply.chunks ?? []);
    response.statusCode = reply.status;
    response.headers = reply.headers ?? {};
    callback(response);
   });
  };
  return req;
 };
}

const publicDns = async () => [{ address: '8.8.8.8', family: 4 }];
const digestOf = bytes => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
function validGlb() {
 const json = Buffer.from('{"asset":{"version":"2.0"}}');
 const chunk = Buffer.alloc(Math.ceil(json.length / 4) * 4, 0x20);
 json.copy(chunk);
 const header = Buffer.alloc(20);
 header.write('glTF', 0, 'ascii'); header.writeUInt32LE(2, 4); header.writeUInt32LE(20 + chunk.length, 8);
 header.writeUInt32LE(chunk.length, 12); header.writeUInt32LE(0x4e4f534a, 16);
 return Buffer.concat([header, chunk]);
}
function fixtureCrc(bytes) {
 let crc = 0xffffffff;
 for (const byte of bytes) {
  crc ^= byte;
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
 }
 return (crc ^ 0xffffffff) >>> 0;
}
function zip(files) {
 const locals = [], central = []; let offset = 0;
 for (const file of files) {
  const name = Buffer.from(file.name), data = file.data, method = file.method ?? 0, flags = file.flags ?? 0;
  const packed = method === 8 ? deflateRawSync(data) : data;
  const crc = file.crc ?? fixtureCrc(data), extra = file.extra ?? Buffer.alloc(0);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(flags, 6); local.writeUInt16LE(method, 8);
  if (!(flags & 8)) { local.writeUInt32LE(crc, 14); local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(data.length, 22); }
  local.writeUInt16LE(name.length, 26); local.writeUInt16LE(extra.length, 28);
  const descriptor = flags & 8 ? Buffer.alloc(16) : Buffer.alloc(0);
  if (flags & 8) {
   descriptor.writeUInt32LE(0x08074b50, 0); descriptor.writeUInt32LE(crc, 4);
   descriptor.writeUInt32LE(packed.length, 8); descriptor.writeUInt32LE(data.length, 12);
  }
  const directory = Buffer.alloc(46);
  directory.writeUInt32LE(0x02014b50, 0); directory.writeUInt16LE(0x0314, 4); directory.writeUInt16LE(20, 6);
  directory.writeUInt16LE(flags, 8); directory.writeUInt16LE(method, 10); directory.writeUInt32LE(crc, 16);
  directory.writeUInt32LE(packed.length, 20); directory.writeUInt32LE(data.length, 24);
  directory.writeUInt16LE(name.length, 28); directory.writeUInt16LE(extra.length, 30); directory.writeUInt32LE(file.attributes ?? 0, 38);
  directory.writeUInt32LE(offset, 42);
  locals.push(local, name, extra, packed, descriptor); central.push(directory, name, extra);
  offset += local.length + name.length + extra.length + packed.length + descriptor.length;
 }
 const directory = Buffer.concat(central), end = Buffer.alloc(22);
 end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
 end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
 return Buffer.concat([...locals, directory, end]);
}
async function sourcePolicy() {
 const table = JSON.parse(await readFile(new URL('../../../apps/studio/server/media-fetch-policies.json', import.meta.url), 'utf8'));
 const projected = Object.fromEntries(Object.entries(table.policies).map(([key, { hosts, maxBytes, types, archive }]) => [key, { hosts, maxBytes, types, ...(archive ? { archive } : {}) }]));
 return { table, policies: parsePolicies(JSON.stringify(projected)) };
}
async function fetchFake(destination, mediaPolicy, type, bytes, extra = {}) {
 return downloadMedia({
  url: extra.url ?? 'https://v3.fal.media/file', policy: mediaPolicy, timeoutMs: 1000, destination,
  resolve: extra.resolve ?? publicDns,
  requester: extra.requester ?? fakeRequester([{ status: 200, headers: { 'content-type': type, 'content-length': String(bytes.length) }, chunks: [bytes] }], extra.seen ?? []),
 });
}

describe('isolated raw media fetch broker', () => {
 it('rejects private, mapped, link-local, metadata and reserved IPs', () => {
  for (const value of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '100.64.0.1', '::1', '::ffff:127.0.0.1', 'fc00::1', 'fe80::1', '2001:db8::1', '2002:0a00:0001::1']) assert.equal(isPublicAddress(value), false, value);
  assert.equal(isPublicAddress('8.8.8.8'), true);
  for (const value of ['1.1.1.1', '192.0.1.1', '2001:4860:4860::8888', '2606:4700:4700::1111']) assert.equal(isPublicAddress(value), true, value);
  for (const value of ['8.8.8.08', '::ffff:8.8.8.8', '2001:db8::1', '64:ff9b::808:808', 'fe80::1%en0', 'not-an-ip']) assert.equal(isPublicAddress(value), false, value);
 });
 it('pins the validated DNS address and sends no credentials', async () => withFile(async destination => {
  const seen = [];
  const requester = fakeRequester([{ status: 200, headers: { 'content-type': 'image/png', 'content-length': '4' }, chunks: [Buffer.from('data')] }], seen);
  const result = await downloadMedia({ url: 'https://cdn.example.com/object', policy, timeoutMs: 1000, destination, resolve: async () => [{ address: '8.8.8.8', family: 4 }], requester });
  assert.equal(seen[0].address, '8.8.8.8');
  assert.equal(seen[0].headers.authorization, undefined);
  assert.equal((await readFile(destination)).toString(), 'data');
  assert.equal(result.bytes, 4);
 }));
 it('refuses mixed public/private DNS before connecting', async () => withFile(async destination => {
  let connected = false;
  await assert.rejects(downloadMedia({ url: 'https://cdn.example.com/object', policy, timeoutMs: 1000, destination, resolve: async () => [{ address: '8.8.8.8', family: 4 }, { address: '169.254.169.254', family: 4 }], requester: () => { connected = true; throw new Error('unexpected'); } }), /DNS refused/);
  assert.equal(connected, false);
 }));
 it('revalidates redirected hostname and its DNS before connecting', async () => withFile(async destination => {
  const seen = [];
  const requester = fakeRequester([{ status: 302, headers: { location: 'https://second.example.com/object' } }], seen);
  await assert.rejects(downloadMedia({ url: 'https://cdn.example.com/object', policy, timeoutMs: 1000, destination, resolve: async host => [{ address: host === 'cdn.example.com' ? '8.8.8.8' : '127.0.0.1', family: 4 }], requester }), /DNS refused/);
  assert.equal(seen.length, 1);
 }));
 it('rejects disallowed redirects, overlong responses and invalid configuration', async () => withFile(async destination => {
  const seen = [];
  const requester = fakeRequester([{ status: 302, headers: { location: 'https://evil.example.net/object' } }], seen);
  await assert.rejects(downloadMedia({ url: 'https://cdn.example.com/object', policy, timeoutMs: 1000, destination, resolve: async () => [{ address: '8.8.8.8', family: 4 }], requester }), /URL refused/);
  const tooLarge = fakeRequester([{ status: 200, headers: { 'content-type': 'video/mp4' }, chunks: [Buffer.alloc(9)] }], []);
  await assert.rejects(downloadMedia({ url: 'https://cdn.example.com/object', policy, timeoutMs: 1000, destination, resolve: async () => [{ address: '8.8.8.8', family: 4 }], requester: tooLarge }), /size refused/);
  assert.throws(() => parsePolicies('{"fal":{"hosts":["*.fal.media"],"maxBytes":1}}'), /invalid broker host/);
  const compressed = fakeRequester([{ status: 200, headers: { 'content-type': 'image/png', 'content-encoding': 'gzip' }, chunks: [Buffer.from('data')] }], []);
  await assert.rejects(downloadMedia({ url: 'https://cdn.example.com/object', policy, timeoutMs: 1000, destination, resolve: async () => [{ address: '8.8.8.8', family: 4 }], requester: compressed }), /content encoding refused/);
  await assert.rejects(downloadMedia({ url: 'https://cdn.example.com.evil.example.net/object', policy, timeoutMs: 1000, destination, resolve: async () => [{ address: '8.8.8.8', family: 4 }], requester }), /URL refused/);
  await assert.rejects(downloadMedia({ url: 'http://cdn.example.com/object', policy, timeoutMs: 1000, destination, resolve: async () => [{ address: '8.8.8.8', family: 4 }], requester }), /URL refused/);
 }));
});

describe('studio broker policies and bounded 3D media', () => {
 it('projects only the settled fal result route and its exact hosts', async () => {
  const { table, policies } = await sourcePolicy();
  assert.equal(table.format, 'studio-media-fetch-policies-v1');
  assert.deepEqual(table.routes, [
   { endpointId: 'fal.queue', operationClass: 'still-edit', policy: 'studio.fal', types: ['image/png', 'image/jpeg', 'image/webp'] },
  ]);
  assert.deepEqual([...policies['studio.fal'].hosts], ['fal.media', 'v3.fal.media', 'v3b.fal.media', 'storage.googleapis.com']);
  assert.equal(policies['studio.kie'], undefined);
  for (const value of [...table.policies['studio.fal'].hosts, ...table.policies['studio.fal'].types]) {
   assert.ok(table.policies['studio.fal'].sources.some(source => source.value === value && source.document && source.lines), `studio.fal: ${value}`);
  }
  assert.equal(policies['studio.fal.image'], undefined);
  assert.equal(policies['studio.fal.mesh'], undefined);
  assert.equal(table.routes.some(route => route.endpointId.startsWith('atlas') || route.endpointId === 'oxen.video' || route.endpointId === 'kie.music'), false);
 });
 it('accepts legacy and narrowed request bodies, and narrows only within the route family', async () => {
  const { policies } = await sourcePolicy();
  const url = 'https://v3.fal.media/file';
  const legacy = policyForRequest(policies, { provider: 'studio.fal', url });
  assert.equal(legacy.policy, policies['studio.fal']); assert.equal(legacy.url, url);
  const narrowed = policyForRequest(policies, { provider: 'studio.fal', types: ['image/webp', 'image/png'], url });
  assert.deepEqual([...narrowed.policy.types], ['image/webp', 'image/png']);
  assert.deepEqual([...narrowed.policy.hosts], [...policies['studio.fal'].hosts]);
  assert.equal(narrowed.policy.maxBytes, policies['studio.fal'].maxBytes);
  assert.equal(narrowed.url, url);
  assert.equal(policies['studio.fal'].types.has('model/gltf-binary'), false);
 });
 it('refuses malformed request bodies, unknown providers and types outside the route family', async () => {
  const { policies } = await sourcePolicy();
  const url = 'https://v3.fal.media/file';
  const refused = body => assert.throws(() => policyForRequest(policies, body), { name: 'Error', message: 'invalid request' });
  for (const body of [null, ['studio.fal', url], 'studio.fal', { provider: 'studio.fal' }, { provider: 'studio.fal', url, extra: true }]) refused(body);
  refused({ provider: 'studio.fal', types: ['image/png'], url, extra: true });
  refused({ provider: 'unknown', url });
  refused({ provider: '__proto__', url });
  refused({ provider: 'studio.fal', types: ['video/mp4'], url });
  refused({ provider: 'studio.fal', types: ['image/*'], url });
  refused({ provider: 'studio.fal', types: ['image/png', 'image/png'], url });
  refused({ provider: 'studio.fal', types: [], url });
  refused({ provider: 'studio.fal', types: 'image/png', url });
  refused({ provider: 'studio.fal', url: 5 });
  refused({ provider: 'studio.fal', url: `https://v3.fal.media/${'a'.repeat(8192)}` });
 });
 async function postFetch(policies, body) {
  const server = createBroker({ policies, timeoutMs: 1000 });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const client = http2.connect(`http://127.0.0.1:${server.address().port}`);
  try {
   const request = client.request({ ':method': 'POST', ':path': '/fetch', 'content-type': 'application/json' });
   let status = 0; let text = '';
   request.on('response', headers => { status = headers[':status']; });
   request.setEncoding('utf8');
   request.on('data', chunk => { text += chunk; });
   await new Promise((resolve, reject) => { request.on('end', resolve); request.on('error', reject); request.end(JSON.stringify(body)); });
   return { status, text };
  } finally {
   client.close();
   await new Promise(resolve => server.close(resolve));
  }
 }
it('refuses the pre-#294 mesh name by function and over HTTP with 400, since no route can send a mesh', async () => {
  const { policies } = await sourcePolicy();
  const url = 'https://v3.fal.media/model';
  assert.throws(() => policyForRequest(policies, { provider: 'studio.fal.mesh', url }), { message: 'invalid request' });
  assert.throws(() => policyForRequest(policies, { provider: 'studio.fal.mesh', types: ['model/gltf-binary'], url }), { message: 'invalid request' });
  const refused = await postFetch(policies, { provider: 'studio.fal.mesh', url });
  assert.equal(refused.status, 400);
  assert.equal(refused.text, '{"error":"media_fetch_refused"}');
 });
 it('the new body still narrows studio.fal to the requested types', async () => {
  const { policies } = await sourcePolicy();
  const url = 'https://v3.fal.media/image';
  const narrowed = policyForRequest(policies, { provider: 'studio.fal', types: ['image/jpeg'], url });
  assert.deepEqual([...narrowed.policy.types], ['image/jpeg']);
  assert.deepEqual([...narrowed.policy.hosts], [...policies['studio.fal'].hosts]);
  assert.throws(() => policyForRequest(policies, { provider: 'studio.fal', types: ['video/mp4'], url }), { message: 'invalid request' });
 });
 it('narrowed policies refuse the other kind of media on the wire', async () => {
  const { policies } = await sourcePolicy();
  const mesh = validGlb(), url = 'https://v3.fal.media/file';
  assert.throws(() => policyForRequest(policies, { provider: 'studio.fal', types: ['model/gltf-binary'], url }), { message: 'invalid request' });
  const imagesOnly = policyForRequest(policies, { provider: 'studio.fal', types: ['image/png', 'image/jpeg', 'image/webp'], url }).policy;
  await withFile(destination => assert.rejects(fetchFake(destination, imagesOnly, 'model/gltf-binary', mesh), /media type refused/));
  const pngOnly = policyForRequest(policies, { provider: 'studio.fal', types: ['image/png'], url }).policy;
  await withFile(destination => assert.rejects(fetchFake(destination, pngOnly, 'image/webp', png), /media type refused/));
  await withFile(async destination => assert.equal((await fetchFake(destination, pngOnly, 'image/png', png)).digest, digestOf(png)));
 });
 it('refuses the removed image alias', async () => {
  const { policies } = await sourcePolicy();
  const url = 'https://v3.fal.media/model';
  assert.throws(() => policyForRequest(policies, { provider: 'studio.fal.image', types: ['model/gltf-binary'], url }), { message: 'invalid request' });
  assert.throws(() => policyForRequest(policies, { provider: 'studio.fal.image', url }), { message: 'invalid request' });
 });
 it('accepts only the image types on the fal policy, refuses a mesh, and each route narrows to its own kind', async () => {
  const { table, policies } = await sourcePolicy();
  const mesh = validGlb();
  for (const host of ['fal.media', 'v3.fal.media', 'v3b.fal.media', 'storage.googleapis.com']) {
   await withFile(async destination => {
    const result = await fetchFake(destination, policies['studio.fal'], 'image/png', png, { url: `https://${host}/image` });
    assert.equal(result.digest, digestOf(png)); assert.equal(result.bytes, png.length);
   });
   await withFile(destination => assert.rejects(fetchFake(destination, policies['studio.fal'], 'model/gltf-binary', mesh, { url: `https://${host}/model` }), /media type refused/));
  }
  await withFile(destination => assert.rejects(fetchFake(destination, policies['studio.fal'], 'video/mp4', png), /media type refused/));
  await withFile(destination => assert.rejects(fetchFake(destination, policies['studio.fal'], 'application/zip', zip([{ name: 'model.glb', data: mesh }])), /media type refused/));
  await withFile(destination => assert.rejects(fetchFake(destination, policies['studio.fal'], 'image/png', mesh), /image type refused/));
  const routeTypes = Object.fromEntries(table.routes.filter(route => route.policy === 'studio.fal').map(route => [route.operationClass, route.types]));
  assert.deepEqual(routeTypes['still-edit'], ['image/png', 'image/jpeg', 'image/webp']);
  assert.equal(table.routes.some(route => route.types.includes('model/gltf-binary')), false, 'no route admits a mesh until its settlement is proven');
  assert.deepEqual([...policies['studio.fal'].types], ['image/png', 'image/jpeg', 'image/webp']);
 });
 it('extracts a bounded synthetic Atlas-style ZIP and returns the GLB digest, not the ZIP digest', async () => {
  const zipPolicy = parsePolicies(JSON.stringify({ 'test.atlas.3d': { hosts: ['atlas.example.com'], maxBytes: 4096, types: ['application/zip', 'model/gltf-binary'], archive: 'glb' } }))['test.atlas.3d'];
  const glb = validGlb();
  for (const [method, flags] of [[0, 0], [8, 0], [8, 8]]) await withFile(async destination => {
   const archive = zip([{ name: 'mesh/model.glb', data: glb, method, flags }, { name: 'notes.txt', data: Buffer.from('x'), method }]);
   const result = await fetchFake(destination, zipPolicy, 'application/zip', archive, { url: 'https://atlas.example.com/model.zip' });
   assert.equal(result.mediaType, 'model/gltf-binary');
   assert.equal(result.bytes, glb.length); assert.equal(result.digest, digestOf(glb));
   assert.notEqual(result.digest, digestOf(archive)); assert.deepEqual(await readFile(destination), glb);
  });
 });
 it('refuses ZIP bombs, excess expanded bytes and archive entry counts', async () => {
  const zipPolicy = parsePolicies(JSON.stringify({ p: { hosts: ['v3.fal.media'], maxBytes: 4096, types: ['application/zip', 'model/gltf-binary'], archive: 'glb' } })).p;
  const bomb = zip([{ name: 'model.glb', data: Buffer.alloc(65_536), method: 8 }]);
  const ratioPolicy = parsePolicies(JSON.stringify({ p: { hosts: ['v3.fal.media'], maxBytes: 131_072, types: ['application/zip', 'model/gltf-binary'], archive: 'glb' } })).p;
  await withFile(destination => assert.rejects(fetchFake(destination, ratioPolicy, 'application/zip', bomb), /size or ratio refused/));
  const overExpanded = zip([{ name: 'model.glb', data: Buffer.alloc(4097), method: 8 }]);
  await withFile(destination => assert.rejects(fetchFake(destination, zipPolicy, 'application/zip', overExpanded), /size or ratio refused/));
  const tooMany = zip(Array.from({ length: 65 }, (_, i) => ({ name: `${i}.txt`, data: Buffer.alloc(0) })));
  const largerPolicy = parsePolicies(JSON.stringify({ p: { hosts: ['v3.fal.media'], maxBytes: 16_384, types: ['application/zip', 'model/gltf-binary'], archive: 'glb' } })).p;
  await withFile(destination => assert.rejects(fetchFake(destination, largerPolicy, 'application/zip', tooMany), /archive directory refused/));
 });
 it('refuses ZIP paths, encrypted files, links, unsupported methods and ZIP64', async () => {
  const zipPolicy = parsePolicies(JSON.stringify({ p: { hosts: ['v3.fal.media'], maxBytes: 4096, types: ['application/zip', 'model/gltf-binary'], archive: 'glb' } })).p;
  for (const name of ['../model.glb', '/model.glb', 'C:/model.glb', 'dir\\\\model.glb', 'dir/../model.glb', 'bad\0model.glb']) {
   await withFile(destination => assert.rejects(fetchFake(destination, zipPolicy, 'application/zip', zip([{ name, data: validGlb() }])), /archive name refused/));
  }
  for (const file of [
   { name: 'model.glb', data: validGlb(), flags: 1 },
   { name: 'model.glb', data: validGlb(), method: 12 },
   { name: 'model.glb', data: validGlb(), attributes: 0xa0000000 },
   { name: 'model.glb', data: validGlb(), extra: Buffer.from([1, 0, 0, 0]) },
  ]) await withFile(destination => assert.rejects(fetchFake(destination, zipPolicy, 'application/zip', zip([file])), /archive|ZIP64/));
  const multipleDisks = zip([{ name: 'model.glb', data: validGlb() }]);
  multipleDisks.writeUInt16LE(1, multipleDisks.length - 18);
  await withFile(destination => assert.rejects(fetchFake(destination, zipPolicy, 'application/zip', multipleDisks), /archive directory refused/));
 });
 it('refuses zero or multiple GLBs, corrupt CRC, false entry sizes and invalid GLB data', async () => {
  const zipPolicy = parsePolicies(JSON.stringify({ p: { hosts: ['v3.fal.media'], maxBytes: 4096, types: ['application/zip', 'model/gltf-binary'], archive: 'glb' } })).p;
  const glb = validGlb(), badHeader = Buffer.from(glb);
  badHeader.write('nope', 0, 'ascii');
  for (const [archive, error] of [
   [zip([{ name: 'readme.txt', data: Buffer.from('x') }]), /GLB count/],
   [zip([{ name: 'one.glb', data: glb }, { name: 'two.glb', data: glb }]), /GLB count/],
   [zip([{ name: 'model.glb', data: glb, crc: 0 }]), /CRC/],
   [zip([{ name: 'model.glb', data: badHeader }]), /GLB header/],
  ]) await withFile(destination => assert.rejects(fetchFake(destination, zipPolicy, 'application/zip', archive), error));
  const outside = zip([{ name: 'model.glb', data: glb, method: 8 }]);
  const central = outside.readUInt32LE(outside.length - 6);
  outside.writeUInt32LE(0xfffffffe, 18); outside.writeUInt32LE(0xfffffffe, central + 20);
  await withFile(destination => assert.rejects(fetchFake(destination, zipPolicy, 'application/zip', outside), /archive size/));
  const descriptor = zip([{ name: 'model.glb', data: glb, method: 8, flags: 8 }]);
  const descriptorDirectory = descriptor.readUInt32LE(descriptor.length - 6);
  const descriptorOffset = 30 + descriptor.readUInt16LE(26) + descriptor.readUInt16LE(28) + descriptor.readUInt32LE(descriptorDirectory + 20);
  descriptor.writeUInt32LE(0, descriptorOffset + 4);
  await withFile(destination => assert.rejects(fetchFake(destination, zipPolicy, 'application/zip', descriptor), /archive descriptor/));
  const overlap = zip([{ name: 'same.glb', data: glb }, { name: 'same.glb', data: glb }]);
  const directoryStart = overlap.readUInt32LE(overlap.length - 6);
  const second = directoryStart + 46 + overlap.readUInt16LE(directoryStart + 28) + overlap.readUInt16LE(directoryStart + 30) + overlap.readUInt16LE(directoryStart + 32);
  overlap.writeUInt32LE(0, second + 42);
  await withFile(destination => assert.rejects(fetchFake(destination, zipPolicy, 'application/zip', overlap), /archive overlap/));
  for (const mutate of [
   bytes => { bytes[0] |= 0x80; },
   bytes => bytes.writeUInt32LE(1, 4),
   bytes => bytes.writeUInt32LE(bytes.length + 1, 8),
   bytes => bytes.writeUInt32LE(0x004e4942, 16),
   bytes => bytes.write('x', 20),
  ]) {
   const invalid = Buffer.from(glb); mutate(invalid);
   await withFile(destination => assert.rejects(fetchFake(destination, zipPolicy, 'model/gltf-binary', invalid), /GLB/));
  }
 });
 it('refuses bad policies and preserves legacy default MIME behavior', async () => {
  for (const item of [
   { hosts: ['v3.fal.media'], maxBytes: 5, types: [] },
   { hosts: ['v3.fal.media'], maxBytes: 5, types: ['image/*'] },
   { hosts: ['v3.fal.media'], maxBytes: 5, types: ['Image/PNG'] },
   { hosts: ['v3.fal.media'], maxBytes: 5, types: ['image/png', 'image/png'] },
   { hosts: ['v3.fal.media'], maxBytes: 5, types: ['application/zip'], archive: 'glb' },
   { hosts: ['v3.fal.media'], maxBytes: 5, types: ['application/zip', 'model/gltf-binary'], archive: 'other' },
  ]) assert.throws(() => parsePolicies(JSON.stringify({ p: item })), /invalid broker/);
  await withFile(async destination => {
   const result = await fetchFake(destination, policy, 'application/octet-stream', Buffer.from('data'), { url: 'https://cdn.example.com/file' });
   assert.equal(result.mediaType, 'application/octet-stream');
  });
 });
 it('pins each DNS answer across lookups, and refuses private redirects and unapproved hosts', async () => {
  const { policies } = await sourcePolicy();
  let resolutions = 0; const seen = [];
  await withFile(async destination => {
   const result = await fetchFake(destination, policies['studio.fal'], 'image/png', png, {
    resolve: async () => (++resolutions === 1 ? [{ address: '8.8.8.8', family: 4 }] : [{ address: '127.0.0.1', family: 4 }]), seen,
   });
   assert.equal(result.bytes, png.length); assert.equal(resolutions, 1); assert.equal(seen[0].address, '8.8.8.8');
  });
  let connects = 0;
  await withFile(destination => assert.rejects(fetchFake(destination, policies['studio.fal'], 'image/png', png, {
   resolve: async () => [{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.1', family: 4 }],
   requester: () => { connects++; throw Error('unexpected'); },
  }), /DNS refused/));
  assert.equal(connects, 0);
  const redirected = fakeRequester([{ status: 302, headers: { location: 'https://fal.media/x' } }], []);
  await withFile(destination => assert.rejects(fetchFake(destination, policies['studio.fal'], 'image/png', png, {
   requester: redirected, resolve: async host => [{ address: host === 'fal.media' ? '127.0.0.1' : '8.8.8.8', family: 4 }],
  }), /DNS refused/));
  const outside = fakeRequester([{ status: 302, headers: { location: 'https://attacker.invalid/x' } }], []);
  await withFile(destination => assert.rejects(fetchFake(destination, policies['studio.fal'], 'image/png', png, { requester: outside }), /URL refused/));
 });
 it('refuses unknown KIE policy without an upstream request', async () => {
  const { policies } = await sourcePolicy();
  let called = false;
  await withFile(destination => assert.rejects(downloadMedia({
   url: 'https://unknown.example.com/result', policy: policies.kie, destination, timeoutMs: 1000, resolve: publicDns,
   requester: () => { called = true; throw Error('unexpected'); },
  }), /broker not configured/));
  assert.equal(called, false);
  const broker = createBroker({ policies, timeoutMs: 1000 });
  const req = Readable.from([Buffer.from(JSON.stringify({ provider: 'kie', url: 'https://unknown.example.com/result' }))]);
  req.method = 'POST'; req.url = '/fetch';
  const chunks = [];
  const res = new Writable({ write(chunk, _encoding, callback) { chunks.push(Buffer.from(chunk)); callback(); } });
  res.writeHead = status => { res.statusCode = status; res.headersSent = true; };
  const done = new Promise((resolve, reject) => { res.on('finish', resolve); res.on('error', reject); });
  broker.emit('request', req, res);
  await done;
  assert.equal(res.statusCode, 400); assert.equal(Buffer.concat(chunks).toString(), '{"error":"media_fetch_refused"}');
 });
});
