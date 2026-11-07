import { describe, expect, it } from "bun:test";
import { Readable } from "node:stream";
import { readTimelineEnvelope } from "../inspection-worker/decode.ts";

function framed(metadata: Buffer, body: Buffer): Buffer {
 const size = Buffer.alloc(4); size.writeUInt32BE(metadata.length);
 return Buffer.concat([size, metadata, body]);
}

describe("timeline sandbox envelope", () => {
 it("parses fragmented metadata larger than headers without consuming archive bytes", async () => {
  const metadata = Buffer.from(JSON.stringify({ operation: "inspect_timeline_archive", sourceDigest: `sha256:${"a".repeat(64)}`, extra: "x".repeat(20_000) }));
  const archive = Buffer.from("raw-archive-contents");
  const wire = framed(metadata, archive);
  const chunks = [wire.subarray(0, 1), wire.subarray(1, 3), wire.subarray(3, 17), wire.subarray(17, 9999), wire.subarray(9999)];
  const envelope = await readTimelineEnvelope(Readable.from(chunks));
  expect(envelope.request.operation).toBe("inspect_timeline_archive");
  const received: Buffer[] = [];
  for await (const chunk of envelope.source) received.push(Buffer.from(chunk));
  expect(Buffer.concat(received)).toEqual(archive);
 });
 it("preserves metadata and archive for every prefix split and JSON/body boundary", async () => {
  const metadata = Buffer.from(JSON.stringify({ operation: "inspect_timeline_archive", sourceDigest: `sha256:${"b".repeat(64)}` }));
  const archive = Buffer.from([0, 1, 2, 3, 255, 0, 42]);
  const wire = framed(metadata, archive);
  const boundary = 4 + metadata.length;
  for (let prefixSplit = 0; prefixSplit <= 4; prefixSplit++) {
   for (const bodySplit of [boundary - 1, boundary, boundary + 1]) {
    const chunks = [wire.subarray(0, prefixSplit), wire.subarray(prefixSplit, bodySplit), wire.subarray(bodySplit)].filter(chunk => chunk.length > 0);
    const envelope = await readTimelineEnvelope(Readable.from(chunks));
    expect(envelope.request.sourceDigest).toBe(`sha256:${"b".repeat(64)}`);
    const received: Buffer[] = [];
    for await (const chunk of envelope.source) received.push(Buffer.from(chunk));
    expect(Buffer.concat(received)).toEqual(archive);
   }
  }
 });

 it("rejects truncated, zero-length, oversized, invalid JSON and wrong operation envelopes", async () => {
  const oversized = Buffer.alloc(4); oversized.writeUInt32BE(1024 * 1024 + 1);
  const truncated = Buffer.alloc(4); truncated.writeUInt32BE(3);
  for (const wire of [Buffer.alloc(4), oversized, Buffer.concat([truncated, Buffer.from("x")]), framed(Buffer.from("{"), Buffer.alloc(0)), framed(Buffer.from('{"operation":"probe"}'), Buffer.alloc(0))]) {
   await expect(readTimelineEnvelope(Readable.from([wire]))).rejects.toThrow();
  }
 });
});
