/**
 * A picture the library keeps is decoded and written again, never stored as it arrived. The runtime's own image decoder
 * (Bun.Image) opens the file, which proves it decodes and gives the size it really has, and writes it again as a PNG with one
 * frame and no metadata: no comment, text or profile chunk, no second frame of an animation, and nothing after the end of the
 * file. What the library stores is that new file, so a picture with markup tucked beside it and an animation each come out as a
 * clean still, and a file that is not a picture is refused.
 *
 * A decoder is forgiving: it opens a JPEG that was cut short and fills in the rest. So a file must also end where its format
 * ends (a PNG on its IEND chunk, a JPEG on its end marker, a WebP at the size its RIFF header declares) before it is decoded.
 */
export type StudioRasterType = "image/png" | "image/jpeg" | "image/webp";
export type StudioRasterResult =
  | { readonly ok: true; readonly bytes: Uint8Array; readonly width: number; readonly height: number }
  | { readonly ok: false; readonly reason: string };

/** The longest side and the most pixels a picture may have once decoded. They bound the memory and time a decode takes. */
export const STUDIO_RASTER_MAX_SIDE = 16_384;
export const STUDIO_RASTER_MAX_PIXELS = 25_000_000;

/** The slice of Bun.Image this check uses. */
interface RasterImage {
  metadata(): Promise<{ readonly width: number; readonly height: number; readonly format: string }>;
  png(): RasterImage;
  bytes(): Promise<Uint8Array>;
}
type RasterImageConstructor = new (input: Uint8Array, options: { readonly maxPixels: number }) => RasterImage;

const FORMAT: Readonly<Record<StudioRasterType, string>> = { "image/png": "png", "image/jpeg": "jpeg", "image/webp": "webp" };
/** The last twelve bytes of every PNG: an empty IEND chunk and its checksum. */
const PNG_END = [0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82];

const refuse = (reason: string): StudioRasterResult => ({ ok: false, reason });

/** Bun.Image is the runtime's built-in decoder. The installed bun-types do not describe it, so the part used here is declared above. */
function imageDecoder(): RasterImageConstructor {
  const found: unknown = "Image" in Bun ? Bun.Image : undefined;
  if (typeof found !== "function") throw new Error("this runtime has no image decoder");
  return found as RasterImageConstructor;
}

/** Whether the file stops where its format says it stops: nothing is cut off and nothing follows. */
function endsWhereItsFormatEnds(bytes: Uint8Array, declared: StudioRasterType): boolean {
  const last = bytes.length;
  if (declared === "image/png") return last >= PNG_END.length && PNG_END.every((byte, index) => bytes[last - PNG_END.length + index] === byte);
  if (declared === "image/jpeg") return last >= 4 && bytes[last - 2] === 0xff && bytes[last - 1] === 0xd9;
  // WebP: RIFF, a little-endian size that counts everything after it, and WEBP.
  return last >= 12 && Buffer.from(bytes.subarray(0, 4)).toString("latin1") === "RIFF" && Buffer.from(bytes.subarray(8, 12)).toString("latin1") === "WEBP"
    && new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(4, true) + 8 === last;
}

/**
 * Decodes `bytes`, which must be the `declared` format, and returns the same picture as a clean PNG. Refuses a file that does not
 * end where its format ends, one the decoder cannot open, one that is another format than it names, and one over the pixel
 * budget. The budget is enforced by the decoder before it allocates, and again on the size it reports.
 */
export async function normalizeStudioRaster(bytes: Uint8Array, declared: StudioRasterType): Promise<StudioRasterResult> {
  const Image = imageDecoder();
  if (!endsWhereItsFormatEnds(bytes, declared)) return refuse("the file does not end where its format ends");
  try {
    const options = { maxPixels: STUDIO_RASTER_MAX_PIXELS };
    const source = await new Image(bytes, options).metadata();
    if (source.format !== FORMAT[declared]) return refuse("the picture is not the format it names");
    if (!Number.isSafeInteger(source.width) || !Number.isSafeInteger(source.height) || source.width < 1 || source.height < 1) return refuse("the picture has no size");
    if (source.width > STUDIO_RASTER_MAX_SIDE || source.height > STUDIO_RASTER_MAX_SIDE || source.width * source.height > STUDIO_RASTER_MAX_PIXELS) return refuse("the picture is larger than the library takes");
    const clean = await new Image(bytes, options).png().bytes();
    // What is stored is read back: it must be a PNG of the size the source had, or it is not kept.
    const written = await new Image(clean, options).metadata();
    if (written.format !== "png" || written.width !== source.width || written.height !== source.height) return refuse("the picture did not survive being written again");
    return { ok: true, bytes: clean, width: source.width, height: source.height };
  } catch (error) {
    return refuse(error instanceof Error && error.message.includes("maxPixels") ? "the picture is larger than the library takes" : "the picture cannot be opened");
  }
}
