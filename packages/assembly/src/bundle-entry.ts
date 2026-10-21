import * as fs from "node:fs";
import * as path from "node:path";
import { bundle } from "@remotion/bundler";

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

function writeAsync(stream: NodeJS.WritableStream, text: string): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  stream.write(text, () => resolve());
  return promise;
}

export async function runBundleEntry(): Promise<void> {
  process.on("SIGTERM", () => {
    process.exit(143);
  });

  const stdinText = await readStdin();
  if (!stdinText.trim()) {
    const errorMsg = "No bundle request payload received on stdin";
    process.stderr.write(errorMsg + "\n");
    await writeAsync(process.stdout, JSON.stringify({ ok: false, error: errorMsg } satisfies ChildBundleResponse) + "\n");
    process.exit(1);
  }

  let request: ChildBundleRequest;
  try {
    request = JSON.parse(stdinText) as ChildBundleRequest;
  } catch (err) {
    const errorMsg = `Failed to parse bundle request JSON from stdin: ${err instanceof Error ? err.message : String(err)}`;
    process.stderr.write(errorMsg + "\n");
    await writeAsync(process.stdout, JSON.stringify({ ok: false, error: errorMsg } satisfies ChildBundleResponse) + "\n");
    process.exit(1);
  }

  const { entryPoint, publicDir, outDir, rootDir } = request;

  if (!entryPoint || !fs.existsSync(entryPoint)) {
    const errorMsg = `Remotion entrypoint does not exist: ${entryPoint}`;
    process.stderr.write(errorMsg + "\n");
    await writeAsync(process.stdout, JSON.stringify({ ok: false, error: errorMsg } satisfies ChildBundleResponse) + "\n");
    process.exit(1);
  }

  try {
    const bundleLocation = await bundle({
      entryPoint: path.resolve(entryPoint),
      publicDir: publicDir ? path.resolve(publicDir) : null,
      outDir: path.resolve(outDir),
      rootDir: path.resolve(rootDir),
    });

    await writeAsync(process.stdout, JSON.stringify({ ok: true, bundleLocation } satisfies ChildBundleResponse) + "\n");
    process.exit(0);
  } catch (bundleErr) {
    const errorMsg = bundleErr instanceof Error ? (bundleErr.stack ?? bundleErr.message) : String(bundleErr);
    process.stderr.write(errorMsg + "\n");
    await writeAsync(process.stdout, JSON.stringify({ ok: false, error: errorMsg } satisfies ChildBundleResponse) + "\n");
    process.exit(1);
  }
}

if (import.meta.main) {
  runBundleEntry().catch((err) => {
    const errorMsg = err instanceof Error ? (err.stack ?? err.message) : String(err);
    process.stderr.write(errorMsg + "\n");
    try {
      process.stdout.write(JSON.stringify({ ok: false, error: errorMsg } satisfies ChildBundleResponse) + "\n");
    } catch {}
    process.exit(1);
  });
}
