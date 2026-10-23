import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  BoundedBuffer,
  IncrementalStdoutParser,
  MAX_STREAM_TAIL_BYTES,
  MAX_PROTOCOL_PAYLOAD_BYTES,
  PROTOCOL_PREFIX,
  bundleInSubprocess,
  readFileTail,
} from "../src/bundle-subprocess.ts";

describe("bundle-subprocess isolation and bounded protocol", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "backlot-bundler-test-"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  describe("incremental bounded stream retention", () => {
    function inspectBackingAllocation(bufferInstance: unknown): number {
      const seenBuffers = new Set<ArrayBufferLike>();
      let totalBytes = 0;
      const instance = bufferInstance as Record<string, unknown>;
      for (const key of Object.keys(instance)) {
        const val = instance[key];
        if (val && typeof val === "object") {
          if (Buffer.isBuffer(val) || val instanceof Uint8Array) {
            if (!seenBuffers.has(val.buffer)) {
              seenBuffers.add(val.buffer);
              totalBytes += val.buffer.byteLength;
            }
          }
        }
      }
      return totalBytes;
    }

    it("retains at most N bytes of backing allocation immediately after appending a patterned 1 MiB chunk", () => {
      const N = MAX_STREAM_TAIL_BYTES;
      const buffer = new BoundedBuffer(N);
      const chunk1MiB = Buffer.alloc(1024 * 1024);
      for (let i = 0; i < chunk1MiB.length; i++) {
        chunk1MiB[i] = i % 256;
      }

      buffer.append(chunk1MiB);

      // Inspect backing allocation BEFORE calling toBuffer()
      const allocatedBytes = inspectBackingAllocation(buffer);
      expect(allocatedBytes).toBeLessThanOrEqual(N);
      expect(allocatedBytes).toBe(N);

      const snapshot = buffer.toBuffer();
      expect(snapshot.length).toBe(N);
      // Verify exact suffix
      const expectedSuffix = chunk1MiB.subarray(chunk1MiB.length - N);
      expect(snapshot.equals(expectedSuffix)).toBe(true);
    });

    it("maintains backing allocation <= N through wraparound small appends", () => {
      const N = 100;
      const buffer = new BoundedBuffer(N);
      const smallChunk = Buffer.from("1234567890abcdefghijklmnopqrstuvwxyz"); // 36 bytes

      for (let i = 0; i < 10; i++) {
        buffer.append(smallChunk);
        expect(inspectBackingAllocation(buffer)).toBeLessThanOrEqual(N);
      }

      const snapshot = buffer.toBuffer();
      expect(snapshot.length).toBe(N);
    });

    it("does not mutate retained bytes when incoming chunk is mutated after append", () => {
      const N = 64;
      const buffer = new BoundedBuffer(N);
      const input = Buffer.from("initial-unmutated-content");

      buffer.append(input);
      input.fill(0); // mutate source

      const snapshot = buffer.toBuffer();
      expect(snapshot.toString("utf8")).toBe("initial-unmutated-content");
    });

    it("does not alter subsequent snapshots when a returned snapshot is mutated", () => {
      const buffer = new BoundedBuffer(64);
      buffer.append(Buffer.from("stable-snapshot-data"));

      const snap1 = buffer.toBuffer();
      snap1.fill(0); // mutate returned buffer

      const snap2 = buffer.toBuffer();
      expect(snap2.toString("utf8")).toBe("stable-snapshot-data");
    });

    it("handles zero capacity and exact-capacity inputs safely", () => {
      const zeroBuffer = new BoundedBuffer(0);
      zeroBuffer.append(Buffer.from("discarded"));
      expect(zeroBuffer.toBuffer().length).toBe(0);

      const exactBuffer = new BoundedBuffer(10);
      exactBuffer.append(Buffer.from("0123456789"));
      expect(inspectBackingAllocation(exactBuffer)).toBeLessThanOrEqual(10);
      expect(exactBuffer.toBuffer().toString("utf8")).toBe("0123456789");
    });

    it("handles oversized log lines without newlines while keeping memory bounded", () => {
      const parser = new IncrementalStdoutParser(MAX_STREAM_TAIL_BYTES, MAX_PROTOCOL_PAYLOAD_BYTES);
      const longLineChunk = Buffer.alloc(256 * 1024, "x");

      for (let i = 0; i < 8; i++) {
        parser.append(longLineChunk);
      }

      const result = parser.finish();
      expect(Buffer.byteLength(result.tail, "utf8")).toBeLessThanOrEqual(MAX_STREAM_TAIL_BYTES);
      expect(result.protocolPayload).toBeNull();
      expect(result.error).toBeNull();
    });

    it("parses protocol record across split chunks and split UTF-8 sequences", () => {
      const parser = new IncrementalStdoutParser();
      const prefixPart1 = Buffer.from("BACKLOT_BU");
      const prefixPart2 = Buffer.from("NDLE_RESULT_V1 ");
      const jsonPayload = Buffer.from('{"ok":true,"bundleLocation":"/tmp/bundle-🚀"}\n', "utf8");

      parser.append(Buffer.from("some initial noisy log line\n"));
      parser.append(prefixPart1);
      parser.append(prefixPart2);
      // Split jsonPayload in half across multibyte UTF-8 boundary if possible
      const mid = Math.floor(jsonPayload.length / 2);
      parser.append(jsonPayload.subarray(0, mid));
      parser.append(jsonPayload.subarray(mid));
      parser.append(Buffer.from("trailing noisy logs\n"));

      const result = parser.finish();
      expect(result.error).toBeNull();
      expect(result.protocolPayload).toBe('{"ok":true,"bundleLocation":"/tmp/bundle-🚀"}');
      expect(result.recordCount).toBe(1);
    });

    it("fails when protocol record exceeds 16 KiB limit", () => {
      const parser = new IncrementalStdoutParser();
      const largePayload = "a".repeat(MAX_PROTOCOL_PAYLOAD_BYTES + 100);
      const oversizedLine = Buffer.from(`${PROTOCOL_PREFIX}{"ok":false,"error":"${largePayload}"}\n`, "utf8");

      parser.append(oversizedLine);
      const result = parser.finish();
      expect(result.error).toContain("exceeded");
      expect(result.protocolPayload).toBeNull();
    });

    it("fails on duplicate protocol records", () => {
      const parser = new IncrementalStdoutParser();
      const record1 = Buffer.from(`${PROTOCOL_PREFIX}{"ok":true,"bundleLocation":"/tmp/1"}\n`);
      const record2 = Buffer.from(`${PROTOCOL_PREFIX}{"ok":true,"bundleLocation":"/tmp/2"}\n`);

      parser.append(record1);
      parser.append(record2);

      const result = parser.finish();
      expect(result.error).toContain("Duplicate protocol record");
    });
  });
  describe("path containment and safe directory component handling", () => {
    it("correctly treats child directories with leading dots like ..scratch as nested", () => {
      const parent = "/tmp/render-root";
      const dotChild = path.join(parent, "..scratch");
      const dotChildSub = path.join(parent, "..scratch", "session-1");
      const normalChild = path.join(parent, "scratch");
      const outsideSibling = "/tmp/sibling";
      const parentDir = "/tmp";

      function isSameOrNested(p: string, c: string): boolean {
        const rel = path.relative(p, c);
        if (rel === "") return true;
        if (path.isAbsolute(rel)) return false;
        if (rel === ".." || rel.startsWith(".." + path.sep)) return false;
        return true;
      }

      expect(isSameOrNested(parent, dotChild)).toBe(true);
      expect(isSameOrNested(parent, dotChildSub)).toBe(true);
      expect(isSameOrNested(parent, normalChild)).toBe(true);
      expect(isSameOrNested(parent, outsideSibling)).toBe(false);
      expect(isSameOrNested(parent, parentDir)).toBe(false);
    });
  });

  describe("stderr file capture", () => {
    it("returns the whole file when it is under the bound and only the last bytes when over", async () => {
      const small = await fs.open(path.join(tmpDir, "small.log"), "wx+");
      const large = await fs.open(path.join(tmpDir, "large.log"), "wx+");
      try {
        await small.write("short diagnostic\n");
        expect(await readFileTail(small, 64)).toBe("short diagnostic\n");

        await large.write("a".repeat(1000) + "TAIL-MARKER");
        const tail = await readFileTail(large, 32);
        expect(tail.length).toBe(32);
        expect(tail.endsWith("TAIL-MARKER")).toBe(true);

        const empty = await fs.open(path.join(tmpDir, "empty.log"), "wx+");
        try {
          expect(await readFileTail(empty, 64)).toBe("");
        } finally {
          await empty.close();
        }
      } finally {
        await small.close();
        await large.close();
      }
    });
  });

  describe("missing entrypoint handling", () => {
    it("preserves parent cwd through missing-entry failure and leaves no surviving output", async () => {
      const initialCwd = process.cwd();
      const missingEntry = path.join(tmpDir, "does-not-exist.tsx");
      const outDir = path.join(tmpDir, "missing-bundle");
      const stderrDirs = async () =>
        (await fs.readdir(os.tmpdir())).filter((name) => name.startsWith("backlot-bundle-stderr-")).sort();
      const stderrDirsBefore = await stderrDirs();

      let thrownError: Error | undefined;
      try {
        await bundleInSubprocess({
          entryPoint: missingEntry,
          outDir,
        });
      } catch (err) {
        thrownError = err as Error;
      }

      expect(process.cwd()).toBe(initialCwd);
      expect(thrownError).toBeDefined();
      expect(thrownError?.message).toContain("Remotion entrypoint does not exist");
      expect(existsSync(path.join(outDir, "index.html"))).toBe(false);
      expect(await stderrDirs()).toEqual(stderrDirsBefore);
    });
  });

  describe("lifecycle probe execution (separate cwd and holding webpack fixture)", () => {
    const probeScript = path.resolve(__dirname, "bundle-lifecycle-probe.ts");

    it("proves parent cwd remains invariant while webpack compilation is actively pending", async () => {
      const proc = Bun.spawn([process.execPath, probeScript, "pending-cwd"], {
        cwd: tmpDir,
        stdout: "pipe",
        stderr: "pipe",
      });

      const [stdout, stderr] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      const exitCode = await proc.exited;

      if (exitCode !== 0) {
        throw new Error(`pending-cwd probe failed (exit ${exitCode}): ${stderr || stdout}`);
      }
      expect(stdout).toContain('"ok":true');
    }, 120_000);

    it("proves live child is confirmed running before abort and reaped with ESRCH after abort", async () => {
      const proc = Bun.spawn([process.execPath, probeScript, "live-abort"], {
        cwd: tmpDir,
        stdout: "pipe",
        stderr: "pipe",
      });

      const [stdout, stderr] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      const exitCode = await proc.exited;

      if (exitCode !== 0) {
        throw new Error(`live-abort probe failed (exit ${exitCode}): ${stderr || stdout}`);
      }
      expect(stdout).toContain('"ok":true');
    }, 60_000);

    it("proves SIGKILL escalation reaps a child that ignores SIGTERM", async () => {
      const proc = Bun.spawn([process.execPath, probeScript, "escalation-abort"], {
        cwd: tmpDir,
        stdout: "pipe",
        stderr: "pipe",
      });

      const [stdout, stderr] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      const exitCode = await proc.exited;

      if (exitCode !== 0) {
        throw new Error(`escalation-abort probe failed (exit ${exitCode}): ${stderr || stdout}`);
      }
      expect(stdout).toContain('"ok":true');
    }, 60_000);

    it("proves pre-aborted signal cancels without spawning a child", async () => {
      const proc = Bun.spawn([process.execPath, probeScript, "pre-abort"], {
        cwd: tmpDir,
        stdout: "pipe",
        stderr: "pipe",
      });

      const [stdout, stderr] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      const exitCode = await proc.exited;

      if (exitCode !== 0) {
        throw new Error(`pre-abort probe failed (exit ${exitCode}): ${stderr || stdout}`);
      }
      expect(stdout).toContain('"ok":true');
    }, 30_000);
  });
});
