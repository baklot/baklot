import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

export const PROTOCOL_PREFIX = "BACKLOT_BUNDLE_RESULT_V1 ";
export const MAX_STREAM_TAIL_BYTES = 64 * 1024;
export const MAX_PROTOCOL_PAYLOAD_BYTES = 16 * 1024;

export interface BundleTiming {
  readonly pid: number;
  readonly startTime: number;
  readonly endTime: number;
  readonly durationMs: number;
  readonly exitCode: number | null;
  readonly signalCode: string | null;
}

export interface BundleSubprocessOptions {
  /** Absolute or relative path to the Remotion root entrypoint (e.g. Root.tsx) */
  readonly entryPoint: string;
  /** Directory where bundle assets will be written */
  readonly outDir: string;
  /** Optional public directory */
  readonly publicDir?: string | null | undefined;
  /** Optional abort signal to cancel bundling */
  readonly signal?: AbortSignal | undefined;
  /** Optional callback receiving subprocess timing information */
  readonly onTiming?: ((timing: BundleTiming) => void) | undefined;
}

export interface BundleSubprocessResult {
  readonly bundleLocation: string;
  readonly timing: BundleTiming;
}

/**
 * Retains up to `maxBytes` of recent byte input in an incremental ring buffer.
 */
export class BoundedBuffer {
  private readonly storage: Buffer;
  private used = 0;
  private next = 0;

  constructor(readonly maxBytes: number = MAX_STREAM_TAIL_BYTES) {
    this.storage = Buffer.alloc(maxBytes);
  }

  append(chunk: Uint8Array): void {
    const N = this.maxBytes;
    const M = chunk.length;
    if (N === 0 || M === 0) return;

    if (M >= N) {
      const start = M - N;
      this.storage.set(chunk.subarray(start, M), 0);
      this.used = N;
      this.next = 0;
      return;
    }

    const spaceBeforeWrap = N - this.next;
    if (M <= spaceBeforeWrap) {
      this.storage.set(chunk, this.next);
    } else {
      this.storage.set(chunk.subarray(0, spaceBeforeWrap), this.next);
      this.storage.set(chunk.subarray(spaceBeforeWrap), 0);
    }
    this.next = (this.next + M) % N;
    this.used = Math.min(N, this.used + M);
  }

  toBuffer(): Buffer {
    if (this.used === 0) return Buffer.alloc(0);
    const out = Buffer.alloc(this.used);
    if (this.used < this.maxBytes) {
      this.storage.copy(out, 0, 0, this.used);
    } else {
      const firstPartLen = this.maxBytes - this.next;
      this.storage.copy(out, 0, this.next, this.maxBytes);
      if (this.next > 0) {
        this.storage.copy(out, firstPartLen, 0, this.next);
      }
    }
    return out;
  }

  toString(): string {
    return this.toBuffer().toString("utf8");
  }
}

/**
 * Scans an incoming byte stream for a single valid protocol line starting with
 * `BACKLOT_BUNDLE_RESULT_V1 `, while retaining a bounded diagnostic tail.
 */
export class IncrementalStdoutParser {
  readonly tail: BoundedBuffer;
  private currentLine: Buffer[] = [];
  private currentLineBytes = 0;
  private isAtLineStart = true;
  private isPotentialProtocolLine = false;

  private recordCount = 0;
  private protocolPayload: string | null = null;
  private protocolError: string | null = null;

  constructor(
    maxTailBytes: number = MAX_STREAM_TAIL_BYTES,
    private readonly maxPayloadBytes: number = MAX_PROTOCOL_PAYLOAD_BYTES,
  ) {
    this.tail = new BoundedBuffer(maxTailBytes);
  }


  append(chunk: Uint8Array): void {
    this.tail.append(chunk);

    for (let i = 0; i < chunk.length; i++) {
      const byte = chunk[i]!;

      if (this.isAtLineStart) {
        this.isAtLineStart = false;
        this.currentLine = [];
        this.currentLineBytes = 0;
        this.isPotentialProtocolLine = true;
      }

      if (byte === 0x0a) {
        // Line ending '\n'
        if (this.isPotentialProtocolLine) {
          const lineBuf = Buffer.concat(this.currentLine, this.currentLineBytes);
          const lineStr = lineBuf.toString("utf8");
          if (lineStr.startsWith(PROTOCOL_PREFIX)) {
            const payload = lineStr.slice(PROTOCOL_PREFIX.length).trim();
            if (Buffer.byteLength(payload, "utf8") > this.maxPayloadBytes) {
              this.protocolError = `Protocol record exceeded ${this.maxPayloadBytes} byte limit`;
            } else if (this.recordCount > 0) {
              this.protocolError = "Duplicate protocol record received";
            } else {
              this.recordCount++;
              this.protocolPayload = payload;
            }
          }
        }
        this.isAtLineStart = true;
        this.isPotentialProtocolLine = false;
        this.currentLine = [];
        this.currentLineBytes = 0;
      } else if (this.isPotentialProtocolLine) {
        this.currentLine.push(Buffer.from([byte]));
        this.currentLineBytes++;

        if (this.currentLineBytes <= PROTOCOL_PREFIX.length) {
          const expectedPrefix = PROTOCOL_PREFIX.slice(0, this.currentLineBytes);
          const actualPrefix = Buffer.concat(this.currentLine, this.currentLineBytes).toString("utf8");
          if (actualPrefix !== expectedPrefix) {
            this.isPotentialProtocolLine = false;
            this.currentLine = [];
            this.currentLineBytes = 0;
          }
        } else if (this.currentLineBytes > this.maxPayloadBytes + PROTOCOL_PREFIX.length + 64) {
          this.protocolError = `Protocol record exceeded ${this.maxPayloadBytes} byte limit`;
          this.isPotentialProtocolLine = false;
          this.currentLine = [];
          this.currentLineBytes = 0;
        }
      }
    }
  }

  finish(): { protocolPayload: string | null; error: string | null; tail: string; recordCount: number } {
    return {
      protocolPayload: this.protocolPayload,
      error: this.protocolError,
      tail: this.tail.toString(),
      recordCount: this.recordCount,
    };
  }
}

async function drainStream(
  stream: ReadableStream<Uint8Array> | NodeJS.ReadableStream,
  onChunk: (chunk: Uint8Array) => void,
): Promise<void> {
  if (stream && Symbol.asyncIterator in stream) {
    for await (const chunk of stream as AsyncIterable<Uint8Array | Buffer | string>) {
      const uint8 =
        typeof chunk === "string"
          ? Buffer.from(chunk)
          : chunk instanceof Uint8Array
            ? chunk
            : Buffer.from(chunk);
      onChunk(uint8);
    }
    return;
  }
  const reader = (stream as ReadableStream<Uint8Array>).getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) onChunk(value);
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * Runs Remotion bundling inside an isolated child subprocess.
 *
 * This boundary prevents Remotion's internal Webpack runner from mutating
 * the parent process's global cwd.
 */
export async function bundleInSubprocess(
  options: BundleSubprocessOptions,
): Promise<BundleSubprocessResult> {
  const entryPoint = path.resolve(options.entryPoint);
  const outDir = path.resolve(options.outDir);
  const publicDir = options.publicDir ? path.resolve(options.publicDir) : null;
  const rootDir = path.resolve(__dirname, "..");
  const entryScript = path.resolve(__dirname, "bundle-entry.ts");

  await fs.mkdir(outDir, { recursive: true });

  const cleanupOutDir = async () => {
    await fs.rm(outDir, { recursive: true, force: true }).catch(() => {});
  };

  if (options.signal?.aborted) {
    await cleanupOutDir();
    const abortErr = new Error("Bundle subprocess aborted");
    abortErr.name = "AbortError";
    throw abortErr;
  }

  // The child's stderr goes to a private file rather than a pipe. Hosted run
  // 39983048850 showed Bun releasing the parent's stderr pipe descriptor after
  // the child exited without ever settling the stream read, so awaiting a piped
  // stderr could hang the bundle forever. A file has no reader to lose.
  const stderrDir = await fs.mkdtemp(path.join(os.tmpdir(), "backlot-bundle-stderr-"));
  try {
    const stderrFile = await fs.open(path.join(stderrDir, "stderr.log"), "wx+", 0o600);
    try {
      return await runBundleChild(options, {
        entryScript,
        rootDir,
        entryPoint,
        publicDir,
        outDir,
        cleanupOutDir,
        stderrFile,
      });
    } finally {
      await stderrFile.close().catch(() => {});
    }
  } finally {
    await fs.rm(stderrDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Reads at most `maxBytes` from the end of a file the caller holds open.
 */
export async function readFileTail(file: fs.FileHandle, maxBytes: number = MAX_STREAM_TAIL_BYTES): Promise<string> {
  const { size } = await file.stat();
  const length = Math.min(size, maxBytes);
  if (length <= 0) return "";
  const tail = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await file.read(tail, offset, length - offset, size - length + offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return tail.subarray(0, offset).toString("utf8");
}

interface BundleChildContext {
  readonly entryScript: string;
  readonly rootDir: string;
  readonly entryPoint: string;
  readonly publicDir: string | null;
  readonly outDir: string;
  readonly cleanupOutDir: () => Promise<void>;
  readonly stderrFile: fs.FileHandle;
}

async function runBundleChild(
  options: BundleSubprocessOptions,
  context: BundleChildContext,
): Promise<BundleSubprocessResult> {
  const { entryScript, rootDir, entryPoint, publicDir, outDir, cleanupOutDir, stderrFile } = context;
  const startTime = Date.now();
  // CARRY 153, the named exception: the bundle child is this runtime, run with a stdin payload, the parent's whole
  // environment, its root as cwd and a stderr file. The command runner passes none of those, so this start stays direct.
  const proc = Bun.spawn([process.execPath, entryScript], {
    cwd: rootDir,
    stdin: "pipe",
    stdout: "pipe",
    stderr: stderrFile.fd,
    env: {
      ...process.env,
    },
  });

  const pid = proc.pid;
  let killed = false;
  let killTimer: NodeJS.Timeout | undefined;

  const onAbort = () => {
    killed = true;
    try {
      proc.kill("SIGTERM");
    } catch {}
    killTimer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {}
    }, 500);
    if (killTimer.unref) {
      killTimer.unref();
    }
  };

  if (options.signal) {
    options.signal.addEventListener("abort", onAbort, { once: true });
    // Recheck immediately in case signal aborted between check and listener attachment
    if (options.signal.aborted) {
      onAbort();
    }
  }

  // Start the incremental stdout drain before waiting for stdin flush
  const stdoutParser = new IncrementalStdoutParser();
  const drainStdoutPromise = drainStream(proc.stdout, (chunk) => stdoutParser.append(chunk)).catch(() => {});

  const payload = JSON.stringify({
    entryPoint,
    publicDir,
    outDir,
    rootDir,
  });

  try {
    proc.stdin.write(payload + "\n");
    await proc.stdin.flush();
    proc.stdin.end();
  } catch {
    // Stdin error must not prevent stream drain and process reaping
  }

  // Always await process exit and the stdout drain
  const [, exitCode] = await Promise.all([drainStdoutPromise, proc.exited]);
  const endTime = Date.now();

  clearTimeout(killTimer);
  if (options.signal) {
    options.signal.removeEventListener("abort", onAbort);
  }

  const timing: BundleTiming = {
    pid,
    startTime,
    endTime,
    durationMs: endTime - startTime,
    exitCode: proc.exitCode,
    signalCode: proc.signalCode ? String(proc.signalCode) : null,
  };

  try {
    options.onTiming?.(timing);
  } catch {
    // Observer errors must not bypass reaping or cleanup
  }

  if (killed || options.signal?.aborted) {
    await cleanupOutDir();
    const abortErr = new Error("Bundle subprocess aborted");
    abortErr.name = "AbortError";
    throw abortErr;
  }

  const { protocolPayload, error: parserError, tail: stdoutTail } = stdoutParser.finish();
  const stderrTail = await readFileTail(stderrFile).catch(() => "");

  if (parserError) {
    await cleanupOutDir();
    throw new Error(`Bundle failed in subprocess: protocol violation: ${parserError}`);
  }

  if (!protocolPayload) {
    await cleanupOutDir();
    const diagnostic = stderrTail.trim() || stdoutTail.trim() || `exit code ${exitCode}`;
    throw new Error(`Bundle failed in subprocess: missing result record (${diagnostic})`);
  }

  let parsed: { ok: boolean; bundleLocation?: string; error?: string };
  try {
    parsed = JSON.parse(protocolPayload);
  } catch (parseErr) {
    await cleanupOutDir();
    throw new Error(
      `Bundle failed in subprocess: malformed protocol JSON: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`,
    );
  }

  if (exitCode !== 0 || !parsed.ok) {
    await cleanupOutDir();
    const errorMsg = parsed.error || stderrTail.trim() || stdoutTail.trim() || `exit code ${exitCode}`;
    throw new Error(`Bundle failed in subprocess: ${errorMsg}`);
  }

  if (!parsed.bundleLocation) {
    await cleanupOutDir();
    throw new Error("Bundle failed in subprocess: protocol record missing bundleLocation");
  }

  return {
    bundleLocation: parsed.bundleLocation,
    timing,
  };
}
