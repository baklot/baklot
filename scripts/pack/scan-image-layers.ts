import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, createReadStream, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createZstdDecompress } from "node:zlib";

const indexes = ["application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json"];
const manifests = ["application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json"];
const attestations = ["application/vnd.in-toto+json", "application/vnd.docker.attestation.manifest.v1+json"];
const artifactManifest = "application/vnd.oci.artifact.manifest.v1+json";
const layerTypes: Record<string, Compression> = {
 "application/vnd.oci.image.layer.v1.tar": "raw",
 "application/vnd.oci.image.layer.v1.tar+gzip": "gzip",
 "application/vnd.oci.image.layer.v1.tar+zstd": "zstd",
 "application/vnd.oci.image.layer.nondistributable.v1.tar": "raw",
 "application/vnd.oci.image.layer.nondistributable.v1.tar+gzip": "gzip",
 "application/vnd.oci.image.layer.nondistributable.v1.tar+zstd": "zstd",
 "application/vnd.docker.image.rootfs.diff.tar": "raw",
 "application/vnd.docker.image.rootfs.diff.tar.gzip": "gzip",
 "application/vnd.docker.image.rootfs.foreign.diff.tar.gzip": "gzip",
};
type Compression = "raw" | "gzip" | "zstd";
type ObjectValue = Record<string, unknown>;
type Descriptor = { mediaType: string; digest: string; size: number };

function object(value: unknown, context: string): ObjectValue {
 if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${context} is not an object`);
 return value as ObjectValue;
}
function parseJson(bytes: Buffer, context: string): unknown {
 try { return JSON.parse(bytes.toString("utf8")); }
 catch { throw new Error(`invalid JSON in ${context}`); }
}
function descriptor(value: unknown): Descriptor {
 const record = object(value, "descriptor");
 const { mediaType, digest, size } = record;
 if (typeof mediaType !== "string" || typeof digest !== "string" || typeof size !== "number" || !Number.isSafeInteger(size) || size < 0)
  throw new Error("invalid descriptor mediaType, digest, or size");
 const validDigest = /^sha256:[a-f0-9]{64}$/.test(digest) || /^sha512:[a-f0-9]{128}$/.test(digest);
 if (!validDigest) throw new Error(`unsupported or invalid digest ${digest}`);
 return { mediaType, digest, size };
}
function isAttestation(value: ObjectValue): boolean {
 const annotations = value["annotations"];
 return (typeof value["artifactType"] === "string" && attestations.includes(value["artifactType"])) ||
  (typeof value["mediaType"] === "string" && attestations.includes(value["mediaType"])) ||
  (!!annotations && typeof annotations === "object" && !Array.isArray(annotations) && (annotations as ObjectValue)["vnd.docker.reference.type"] === "attestation-manifest");
}
function blobPath(root: string, item: Descriptor): string {
 const [algorithm, hash] = item.digest.split(":");
 return join(root, "blobs", algorithm!, hash!);
}
function checkSize(path: string, item: Descriptor): void {
 const stat = statSync(path);
 if (!stat.isFile()) throw new Error(`blob is not a file: ${item.digest}`);
 if (stat.size !== item.size) throw new Error(`size mismatch for ${item.digest}`);
}
function readBlobJson(root: string, item: Descriptor): ObjectValue {
 const path = blobPath(root, item);
 checkSize(path, item);
 const bytes = readFileSync(path);
 const [algorithm, expected] = item.digest.split(":");
 if (createHash(algorithm!).update(bytes).digest("hex") !== expected) throw new Error(`digest mismatch for ${item.digest}`);
 return object(parseJson(bytes, item.digest), item.digest);
}
function compressionForLegacy(path: string): Compression {
 const fd = openSync(path, "r");
 const bytes = Buffer.alloc(4);
 let count: number;
 try { count = readSync(fd, bytes, 0, 4, 0); }
 finally { closeSync(fd); }
 if (count >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) return "gzip";
 if (count === 4 && bytes[0] === 0x28 && bytes[1] === 0xb5 && bytes[2] === 0x2f && bytes[3] === 0xfd) return "zstd";
 return "raw";
}
function forbiddenPath(path: string): boolean {
 const normalized = posix.normalize(path);
 return /(^|\/)runtime-canary\.txt/.test(normalized) ||
  /(^|\/)runtime-smoke\/release\.ts/.test(normalized) ||
  /(^|\/)runtime-smoke\/catalog\/sources(?:\/|$)/.test(normalized);
}

async function scanLayer(path: string, compression: Compression, item?: Descriptor, diffId?: string): Promise<void> {
 if (item) checkSize(path, item);
 const hash = item ? createHash(item.digest.split(":")[0]!) : undefined;
 const diffHash = diffId ? createHash(diffId.split(":")[0]!) : undefined;
 const digestStream = new Transform({ transform(chunk: Buffer, _encoding, callback) { hash?.update(chunk); callback(null, chunk); } });
 // tar implementations may accept truncated archives. Require the two POSIX end blocks too.
 const tail = Buffer.alloc(1024);
 let tailSize = 0;
 let length = 0;
 const tarStream = new Transform({
  transform(chunk: Buffer, _encoding, callback) {
   diffHash?.update(chunk);
   length += chunk.length;
   if (chunk.length >= tail.length) { chunk.copy(tail, 0, chunk.length - tail.length); tailSize = tail.length; }
   else {
    const discard = Math.max(0, tailSize + chunk.length - tail.length);
    if (discard) { tail.copy(tail, 0, discard, tailSize); tailSize -= discard; }
    chunk.copy(tail, tailSize); tailSize += chunk.length;
   }
   callback(null, chunk);
  },
  flush(callback) {
   if (length % 512 !== 0 || tailSize !== tail.length || tail.some((byte) => byte !== 0)) callback(new Error("truncated or invalid tar end blocks"));
   else callback();
  },
 });
 // Read through end blocks to validate compressed checksums and trailing records.
 const tar = spawn("tar", ["-t", "--ignore-zeros", "-f", "-"], { stdio: ["pipe", "pipe", "inherit"] });
 const { promise: exit, resolve: resolveExit, reject } = Promise.withResolvers<number>();
 tar.once("error", reject);
 tar.once("close", (code, signal) => code === null ? reject(new Error(`tar terminated by ${signal}`)) : resolveExit(code));
 let forbidden: string | undefined;
 const listing = (async () => {
  for await (const entry of createInterface({ input: tar.stdout, crlfDelay: Infinity })) {
   if (!forbidden && forbiddenPath(entry)) forbidden = entry;
  }
 })();
 const decode = compression === "gzip" ? createGunzip() : compression === "zstd" ? createZstdDecompress() : undefined;
 const streaming = decode ? pipeline(createReadStream(path), digestStream, decode, tarStream, tar.stdin) : pipeline(createReadStream(path), digestStream, tarStream, tar.stdin);
 const [streamResult, listingResult, exitResult] = await Promise.allSettled([streaming, listing, exit]);
 if (exitResult.status === "rejected") throw exitResult.reason;
 if (exitResult.value !== 0) throw new Error(`tar failed for layer ${path} (exit ${exitResult.value})`);
 if (streamResult.status === "rejected") throw new Error(`invalid layer ${path}: ${String(streamResult.reason)}`);
 if (listingResult.status === "rejected") throw listingResult.reason;
 if (item && hash!.digest("hex") !== item.digest.split(":")[1]) throw new Error(`digest mismatch for layer ${item.digest}`);
 if (diffId && diffHash!.digest("hex") !== diffId.split(":")[1]) throw new Error(`diff ID mismatch for layer ${path}`);
 if (forbidden) throw new Error(`undeclared pack content found in layer ${path}: ${forbidden}`);
}

async function scanOci(root: string): Promise<number> {
 let layers = 0;
 const active = new Set<string>();
 const seenLayers = new Set<string>();
 async function visitIndex(index: ObjectValue): Promise<void> {
  if (index["schemaVersion"] !== 2 || !Array.isArray(index["manifests"])) throw new Error("invalid OCI image index");
  for (const value of index["manifests"]) {
   const record = object(value, "index descriptor");
   if (isAttestation(record)) continue;
   const item = descriptor(record);
   if (!indexes.includes(item.mediaType) && !manifests.includes(item.mediaType) && item.mediaType !== artifactManifest)
    throw new Error(`unsupported manifest type ${item.mediaType}`);
   if (active.has(item.digest)) throw new Error(`cyclic image index at ${item.digest}`);
   active.add(item.digest);
   const document = readBlobJson(root, item);
   if (isAttestation(document)) { active.delete(item.digest); continue; }
   if (document["mediaType"] !== undefined && document["mediaType"] !== item.mediaType) throw new Error(`manifest media type mismatch for ${item.digest}`);
   if (indexes.includes(item.mediaType)) await visitIndex(document);
   else {
    if (!manifests.includes(item.mediaType)) throw new Error(`unsupported artifact manifest ${item.digest}`);
    if (document["schemaVersion"] !== 2 || !Array.isArray(document["layers"]) || document["layers"].length === 0)
     throw new Error(`image manifest ${item.digest} has no layers`);
    for (const value of document["layers"]) {
     const layer = descriptor(value);
     const compression = Object.hasOwn(layerTypes, layer.mediaType) ? layerTypes[layer.mediaType] : undefined;
     if (!compression) throw new Error(`unsupported layer type ${layer.mediaType}`);
     const key = `${layer.digest}:${layer.size}:${compression}`;
     if (!seenLayers.has(key)) {
      await scanLayer(blobPath(root, layer), compression, layer);
      seenLayers.add(key);
      layers++;
     }
    }
   }
   active.delete(item.digest);
  }
 }
 const index = object(parseJson(readFileSync(join(root, "index.json")), "index.json"), "index.json");
 if (index["mediaType"] !== undefined && (typeof index["mediaType"] !== "string" || !indexes.includes(index["mediaType"]))) throw new Error(`unsupported index type ${String(index["mediaType"])}`);
 await visitIndex(index);
 if (!layers) throw new Error("no image layers found in OCI index");
 return layers;
}
function archivePath(root: string, name: unknown): string {
 if (typeof name !== "string" || !name || isAbsolute(name)) throw new Error("invalid Docker archive path");
 const path = resolve(root, name);
 const rel = relative(root, path);
 if (rel === ".." || rel.startsWith(`..${sep}`)) throw new Error(`Docker path escapes archive: ${name}`);
 return path;
}
async function scanDocker(root: string): Promise<number> {
 const manifest = parseJson(readFileSync(join(root, "manifest.json")), "manifest.json");
 if (!Array.isArray(manifest) || !manifest.length) throw new Error("invalid or empty Docker manifest");
 let layers = 0;
 for (const value of manifest) {
  const image = object(value, "Docker image manifest");
  if (!Array.isArray(image["Layers"]) || !image["Layers"].length) throw new Error("Docker image manifest has no layers");
  const configPath = archivePath(root, image["Config"]);
  const config = object(parseJson(readFileSync(configPath), configPath), "Docker image config");
  const rootfs = object(config["rootfs"], "Docker image rootfs");
  const diffIds = rootfs["diff_ids"];
  if (!Array.isArray(diffIds) || diffIds.length !== image["Layers"].length) throw new Error("Docker config diff IDs do not match layers");
  for (const [index, name] of image["Layers"].entries()) {
   const diffId: unknown = diffIds[index];
   if (typeof diffId !== "string" || !(/^sha256:[a-f0-9]{64}$/.test(diffId) || /^sha512:[a-f0-9]{128}$/.test(diffId)))
    throw new Error(`invalid Docker diff ID for layer ${index}`);
   const path = archivePath(root, name);
   await scanLayer(path, compressionForLegacy(path), undefined, diffId);
   layers++;
  }
 }
 return layers;
}

const root = resolve(process.argv[2] ?? "");
const name = process.argv[3] ?? root;
try {
 if (!process.argv[2]) throw new Error("usage: scan-image-layers.ts EXTRACTED_IMAGE [NAME]");
 const layers = existsSync(join(root, "index.json")) || existsSync(join(root, "oci-layout")) ? await scanOci(root) : await scanDocker(root);
 console.log(`scanned ${layers} image layer(s) for ${name}`);
} catch (error) {
 console.error(`image layer scan failed for ${name}: ${error instanceof Error ? error.message : String(error)}`);
 process.exitCode = 1;
}
