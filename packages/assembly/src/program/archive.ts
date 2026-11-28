import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import yazl from "yazl";
import { assertSafeRelativePath, DETERMINISTIC_FILE_MODE, DETERMINISTIC_ZIP_DATE, deserializeOtio, extractMediaReferences, OTIOZ_VERSION_BYTES, serializeOtio } from "../otio/index.ts";

/**
 * An editorial program may have several score clips, which the legacy single-music assembly model cannot represent.
 * Pack the canonical OTIO directly: the same safe media paths, deterministic ZIP64 settings and version as its bundle packer.
 */
export async function createProgramTimelineArchive(input: {
  readonly timeline: string;
  readonly timelineDigest: string;
  readonly media: readonly { readonly digest: string; readonly path: string }[];
  readonly output: string;
}): Promise<void> {
  const timeline = deserializeOtio(input.timeline);
  const canonical = Buffer.from(serializeOtio(timeline), "utf8");
  if (`sha256:${createHash("sha256").update(canonical).digest("hex")}` !== input.timelineDigest) throw new Error("the timeline is not canonical");
  const mediaByDigest = new Map(input.media.map((item) => [item.digest, item.path]));
  const entries = new Map<string, string>();
  for (const ref of extractMediaReferences(timeline)) {
    const name = assertSafeRelativePath(ref.targetUrl, "media");
    const path = mediaByDigest.get(ref.digest);
    if (!path) throw new Error(`the timeline's media ${ref.digest} is missing`);
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
    if (`sha256:${hash.digest("hex")}` !== ref.digest) throw new Error(`the timeline's media ${ref.digest} changed`);
    const existing = entries.get(name);
    if (existing && existing !== path) throw new Error(`the timeline's media path ${name} is ambiguous`);
    entries.set(name, path);
  }
  const zip = new yazl.ZipFile();
  const output = createWriteStream(input.output);
  zip.on("error", (error) => output.destroy(error));
  const done = pipeline(zip.outputStream, output);
  const options = { mtime: DETERMINISTIC_ZIP_DATE, mode: DETERMINISTIC_FILE_MODE, forceZip64Format: true };
  try {
    // Sort every member together, exactly as the existing OTIOZ packer does.
    const members = ["content.otio", "version.txt", ...entries.keys()].sort((a, b) => a.localeCompare(b, "en", { numeric: false }));
    for (const name of members) {
      if (name === "content.otio") zip.addBuffer(canonical, name, { ...options, compress: true });
      else if (name === "version.txt") zip.addBuffer(OTIOZ_VERSION_BYTES, name, { ...options, compress: false });
      else zip.addFile(entries.get(name)!, name, { ...options, compress: false });
    }
    zip.end({ forceZip64Format: true, comment: "" });
    await done;
  } catch (error) {
    output.destroy();
    await done.catch(() => {});
    await rm(input.output, { force: true });
    throw error;
  }
}
