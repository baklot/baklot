import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { StudioMediaControls } from "../../../packages/core/src/studio/media-controls.ts";

/**
 * The example media of the L-G lane, made by ffmpeg `lavfi` on this machine. Nothing here comes from a record or a vendor: every
 * example is made, labelled made with the command that made it, so the lane proves the Checks path (add, run, accept, arm) and
 * never claims to prove a check on real work.
 */

const exec = promisify(execFile);

export const L_G_INSTRUMENT = "still-decode-dimensions";
export const L_G_MEDIUM = "image";
/** What every example is judged against: a 16:9 still at the plan's size. */
export const L_G_PLAN = { width: 1920, height: 1080, aspect: "16:9" } as const;

export interface LGExample {
  readonly id: string;
  readonly label: string;
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly mediaType: "image/png";
  readonly command: string;
  readonly what: string;
}

export interface LGMedia {
  readonly good: LGExample;
  readonly truncated: LGExample;
  readonly sketchSize: LGExample;
  readonly wrongShape: LGExample;
  readonly blank: LGExample;
  /** A file no candidate names, to prove the upload refusal. */
  readonly unnamed: LGExample;
}

const digestOf = (bytes: Uint8Array): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

async function ffmpeg(args: readonly string[]): Promise<void> {
  await exec("ffmpeg", ["-nostdin", "-v", "error", "-y", ...args]);
}

/** Makes the examples in a scratch folder and removes the folder before it returns. */
export async function makeLGMedia(): Promise<LGMedia> {
  const directory = await mkdtemp(join(tmpdir(), "l-g-media-"));
  try {
    const make = async (id: string, label: string, what: string, source: string): Promise<LGExample> => {
      const file = join(directory, `${id}.png`);
      await ffmpeg(["-f", "lavfi", "-i", source, "-frames:v", "1", file]);
      const bytes = new Uint8Array(await readFile(file));
      return { id, label, bytes, sha256: digestOf(bytes), mediaType: "image/png", command: `ffmpeg -f lavfi -i ${source} -frames:v 1 ${id}.png`, what };
    };
    const good = await make("plan-size-still", "A still at the plan's size", "A 1920 by 1080 still with detail all over it.", "testsrc2=size=1920x1080:rate=1");
    const half = good.bytes.slice(0, Math.floor(good.bytes.byteLength / 2));
    await writeFile(join(directory, "truncated.png"), half);
    return {
      good,
      truncated: { id: "cut-off-still", label: "A still cut off half way", bytes: half, sha256: digestOf(half), mediaType: "image/png", command: `head -c ${half.byteLength} ${good.id}.png > cut-off-still.png`, what: "The first half of the bytes of the good still." },
      sketchSize: await make("sketch-size-still", "A sketch-size still", "A 1024 by 576 still.", "testsrc=size=1024x576:rate=1"),
      wrongShape: await make("wrong-shape-still", "A still of the wrong shape", "A 1440 by 1080 still, 4:3.", "testsrc2=size=1440x1080:rate=1"),
      blank: await make("blank-still", "A blank still", "A 1920 by 1080 still of one flat colour.", "color=c=black:size=1920x1080:rate=1"),
      unnamed: await make("unnamed-still", "A still no candidate names", "A 640 by 360 colour-bar still.", "smptebars=size=640x360:rate=1"),
    };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** The candidate set the lane puts before the confirmer: the four checks of the still instrument, each with a known good and a known bad example. */
export async function lgCandidate(media: LGMedia): Promise<StudioMediaControls> {
  const sourceBytes = await readFile(new URL(import.meta.url));
  const source = { path: "apps/studio/proof/l-g-media.ts", sha256: digestOf(new Uint8Array(sourceBytes)), locator: "makeLGMedia" };
  const example = (id: string, check: string, item: LGExample, expect: "pass" | "not_pass", reason?: string): StudioMediaControls["controls"][number] => ({
    id, label: item.label, check, expect,
    ...(reason === undefined ? {} : { reason }),
    subject: { kind: "still", media: [{ role: "still", sha256: item.sha256, mediaType: item.mediaType, bytes: item.bytes.byteLength }] },
    input: { ...L_G_PLAN },
    where: null,
    provenance: {
      class: "made",
      decision: expect === "pass" ? "known good" : "known bad",
      decidedBy: "assistant",
      decidedAt: "2026-11-26T00:00:00Z",
      why: expect === "pass" ? `${item.label}: the ${check} check must pass it.` : `${item.label}: the ${check} check must fail it as ${reason}.`,
      source,
      from: "ffmpeg lavfi test source",
      tool: "ffmpeg",
      command: item.command,
      what: item.what,
    },
  });
  return {
    schemaVersion: 1,
    instrument: L_G_INSTRUMENT,
    medium: L_G_MEDIUM,
    kind: "measurement",
    controls: [
      example("decodes-good", "decodes", media.good, "pass"),
      example("decodes-cut-off", "decodes", media.truncated, "not_pass", "does_not_decode"),
      example("size-good", "size", media.good, "pass"),
      example("size-sketch", "size", media.sketchSize, "not_pass", "wrong_size"),
      example("shape-good", "shape", media.good, "pass"),
      example("shape-wrong", "shape", media.wrongShape, "not_pass", "wrong_shape"),
      example("blank-good", "blank", media.good, "pass"),
      example("blank-flat", "blank", media.blank, "not_pass", "blank"),
    ],
    absent: [],
  };
}
