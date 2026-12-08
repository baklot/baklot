import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const ociIndex = "application/vnd.oci.image.index.v1+json";
const ociManifest = "application/vnd.oci.image.manifest.v1+json";
const raw = "application/vnd.oci.image.layer.v1.tar";
const gzip = `${raw}+gzip`;
const zstd = `${raw}+zstd`;
const packPath = (...parts: string[]) => ["app", "packs", "runtime-smoke", ...parts].join("/");
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture() {
 const root = mkdtempSync(join(tmpdir(), "image-layers-")); roots.push(root);
 const archive = join(root, "archive"); mkdirSync(archive);
 return { root, archive };
}
function tar(root: string, files: Record<string, string>): Buffer<ArrayBuffer> {
 const dir = mkdtempSync(join(root, "layer-"));
 for (const [name, content] of Object.entries(files)) {
  const path = join(dir, name); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content);
 }
 const result = spawnSync("tar", ["-cf", "-", "-C", dir, "."]);
 if (result.status !== 0) throw new Error(result.stderr.toString());
 return Buffer.from(result.stdout);
}
function blob(archive: string, bytes: Buffer | Uint8Array, mediaType: string) {
 const digest = createHash("sha256").update(bytes).digest("hex");
 const path = join(archive, "blobs", "sha256", digest);
 mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, bytes);
 return { mediaType, digest: `sha256:${digest}`, size: bytes.length };
}
function jsonBlob(archive: string, value: object, mediaType: string) {
 return blob(archive, Buffer.from(JSON.stringify(value)), mediaType);
}
function image(archive: string, layers: object[]) {
 return jsonBlob(archive, { schemaVersion: 2, mediaType: ociManifest, layers }, ociManifest);
}
function index(archive: string, manifests: object[]) {
 writeFileSync(join(archive, "index.json"), JSON.stringify({ schemaVersion: 2, mediaType: ociIndex, manifests }));
}
function legacy(archive: string, entries: Record<string, Uint8Array<ArrayBuffer>>) {
 const diffIds: string[] = [];
 for (const [name, contents] of Object.entries(entries)) {
  const path = join(archive, name); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, contents);
  const uncompressed = contents[0] === 0x1f && contents[1] === 0x8b ? Bun.gunzipSync(contents) :
   contents[0] === 0x28 && contents[1] === 0xb5 ? Bun.zstdDecompressSync(contents) : contents;
  diffIds.push(`sha256:${createHash("sha256").update(uncompressed).digest("hex")}`);
 }
 writeFileSync(join(archive, "config.json"), JSON.stringify({ rootfs: { type: "layers", diff_ids: diffIds } }));
 writeFileSync(join(archive, "manifest.json"), JSON.stringify([{ Config: "config.json", Layers: Object.keys(entries) }]));
}
function scan(archive: string) {
 const exported = spawnSync("tar", ["-cf", "-", "-C", archive, "."]);
 if (exported.status !== 0) throw new Error(exported.stderr.toString());
 const extracted = mkdtempSync(join(dirname(archive), "extracted-"));
 const unpacked = spawnSync("tar", ["-xf", "-", "-C", extracted], { input: exported.stdout });
 if (unpacked.status !== 0) throw new Error(unpacked.stderr.toString());
 return spawnSync(process.execPath, [join(import.meta.dir, "scan-image-layers.ts"), extracted, "fixture"], { encoding: "utf8" });
}
function fails(archive: string, expected: RegExp) {
 const result = scan(archive);
 expect(result.status).not.toBe(0);
 expect(result.stderr).toMatch(expected);
}

test("scans a nested OCI index with raw, gzip and zstd layers and skips an annotated attestation", () => {
 const { root, archive } = fixture();
 const bytes = tar(root, { "app/ok.txt": "clean" });
 const layers = [blob(archive, bytes, raw), blob(archive, Bun.gzipSync(bytes), gzip), blob(archive, Bun.zstdCompressSync(bytes), zstd)];
 const nested = jsonBlob(archive, { schemaVersion: 2, mediaType: ociIndex, manifests: [image(archive, layers)] }, ociIndex);
 index(archive, [nested, { mediaType: ociManifest, annotations: { "vnd.docker.reference.type": "attestation-manifest" } }]);
 const result = scan(archive);
 expect(result.status).toBe(0);
 expect(result.stdout).toContain("scanned 3 image layer(s)");
});

test("rejects a canary in a lower OCI layer even when a later layer whiteouts it", () => {
 const { root, archive } = fixture();
 const lower = blob(archive, tar(root, { [packPath("runtime-canary.txt")]: "private" }), raw);
 const upper = blob(archive, tar(root, { [packPath(".wh.runtime-canary.txt")]: "" }), raw);
 index(archive, [image(archive, [lower, upper])]);
 fails(archive, /undeclared pack content.*runtime-canary\.txt/);
});

test("scans all legacy Docker layers", () => {
 const { root, archive } = fixture();
 const bytes = tar(root, { "app/ok.txt": "clean" });
 legacy(archive, { "first/layer.tar": bytes, "second/layer.tar": Bun.gzipSync(bytes) });
 const clean = scan(archive);
 expect(clean.status).toBe(0);
 expect(clean.stdout).toContain("scanned 2 image layer(s)");
 legacy(archive, { "first/layer.tar": tar(root, { [packPath("catalog", "sources", "example.json")]: "private" }), "second/layer.tar": Bun.gzipSync(bytes) });
 fails(archive, /undeclared pack content.*catalog\/sources/);
});

test("rejects a missing or digest-corrupt OCI layer", () => {
 const { root, archive } = fixture();
 const layer = blob(archive, tar(root, { "app/ok.txt": "payload-to-corrupt" }), raw);
 const path = join(archive, "blobs", "sha256", layer.digest.slice(7));
 index(archive, [image(archive, [layer])]);
 const bytes = readFileSync(path);
 rmSync(path);
 fails(archive, /ENOENT/);
 const offset = bytes.indexOf(Buffer.from("payload-to-corrupt"));
 expect(offset).toBeGreaterThanOrEqual(0);
 bytes[offset] = bytes[offset]! ^ 1;
 writeFileSync(path, bytes);
 fails(archive, /digest mismatch for layer/);
});

test.each(["gzip", "zstd"] as const)("rejects corrupt %s data with a valid descriptor digest", (kind) => {
 const { root, archive } = fixture();
 const bytes = tar(root, { "app/ok.txt": "clean" });
 const compressed = kind === "gzip" ? Bun.gzipSync(bytes) : Bun.zstdCompressSync(bytes);
 const corrupt = compressed.slice(0, compressed.length - 5);
 index(archive, [image(archive, [blob(archive, corrupt, kind === "gzip" ? gzip : zstd)])]);
 fails(archive, /invalid layer|tar failed/);
});

test("rejects corrupt or missing legacy tar layers", () => {
 const { archive } = fixture();
 legacy(archive, { "missing/layer.tar": Buffer.from("not a tar") });
 fails(archive, /tar failed|invalid layer/);
 rmSync(join(archive, "missing/layer.tar"));
 fails(archive, /ENOENT/);
});

test("rejects unsupported media types and zero-layer images", () => {
 const { root, archive } = fixture();
 const bytes = tar(root, { "app/ok.txt": "clean" });
 index(archive, [image(archive, [blob(archive, bytes, "application/example")])]);
 fails(archive, /unsupported layer type/);
 index(archive, [image(archive, [])]);
 fails(archive, /has no layers/);
 index(archive, []);
 fails(archive, /no image layers found/);
});

test("fails closed on broken OCI metadata even when a legacy manifest exists", () => {
 const { root, archive } = fixture();
 legacy(archive, { "clean/layer.tar": tar(root, { "app/ok.txt": "clean" }) });
 writeFileSync(join(archive, "index.json"), "not JSON");
 fails(archive, /invalid JSON in index\.json/);
});

test.each([
 packPath("release.ts"),
 packPath("catalog", "sources", "provider.json"),
])("rejects undeclared pack file %s", (name) => {
 const { root, archive } = fixture();
 index(archive, [image(archive, [blob(archive, tar(root, { [name]: "private" }), raw)])]);
 fails(archive, /undeclared pack content/);
});

test("reports tar header errors even when the layer digest and end blocks are valid", () => {
 const { root, archive } = fixture();
 const bytes = tar(root, { "app/ok.txt": "clean" });
 bytes[0] = bytes[0]! ^ 1;
 index(archive, [image(archive, [blob(archive, bytes, raw)])]);
 fails(archive, /tar failed/);
});

test("rejects an unsupported nested descriptor even alongside a valid image", () => {
 const { root, archive } = fixture();
 const valid = image(archive, [blob(archive, tar(root, { "app/ok.txt": "clean" }), raw)]);
 const unknown = jsonBlob(archive, { schemaVersion: 2 }, "application/example");
 index(archive, [valid, unknown]);
 fails(archive, /unsupported manifest type/);
});

test("scans shared OCI blobs once without accepting conflicting descriptors", () => {
 const { root, archive } = fixture();
 const layer = blob(archive, tar(root, { "app/ok.txt": "clean" }), raw);
 index(archive, [image(archive, [layer]), image(archive, [layer])]);
 const clean = scan(archive);
 expect(clean.status).toBe(0);
 expect(clean.stdout).toContain("scanned 1 image layer(s)");
 index(archive, [image(archive, [layer]), image(archive, [{ ...layer, size: layer.size + 1 }])]);
 fails(archive, /size mismatch/);
});

test("rejects legacy tar content corruption that leaves the tar structure valid", () => {
 const { root, archive } = fixture();
 const bytes = tar(root, { "app/ok.txt": "payload-to-corrupt" });
 legacy(archive, { "first/layer.tar": bytes });
 const offset = bytes.indexOf(Buffer.from("payload-to-corrupt"));
 expect(offset).toBeGreaterThanOrEqual(0);
 bytes[offset] = bytes[offset]! ^ 1;
 writeFileSync(join(archive, "first/layer.tar"), bytes);
 fails(archive, /diff ID mismatch/);
});

test("rejects a legacy manifest with missing or mismatched config diff IDs", () => {
 const { root, archive } = fixture();
 legacy(archive, { "first/layer.tar": tar(root, { "app/ok.txt": "clean" }) });
 writeFileSync(join(archive, "config.json"), JSON.stringify({ rootfs: { diff_ids: [] } }));
 fails(archive, /diff IDs do not match layers/);
 rmSync(join(archive, "config.json"));
 fails(archive, /ENOENT/);
});

test("rejects a tar truncated after valid entries even with a matching OCI digest", () => {
 const { root, archive } = fixture();
 const bytes = tar(root, { "app/ok.txt": "clean" });
 let last = bytes.length - 1;
 while (last >= 0 && bytes[last] === 0) last--;
 const truncated = bytes.subarray(0, Math.ceil((last + 1) / 512) * 512);
 index(archive, [image(archive, [blob(archive, truncated, raw)])]);
 fails(archive, /invalid layer|tar failed/);
});
