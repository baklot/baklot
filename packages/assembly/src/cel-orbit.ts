/**
 * Cels flown over a painted background, in code.
 *
 * The period technique for birds circling overhead was a cel moved along a
 * path over a painted background, one exposure per frame. A video model asked
 * for "vultures circling" held them in formation and flapped them in place, and
 * a semantic reviewer passed it. Motion that is computed cannot drift, so this
 * module owns the three things that technique needs:
 *
 *   - keying a drawing made on a flat green to a premultiplied alpha cel, with
 *     the green unmixed out of the antialiased edge rather than left as a halo;
 *   - laying the cel into a frame under an arbitrary affine (heading, scale,
 *     foreshortening) with a trilinear mip lookup, so a 2K drawing shrunk to a
 *     distant bird does not shimmer;
 *   - filling the hole an old subject leaves with pixels from a clean source,
 *     corrected by a membrane (a harmonic interpolation of the colour
 *     difference along the hole's rim) so the seam carries no step.
 *
 * Frames are rgb24 buffers, the format ffmpeg pipes; nothing here touches disk.
 */

export interface Raster {
  readonly width: number;
  readonly height: number;
  /** rgb24, row-major. */
  readonly data: Uint8Array;
}

export interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface CelLevel {
  readonly width: number;
  readonly height: number;
  /** Premultiplied RGBA in 0..1. */
  readonly data: Float32Array;
}

export interface Cel {
  /** levels[0] is the keyed drawing; each further level halves it. */
  readonly levels: readonly CelLevel[];
  /** The point, in level-0 pixels, that a placement puts on its (x, y). */
  readonly anchorX: number;
  readonly anchorY: number;
}

export interface KeyReport {
  readonly background: readonly [number, number, number];
  /** Fraction of the 4% border within 24 levels of the measured backdrop. */
  readonly borderUniformity: number;
  /** Fraction of the drawing that is opaque figure. */
  readonly coverage: number;
  /** Isolated opaque specks removed because they touch no part of the figure. */
  readonly droppedSpecks: number;
  /** Edge pixels whose green was clamped back to the figure's own hue. */
  readonly despilledPixels: number;
  readonly bounds: Box;
}

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

/**
 * Labels 8-connected components of a binary mask. Returns, per component, its
 * pixel count and bounding box, plus the label image (0 = background).
 */
export function components(mask: Uint8Array, width: number, height: number): {
  readonly labels: Int32Array;
  readonly areas: number[];
  readonly boxes: Box[];
} {
  const labels = new Int32Array(width * height);
  const areas: number[] = [];
  const boxes: Box[] = [];
  const stack = new Int32Array(width * height);
  let next = 0;
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || labels[start]) continue;
    next++;
    let top = 0;
    stack[top++] = start;
    labels[start] = next;
    let area = 0;
    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;
    while (top > 0) {
      const p = stack[--top] ?? 0;
      area++;
      const px = p % width;
      const py = (p - px) / width;
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = py + dy;
        if (ny < 0 || ny >= height) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = px + dx;
          if (nx < 0 || nx >= width) continue;
          const q = ny * width + nx;
          if (mask[q] && !labels[q]) {
            labels[q] = next;
            stack[top++] = q;
          }
        }
      }
    }
    areas.push(area);
    boxes.push({ x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 });
  }
  return { labels, areas, boxes };
}

/** Square dilation (Chebyshev radius) of a binary mask, separable. */
export function dilate(mask: Uint8Array, width: number, height: number, radius: number): Uint8Array {
  if (radius <= 0) return mask.slice();
  const tmp = new Uint8Array(mask.length);
  const out = new Uint8Array(mask.length);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    // two sweeps: distance to the nearest set pixel on the left and on the right
    let near = -Infinity;
    for (let x = 0; x < width; x++) {
      if (mask[row + x]) near = x;
      if (x - near <= radius) tmp[row + x] = 1;
    }
    near = Infinity;
    for (let x = width - 1; x >= 0; x--) {
      if (mask[row + x]) near = x;
      if (near - x <= radius) tmp[row + x] = 1;
    }
  }
  for (let x = 0; x < width; x++) {
    let near = -Infinity;
    for (let y = 0; y < height; y++) {
      if (tmp[y * width + x]) near = y;
      if (y - near <= radius) out[y * width + x] = 1;
    }
    near = Infinity;
    for (let y = height - 1; y >= 0; y--) {
      if (tmp[y * width + x]) near = y;
      if (near - y <= radius) out[y * width + x] = 1;
    }
  }
  return out;
}

/** Separable box blur of a 0..1 field with a running sum. */
export function boxBlur(field: Float32Array, width: number, height: number, radius: number): Float32Array {
  if (radius <= 0) return field.slice();
  const tmp = new Float32Array(field.length);
  const out = new Float32Array(field.length);
  const span = 2 * radius + 1;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let sum = 0;
    for (let x = -radius; x <= radius; x++) sum += field[row + Math.min(width - 1, Math.max(0, x))] ?? 0;
    for (let x = 0; x < width; x++) {
      tmp[row + x] = sum / span;
      sum += (field[row + Math.min(width - 1, x + radius + 1)] ?? 0) - (field[row + Math.max(0, x - radius)] ?? 0);
    }
  }
  for (let x = 0; x < width; x++) {
    let sum = 0;
    for (let y = -radius; y <= radius; y++) sum += tmp[Math.min(height - 1, Math.max(0, y)) * width + x] ?? 0;
    for (let y = 0; y < height; y++) {
      out[y * width + x] = sum / span;
      sum += (tmp[Math.min(height - 1, y + radius + 1) * width + x] ?? 0) - (tmp[Math.max(0, y - radius) * width + x] ?? 0);
    }
  }
  return out;
}

/**
 * Keys a drawing made on a flat saturated green into a premultiplied cel.
 *
 * Alpha comes from how much greener than its own red and blue a pixel is,
 * scaled by the measured backdrop: the backdrop is transparent, anything no
 * greener than the vulture's sage ruff is opaque. The antialiased edge is then
 * unmixed against the measured backdrop (premultiplied colour = observed minus
 * (1 - alpha) times backdrop), which removes the green from the fringe instead
 * of hiding it under an eroded matte. Opaque specks that touch nothing in the
 * figure are dropped. The result is cropped to the figure plus a margin.
 */
export function keyGreenCel(rgb: Uint8Array, width: number, height: number, margin = 24): { readonly cel: Cel; readonly report: KeyReport } {
  const band = Math.max(2, Math.round(Math.min(width, height) * 0.04));
  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];
  for (let y = 0; y < height; y += 2) {
    for (let x = 0; x < width; x += 2) {
      if (x >= band && y >= band && x < width - band && y < height - band) continue;
      const i = (y * width + x) * 3;
      rs.push(rgb[i] ?? 0);
      gs.push(rgb[i + 1] ?? 0);
      bs.push(rgb[i + 2] ?? 0);
    }
  }
  const bg: [number, number, number] = [median(rs), median(gs), median(bs)];
  let uniform = 0;
  for (let k = 0; k < rs.length; k++) {
    if (Math.max(Math.abs((rs[k] ?? 0) - bg[0]), Math.abs((gs[k] ?? 0) - bg[1]), Math.abs((bs[k] ?? 0) - bg[2])) <= 24) uniform++;
  }
  const bgGreen = bg[1] - Math.max(bg[0], bg[2]);
  if (bgGreen < 60) throw new Error(`cel backdrop is not a saturated green: measured rgb(${bg.join(",")})`);
  const opaqueBelow = bgGreen * 0.35;
  const clearAbove = bgGreen * 0.8;

  const n = width * height;
  const alpha = new Float32Array(n);
  for (let p = 0; p < n; p++) {
    const r = rgb[p * 3] ?? 0;
    const g = rgb[p * 3 + 1] ?? 0;
    const b = rgb[p * 3 + 2] ?? 0;
    const greenness = g - Math.max(r, b);
    alpha[p] = clamp01((clearAbove - greenness) / (clearAbove - opaqueBelow));
  }

  // Keep the figure: the largest opaque component and every opaque component
  // that touches the dilated figure (a detached wing tip stays, a speck goes).
  const solid = new Uint8Array(n);
  for (let p = 0; p < n; p++) solid[p] = (alpha[p] ?? 0) > 0.5 ? 1 : 0;
  const { labels, areas } = components(solid, width, height);
  let biggest = 0;
  for (let k = 1; k < areas.length; k++) if ((areas[k] ?? 0) > (areas[biggest] ?? 0)) biggest = k;
  const figure = new Uint8Array(n);
  for (let p = 0; p < n; p++) figure[p] = labels[p] === biggest + 1 ? 1 : 0;
  const reach = dilate(figure, width, height, Math.round(Math.min(width, height) * 0.02));
  const keep = new Uint8Array(areas.length + 1);
  keep[biggest + 1] = 1;
  for (let p = 0; p < n; p++) {
    const label = labels[p] ?? 0;
    if (label && reach[p]) keep[label] = 1;
  }
  let droppedSpecks = 0;
  for (let k = 1; k <= areas.length; k++) if (!keep[k]) droppedSpecks++;
  const near = dilate(reach, width, height, 3);
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  let opaque = 0;
  for (let p = 0; p < n; p++) {
    const label = labels[p] ?? 0;
    if ((label && !keep[label]) || !near[p]) alpha[p] = 0;
    if ((alpha[p] ?? 0) > 0.02) {
      const x = p % width;
      const y = (p - x) / width;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    if ((alpha[p] ?? 0) > 0.5) opaque++;
  }
  if (maxX < 0) throw new Error("the key removed the whole figure");
  const x0 = Math.max(0, minX - margin);
  const y0 = Math.max(0, minY - margin);
  const x1 = Math.min(width - 1, maxX + margin);
  const y1 = Math.min(height - 1, maxY + margin);
  const cw = x1 - x0 + 1;
  const ch = y1 - y0 + 1;
  const data = new Float32Array(cw * ch * 4);
  let despilledPixels = 0;
  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      const p = (y + y0) * width + (x + x0);
      const a = alpha[p] ?? 0;
      const o = (y * cw + x) * 4;
      if (a <= 0) continue;
      let r = ((rgb[p * 3] ?? 0) - (1 - a) * bg[0]) / 255;
      let g = ((rgb[p * 3 + 1] ?? 0) - (1 - a) * bg[1]) / 255;
      let b = ((rgb[p * 3 + 2] ?? 0) - (1 - a) * bg[2]) / 255;
      r = Math.min(a, Math.max(0, r));
      g = Math.min(a, Math.max(0, g));
      b = Math.min(a, Math.max(0, b));
      // An edge pixel may still lean green after unmixing; nothing in this
      // figure is greener than its red channel by more than the sage ruff is.
      if (a < 0.98 && g > Math.max(r, b) + 0.06 * a) {
        g = Math.max(r, b) + 0.06 * a;
        despilledPixels++;
      }
      data[o] = r;
      data[o + 1] = g;
      data[o + 2] = b;
      data[o + 3] = a;
    }
  }
  const levels: CelLevel[] = [{ width: cw, height: ch, data }];
  for (;;) {
    const prev = levels[levels.length - 1];
    if (!prev || prev.width < 16 || prev.height < 16) break;
    const w = Math.floor(prev.width / 2);
    const h = Math.floor(prev.height / 2);
    const half = new Float32Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        for (let c = 0; c < 4; c++) {
          const a = prev.data[((2 * y) * prev.width + 2 * x) * 4 + c] ?? 0;
          const b = prev.data[((2 * y) * prev.width + 2 * x + 1) * 4 + c] ?? 0;
          const d = prev.data[((2 * y + 1) * prev.width + 2 * x) * 4 + c] ?? 0;
          const e = prev.data[((2 * y + 1) * prev.width + 2 * x + 1) * 4 + c] ?? 0;
          half[(y * w + x) * 4 + c] = (a + b + d + e) / 4;
        }
      }
    }
    levels.push({ width: w, height: h, data: half });
  }
  // The anchor is the centre of opaque mass: the body, not the bounding box,
  // so a cel rotates round the bird and not round a wing tip.
  let sx = 0;
  let sy = 0;
  let sw = 0;
  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      const a = data[(y * cw + x) * 4 + 3] ?? 0;
      sx += a * x;
      sy += a * y;
      sw += a;
    }
  }
  return {
    cel: { levels, anchorX: sx / sw, anchorY: sy / sw },
    report: {
      background: bg,
      borderUniformity: Number((uniform / rs.length).toFixed(4)),
      coverage: Number((opaque / n).toFixed(4)),
      droppedSpecks,
      despilledPixels,
      bounds: { x: x0, y: y0, width: cw, height: ch },
    },
  };
}

/** Flattens a cel's level 0 over a flat colour, for looking at the matte. */
export function celOver(cel: Cel, background: readonly [number, number, number]): Raster {
  const level = cel.levels[0];
  if (!level) throw new Error("empty cel");
  const data = new Uint8Array(level.width * level.height * 3);
  for (let p = 0; p < level.width * level.height; p++) {
    const a = level.data[p * 4 + 3] ?? 0;
    for (let c = 0; c < 3; c++) data[p * 3 + c] = Math.round(255 * (level.data[p * 4 + c] ?? 0) + (1 - a) * (background[c] ?? 0));
  }
  return { width: level.width, height: level.height, data };
}

/** Per-channel gain applied to the cel's colour (not its alpha), to sit it in a shot's light. */
export interface Grade {
  readonly gain: readonly [number, number, number];
}

/**
 * Where and how a cel lands: the anchor goes to (x, y), and m = [a, b, c, d]
 * maps a level-0 offset from the anchor (u, v) to the screen offset
 * (a u + b v, c u + d v).
 */
export interface Placement {
  readonly x: number;
  readonly y: number;
  readonly m: readonly [number, number, number, number];
  readonly opacity?: number;
}

/**
 * scale times a rotation, then a squash: the projection of a drawing lying in
 * a plane seen at an angle. rotation is in radians, clockwise on screen (y down).
 */
export function placementMatrix(scale: number, rotation: number, squashY = 1): [number, number, number, number] {
  const c = Math.cos(rotation) * scale;
  const s = Math.sin(rotation) * scale;
  return [c, -s, s * squashY, c * squashY];
}

function sampleLevel(level: CelLevel, x: number, y: number, out: Float32Array): void {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  out[0] = 0;
  out[1] = 0;
  out[2] = 0;
  out[3] = 0;
  for (let j = 0; j < 2; j++) {
    const yy = y0 + j;
    if (yy < 0 || yy >= level.height) continue;
    const wy = j === 0 ? 1 - fy : fy;
    for (let i = 0; i < 2; i++) {
      const xx = x0 + i;
      if (xx < 0 || xx >= level.width) continue;
      const w = wy * (i === 0 ? 1 - fx : fx);
      if (w === 0) continue;
      const o = (yy * level.width + xx) * 4;
      out[0] += w * (level.data[o] ?? 0);
      out[1] += w * (level.data[o + 1] ?? 0);
      out[2] += w * (level.data[o + 2] ?? 0);
      out[3] += w * (level.data[o + 3] ?? 0);
    }
  }
}

/**
 * Composites a cel over a frame under a placement, in place. The mip level
 * follows the placement's area scale (trilinear between the two nearest
 * levels), so a large drawing shrunk to a distant bird is filtered, not
 * point-sampled. `holdout` is a full-frame 0..1 coverage of whatever stands
 * in front of the cel (a fence, a barn, a foot): the cel passes behind it.
 * Returns the screen box it touched and how much of the cel the holdout hid,
 * or null if the cel is off frame.
 */
export function drawCel(
  frame: Raster,
  cel: Cel,
  placement: Placement,
  grade?: Grade,
  holdout?: Float32Array,
): { readonly box: Box; readonly coverage: number; readonly hidden: number } | null {
  const [a, b, c, d] = placement.m;
  const det = a * d - b * c;
  if (Math.abs(det) < 1e-9) return null;
  const ia = d / det;
  const ib = -b / det;
  const ic = -c / det;
  const id = a / det;
  const base = cel.levels[0];
  if (!base) return null;
  const corners = [
    [-cel.anchorX, -cel.anchorY],
    [base.width - cel.anchorX, -cel.anchorY],
    [-cel.anchorX, base.height - cel.anchorY],
    [base.width - cel.anchorX, base.height - cel.anchorY],
  ] as const;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [u, v] of corners) {
    const sx = placement.x + a * u + b * v;
    const sy = placement.y + c * u + d * v;
    minX = Math.min(minX, sx);
    maxX = Math.max(maxX, sx);
    minY = Math.min(minY, sy);
    maxY = Math.max(maxY, sy);
  }
  const x0 = Math.max(0, Math.floor(minX));
  const y0 = Math.max(0, Math.floor(minY));
  const x1 = Math.min(frame.width - 1, Math.ceil(maxX));
  const y1 = Math.min(frame.height - 1, Math.ceil(maxY));
  if (x0 > x1 || y0 > y1) return null;

  // Level-0 texels per screen pixel along the coarser axis.
  const footprint = Math.max(Math.hypot(ia, ic), Math.hypot(ib, id));
  const lod = Math.max(0, Math.log2(Math.max(footprint, 1e-6)));
  const maxLevel = cel.levels.length - 1;
  const l0 = Math.min(maxLevel, Math.floor(lod));
  const l1 = Math.min(maxLevel, l0 + 1);
  const t = l0 === l1 ? 0 : lod - l0;
  const lv0 = cel.levels[l0];
  const lv1 = cel.levels[l1];
  if (!lv0 || !lv1) return null;
  const s0 = 1 / 2 ** l0;
  const s1 = 1 / 2 ** l1;
  const opacity = placement.opacity ?? 1;
  const gain = grade?.gain ?? [1, 1, 1];
  const p0 = new Float32Array(4);
  const p1 = new Float32Array(4);
  let coverage = 0;
  let hidden = 0;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const dx = x - placement.x;
      const dy = y - placement.y;
      const u = ia * dx + ib * dy + cel.anchorX;
      const v = ic * dx + id * dy + cel.anchorY;
      if (u < -1 || v < -1 || u > base.width || v > base.height) continue;
      sampleLevel(lv0, (u + 0.5) * s0 - 0.5, (v + 0.5) * s0 - 0.5, p0);
      if (t > 0) {
        sampleLevel(lv1, (u + 0.5) * s1 - 0.5, (v + 0.5) * s1 - 0.5, p1);
        for (let k = 0; k < 4; k++) p0[k] = (p0[k] ?? 0) * (1 - t) + (p1[k] ?? 0) * t;
      }
      const covered = (p0[3] ?? 0) * opacity;
      if (covered <= 1e-4) continue;
      coverage += covered;
      const held = holdout ? (holdout[y * frame.width + x] ?? 0) : 0;
      hidden += covered * held;
      const alpha = covered * (1 - held);
      if (alpha <= 1e-4) continue;
      const visible = 1 - held;
      const o = (y * frame.width + x) * 3;
      for (let k = 0; k < 3; k++) {
        const src = 255 * (p0[k] ?? 0) * opacity * visible * (gain[k] ?? 1);
        const value = src + (1 - alpha) * (frame.data[o + k] ?? 0);
        frame.data[o + k] = value < 0 ? 0 : value > 255 ? 255 : Math.round(value);
      }
    }
  }
  return { box: { x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 }, coverage, hidden };
}

/**
 * Replaces the masked part of `target` with `source` (read at an integer
 * offset), corrected so the seam is invisible. The correction is the colour
 * difference target - source measured where the weight is zero, carried into
 * the hole as a harmonic (membrane) interpolation solved on a coarse grid, so
 * a source whose exposure or gradient differs a little from the target's
 * still meets it without a step. `weight` is a full-frame 0..1 field: 1 takes
 * the corrected source, 0 keeps the target. Only `roi` is touched.
 */
export function seamlessFill(
  target: Raster,
  source: Raster,
  weight: Float32Array,
  roi: Box,
  offset: { readonly dx: number; readonly dy: number } = { dx: 0, dy: 0 },
  cell = 4,
  iterations = 400,
): void {
  const { width } = target;
  const gw = Math.ceil(roi.width / cell);
  const gh = Math.ceil(roi.height / cell);
  const known = new Uint8Array(gw * gh);
  const value = [new Float32Array(gw * gh), new Float32Array(gw * gh), new Float32Array(gw * gh)];
  const counts = new Float32Array(gw * gh);
  const sourceAt = (x: number, y: number): number => {
    const sx = Math.min(source.width - 1, Math.max(0, x + offset.dx));
    const sy = Math.min(source.height - 1, Math.max(0, y + offset.dy));
    return (sy * source.width + sx) * 3;
  };
  for (let y = roi.y; y < roi.y + roi.height; y++) {
    for (let x = roi.x; x < roi.x + roi.width; x++) {
      if ((weight[y * width + x] ?? 0) > 0) continue;
      const g = Math.floor((y - roi.y) / cell) * gw + Math.floor((x - roi.x) / cell);
      const t = (y * width + x) * 3;
      const s = sourceAt(x, y);
      for (let c = 0; c < 3; c++) {
        const arr = value[c];
        if (arr) arr[g] = (arr[g] ?? 0) + (target.data[t + c] ?? 0) - (source.data[s + c] ?? 0);
      }
      counts[g] = (counts[g] ?? 0) + 1;
    }
  }
  // A coarse cell is a fixed boundary value only if most of it is outside
  // the hole; a cell the rim merely clips is solved, which keeps a few stray
  // known pixels from pinning the membrane to their noise.
  const full = cell * cell;
  for (let g = 0; g < gw * gh; g++) {
    const n = counts[g] ?? 0;
    if (n >= full * 0.5) {
      known[g] = 1;
      for (const arr of value) arr[g] = (arr[g] ?? 0) / n;
    } else {
      for (const arr of value) arr[g] = 0;
    }
  }
  // Seed unknown cells with the mean rim value so the iteration starts near
  // the answer, then relax the Laplace equation with over-relaxation.
  for (const arr of value) {
    let sum = 0;
    let m = 0;
    for (let g = 0; g < gw * gh; g++) {
      if (known[g]) {
        sum += arr[g] ?? 0;
        m++;
      }
    }
    const mean = m ? sum / m : 0;
    for (let g = 0; g < gw * gh; g++) if (!known[g]) arr[g] = mean;
    const omega = 1.9;
    for (let it = 0; it < iterations; it++) {
      for (let gy = 0; gy < gh; gy++) {
        for (let gx = 0; gx < gw; gx++) {
          const g = gy * gw + gx;
          if (known[g]) continue;
          let s = 0;
          let k = 0;
          if (gx > 0) { s += arr[g - 1] ?? 0; k++; }
          if (gx < gw - 1) { s += arr[g + 1] ?? 0; k++; }
          if (gy > 0) { s += arr[g - gw] ?? 0; k++; }
          if (gy < gh - 1) { s += arr[g + gw] ?? 0; k++; }
          if (k) arr[g] = (arr[g] ?? 0) + omega * (s / k - (arr[g] ?? 0));
        }
      }
    }
  }
  for (let y = roi.y; y < roi.y + roi.height; y++) {
    const gyf = (y - roi.y + 0.5) / cell - 0.5;
    const gy0 = Math.max(0, Math.min(gh - 1, Math.floor(gyf)));
    const gy1 = Math.min(gh - 1, gy0 + 1);
    const fy = Math.max(0, Math.min(1, gyf - gy0));
    for (let x = roi.x; x < roi.x + roi.width; x++) {
      const w = weight[y * width + x] ?? 0;
      if (w <= 0) continue;
      const gxf = (x - roi.x + 0.5) / cell - 0.5;
      const gx0 = Math.max(0, Math.min(gw - 1, Math.floor(gxf)));
      const gx1 = Math.min(gw - 1, gx0 + 1);
      const fx = Math.max(0, Math.min(1, gxf - gx0));
      const t = (y * width + x) * 3;
      const s = sourceAt(x, y);
      for (let c = 0; c < 3; c++) {
        const arr = value[c];
        if (!arr) continue;
        const corr =
          (arr[gy0 * gw + gx0] ?? 0) * (1 - fx) * (1 - fy) +
          (arr[gy0 * gw + gx1] ?? 0) * fx * (1 - fy) +
          (arr[gy1 * gw + gx0] ?? 0) * (1 - fx) * fy +
          (arr[gy1 * gw + gx1] ?? 0) * fx * fy;
        const filled = (source.data[s + c] ?? 0) + corr;
        const mixed = (1 - w) * (target.data[t + c] ?? 0) + w * filled;
        target.data[t + c] = mixed < 0 ? 0 : mixed > 255 ? 255 : Math.round(mixed);
      }
    }
  }
}

/**
 * The feathered weight for a hole: 1 over the mask grown by `grow`, falling to
 * 0 across a further `feather` pixels, as a full-frame field.
 */
export function holeWeight(mask: Uint8Array, width: number, height: number, grow: number, feather: number): Float32Array {
  const core = dilate(mask, width, height, grow + feather);
  const field = new Float32Array(core.length);
  for (let p = 0; p < core.length; p++) field[p] = core[p] ?? 0;
  const blurred = boxBlur(field, width, height, feather);
  const inner = dilate(mask, width, height, grow);
  for (let p = 0; p < blurred.length; p++) {
    if (inner[p]) blurred[p] = 1;
    else if ((blurred[p] ?? 0) < 1e-3) blurred[p] = 0;
  }
  return blurred;
}

/** Rec. 709 luma of an rgb24 pixel. */
export function lumaAt(data: Uint8Array, p: number): number {
  return 0.2126 * (data[p * 3] ?? 0) + 0.7152 * (data[p * 3 + 1] ?? 0) + 0.0722 * (data[p * 3 + 2] ?? 0);
}
