import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

export const EDITORIAL_SHOT_IDS = ["SH001", "SH002", "SH003"] as const;
export const EDITORIAL_LINE_IDS = ["L1", "L2", "L3"] as const;
export const EDITORIAL_TONE_HZ = { L1: 440, L2: 554, L3: 659 } as const;
export type EditorialShotId = (typeof EDITORIAL_SHOT_IDS)[number];
export type EditorialLineId = (typeof EDITORIAL_LINE_IDS)[number];

export interface EditorialFixtureFile {
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly digest: string;
  readonly mediaType: "video/mp4" | "audio/wav";
}

export interface EditorialFixture {
  readonly takes: Readonly<Record<EditorialShotId, EditorialFixtureFile>>;
  readonly alternateSH002: EditorialFixtureFile;
  readonly narration: Readonly<Record<EditorialLineId, EditorialFixtureFile>>;
  readonly score: EditorialFixtureFile;
  readonly bed: EditorialFixtureFile;
}

async function makeFile(dir: string, name: string, mediaType: EditorialFixtureFile["mediaType"], args: readonly string[]): Promise<EditorialFixtureFile> {
  const path = join(dir, name);
  await exec("ffmpeg", ["-nostdin", "-y", "-v", "error", ...args, path]);
  const bytes = await readFile(path);
  const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  return { path, bytes, digest, mediaType };
}

/** One shot's chroma ground and frame counter, in the same YUV layout as the review fixture. */
function take(dir: string, name: string, cb: number, cr: number): Promise<EditorialFixtureFile> {
  const picture = `color=c=black:s=320x180:r=30:d=3,format=yuv420p,geq=lum='if(between(X\\,128\\,191)*between(Y\\,58\\,121)\\,16+3*mod(N\\,64)\\,lum(X\\,Y))':cb=${cb}:cr=${cr}`;
  return makeFile(dir, name, "video/mp4", ["-f", "lavfi", "-i", picture, "-frames:v", "90", "-c:v", "libx264", "-qp", "0", "-pix_fmt", "yuv420p", "-g", "30", "-bf", "0"]);
}

function audio(dir: string, name: string, source: string): Promise<EditorialFixtureFile> {
  return makeFile(dir, name, "audio/wav", ["-f", "lavfi", "-i", source, "-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le"]);
}

/** Generates the editorial proof's local inputs; every digest describes the bytes made in this run. */
export async function makeEditorialFixture(dir: string): Promise<EditorialFixture> {
  await mkdir(dir, { recursive: true });
  const takes = {
    SH001: await take(dir, "SH001.mp4", 90, 240),
    SH002: await take(dir, "SH002.mp4", 54, 34),
    SH003: await take(dir, "SH003.mp4", 240, 110),
  };
  const alternateSH002 = await take(dir, "SH002-magenta.mp4", 200, 200);
  const narration = {
    L1: await audio(dir, "L1.wav", `sine=frequency=${EDITORIAL_TONE_HZ.L1}:sample_rate=48000:duration=1.5`),
    L2: await audio(dir, "L2.wav", `aevalsrc='if(between(t\\,0.6\\,0.9)\\,0\\,0.125*sin(2*PI*${EDITORIAL_TONE_HZ.L2}*t))':s=48000:d=1.5`),
    L3: await audio(dir, "L3.wav", `sine=frequency=${EDITORIAL_TONE_HZ.L3}:sample_rate=48000:duration=1.5`),
  };
  const score = await audio(dir, "score.wav", "sine=frequency=220:sample_rate=48000:duration=8");
  const bed = await audio(dir, "bed.wav", "anoisesrc=color=pink:sample_rate=48000:amplitude=0.03162277660168379:duration=3:seed=17");
  return { takes, alternateSH002, narration, score, bed };
}
