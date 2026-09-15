/**
 * Compositing a real product into a generated plate.
 *
 * Every attempt to make a diffusion model render this product produced a
 * lookalike: right colour, wrong geometry. Elements, reference-to-video,
 * a synthetic canon and a tuned prompt each failed the same way, because
 * no instrument in the chain can see product identity and the models are
 * guessing at hidden sides.
 *
 * This module stops asking. The product's pixels come from a photograph and
 * are never regenerated. A video model produces the world with nothing in it,
 * and the photographed product is laid into that world with a matte, a cast
 * shadow derived from its own silhouette, and a grade that matches the plate.
 *
 * The constraint this buys, and it is a real one: the product cannot rotate,
 * because a still has only the angles it was shot from. Locked-off camera
 * shots and slow ambient motion are inside the envelope. A camera that orbits
 * the product is not, and needs either a matching turntable angle or a 3D
 * asset. `assertLockedCamera` exists so that limit fails loudly rather than
 * shipping a product that slides across the ground.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface MatteOptions {
  /** Photograph of the product on an evenly lit, plain background. */
  readonly sourcePath: string;
  /** Background colour to key, as 0xRRGGBB. Measure it; never assume it. */
  readonly backgroundColor: string;
  /**
   * Key tolerance. Too low leaves a halo, too high eats the product, and the
   * failure is silent in both directions: verify the matte before using it.
   */
  readonly similarity?: number;
  readonly blend?: number;
}

export interface PlacementOptions {
  /** Width of the product in the finished frame, in pixels. */
  readonly widthPx: number;
  readonly x: number;
  readonly y: number;
  readonly frameWidth: number;
  readonly frameHeight: number;
}

export interface GradeOptions {
  /** Positive warms the product toward a golden-hour plate. */
  readonly warmth?: number;
  /** Negative darkens. A studio-lit cutout is almost always too bright. */
  readonly brightness?: number;
  readonly contrast?: number;
  readonly saturation?: number;
}

export interface ShadowOptions {
  /** Opacity of the soft cast shadow. */
  readonly castOpacity?: number;
  /** Opacity of the tight occlusion at the contact line, which sells weight. */
  readonly contactOpacity?: number;
  readonly castBlur?: number;
}

export class CompositeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CompositeError";
  }
}

function ffmpeg(args: readonly string[]): void {
  const res = spawnSync("ffmpeg", ["-y", "-v", "error", ...args], {
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new CompositeError(
      `ffmpeg failed: ${(res.stderr || res.stdout || "").slice(0, 400)}`,
    );
  }
}

function probeSize(file: string): { width: number; height: number } {
  const res = spawnSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=width,height",
      "-of",
      "csv=p=0",
      file,
    ],
    { encoding: "utf8" },
  );
  const [w, h] = (res.stdout || "").trim().split(",").map(Number);
  if (!w || !h) throw new CompositeError(`cannot probe size of ${file}`);
  return { width: w, height: h };
}

function tmp(suffix: string): string {
  return path.join(
    os.tmpdir(),
    `composite-${Date.now()}-${Math.random().toString(36).slice(2)}${suffix}`,
  );
}

/**
 * Key the plain background away and crop to the product's own bounds, so
 * placement and scale are expressed in product units rather than in whatever
 * margin the photograph happened to have.
 */
export function extractProductMatte(options: MatteOptions): string {
  const { sourcePath, backgroundColor } = options;
  if (!fs.existsSync(sourcePath)) {
    throw new CompositeError(`product source not found: ${sourcePath}`);
  }
  const similarity = options.similarity ?? 0.14;
  const blend = options.blend ?? 0.03;

  const keyed = tmp("-keyed.png");
  ffmpeg([
    "-i",
    sourcePath,
    "-filter_complex",
    // Harden the alpha after keying: semi-transparent fringe pixels carry the
    // background's colour and read as a halo once the plate behind changes.
    `[0]colorkey=${backgroundColor}:${similarity}:${blend},format=rgba,split=2[c][a];` +
      `[a]alphaextract,format=gray,eq=contrast=6:brightness=-0.16,format=gray[m];` +
      `[c][m]alphamerge,format=rgba`,
    "-frames:v",
    "1",
    keyed,
  ]);

  const box = alphaBounds(keyed);
  if (box.width < 8 || box.height < 8) {
    throw new CompositeError(
      `matte is empty at similarity ${similarity}: the key removed the product, ` +
        `not just the background`,
    );
  }
  const tight = tmp("-product.png");
  ffmpeg([
    "-i",
    keyed,
    "-vf",
    `crop=${box.width}:${box.height}:${box.x}:${box.y},format=rgba`,
    "-frames:v",
    "1",
    tight,
  ]);
  fs.rmSync(keyed, { force: true });
  return tight;
}

/** Bounding box of the opaque pixels in an RGBA image. */
export function alphaBounds(file: string): {
  x: number;
  y: number;
  width: number;
  height: number;
} {
  const { width, height } = probeSize(file);
  const raw = tmp(".gray");
  ffmpeg(["-i", file, "-vf", "alphaextract", "-f", "rawvideo", "-pix_fmt", "gray", raw]);
  const buf = fs.readFileSync(raw);
  fs.rmSync(raw, { force: true });

  let minX = width, maxX = -1, minY = height, maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (buf[y * width + x]! > 128) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return { x: 0, y: 0, width: 0, height: 0 };
  return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
}

/**
 * Build one transparent, frame-sized layer holding the shadow, the contact
 * occlusion and the graded product.
 *
 * Flattening these into a single layer is not cosmetic. Feeding a three-way
 * `split` of a still into three overlays against a video stream deadlocks
 * ffmpeg: the branches consume at different rates and the filter graph stalls
 * until the process is killed.
 */
export function buildProductLayer(
  productPath: string,
  placement: PlacementOptions,
  grade: GradeOptions = {},
  shadow: ShadowOptions = {},
): string {
  const { width: pw, height: ph } = probeSize(productPath);
  const targetW = Math.round(placement.widthPx);
  const targetH = Math.round(ph * (targetW / pw));
  const castH = Math.round(targetH * 0.26);
  const contactH = Math.max(2, Math.round(targetH * 0.08));

  const warmth = grade.warmth ?? 0.11;
  const brightness = grade.brightness ?? -0.19;
  const contrast = grade.contrast ?? 1.1;
  const saturation = grade.saturation ?? 1.06;
  const castOpacity = shadow.castOpacity ?? 0.3;
  const contactOpacity = shadow.contactOpacity ?? 0.6;
  const castBlur = shadow.castBlur ?? 22;

  const out = tmp("-layer.png");
  ffmpeg([
    "-f",
    "lavfi",
    "-i",
    `color=black@0.0:s=${placement.frameWidth}x${placement.frameHeight},format=rgba`,
    "-i",
    productPath,
    "-filter_complex",
    `[1]format=rgba,scale=${targetW}:${targetH},split=3[pa][pc][pb];` +
      // Cast shadow takes the product's own silhouette, squashed and blurred,
      // so its shape follows the object instead of being a rectangle.
      `[pa]format=rgba,alphaextract,format=gray,scale=${targetW}:${castH},` +
      `gblur=sigma=${castBlur},format=gray[sa];` +
      `color=black:s=${targetW}x${castH},format=rgba[sc];` +
      `[sc][sa]alphamerge,format=rgba,colorchannelmixer=aa=${castOpacity}[shadow];` +
      `[pc]format=rgba,alphaextract,format=gray,scale=${targetW}:${contactH},` +
      `gblur=sigma=3,format=gray[ca];` +
      `color=black:s=${targetW}x${contactH},format=rgba[cc];` +
      `[cc][ca]alphamerge,format=rgba,colorchannelmixer=aa=${contactOpacity}[contact];` +
      `[pb]colorbalance=rs=${warmth}:gs=0.03:bs=${-warmth}:rm=${warmth * 0.8}:bm=${-warmth * 0.8},` +
      `eq=brightness=${brightness}:contrast=${contrast}:saturation=${saturation},format=rgba[p];` +
      `[0][shadow]overlay=${placement.x}:${placement.y + targetH - Math.round(targetH * 0.16)}[b1];` +
      `[b1][contact]overlay=${placement.x}:${placement.y + targetH - Math.round(contactH * 0.75)}[b2];` +
      `[b2][p]overlay=${placement.x}:${placement.y}`,
    "-frames:v",
    "1",
    out,
  ]);
  return out;
}

/** Lay the product layer over every frame of a generated plate. */
export function compositeOntoPlate(
  platePath: string,
  layerPath: string,
  outputPath: string,
): string {
  ffmpeg([
    "-i",
    platePath,
    "-i",
    layerPath,
    "-filter_complex",
    "[0]format=rgba[bg];[bg][1]overlay=0:0:eof_action=repeat,format=yuv420p",
    "-c:v",
    "libx264",
    "-crf",
    "17",
    "-preset",
    "slow",
    "-an",
    outputPath,
  ]);
  return outputPath;
}

export interface CameraDrift {
  readonly maxDx: number;
  readonly maxDy: number;
  readonly perFrame: readonly (readonly [number, number])[];
}

/**
 * Estimate camera translation by correlating a patch of ground across frames.
 *
 * A layer composited at a fixed position is only correct while the camera is
 * still. If the plate drifts, the product slides over the ground and the shot
 * is worthless, so this is measured rather than trusted to the prompt.
 */
export function measureCameraDrift(
  videoPath: string,
  patch: { x: number; y: number; width: number; height: number },
  searchRadius = 26,
  sampleWidth = 480,
): CameraDrift {
  const { width, height } = probeSize(videoPath);
  const W = sampleWidth;
  const H = Math.round((height / width) * sampleWidth);
  const scale = W / width;

  const raw = tmp(".gray");
  ffmpeg([
    "-i",
    videoPath,
    "-vf",
    `scale=${W}:${H},format=gray`,
    "-f",
    "rawvideo",
    "-pix_fmt",
    "gray",
    raw,
  ]);
  const buf = fs.readFileSync(raw);
  fs.rmSync(raw, { force: true });

  const frameSize = W * H;
  const frames = Math.floor(buf.length / frameSize);
  if (frames < 2) throw new CompositeError(`${videoPath} has too few frames to track`);

  const tx = Math.round(patch.x * scale);
  const ty = Math.round(patch.y * scale);
  const tw = Math.round(patch.width * scale);
  const th = Math.round(patch.height * scale);

  const first = buf.subarray(0, frameSize);
  const perFrame: [number, number][] = [];
  for (let n = 0; n < frames; n++) {
    const f = buf.subarray(n * frameSize, (n + 1) * frameSize);
    let best = Infinity;
    let bdx = 0;
    let bdy = 0;
    for (let dy = -searchRadius; dy <= searchRadius; dy++) {
      for (let dx = -searchRadius; dx <= searchRadius; dx++) {
        if (ty + dy < 0 || ty + th + dy >= H || tx + dx < 0 || tx + tw + dx >= W) continue;
        let s = 0;
        for (let y = 0; y < th; y += 2) {
          for (let x = 0; x < tw; x += 2) {
            s += Math.abs(first[(ty + y) * W + tx + x]! - f[(ty + y + dy) * W + tx + x + dx]!);
          }
        }
        if (s < best) {
          best = s;
          bdx = dx;
          bdy = dy;
        }
      }
    }
    perFrame.push([bdx / scale, bdy / scale]);
  }
  return {
    maxDx: Math.max(...perFrame.map((p) => Math.abs(p[0]))),
    maxDy: Math.max(...perFrame.map((p) => Math.abs(p[1]))),
    perFrame,
  };
}

/**
 * Refuse a plate whose camera moves, because a fixed composite cannot follow it.
 *
 * Correlating a single patch measures TRANSLATION ONLY, and a zoom is not a
 * translation: under a slow push-in one side of the frame travels left while
 * the other travels right, and a one-patch check reports both as still. That
 * hole shipped a real shot whose scene scaled by 48px while the composited
 * product sat fixed, sliding it across the table.
 *
 * So two patches, far apart on the same ground plane. Their common motion is
 * the pan, and their DIVERGENCE is the zoom. Both are disqualifying.
 */
export function assertLockedCamera(
  videoPath: string,
  patch: { x: number; y: number; width: number; height: number },
  tolerancePx = 2,
  opposite?: { x: number; y: number; width: number; height: number },
): CameraDrift {
  const drift = measureCameraDrift(videoPath, patch);
  if (drift.maxDx > tolerancePx || drift.maxDy > tolerancePx) {
    throw new CompositeError(
      `plate camera moves (dx ${drift.maxDx.toFixed(1)}px, dy ${drift.maxDy.toFixed(1)}px, ` +
        `tolerance ${tolerancePx}px): a fixed product layer would slide across the ground. ` +
        `Regenerate the plate locked off, or match-move the layer.`,
    );
  }
  if (!opposite) {
    throw new CompositeError(
      `assertLockedCamera needs a second patch on the far side of the ground plane. ` +
        `One patch cannot see a zoom, and a zoom slides the product just as a pan does.`,
    );
  }
  const far = measureCameraDrift(videoPath, opposite);
  let worstDivergence = 0;
  for (let i = 0; i < Math.min(drift.perFrame.length, far.perFrame.length); i++) {
    const dx = Math.abs(drift.perFrame[i]![0] - far.perFrame[i]![0]);
    const dy = Math.abs(drift.perFrame[i]![1] - far.perFrame[i]![1]);
    worstDivergence = Math.max(worstDivergence, dx, dy);
  }
  if (worstDivergence > tolerancePx * 3) {
    throw new CompositeError(
      `plate is zooming: two patches on the same ground plane diverge by ` +
        `${worstDivergence.toFixed(1)}px. The scene changes scale while a composited ` +
        `product cannot, so it will slide. Regenerate the plate with a locked-off camera.`,
    );
  }
  return drift;
}
