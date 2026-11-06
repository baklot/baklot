import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { connect, constants, type ClientHttp2Session } from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Readable as NodeReadable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { GoogleAuth } from "google-auth-library";
import {
  FramedMediaStreamParser,
  readFramedMediaStream,
  writeFramedMediaStream,
  type ConstituentFile,
} from "./media-framing.ts";
import type { ArtifactDigest, ShotId } from "../../core/src/domain.ts";
import type {
  ArtifactStore,
  Assembler,
  AssemblyOutcome,
  AssemblyRequest,
  LoudnessMeasurement,
  TechnicalExpectation,
  TechnicalGate,
  TechnicalReport,
} from "../../core/src/ports.ts";

const MAX_SOURCE_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const DIGEST_REGEX = /^sha256:[0-9a-f]{64}$/;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_IMAGES_BYTES = 64 * 1024 * 1024;

export interface ContactSheetItemInput {
  readonly digest: ArtifactDigest;
  readonly shotId: string;
  readonly sceneId: string;
  readonly ordinal: number;
}

export interface ContactSheetResult {
  readonly pngDigest: ArtifactDigest;
  readonly indexDigest: ArtifactDigest;
  readonly index: readonly object[];
}

export interface PackageInspectionResult {
  readonly ok: boolean;
  readonly packageDigest: ArtifactDigest;
  readonly expectedCutDigest: ArtifactDigest;
  readonly actualCutDigest?: ArtifactDigest;
  readonly entries: readonly string[];
  readonly failures: readonly string[];
  readonly manifest?: Record<string, unknown>;
}

export interface IsolatedMediaClientOptions {
  readonly decoderServiceUrl?: string;
  readonly assemblerServiceUrl?: string;
  readonly getAuthToken?: (audience: string) => Promise<string>;
  readonly dialSession?: (origin: string) => ClientHttp2Session;
  /** Optional local isolated runner override for testing or offline sandbox */
  readonly localRunner?: (operation: string, metadata: object, sourceBytes: Buffer) => Promise<Buffer>;
  /** Optional isolated assembler runner override */
  readonly assembleRunner?: (req: AssemblyRequest, store: ArtifactStore) => Promise<AssemblyOutcome>;
}

export interface IsolatedMediaPort {
  technicalGate(store: ArtifactStore): TechnicalGate;
  probeAudio(digest: ArtifactDigest): Promise<number>;
  imageToVideo(req: {
    readonly sourceDigest: ArtifactDigest;
    readonly frames: number;
    readonly fps: number;
    readonly width: number;
    readonly height: number;
  }): Promise<ArtifactDigest>;
  contactSheet(req: {
    readonly items: readonly ContactSheetItemInput[];
    readonly columns?: number;
  }): Promise<ContactSheetResult>;
  assembler(store: ArtifactStore): Assembler;
  inspectPackage(req: {
    readonly packageDigest: ArtifactDigest;
    readonly expectedCutDigest: ArtifactDigest;
  }): Promise<PackageInspectionResult>;
}

function parseTechnicalReport(
  raw: unknown,
  expectedDigest: ArtifactDigest,
  expectation?: TechnicalExpectation
): TechnicalReport {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid technical report from isolated decoder: root must be an object");
  }

  const obj = raw as Record<string, unknown>;
  if (obj.digest !== expectedDigest) {
    throw new Error(`Technical report digest mismatch: expected ${expectedDigest}, received ${obj.digest}`);
  }
  if (typeof obj.ok !== "boolean") {
    throw new Error("Technical report 'ok' field must be a boolean");
  }
  if (!Array.isArray(obj.failures)) {
    throw new Error("Technical report 'failures' field must be an array");
  }

  const durationFrames =
    typeof obj.durationFrames === "number" && Number.isSafeInteger(obj.durationFrames)
      ? obj.durationFrames
      : null;
  const fps = typeof obj.fps === "number" && Number.isFinite(obj.fps) ? obj.fps : null;
  const width = typeof obj.width === "number" && Number.isSafeInteger(obj.width) ? obj.width : null;
  const height = typeof obj.height === "number" && Number.isSafeInteger(obj.height) ? obj.height : null;
  const hasAudio = typeof obj.hasAudio === "boolean" ? obj.hasAudio : false;
  const meanLuma = typeof obj.meanLuma === "number" && Number.isFinite(obj.meanLuma) ? obj.meanLuma : null;

  let loudness: LoudnessMeasurement | null = null;
  if (obj.loudness && typeof obj.loudness === "object" && !Array.isArray(obj.loudness)) {
    const l = obj.loudness as Record<string, unknown>;
    if (
      typeof l.integratedLufs === "number" &&
      typeof l.loudnessRangeLu === "number" &&
      typeof l.truePeakDbfs === "number"
    ) {
      loudness = {
        integratedLufs: l.integratedLufs,
        loudnessRangeLu: l.loudnessRangeLu,
        truePeakDbfs: l.truePeakDbfs,
      };
    }
  }

  const failures = obj.failures.map((f) => String(f).slice(0, 512));
  let ok = obj.ok;

  // Client-side verification against requested expectation:
  // Never accept ok:true with null measurements or metric mismatches.
  if (expectation) {
    if (durationFrames === null) {
      ok = false;
      failures.push("Missing durationFrames measurement in technical report");
    } else if (durationFrames !== expectation.frames) {
      ok = false;
      failures.push(`Measured durationFrames ${durationFrames} does not match expected ${expectation.frames}`);
    }

    if (fps === null) {
      ok = false;
      failures.push("Missing fps measurement in technical report");
    } else if (fps !== expectation.fps) {
      ok = false;
      failures.push(`Measured fps ${fps} does not match expected ${expectation.fps}`);
    }

    if (width === null) {
      ok = false;
      failures.push("Missing width measurement in technical report");
    } else if (width !== expectation.width) {
      ok = false;
      failures.push(`Measured width ${width} does not match expected ${expectation.width}`);
    }

    if (height === null) {
      ok = false;
      failures.push("Missing height measurement in technical report");
    } else if (height !== expectation.height) {
      ok = false;
      failures.push(`Measured height ${height} does not match expected ${expectation.height}`);
    }

    if (expectation.requireAudio && !hasAudio) {
      ok = false;
      failures.push("Audio is required by expectation but hasAudio is false");
    }

    if (!expectation.allowDark && (meanLuma === null || meanLuma <= 0.001)) {
      ok = false;
      failures.push("Black frame detected or missing meanLuma when allowDark is false");
    }

    if (expectation.loudness) {
      if (!loudness) {
        ok = false;
        failures.push("Loudness expectation declared but report carries no loudness measurement");
      } else {
        if (Math.abs(loudness.integratedLufs - expectation.loudness.targetLufs) > expectation.loudness.toleranceLu) {
          ok = false;
          failures.push(
            `Integrated loudness ${loudness.integratedLufs} LUFS outside target ${expectation.loudness.targetLufs} +/- ${expectation.loudness.toleranceLu} LU`
          );
        }
        if (loudness.loudnessRangeLu > expectation.loudness.maxLoudnessRangeLu) {
          ok = false;
          failures.push(
            `Loudness range ${loudness.loudnessRangeLu} LU exceeds maximum ${expectation.loudness.maxLoudnessRangeLu} LU`
          );
        }
        if (loudness.truePeakDbfs > expectation.loudness.maxTruePeakDbfs) {
          ok = false;
          failures.push(
            `True peak ${loudness.truePeakDbfs} dBFS exceeds ceiling ${expectation.loudness.maxTruePeakDbfs} dBFS`
          );
        }
      }
    }
  }

  if (failures.length > 0) {
    ok = false;
  }
  return {
    digest: expectedDigest,
    ok,
    durationFrames,
    fps,
    width,
    height,
    hasAudio,
    meanLuma,
    loudness,
    failures,
  };
}

export class IsolatedMediaClient implements IsolatedMediaPort {
  private readonly audience?: string;
  private readonly tokenProvider: (audience: string) => Promise<string>;
  private readonly dial: (origin: string) => ClientHttp2Session;

  constructor(
    private readonly store: ArtifactStore,
    private readonly options: IsolatedMediaClientOptions = {}
  ) {
    if (options.decoderServiceUrl) {
      const url = new URL(options.decoderServiceUrl);
      this.audience = url.origin;
    }

    this.tokenProvider =
      options.getAuthToken ??
      (async (aud: string) => {
        const client = await new GoogleAuth().getIdTokenClient(aud);
        const token = await client.idTokenProvider.fetchIdToken(aud);
        return token;
      });

    this.dial = options.dialSession ?? ((origin: string) => connect(origin));
  }

  private async callDecoderStream(
    operation: string,
    metadata: object,
    sourceStream: Readable,
    sourceLength: number
  ): Promise<unknown> {
    if (this.options.localRunner) {
      const chunks: Buffer[] = [];
      for await (const chunk of sourceStream) {
        chunks.push(Buffer.from(chunk));
      }
      const raw = await this.options.localRunner(operation, metadata, Buffer.concat(chunks));
      return JSON.parse(raw.toString("utf8"));
    }

    if (!this.options.decoderServiceUrl || !this.audience) {
      throw new Error("Isolated decoder service URL is not configured; unprivileged media processing is unavailable");
    }

    const token = await this.tokenProvider(this.audience);
    if (!token || /[\r\n]/.test(token)) {
      throw new Error("Decoder IAM token issuance failed");
    }

    const metaStr = Buffer.from(JSON.stringify(metadata)).toString("base64url");
    if (metaStr.length > 16384) throw new Error("Decoder request metadata exceeds maximum size");

    const session = this.dial(this.audience);
    session.on("error", () => { });

    const stream = session.request({
      ":method": "POST",
      ":path": "/inspect",
      authorization: `Bearer ${token}`,
      "content-type": "application/octet-stream",
      "content-length": String(sourceLength),
      "x-backlot-inspection": metaStr,
    });

    let statusCode = 0;
    stream.on("response", (headers) => {
      statusCode = Number(headers[":status"]);
    });

    const timer = setTimeout(() => {
      stream.close(constants.NGHTTP2_CANCEL);
      session.destroy();
    }, 600_000);

    const readResponse = async (): Promise<Buffer> => {
      const chunks: Buffer[] = [];
      let totalSize = 0;
      for await (const chunk of stream) {
        const buf = Buffer.from(chunk);
        totalSize += buf.length;
        if (totalSize > MAX_RESPONSE_BYTES) {
          throw new Error("Decoder response exceeds maximum allowed limit");
        }
        chunks.push(buf);
      }
      return Buffer.concat(chunks);
    };

    try {
      const [, responseBuf] = await Promise.all([pipeline(sourceStream, stream), readResponse()]);
      if (statusCode !== 200) {
        throw new Error(`Decoder request failed (${statusCode}): ${responseBuf.toString("utf8").slice(0, 1024)}`);
      }
      return JSON.parse(responseBuf.toString("utf8"));
    } finally {
      clearTimeout(timer);
      stream.close();
      session.close();
    }
  }

  technicalGate(store: ArtifactStore): TechnicalGate {
    return {
      inspect: async (digest: ArtifactDigest, expectation: TechnicalExpectation): Promise<TechnicalReport> => {
        const item = await store.get(digest);
        if (!item) {
          return {
            digest,
            ok: false,
            durationFrames: null,
            fps: null,
            width: null,
            height: null,
            hasAudio: false,
            meanLuma: null,
            loudness: null,
            failures: [`Artifact ${digest} not found in store`],
          };
        }

        const fileInfo = await stat(item.path).catch(() => null);
        if (!fileInfo || !fileInfo.isFile() || fileInfo.size === 0 || fileInfo.size > MAX_SOURCE_BYTES) {
          return {
            digest,
            ok: false,
            durationFrames: null,
            fps: null,
            width: null,
            height: null,
            hasAudio: false,
            meanLuma: null,
            loudness: null,
            failures: [`Artifact ${digest} invalid size or not a file: ${fileInfo?.size}`],
          };
        }

        const sourceStream = createReadStream(item.path);
        const raw = await this.callDecoderStream(
          "technical_gate",
          {
            operation: "technical_gate",
            sourceDigest: digest,
            expectation,
          },
          sourceStream,
          fileInfo.size
        );

        return parseTechnicalReport(raw, digest, expectation);
      },
    };
  }

  async probeAudio(digest: ArtifactDigest): Promise<number> {
    const item = await this.store.get(digest);
    if (!item) throw new Error(`Audio artifact ${digest} not found in store`);

    const fileInfo = await stat(item.path).catch(() => null);
    if (!fileInfo || !fileInfo.isFile() || fileInfo.size === 0 || fileInfo.size > MAX_SOURCE_BYTES) {
      throw new Error(`Audio artifact ${digest} invalid size`);
    }

    const sourceStream = createReadStream(item.path);
    const raw = (await this.callDecoderStream(
      "probe_audio",
      {
        operation: "probe_audio",
        sourceDigest: digest,
      },
      sourceStream,
      fileInfo.size
    )) as Record<string, unknown>;

    if (!raw || typeof raw !== "object") {
      throw new Error("Invalid probe_audio response from isolated decoder");
    }
    if (raw.sourceDigest !== digest) {
      throw new Error(`probe_audio source digest mismatch: expected ${digest}, received ${raw.sourceDigest}`);
    }
    if (typeof raw.durationSeconds !== "number" || !Number.isFinite(raw.durationSeconds) || raw.durationSeconds < 0) {
      throw new Error("probe_audio durationSeconds must be a non-negative finite number");
    }

    return raw.durationSeconds;
  }

  async imageToVideo(req: {
    readonly sourceDigest: ArtifactDigest;
    readonly frames: number;
    readonly fps: number;
    readonly width: number;
    readonly height: number;
  }): Promise<ArtifactDigest> {
    const item = await this.store.get(req.sourceDigest);
    if (!item) throw new Error(`Image artifact ${req.sourceDigest} not found in store`);

    const fileInfo = await stat(item.path).catch(() => null);
    if (!fileInfo || !fileInfo.isFile() || fileInfo.size === 0 || fileInfo.size > 256 * 1024 * 1024) {
      throw new Error(`Image artifact ${req.sourceDigest} invalid size`);
    }

    const sourceStream = createReadStream(item.path);
    const raw = (await this.callDecoderStream(
      "image_to_video",
      {
        operation: "image_to_video",
        sourceDigest: req.sourceDigest,
        fps: req.fps,
        width: req.width,
        height: req.height,
        targetFrames: req.frames,
      },
      sourceStream,
      fileInfo.size
    )) as Record<string, unknown>;

    if (!raw || typeof raw !== "object") {
      throw new Error("Invalid image_to_video response from isolated decoder");
    }
    if (raw.sourceDigest !== req.sourceDigest) {
      throw new Error(`image_to_video source digest mismatch`);
    }
    if (typeof raw.digest !== "string" || !DIGEST_REGEX.test(raw.digest)) {
      throw new Error("image_to_video returned invalid output digest");
    }
    if (typeof raw.bytes !== "string" || raw.bytes.length > 256 * 1024 * 1024) {
      throw new Error("image_to_video returned invalid or excessively large bytes payload");
    }

    const outBytes = Buffer.from(raw.bytes, "base64");
    const verifiedDigest = `sha256:${createHash("sha256").update(outBytes).digest("hex")}` as ArtifactDigest;
    if (verifiedDigest !== raw.digest) {
      throw new Error("Returned animatic video digest does not match actual bytes");
    }

    const stored = await this.store.put(outBytes, typeof raw.contentType === "string" ? raw.contentType : "video/mp4");
    if (stored.digest !== verifiedDigest) {
      throw new Error("Stored artifact digest mismatch");
    }

    return stored.digest;
  }

  async contactSheet(req: {
    readonly items: readonly ContactSheetItemInput[];
    readonly columns?: number;
  }): Promise<ContactSheetResult> {
    if (!Array.isArray(req.items) || req.items.length === 0) {
      throw new Error("contactSheet requires non-empty items array");
    }
    if (req.items.length > 120) {
      throw new Error(`contactSheet exceeds maximum items limit (120): received ${req.items.length}`);
    }

    let totalBytes = 0;
    for (const item of req.items) {
      const stored = await this.store.get(item.digest);
      if (!stored) throw new Error(`Contact sheet image ${item.digest} not found in store`);
      const fileInfo = await stat(stored.path).catch(() => null);
      if (!fileInfo || !fileInfo.isFile() || fileInfo.size === 0 || fileInfo.size > MAX_IMAGE_BYTES) {
        throw new Error(`Contact sheet image ${item.digest} has invalid size: ${fileInfo?.size}`);
      }
      totalBytes += fileInfo.size;
      if (totalBytes > MAX_TOTAL_IMAGES_BYTES) {
        throw new Error(`Contact sheet aggregate images size exceeds limit of ${MAX_TOTAL_IMAGES_BYTES} bytes`);
      }
    }

    const images: Array<{ digest: string; bytesBase64: string }> = [];
    for (const item of req.items) {
      const stored = (await this.store.get(item.digest))!;
      const bytes = await readFile(stored.path);
      const actualDigest = `sha256:${createHash("sha256").update(bytes).digest("hex")}` as ArtifactDigest;
      if (actualDigest !== item.digest) {
        throw new Error(`Contact sheet image ${item.digest} digest mismatch`);
      }
      images.push({
        digest: item.digest,
        bytesBase64: bytes.toString("base64"),
      });
    }

    const payload = Buffer.from(JSON.stringify({ images }), "utf8");
    const payloadDigest = `sha256:${createHash("sha256").update(payload).digest("hex")}` as ArtifactDigest;
    const sourceStream = NodeReadable.from([payload]);

    const raw = (await this.callDecoderStream(
      "contact_sheet",
      {
        operation: "contact_sheet",
        sourceDigest: payloadDigest,
        items: req.items,
        ...(req.columns ? { columns: req.columns } : {}),
      },
      sourceStream,
      payload.length
    )) as Record<string, unknown>;

    if (!raw || typeof raw !== "object") {
      throw new Error("Invalid contact_sheet response from isolated decoder");
    }
    if (raw.sourceDigest !== payloadDigest) {
      throw new Error(`contact_sheet source digest mismatch`);
    }
    if (typeof raw.digest !== "string" || !DIGEST_REGEX.test(raw.digest)) {
      throw new Error("contact_sheet returned invalid output digest");
    }
    if (typeof raw.bytes !== "string" || raw.bytes.length > 64 * 1024 * 1024) {
      throw new Error("contact_sheet returned invalid or excessively large bytes payload");
    }
    if (!Array.isArray(raw.index) || raw.index.length !== req.items.length) {
      throw new Error("contact_sheet returned index length mismatch");
    }

    // Verify every index entry matches input digest, shotId, sceneId, and ordinal in exact order
    const validatedIndex: Array<{
      digest: ArtifactDigest;
      shotId: string;
      sceneId: string;
      ordinal: number;
      tileIndex: number;
    }> = [];

    for (let i = 0; i < req.items.length; i++) {
      const inputItem = req.items[i]!;
      const entry = raw.index[i] as Record<string, unknown> | null;
      if (!entry || typeof entry !== "object") {
        throw new Error(`contact_sheet index entry ${i} is not an object`);
      }
      if (entry.digest !== inputItem.digest) {
        throw new Error(`contact_sheet index entry ${i} digest mismatch: expected ${inputItem.digest}, received ${entry.digest}`);
      }
      const expectedShotId = inputItem.shotId.replace(/[^a-zA-Z0-9_\-\.\:\/ ]/g, "_").trim().slice(0, 64);
      const expectedSceneId = inputItem.sceneId.replace(/[^a-zA-Z0-9_\-\.\:\/ ]/g, "_").trim().slice(0, 64);
      if (entry.shotId !== expectedShotId) {
        throw new Error(`contact_sheet index entry ${i} shotId mismatch: expected ${expectedShotId}, received ${entry.shotId}`);
      }
      if (entry.sceneId !== expectedSceneId) {
        throw new Error(`contact_sheet index entry ${i} sceneId mismatch: expected ${expectedSceneId}, received ${entry.sceneId}`);
      }
      if (entry.ordinal !== inputItem.ordinal) {
        throw new Error(`contact_sheet index entry ${i} ordinal mismatch: expected ${inputItem.ordinal}, received ${entry.ordinal}`);
      }
      if (entry.tileIndex !== i) {
        throw new Error(`contact_sheet index entry ${i} tileIndex mismatch: expected ${i}, received ${entry.tileIndex}`);
      }
      validatedIndex.push({
        digest: inputItem.digest,
        shotId: inputItem.shotId,
        sceneId: inputItem.sceneId,
        ordinal: inputItem.ordinal,
        tileIndex: i,
      });
    }

    const outPngBytes = Buffer.from(raw.bytes, "base64");
    const verifiedPngDigest = `sha256:${createHash("sha256").update(outPngBytes).digest("hex")}` as ArtifactDigest;
    if (verifiedPngDigest !== raw.digest) {
      throw new Error("Returned contact sheet PNG digest does not match actual bytes");
    }

    const storedPng = await this.store.put(outPngBytes, "image/png");
    const indexJsonBytes = Buffer.from(JSON.stringify(validatedIndex), "utf8");
    const storedIndex = await this.store.put(indexJsonBytes, "application/json");

    return {
      pngDigest: storedPng.digest,
      indexDigest: storedIndex.digest,
      index: validatedIndex,
    };
  }

  async inspectPackage(req: {
    readonly packageDigest: ArtifactDigest;
    readonly expectedCutDigest: ArtifactDigest;
  }): Promise<PackageInspectionResult> {
    throw new Error("Package inspection unavailable: archive confinement has not been established");
  }

  assembler(store: ArtifactStore): Assembler {
    return {
      id: "isolated-remotion-assembler",
      assemble: async (req: AssemblyRequest): Promise<AssemblyOutcome> => {
        if (this.options.assembleRunner) {
          return await this.options.assembleRunner(req, store);
        }

        const endpoint = this.options.assemblerServiceUrl ?? process.env.BACKLOT_ASSEMBLER_SERVICE_URL;
        if (!endpoint) {
          throw new Error(
            "In-process Remotion assembly is strictly refused: BACKLOT_ASSEMBLER_SERVICE_URL or assembleRunner required to execute assembly outside privileged worker"
          );
        }

        const url = new URL(endpoint);
        const audience = url.origin;
        const token = await this.tokenProvider(audience);
        if (!token || /[\r\n]/.test(token)) {
          throw new Error("Assembler IAM token issuance failed");
        }

        // Collect and pre-verify all constituent artifacts from store
        // Pre-verify constituent shots and accurately map real ShotIds for incomplete outcome
        const missingShots: ShotId[] = [];
        for (const shot of req.shots) {
          if (shot.renderKind === "composed") continue;
          const item = await store.get(shot.digest);
          if (!item) {
            missingShots.push(shot.shotId);
            continue;
          }
          const fileStat = await stat(item.path).catch(() => null);
          if (!fileStat || !fileStat.isFile()) {
            missingShots.push(shot.shotId);
          }
        }
        if (missingShots.length > 0) {
          return {
            kind: "incomplete",
            missing: missingShots,
            stale: [],
          };
        }

        // Pre-verify non-shot constituents and throw explicit errors naming missing media digests
        const nonShotDigests: Array<{ role: string; digest: ArtifactDigest }> = [];
        for (const n of req.narration) {
          nonShotDigests.push({ role: "narration", digest: n.digest });
        }
        if (req.music) {
          nonShotDigests.push({ role: "music", digest: req.music });
        }
        for (const b of req.ambientBeds ?? []) {
          nonShotDigests.push({ role: `ambientBed:${b.id}`, digest: b.digest });
        }
        for (const e of req.soundEffects ?? []) {
          nonShotDigests.push({ role: `soundEffect:${e.id}`, digest: e.digest });
        }

        for (const nonShot of nonShotDigests) {
          const item = await store.get(nonShot.digest);
          if (!item) {
            throw new Error(`Assembly constituent ${nonShot.role} artifact ${nonShot.digest} is missing from store`);
          }
          const fileStat = await stat(item.path).catch(() => null);
          if (!fileStat || !fileStat.isFile()) {
            throw new Error(`Assembly constituent ${nonShot.role} artifact ${nonShot.digest} is not a readable file`);
          }
        }

        // Collect unique constituent files for streaming
        const allDigests = Array.from(
          new Set([
            ...req.shots.filter((s) => s.renderKind !== "composed").map((s) => s.digest),
            ...nonShotDigests.map((ns) => ns.digest),
          ])
        );

        const constituentFiles: ConstituentFile[] = [];
        for (const d of allDigests) {
          const item = (await store.get(d))!;
          const fileStat = (await stat(item.path))!;
          constituentFiles.push({
            digest: d,
            path: item.path,
            size: fileStat.size,
          });
        }

        const session = this.dial(audience);
        session.on("error", () => { });

        const metaHeader = Buffer.from(
          JSON.stringify({
            request: req,
            constituentCount: constituentFiles.length,
          })
        ).toString("base64url");

        const stream = session.request({
          ":method": "POST",
          ":path": "/assemble",
          authorization: `Bearer ${token}`,
          "content-type": "application/octet-stream",
          "x-backlot-assembly": metaHeader,
        });
        let statusCode = 0;
        stream.on("response", (headers) => {
          statusCode = Number(headers[":status"]);
        });

        const timer = setTimeout(() => {
          stream.close(constants.NGHTTP2_CANCEL);
          session.destroy();
        }, 1_800_000);

        const workDir = await mkdtemp(join(tmpdir(), "backlot-client-assembly-"));
        const parser = new FramedMediaStreamParser(stream);

        try {
          // Stream framed constituents to remote assembler and parse framed response
          const [, outcome] = await Promise.all([
            writeFramedMediaStream(constituentFiles, stream).then(() => stream.end()),
            (async (): Promise<AssemblyOutcome> => {
              const resOutcome = await parser.readOutcome();
              return resOutcome;
            })(),
          ]);

          if (statusCode !== 200 && statusCode !== 0) {
            throw new Error(`Remote assembler HTTP error (${statusCode})`);
          }

          if (outcome.kind !== "rendered") {
            return outcome;
          }

          // Read back the rendered video and timeline archive
          const expectedOutputs = outcome.timelineBundle?.archiveDigest ? 2 : 1;
          const outputMap = await parser.readFiles(workDir, expectedOutputs);
          // Verify and persist rendered cut
          const cutPath = outputMap.get(outcome.digest);
          if (!cutPath) {
            throw new Error(`Missing rendered cut artifact in assembler response: expected ${outcome.digest}`);
          }
          const cutBytes = await readFile(cutPath);
          const computedCutDigest = `sha256:${createHash("sha256").update(cutBytes).digest("hex")}` as ArtifactDigest;
          if (computedCutDigest !== outcome.digest) {
            throw new Error(`Rendered cut digest mismatch: expected ${outcome.digest}, computed ${computedCutDigest}`);
          }
          await store.put(cutBytes, "video/mp4");

          // Verify and persist timeline archive if animatic
          if (outcome.timelineBundle?.archiveDigest) {
            const archPath = outputMap.get(outcome.timelineBundle.archiveDigest);
            if (!archPath) {
              throw new Error(`Missing timeline archive in assembler response: expected ${outcome.timelineBundle.archiveDigest}`);
            }
            const archBytes = await readFile(archPath);
            const computedArchDigest = `sha256:${createHash("sha256").update(archBytes).digest("hex")}` as ArtifactDigest;
            if (computedArchDigest !== outcome.timelineBundle.archiveDigest) {
              throw new Error(`Timeline archive digest mismatch: expected ${outcome.timelineBundle.archiveDigest}, computed ${computedArchDigest}`);
            }
            await store.put(archBytes, "application/zip");
          }

          return outcome;
        } finally {
          clearTimeout(timer);
          stream.close();
          session.close();
          await rm(workDir, { recursive: true, force: true });
        }
      },
    };
  }
}
