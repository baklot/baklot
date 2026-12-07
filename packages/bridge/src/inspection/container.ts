import { open } from "node:fs/promises";

const MAX_METADATA = 16 * 1024 * 1024;
const MAX_BOXES = 100_000;
const CONTAINERS: Record<string, true> = { moov: true, trak: true, mdia: true, minf: true, dinf: true };
const FORBIDDEN: Record<string, true> = { alis: true, rdrf: true, rmra: true, cmov: true, meta: true, iloc: true, iinf: true };

/** Inspect the small metadata tree without reading video payloads. Only
 * self-contained URL data references are supported. This is a format check,
 * not an OS sandbox for an untrusted decoder. */
export async function validateContainer(path: string, fileSize: number): Promise<void> {
 const handle = await open(path, "r");
 try {
  async function readExact(position: number, size: number): Promise<Buffer> {
   const buffer = Buffer.alloc(size);
   const { bytesRead } = await handle.read(buffer, 0, size, position);
   if (bytesRead !== size) throw new Error("Truncated ISO-BMFF metadata");
   return buffer;
  }
  let offset = 0;
  let boxes = 0;
  let foundFtyp = false;
  let foundMoov = false;
  while (offset < fileSize) {
   if (++boxes > MAX_BOXES || fileSize - offset < 8) throw new Error("Invalid ISO-BMFF box layout");
   const header = await readExact(offset, 8);
   let length = header.readUInt32BE(0);
   const type = header.toString("latin1", 4, 8);
   let headerSize = 8;
   if (length === 1) {
    const extended = (await readExact(offset + 8, 8)).readBigUInt64BE();
    if (extended > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Invalid ISO-BMFF box size");
    length = Number(extended);
    headerSize = 16;
   } else if (length === 0) length = fileSize - offset;
   if (length < headerSize || length > fileSize - offset) throw new Error("Invalid ISO-BMFF box size");
   if (offset === 0) {
    if (type !== "ftyp" || length < 16 || length > 4096 || (length - 16) % 4 !== 0) throw new Error("Unsupported media: expected an ISO-BMFF file starting with ftyp");
    foundFtyp = true;
   }
   if (Object.hasOwn(FORBIDDEN, type)) throw new Error(`Unsupported ISO-BMFF box: ${type}`);
   if (type === "moov") {
    if (foundMoov || length > MAX_METADATA) throw new Error("Invalid or oversized ISO-BMFF metadata");
    foundMoov = true;
    const data = await readExact(offset, length);
    function inspect(start: number, end: number, depth: number): void {
     if (depth > 8) throw new Error("ISO-BMFF nesting limit exceeded");
     let cursor = start;
     while (cursor < end) {
      if (++boxes > MAX_BOXES || end - cursor < 8) throw new Error("Invalid ISO-BMFF metadata box");
      let size = data.readUInt32BE(cursor);
      const name = data.toString("latin1", cursor + 4, cursor + 8);
      let headerBytes = 8;
      if (size === 1) {
       if (end - cursor < 16) throw new Error("Truncated extended ISO-BMFF box");
       const extended = data.readBigUInt64BE(cursor + 8);
       if (extended > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Invalid ISO-BMFF metadata size");
       size = Number(extended);
       headerBytes = 16;
      } else if (size === 0) size = end - cursor;
      if (size < headerBytes || size > end - cursor) throw new Error("Invalid ISO-BMFF metadata size");
      const boxEnd = cursor + size;
      if (Object.hasOwn(FORBIDDEN, name)) throw new Error(`Unsupported ISO-BMFF box: ${name}`);
      if (Object.hasOwn(CONTAINERS, name)) inspect(cursor + headerBytes, boxEnd, depth + 1);
      if (name === "dref") {
       if (size < headerBytes + 8) throw new Error("Invalid data references");
       const count = data.readUInt32BE(cursor + headerBytes + 4);
       let entry = cursor + headerBytes + 8;
       if (count === 0 || count > MAX_BOXES) throw new Error("Invalid data references");
       for (let i = 0; i < count; i++) {
        if (boxEnd - entry < 12) throw new Error("Invalid data reference entry");
        const entrySize = data.readUInt32BE(entry);
        const entryType = data.toString("latin1", entry + 4, entry + 8);
        const versionFlags = data.readUInt32BE(entry + 8);
        if (entrySize !== 12 || entrySize > boxEnd - entry || entryType !== "url " || versionFlags !== 1) throw new Error("External ISO-BMFF data references are not supported");
        entry += entrySize;
       }
       if (entry !== boxEnd) throw new Error("Invalid data reference entries");
      }
      cursor = boxEnd;
     }
    }
    inspect(headerSize, data.length, 0);
   }
   offset += length;
  }
  if (!foundFtyp || !foundMoov) throw new Error("Missing ISO-BMFF metadata");
 } finally { await handle.close(); }
}

/** Read the selected AAC track's sample-accurate presentation interval.
 * The caller must establish that the selected stream is AAC-LC. */
export async function readAacPresentation(path: string, fileSize: number, trackId: number, sampleRate: number): Promise<{
 playableSamples: number;
 decodedCapacity: number;
 decodedFrames: number;
 probeStartTicks: bigint;
 probeDurationTicks: bigint;
 mediaTimescale: bigint;
 presentationStart: { numerator: bigint; denominator: bigint };
 hasLeadingEmptyEdit: boolean;
 fullTailTiming: boolean;
}> {
 if (!Number.isSafeInteger(fileSize) || fileSize < 1 || !Number.isSafeInteger(trackId) || trackId < 1 || trackId > 0xffffffff || !Number.isSafeInteger(sampleRate) || sampleRate < 1) throw new Error("Invalid AAC timing input");
 const handle = await open(path, "r");
 try {
  async function readExact(position: number, size: number): Promise<Buffer> {
   const buffer = Buffer.alloc(size);
   let read = 0;
   while (read < size) {
    const { bytesRead } = await handle.read(buffer, read, size - read, position + read);
    if (bytesRead === 0) throw new Error("Truncated ISO-BMFF metadata");
    read += bytesRead;
   }
   return buffer;
  }

  let boxes = 0;
  let offset = 0;
  let moov: Buffer | undefined;
  let moovHeader = 0;
  while (offset < fileSize) {
   if (++boxes > MAX_BOXES || fileSize - offset < 8) throw new Error("Invalid ISO-BMFF box layout");
   const header = await readExact(offset, 8);
   let length = header.readUInt32BE(0);
   const type = header.toString("latin1", 4, 8);
   let headerSize = 8;
   if (length === 1) {
    if (fileSize - offset < 16) throw new Error("Truncated extended ISO-BMFF box");
    const extended = (await readExact(offset + 8, 8)).readBigUInt64BE();
    if (extended > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Invalid ISO-BMFF box size");
    length = Number(extended);
    headerSize = 16;
   } else if (length === 0) length = fileSize - offset;
   if (length < headerSize || length > fileSize - offset) throw new Error("Invalid ISO-BMFF box size");
   if (type === "moof") throw new Error("Fragmented AAC is not supported");
   if (type === "moov") {
    if (moov || length > MAX_METADATA) throw new Error("Invalid or oversized ISO-BMFF metadata");
    moov = await readExact(offset, length);
    moovHeader = headerSize;
   }
   offset += length;
  }
  if (!moov) throw new Error("Missing ISO-BMFF metadata");
  const data = moov;
  type Box = { name: string; start: number; end: number };
  function* children(start: number, end: number): Generator<Box> {
   let cursor = start;
   while (cursor < end) {
    if (++boxes > MAX_BOXES || end - cursor < 8) throw new Error("Invalid ISO-BMFF metadata box");
    let size = data.readUInt32BE(cursor);
    const name = data.toString("latin1", cursor + 4, cursor + 8);
    let headerBytes = 8;
    if (size === 1) {
     if (end - cursor < 16) throw new Error("Truncated extended ISO-BMFF box");
     const extended = data.readBigUInt64BE(cursor + 8);
     if (extended > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Invalid ISO-BMFF metadata size");
     size = Number(extended);
     headerBytes = 16;
    } else if (size === 0) size = end - cursor;
    if (size < headerBytes || size > end - cursor) throw new Error("Invalid ISO-BMFF metadata size");
    yield { name, start: cursor + headerBytes, end: cursor + size };
    cursor += size;
   }
  }
  function version(box: Box, minimumV0: number, minimumV1: number, allowFlags = false): number {
   if (box.end - box.start < 4) throw new Error(`Invalid ${box.name} box`);
   const value = data.readUInt32BE(box.start);
   const v = value >>> 24;
   if ((v !== 0 && v !== 1) || (!allowFlags && (value & 0xffffff) !== 0) || box.end - box.start < (v === 0 ? minimumV0 : minimumV1)) throw new Error(`Invalid ${box.name} box`);
   return v;
  }
  function one(parent: Box, name: string): Box | undefined {
   let found: Box | undefined;
   for (const box of children(parent.start, parent.end)) {
    if (box.name === name) {
     if (found) throw new Error(`Duplicate ${name} box`);
     found = box;
    }
   }
   return found;
  }
  function required(box: Box | undefined, name: string): Box {
   if (!box) throw new Error(`Missing ${name} box`);
   return box;
  }

  let movie: Box | undefined;
  let selected: { mdia: Box; edts: Box | undefined; duration: bigint } | undefined;
  for (const box of children(moovHeader, data.length)) {
   if (box.name === "mvex") throw new Error("Fragmented AAC is not supported");
   if (box.name === "mvhd") {
    if (movie) throw new Error("Duplicate mvhd box");
    movie = box;
   } else if (box.name === "trak") {
    let tkhd: Box | undefined;
    let mdia: Box | undefined;
    let edts: Box | undefined;
    let duplicateMdia = false;
    let duplicateEdts = false;
    for (const child of children(box.start, box.end)) {
     if (child.name === "tkhd") {
      if (tkhd) throw new Error("Duplicate tkhd box");
      tkhd = child;
     } else if (child.name === "mdia") {
      if (mdia) duplicateMdia = true;
      else mdia = child;
     } else if (child.name === "edts") {
      if (edts) duplicateEdts = true;
      else edts = child;
     }
    }
    const track = required(tkhd, "tkhd");
    const v = version(track, 84, 96, true);
    const id = data.readUInt32BE(track.start + (v === 0 ? 12 : 20));
    if (id === 0) throw new Error("Invalid track ID");
    if (id === trackId) {
     if (selected || duplicateMdia || duplicateEdts) throw new Error("Ambiguous AAC track");
     const duration = v === 0 ? BigInt(data.readUInt32BE(track.start + 20)) : data.readBigUInt64BE(track.start + 28);
     if (duration === 0n || duration === (v === 0 ? 0xffffffffn : 0xffffffffffffffffn)) throw new Error("Invalid track duration");
     selected = { mdia: required(mdia, "mdia"), edts, duration };
    }
   }
  }
  const mvhd = required(movie, "mvhd");
  const movieVersion = version(mvhd, 100, 112);
  const movieScale = BigInt(data.readUInt32BE(mvhd.start + (movieVersion === 0 ? 12 : 20)));
  const movieDuration = movieVersion === 0 ? BigInt(data.readUInt32BE(mvhd.start + 16)) : data.readBigUInt64BE(mvhd.start + 24);
  if (movieScale === 0n || movieDuration === 0n || movieDuration === (movieVersion === 0 ? 0xffffffffn : 0xffffffffffffffffn)) throw new Error("Invalid movie timing");
  if (!selected || selected.duration > movieDuration) throw new Error("Invalid AAC track timing");

  let mdhd: Box | undefined;
  let hdlr: Box | undefined;
  let minf: Box | undefined;
  for (const box of children(selected.mdia.start, selected.mdia.end)) {
   if (box.name === "mdhd") {
    if (mdhd) throw new Error("Duplicate mdhd box");
    mdhd = box;
   } else if (box.name === "hdlr") {
    if (hdlr) throw new Error("Duplicate hdlr box");
    hdlr = box;
   } else if (box.name === "minf") {
    if (minf) throw new Error("Duplicate minf box");
    minf = box;
   }
  }
  const handler = required(hdlr, "hdlr");
  if (handler.end - handler.start < 24 || data.readUInt32BE(handler.start) !== 0 || data.toString("latin1", handler.start + 8, handler.start + 12) !== "soun") throw new Error("Selected track is not audio");
  const media = required(mdhd, "mdhd");
  const mediaVersion = version(media, 24, 36);
  const mediaScale = BigInt(data.readUInt32BE(media.start + (mediaVersion === 0 ? 12 : 20)));
  const mediaDuration = mediaVersion === 0 ? BigInt(data.readUInt32BE(media.start + 16)) : data.readBigUInt64BE(media.start + 24);
  if (mediaScale === 0n || mediaDuration === 0n || mediaDuration === (mediaVersion === 0 ? 0xffffffffn : 0xffffffffffffffffn)) throw new Error("Invalid media timing");
  const sampleTable = required(one(required(minf, "minf"), "stbl"), "stbl");
  let stts: Box | undefined;
  let stsz: Box | undefined;
  for (const box of children(sampleTable.start, sampleTable.end)) {
   if (box.name === "ctts" || box.name === "cslg" || box.name === "stz2") throw new Error(`Unsupported AAC timing box: ${box.name}`);
   if (box.name === "stts") {
    if (stts) throw new Error("Duplicate stts box");
    stts = box;
   } else if (box.name === "stsz") {
    if (stsz) throw new Error("Duplicate stsz box");
    stsz = box;
   }
  }
  const timing = required(stts, "stts");
  if (timing.end - timing.start < 8 || data.readUInt32BE(timing.start) !== 0) throw new Error("Invalid stts box");
  const timingEntries = data.readUInt32BE(timing.start + 4);
  if (timingEntries === 0 || timing.end - timing.start !== 8 + timingEntries * 8) throw new Error("Invalid stts entries");
  const rate = BigInt(sampleRate);
  let sampleCount = 0n;
  let durationTicks = 0n;
  let lastUnitSamples = 0n;
  for (let i = 0; i < timingEntries; i++) {
   const pos = timing.start + 8 + i * 8;
   const count = BigInt(data.readUInt32BE(pos));
   const delta = BigInt(data.readUInt32BE(pos + 4));
   const unitNumerator = delta * rate;
   if (count === 0n || delta === 0n || unitNumerator % mediaScale !== 0n) throw new Error("Invalid AAC access unit timing");
   const unitSamples = unitNumerator / mediaScale;
   if (unitSamples < 1n || unitSamples > 1024n || (unitSamples !== 1024n && (i !== timingEntries - 1 || count !== 1n))) throw new Error("Unsupported AAC access unit timing");
   sampleCount += count;
   durationTicks += count * delta;
   lastUnitSamples = unitSamples;
  }
  if (durationTicks !== mediaDuration) throw new Error("AAC media and sample timing disagree");
  const mediaSamplesNumerator = durationTicks * rate;
  if (mediaSamplesNumerator % mediaScale !== 0n) throw new Error("AAC media duration is not sample-aligned");
  const mediaSamples = mediaSamplesNumerator / mediaScale;

  const sizes = required(stsz, "stsz");
  if (sizes.end - sizes.start < 12 || data.readUInt32BE(sizes.start) !== 0) throw new Error("Invalid stsz box");
  const fixedSize = data.readUInt32BE(sizes.start + 4);
  const sizeCount = data.readUInt32BE(sizes.start + 8);
  if (sizeCount === 0 || BigInt(sizeCount) !== sampleCount || sizes.end - sizes.start !== 12 + (fixedSize === 0 ? sizeCount * 4 : 0)) throw new Error("AAC sample counts disagree");
  if (fixedSize !== 0) {
   if (BigInt(fixedSize) * sampleCount > BigInt(fileSize)) throw new Error("Invalid AAC sample sizes");
  } else {
   let remaining = fileSize;
   for (let i = 0; i < sizeCount; i++) {
    const size = data.readUInt32BE(sizes.start + 12 + i * 4);
    remaining -= size;
    if (size === 0 || remaining < 0) throw new Error("Invalid AAC sample sizes");
   }
  }

  let headSamples = 0n;
  let playableSamples = mediaSamples;
  let hasMediaEdit = false;
  let probeStartTicks = 0n;
  let probeDurationTicks = mediaDuration;
  let hasLeadingEmptyEdit = false;
  let leadingMovieTicks = 0n;
  if (selected.edts) {
   const edit = required(one(selected.edts, "elst"), "elst");
   const editVersion = version(edit, 8, 8);
   const editCount = data.readUInt32BE(edit.start + 4);
   const entrySize = editVersion === 0 ? 12 : 20;
   if ((editCount !== 1 && editCount !== 2) || edit.end - edit.start !== 8 + editCount * entrySize) throw new Error("Unsupported AAC edit list");
   let totalEditTicks = 0n;
   for (let i = 0; i < editCount; i++) {
    const pos = edit.start + 8 + i * entrySize;
    const segment = editVersion === 0 ? BigInt(data.readUInt32BE(pos)) : data.readBigUInt64BE(pos);
    const mediaTime = editVersion === 0 ? BigInt(data.readInt32BE(pos + 4)) : data.readBigInt64BE(pos + 8);
    const editRate = data.readUInt32BE(pos + (editVersion === 0 ? 8 : 16));
    if (segment === 0n || editRate !== 0x00010000) throw new Error("Unsupported AAC edit rate or duration");
    totalEditTicks += segment;
    if (editCount === 2 && i === 0) {
     if (mediaTime !== -1n) throw new Error("Unsupported AAC empty edit");
     leadingMovieTicks = segment;
     probeStartTicks = (segment * mediaScale + movieScale / 2n) / movieScale;
     hasLeadingEmptyEdit = true;
     continue;
    }
    if (mediaTime < 0n) throw new Error("Unsupported AAC media edit");
    const editMediaTicks = (segment * mediaScale + movieScale / 2n) / movieScale;
    const probeEnd = probeStartTicks + editMediaTicks;
    probeDurationTicks = probeEnd < mediaDuration ? probeEnd : mediaDuration;
    const headNumerator = mediaTime * rate;
    if (headNumerator % mediaScale !== 0n) throw new Error("AAC edit start is not sample-aligned");
    headSamples = headNumerator / mediaScale;
    if (headSamples >= mediaSamples) throw new Error("AAC edit starts beyond media");
    const availableSamples = mediaSamples - headSamples;
    const editNumerator = segment * rate;
    if (editNumerator % movieScale === 0n && editNumerator / movieScale <= availableSamples) {
     playableSamples = editNumerator / movieScale;
    } else if (segment === (availableSamples * movieScale + rate - 1n) / rate && editNumerator > availableSamples * movieScale) {
     playableSamples = availableSamples;
    } else throw new Error("AAC edit end is not sample-aligned");
    hasMediaEdit = true;
   }
   // Older FFmpeg muxers round the movie track header up independently of
   // the edit. This narrow legacy shape preserves the edit as the only
   // playable endpoint; the extra track tick is never added to audio.
   const legacyRoundedTrack = movieScale === 1000n && mediaScale === rate &&
    (rate === 48000n || rate === 44100n) && lastUnitSamples === 1024n &&
    ((editCount === 1 && headSamples === 1024n) || (editCount === 2 && headSamples === 0n)) &&
    selected.duration === totalEditTicks + 1n;
   if (totalEditTicks !== selected.duration && !legacyRoundedTrack) throw new Error("AAC edit and track durations disagree");
  } else if (selected.duration * mediaScale < mediaDuration * movieScale) {
   throw new Error("AAC track and media durations disagree");
  }

  const capacity = sampleCount * 1024n - headSamples;
  const frames = sampleCount - headSamples / 1024n;
  if (playableSamples < 1n || capacity < playableSamples || capacity - playableSamples >= 1024n || frames < 1n) throw new Error("Invalid AAC playable interval");
  if (playableSamples > BigInt(Number.MAX_SAFE_INTEGER) || capacity > BigInt(Number.MAX_SAFE_INTEGER) || frames > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("AAC timing exceeds safe integer range");
  return {
   playableSamples: Number(playableSamples),
   decodedCapacity: Number(capacity),
   decodedFrames: Number(frames),
   probeStartTicks,
   probeDurationTicks,
   mediaTimescale: mediaScale,
   presentationStart: { numerator: leadingMovieTicks, denominator: movieScale },
   hasLeadingEmptyEdit,
   fullTailTiming: hasMediaEdit && lastUnitSamples === 1024n && headSamples + playableSamples < mediaSamples,
  };
 } finally { await handle.close(); }
}
