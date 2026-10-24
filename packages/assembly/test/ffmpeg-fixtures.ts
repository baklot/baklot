/**
 * ffmpeg helpers shared by the timing tests. Fixtures are built by the system
 * ffmpeg so the timing checks are exercised against the same binary the
 * renderer calls.
 */
export async function runFfmpeg(args: string[]): Promise<void> {
  const proc = Bun.spawn(["ffmpeg", "-y", "-v", "error", ...args], { stdout: "pipe", stderr: "pipe" });
  const stderr = await new Response(proc.stderr).text();
  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    throw new Error(`ffmpeg ${args.join(" ")} failed with exit code ${exitCode}: ${stderr}`);
  }
}

/** The first audio stream of a file as mono 48 kHz float32 samples. */
export async function decodeMonoFloat32(filePath: string): Promise<Float32Array> {
  const proc = Bun.spawn(
    ["ffmpeg", "-v", "error", "-i", filePath, "-map", "0:a:0", "-ac", "1", "-ar", "48000", "-f", "f32le", "pipe:1"],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [bytes, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(`decoding audio from ${filePath} failed: ${stderr}`);
  }
  return new Float32Array(bytes);
}

/**
 * Best normalized cross-correlation of `out` against `ref` over [start, end).
 * `out[n]` is taken to match `ref[n - lag]`, so a positive lag means `out` is late.
 */
export function bestAlignment(
  out: Float32Array,
  ref: Float32Array,
  start: number,
  end: number,
  maxLag: number,
): { readonly lag: number; readonly score: number } {
  let best = { lag: 0, score: Number.NEGATIVE_INFINITY };
  for (let lag = -maxLag; lag <= maxLag; lag++) {
    let dot = 0;
    let outEnergy = 0;
    let refEnergy = 0;
    for (let n = start; n < end; n++) {
      const r = n - lag;
      if (r < 0 || r >= ref.length || n >= out.length) continue;
      const o = out[n]!;
      const q = ref[r]!;
      dot += o * q;
      outEnergy += o * o;
      refEnergy += q * q;
    }
    const score = outEnergy > 0 && refEnergy > 0 ? dot / Math.sqrt(outEnergy * refEnergy) : 0;
    if (score > best.score) best = { lag, score };
  }
  return best;
}
