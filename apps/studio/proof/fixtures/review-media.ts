import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { StudioReviewSource } from "../../../../packages/core/src/studio/review-media.ts";
import { encodePng } from "./png.ts";

const exec = promisify(execFile);

export interface ReviewFixtureFile {
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly digest: string;
}

export interface ReviewFixtureVersion extends ReviewFixtureFile {
  readonly version: 1 | 2;
  source(productionId: string): StudioReviewSource;
}

export interface ReviewFixture {
  readonly versions: readonly [ReviewFixtureVersion, ReviewFixtureVersion];
  readonly still: ReviewFixtureFile;
}

function digest(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/**
 * The review source of a version: two shots, SH001 (frames 0 to 59) and SH002 (frames 60 to 179), the narration line and the
 * caption of each, and one join at frame 60, where SH001 meets SH002. The join is declared, so the studio cuts its window
 * (frames 0 to 119, the 60 frames either side of the cut) as it does for a stage that declares one. The two versions differ
 * only from frame 60 to 119, where the ground is green in version 1 and magenta in version 2, so the window of version 1
 * beside the window of version 2 differs in its second half.
 */
function source(productionId: string, version: 1 | 2, programDigest: string): StudioReviewSource {
  const spans = [{ start: 0, duration: 60 }, { start: 60, duration: 120 }] as const;
  const texts = ["First line", "Second line"];
  return {
    schemaVersion: 1, productionId, stageId: "animatic", version, label: `Version ${version}`, title: "The cut",
    rate: 30, frames: 180,
    programs: [{ key: "DEFAULT_MEDIA", digest: programDigest, mediaType: "video/mp4" }],
    tracks: [
      { id: "V1", kind: "Video", label: "Picture", items: spans.map((span, index) => ({
        id: `SH00${index + 1}`, label: `SH00${index + 1}`, description: null, ...span, source: null,
      })) },
      { id: "A1", kind: "Audio", label: "Narration", items: spans.map((span, index) => ({
        id: `line-${index + 1}`, label: `Line ${index + 1}`, description: null, ...span, source: null,
      })) },
    ],
    markers: texts.flatMap((text, index) => ([
      { kind: "line" as const, id: `line-${index + 1}`, label: `Line ${index + 1}`, text, ...spans[index]! },
      { kind: "caption" as const, id: `caption-${index + 1}`, label: `Caption ${index + 1}`, text, ...spans[index]! },
    ])),
    joins: [{ at: 60, before: "SH001", after: "SH002", label: "SH001 to SH002" }],
  };
}

async function makeVersion(dir: string, version: 1 | 2): Promise<ReviewFixtureVersion> {
  const path = join(dir, `v${version}.mp4`);
  const cb = version === 1 ? "54" : "200";
  const cr = version === 1 ? "34" : "200";
  const picture = `color=c=black:s=320x180:r=30:d=6,format=yuv420p,geq=lum='if(between(X\\,128\\,191)*between(Y\\,58\\,121)\\,16+3*mod(N\\,64)\\,lum(X\\,Y))':cb='if(lt(N\\,60)\\,90\\,if(lt(N\\,120)\\,${cb}\\,240))':cr='if(lt(N\\,60)\\,240\\,if(lt(N\\,120)\\,${cr}\\,110))'`;
  const sound = "aevalsrc='sin(2*PI*if(lt(t\\,2)\\,440\\,if(lt(t\\,4)\\,554\\,659))*t)':s=48000:d=6";
  await exec("ffmpeg", ["-nostdin", "-y", "-v", "error", "-f", "lavfi", "-i", picture,
    "-f", "lavfi", "-i", sound, "-c:v", "libx264", "-g", "250", "-bf", "3", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-shortest", "-f", "mp4", path]);
  const bytes = await readFile(path);
  const programDigest = digest(bytes);
  return { version, path, bytes, digest: programDigest, source: (productionId) => source(productionId, version, programDigest) };
}

/** Make two long-GOP programs and a still without network or generation providers. */
export async function makeReviewFixture(dir: string): Promise<ReviewFixture> {
  await mkdir(dir, { recursive: true });
  const first = await makeVersion(dir, 1);
  const second = await makeVersion(dir, 2);
  const pixels = new Uint8Array(320 * 180 * 4);
  for (let y = 0; y < 180; y++) {
    for (let x = 0; x < 320; x++) {
      const at = (y * 320 + x) * 4;
      const level = x >= 128 && x <= 191 && y >= 58 && y <= 121 ? 255 : 128;
      pixels[at] = level; pixels[at + 1] = level; pixels[at + 2] = level; pixels[at + 3] = 255;
    }
  }
  const bytes = encodePng(320, 180, pixels);
  const path = join(dir, "still.png");
  await writeFile(path, bytes);
  return { versions: [first, second], still: { path, bytes, digest: digest(bytes) } };
}

/**
 * Whether a picture's ground, read as [red, green, blue] at (20, 20), is version 2's past the join's cut: dark magenta (115, 0, 144 by
 * BT.601 in limited range, as the CI browser decodes it; 129, 0, 152 by BT.709). It is read by its dominant channels, not by exact
 * values, which differ by decode matrix and range. Before the cut both versions are red (178, 0, 0; 201, 0, 0), which is neither
 * ground. A channel must lead the weakest by 40, the margin the compare test reads these grounds with.
 */
export function isMagentaGround(rgb: readonly number[]): boolean {
  const [red = 0, green = 0, blue = 0] = rgb;
  return red > green + 40 && blue > green + 40;
}

/** Whether a picture's ground is version 1's past the join's cut: dark green (0, 105, 0 by BT.601; 0, 66, 0 by BT.709). See {@link isMagentaGround}. */
export function isGreenGround(rgb: readonly number[]): boolean {
  const [red = 0, green = 0, blue = 0] = rgb;
  return green > red + 40 && green > blue + 40;
}
