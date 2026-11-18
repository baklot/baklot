export const MEDIA_RANGE_CAP = 4 * 1024 * 1024;

/** A single inclusive byte range, capped before it reaches the storage driver. */
export function parseMediaRange(header: string | undefined, size: number): { start: number; end: number } | null | "invalid" {
  if (!Number.isSafeInteger(size) || size < 1) return "invalid";
  if (header === undefined) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (match === null) return "invalid";
  const first = match[1]!;
  const last = match[2]!;
  if (first === "" && last === "") return "invalid";
  if (first === "") {
    const suffix = Number(last);
    if (suffix < 1) return "invalid";
    const length = Math.min(suffix, size, MEDIA_RANGE_CAP);
    return { start: size - length, end: size - 1 };
  }
  const start = Number(first);
  if (!Number.isSafeInteger(start) || start >= size) return "invalid";
  const requestedEnd = last === "" ? size - 1 : Number(last);
  if (requestedEnd < start) return "invalid";
  return { start, end: Math.min(requestedEnd, size - 1, start + MEDIA_RANGE_CAP - 1) };
}
