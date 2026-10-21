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
    it("bounds actual retained bytes to <= 64 KiB at ALL steps during accumulation", () => {
      const buffer = new BoundedBuffer(MAX_STREAM_TAIL_BYTES);
      const chunk1MiB = Buffer.alloc(1024 * 1024, "a");

      // Push 4 MiB of logs
      for (let i = 0; i < 4; i++) {
        buffer.append(chunk1MiB);
        // Assert stored bytes <= 64 KiB at ALL steps
        expect(buffer.retainedBytes).toBeLessThanOrEqual(MAX_STREAM_TAIL_BYTES);
      }

      expect(buffer.retainedBytes).toBe(MAX_STREAM_TAIL_BYTES);
      const tail = buffer.toBuffer();
      expect(tail.length).toBe(MAX_STREAM_TAIL_BYTES);
    });

    it("copies owned limited suffix so oversized backing buffers are not retained", () => {
      const buffer = new BoundedBuffer(100);
      const largeBacking = new Uint8Array(10_000);
      largeBacking.fill(65);

      buffer.append(largeBacking.subarray(0, 50));
      expect(buffer.retainedBytes).toBe(50);

      buffer.append(largeBacking.subarray(50, 200));
      expect(buffer.retainedBytes).toBe(100);

      buffer.append(largeBacking.subarray(0, 30));
      expect(buffer.retainedBytes).toBe(100);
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


  describe("missing entrypoint handling", () => {
    it("preserves parent cwd through missing-entry failure and leaves no surviving output", async () => {
      const initialCwd = process.cwd();
      const missingEntry = path.join(tmpDir, "does-not-exist.tsx");
      const outDir = path.join(tmpDir, "missing-bundle");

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
