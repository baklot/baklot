import * as fs from "node:fs";
import * as path from "node:path";
import { bundle } from "@remotion/bundler";

export const PROTOCOL_PREFIX = "BACKLOT_BUNDLE_RESULT_V1 ";
export const MAX_CHILD_ERROR_BYTES = 8192;

export interface ChildBundleRequest {
  readonly entryPoint: string;
  readonly publicDir?: string | null | undefined;
  readonly outDir: string;
  readonly rootDir: string;
}

export interface ChildBundleResponse {
  readonly ok: boolean;
  readonly bundleLocation?: string;
  readonly error?: string;
}

export function truncateError(msg: string): string {
  if (Buffer.byteLength(msg, "utf8") <= MAX_CHILD_ERROR_BYTES) {
    return msg;
  }
  const buf = Buffer.from(msg, "utf8").subarray(0, MAX_CHILD_ERROR_BYTES - 16);
  return buf.toString("utf8") + "... [truncated]";
}

function emitResult(response: ChildBundleResponse): void {
  const line = PROTOCOL_PREFIX + JSON.stringify(response) + "\n";
  process.stdout.write(line, () => {
    process.exit(response.ok ? 0 : 1);
  });
}

async function readStdin(): Promise<string> {
  if (typeof Bun !== "undefined" && Bun.stdin && typeof Bun.stdin.text === "function") {
    return await Bun.stdin.text();
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function runBundleEntry(): Promise<void> {
  process.on("SIGTERM", () => {
    process.exit(143);
  });

  const stdinText = await readStdin();
  if (!stdinText.trim()) {
    emitResult({ ok: false, error: truncateError("No bundle request payload received on stdin") });
    return;
  }

  let request: ChildBundleRequest;
  try {
    request = JSON.parse(stdinText) as ChildBundleRequest;
  } catch (err) {
    emitResult({
      ok: false,
      error: truncateError(
        `Failed to parse bundle request JSON from stdin: ${err instanceof Error ? err.message : String(err)}`,
      ),
    });
    return;
  }

  const { entryPoint, publicDir, outDir, rootDir } = request;

  if (!entryPoint || !fs.existsSync(entryPoint)) {
    emitResult({
      ok: false,
      error: truncateError(`Remotion entrypoint does not exist: ${entryPoint}`),
    });
    return;
  }

  try {
    const bundleLocation = await bundle({
      entryPoint: path.resolve(entryPoint),
      publicDir: publicDir ? path.resolve(publicDir) : null,
      outDir: path.resolve(outDir),
      rootDir: path.resolve(rootDir),
    });

    emitResult({ ok: true, bundleLocation });
  } catch (bundleErr) {
    const msg = bundleErr instanceof Error ? (bundleErr.stack ?? bundleErr.message) : String(bundleErr);
    emitResult({ ok: false, error: truncateError(msg) });
  }
}

if (import.meta.main) {
  runBundleEntry().catch((err) => {
    const msg = err instanceof Error ? (err.stack ?? err.message) : String(err);
    emitResult({ ok: false, error: truncateError(msg) });
  });
}
