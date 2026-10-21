import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_CHILD_ERROR_BYTES,
  MAX_PROTOCOL_PAYLOAD_BYTES,
  truncateError,
} from "../src/bundle-entry.ts";
import { IncrementalStdoutParser } from "../src/bundle-subprocess.ts";

const assemblyPackageDir = path.resolve(__dirname, "..");
const resolvedSdkUrl = import.meta.resolve("@remotion/bundler");
let resolvedSdkPath: string;
try {
  resolvedSdkPath = fileURLToPath(resolvedSdkUrl);
} catch {
  resolvedSdkPath = resolvedSdkUrl;
}
let resolvedRequirePath: string | undefined;
try {
  resolvedRequirePath = require.resolve("@remotion/bundler", {
    paths: [assemblyPackageDir, path.resolve(assemblyPackageDir, "src")],
  });
} catch {}

describe("bundle-entry error budgeting and framed output", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "backlot-entry-test-"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  describe("truncateError dual budgeting", () => {
    it("preserves short error text unchanged", () => {
      const shortMsg = "SyntaxError: Unexpected token in Root.tsx";
      const result = truncateError(shortMsg);
      expect(result).toBe(shortMsg);
      expect(Buffer.byteLength(result, "utf8")).toBeLessThanOrEqual(MAX_CHILD_ERROR_BYTES);
    });

    it("bounds long ASCII errors and attaches truncation marker", () => {
      const prefix = "Webpack compilation failed: ";
      const longMsg = prefix + "a".repeat(20_000);
      const result = truncateError(longMsg);

      expect(result.startsWith(prefix)).toBe(true);
      expect(result.endsWith("... [truncated]")).toBe(true);
      expect(Buffer.byteLength(result, "utf8")).toBeLessThanOrEqual(MAX_CHILD_ERROR_BYTES);

      const serialized = JSON.stringify({ ok: false, error: result });
      expect(Buffer.byteLength(serialized, "utf8")).toBeLessThanOrEqual(MAX_PROTOCOL_PAYLOAD_BYTES);
    });

    it("bounds NUL and control-heavy errors against the JSON-escaped payload limit", () => {
      const prefix = "NullByteOverflowError: ";
      // 10,000 NUL bytes: raw is 10,000 bytes, but JSON escaped (\u0000) is 60,000 bytes!
      const controlHeavyMsg = prefix + "\0".repeat(10_000);
      const result = truncateError(controlHeavyMsg);

      expect(result.startsWith(prefix)).toBe(true);
      expect(result.endsWith("... [truncated]")).toBe(true);
      expect(Buffer.byteLength(result, "utf8")).toBeLessThanOrEqual(MAX_CHILD_ERROR_BYTES);

      const serialized = JSON.stringify({ ok: false, error: result });
      expect(Buffer.byteLength(serialized, "utf8")).toBeLessThanOrEqual(MAX_PROTOCOL_PAYLOAD_BYTES);
    });

    it("bounds quotes and backslashes that expand under JSON serialization", () => {
      const prefix = "EscapeHeavyError: ";
      const escapeMsg = prefix + '"\\"\n\t'.repeat(2000);
      const result = truncateError(escapeMsg);

      expect(result.startsWith(prefix)).toBe(true);
      expect(result.endsWith("... [truncated]")).toBe(true);
      expect(Buffer.byteLength(result, "utf8")).toBeLessThanOrEqual(MAX_CHILD_ERROR_BYTES);

      const serialized = JSON.stringify({ ok: false, error: result });
      expect(Buffer.byteLength(serialized, "utf8")).toBeLessThanOrEqual(MAX_PROTOCOL_PAYLOAD_BYTES);
    });

    it("preserves multibyte surrogate pairs without splitting code points", () => {
      const prefix = "EmojiError: ";
      const emojiMsg = prefix + "🚀🌟🔥🎉".repeat(1000);
      const result = truncateError(emojiMsg);

      expect(result.startsWith(prefix)).toBe(true);
      expect(result.endsWith("... [truncated]")).toBe(true);
      expect(Buffer.byteLength(result, "utf8")).toBeLessThanOrEqual(MAX_CHILD_ERROR_BYTES);

      // Verify no split surrogate in result
      for (let i = 0; i < result.length; i++) {
        const code = result.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff) {
          expect(i + 1).toBeLessThan(result.length);
          const next = result.charCodeAt(i + 1);
          expect(next).toBeGreaterThanOrEqual(0xdc00);
          expect(next).toBeLessThanOrEqual(0xdfff);
          i++;
        }
      }

      const serialized = JSON.stringify({ ok: false, error: result });
      expect(Buffer.byteLength(serialized, "utf8")).toBeLessThanOrEqual(MAX_PROTOCOL_PAYLOAD_BYTES);
    });

    it("handles lone surrogates without splitting or throwing", () => {
      const prefix = "LoneSurrogateError: ";
      const loneSurrogateMsg = prefix + "\uD800".repeat(3000);
      const result = truncateError(loneSurrogateMsg);

      expect(result.startsWith(prefix)).toBe(true);
      expect(result.endsWith("... [truncated]")).toBe(true);
      expect(Buffer.byteLength(result, "utf8")).toBeLessThanOrEqual(MAX_CHILD_ERROR_BYTES);

      const serialized = JSON.stringify({ ok: false, error: result });
      expect(Buffer.byteLength(serialized, "utf8")).toBeLessThanOrEqual(MAX_PROTOCOL_PAYLOAD_BYTES);
    });
  });

  describe("wire proof: leading newline and parser decoding in isolated child", () => {
    it("parses success record cleanly even when previous stdout wrote progress without newline", async () => {
      const dummyEntry = path.join(tmpDir, "Root.tsx");
      await fs.writeFile(dummyEntry, "export default {};\n", "utf8");
      const outDir = path.join(tmpDir, "out");

      const runnerCode = `
import { mock } from "bun:test";

const mockBundle = () => ({
  bundle: async () => {
    process.stdout.write("compilation-progress-no-newline");
    return "/test/owned/bundle-location";
  },
});

mock.module("@remotion/bundler", mockBundle);
mock.module(${JSON.stringify(resolvedSdkUrl)}, mockBundle);
mock.module(${JSON.stringify(resolvedSdkPath)}, mockBundle);
${resolvedRequirePath ? `mock.module(${JSON.stringify(resolvedRequirePath)}, mockBundle);` : ""}

// Dynamic import required so mock.module registers before bundle-entry evaluates
const { runBundleEntry } = await import(${JSON.stringify(path.resolve(__dirname, "../src/bundle-entry.ts"))});
await runBundleEntry();
`;
      const runnerScript = path.join(tmpDir, "runner-success.ts");
      await fs.writeFile(runnerScript, runnerCode, "utf8");

      const proc = Bun.spawn([process.execPath, runnerScript], {
        cwd: assemblyPackageDir,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });

      const requestPayload = JSON.stringify({
        entryPoint: dummyEntry,
        outDir,
        rootDir: tmpDir,
      });

      proc.stdin.write(requestPayload + "\n");
      await proc.stdin.flush();
      proc.stdin.end();

      const parser = new IncrementalStdoutParser();
      const reader = proc.stdout.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) parser.append(value);
        }
      } finally {
        reader.releaseLock();
      }
      await proc.exited;

      const { protocolPayload, error, recordCount } = parser.finish();
      expect(error).toBeNull();
      expect(recordCount).toBe(1);
      expect(protocolPayload).toBeDefined();

      const decoded = JSON.parse(protocolPayload!);
      expect(decoded.ok).toBe(true);
      expect(decoded.bundleLocation).toBe("/test/owned/bundle-location");
    });

    it("parses failure record and preserves error prefix under protocol limits", async () => {
      const dummyEntry = path.join(tmpDir, "Root.tsx");
      await fs.writeFile(dummyEntry, "export default {};\n", "utf8");
      const outDir = path.join(tmpDir, "out");

      const runnerCode = `
import { mock } from "bun:test";

const mockBundle = () => ({
  bundle: async () => {
    throw new Error("distinctive-module-not-found: " + "\\0".repeat(8000));
  },
});

mock.module("@remotion/bundler", mockBundle);
mock.module(${JSON.stringify(resolvedSdkUrl)}, mockBundle);
mock.module(${JSON.stringify(resolvedSdkPath)}, mockBundle);
${resolvedRequirePath ? `mock.module(${JSON.stringify(resolvedRequirePath)}, mockBundle);` : ""}

// Dynamic import required so mock.module registers before bundle-entry evaluates
const { runBundleEntry } = await import(${JSON.stringify(path.resolve(__dirname, "../src/bundle-entry.ts"))});
await runBundleEntry();
`;
      const runnerScript = path.join(tmpDir, "runner-failure.ts");
      await fs.writeFile(runnerScript, runnerCode, "utf8");

      const proc = Bun.spawn([process.execPath, runnerScript], {
        cwd: assemblyPackageDir,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });

      const requestPayload = JSON.stringify({
        entryPoint: dummyEntry,
        outDir,
        rootDir: tmpDir,
      });

      proc.stdin.write(requestPayload + "\n");
      await proc.stdin.flush();
      proc.stdin.end();

      const parser = new IncrementalStdoutParser();
      const reader = proc.stdout.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) parser.append(value);
        }
      } finally {
        reader.releaseLock();
      }
      await proc.exited;

      const { protocolPayload, error, recordCount } = parser.finish();
      expect(error).toBeNull();
      expect(recordCount).toBe(1);
      expect(protocolPayload).toBeDefined();

      const decoded = JSON.parse(protocolPayload!);
      expect(decoded.ok).toBe(false);
      expect(decoded.error).toContain("distinctive-module-not-found");
      expect(decoded.error).toContain("... [truncated]");
    });
  });
});
