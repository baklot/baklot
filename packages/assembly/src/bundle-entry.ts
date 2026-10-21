import * as fs from "node:fs";
import * as path from "node:path";
import { bundle } from "@remotion/bundler";

export const PROTOCOL_PREFIX = "BACKLOT_BUNDLE_RESULT_V1 ";
export const MAX_CHILD_ERROR_BYTES = 8192;
export const MAX_PROTOCOL_PAYLOAD_BYTES = 16 * 1024;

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

/**
 * Bounds raw UTF-8 error text and its JSON-escaped representation in one pass,
 * preserving message prefix and whole surrogate pairs while reserving space for the marker.
 */
export function truncateError(msg: string): string {
  const R = MAX_CHILD_ERROR_BYTES;
  const J = MAX_PROTOCOL_PAYLOAD_BYTES - 23;
  const MARKER = "... [truncated]";
  const markerRawBytes = 15;
  const markerEscapedBytes = 15;

  let totalRawBytes = 0;
  let totalEscapedBytes = 0;
  let safeCutIndex = -1;

  let i = 0;
  while (i < msg.length) {
    const code = msg.charCodeAt(i);
    let charLen = 1;
    let rawBytes = 0;
    let escapedBytes = 0;

    if (code >= 0xd800 && code <= 0xdbff) {
      // High surrogate
      if (i + 1 < msg.length) {
        const nextCode = msg.charCodeAt(i + 1);
        if (nextCode >= 0xdc00 && nextCode <= 0xdfff) {
          // Valid surrogate pair
          charLen = 2;
          rawBytes = 4;
          escapedBytes = 4;
        } else {
          // Lone high surrogate
          rawBytes = 3;
          escapedBytes = 6;
        }
      } else {
        // Lone high surrogate at end
        rawBytes = 3;
        escapedBytes = 6;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      // Lone low surrogate
      rawBytes = 3;
      escapedBytes = 6;
    } else if (code === 0x22 || code === 0x5c) {
      // " or \
      rawBytes = 1;
      escapedBytes = 2;
    } else if (code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d) {
      // \b, \t, \n, \f, \r
      rawBytes = 1;
      escapedBytes = 2;
    } else if (code <= 0x1f) {
      // Other control char: \u00xx
      rawBytes = 1;
      escapedBytes = 6;
    } else if (code <= 0x7f) {
      rawBytes = 1;
      escapedBytes = 1;
    } else if (code <= 0x7ff) {
      rawBytes = 2;
      escapedBytes = 2;
    } else {
      // code <= 0xffff (non-surrogate)
      rawBytes = 3;
      escapedBytes = 3;
    }

    if (totalRawBytes + rawBytes + markerRawBytes <= R && totalEscapedBytes + escapedBytes + markerEscapedBytes <= J) {
      safeCutIndex = i + charLen;
    }

    totalRawBytes += rawBytes;
    totalEscapedBytes += escapedBytes;

    if (totalRawBytes > R || totalEscapedBytes > J) {
      break;
    }

    i += charLen;
  }

  // If the entire message fits without exceeding either budget
  if (totalRawBytes <= R && totalEscapedBytes <= J && i >= msg.length) {
    return msg;
  }

  if (safeCutIndex <= 0) {
    return MARKER;
  }

  return msg.slice(0, safeCutIndex) + MARKER;
}

function emitResult(response: ChildBundleResponse): void {
  const line = "\n" + PROTOCOL_PREFIX + JSON.stringify(response) + "\n";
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
