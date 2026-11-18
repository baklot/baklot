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

function source(productionId: string, version: 1 | 2, programDigest: string): StudioReviewSource {
  const texts = ["First line", "Second line", "Third line"];
  return {
    schemaVersion: 1, productionId, stageId: "animatic", version, label: `Version ${version}`, title: "The cut",
    rate: 30, frames: 180,
    programs: [{ key: "DEFAULT_MEDIA", digest: programDigest, mediaType: "video/mp4" }],
    tracks: [
      { id: "V1", kind: "Video", label: "Picture", items: texts.map((_, index) => ({
        id: `SH00${index + 1}`, label: `SH00${index + 1}`, description: null, start: index * 60, duration: 60, source: null,
      })) },
      { id: "A1", kind: "Audio", label: "Narration", items: texts.map((_, index) => ({
        id: `line-${index + 1}`, label: `Line ${index + 1}`, description: null, start: index * 60, duration: 60, source: null,
      })) },
    ],
    markers: texts.flatMap((text, index) => ([
      { kind: "line" as const, id: `line-${index + 1}`, label: `Line ${index + 1}`, text, start: index * 60, duration: 60 },
      { kind: "caption" as const, id: `caption-${index + 1}`, label: `Caption ${index + 1}`, text, start: index * 60, duration: 60 },
    ])),
    joins: null,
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
