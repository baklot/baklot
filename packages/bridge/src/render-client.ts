import { createHash } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { connect, constants, type ClientHttp2Session, type ClientHttp2Stream } from "node:http2";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { GoogleAuth } from "google-auth-library";
import type { ArtifactDigest } from "../../core/src/domain.ts";
import type { ArtifactStore } from "../../core/src/ports.ts";
import { validateStudioRenderOutcome, type StudioRenderJob, type StudioRenderOutcome } from "../../core/src/studio/render-job.ts";
import { loadStudioToolRegistry, studioRepeatedInput, studioRepeatedInputName, studioToolArgvTemplate, studioToolInputCoder, studioToolOutputSuffix } from "../../pipeline/src/hosted/studio/tools.ts";
import { renderOutputMediaType, validateRenderRequest } from "../render-worker/execute.ts";
import { loadStudioPack } from "../../pipeline/src/hosted/studio/pack/load.ts";
import { packRoot } from "../../pipeline/src/hosted/studio/pack-link.ts";
import { finishRenderFrames, readRenderFrame, readRenderOutcome, RENDER_DIGEST_HEADER, RENDER_FILE_COUNT, RENDER_FILE_LIMIT, RENDER_METADATA_LIMIT, RENDER_TOTAL_LIMIT, renderRequestHeaders } from "../render-worker/framing.ts";
import { FramedMediaStreamParser, writeFramedMediaStream, type ConstituentFile } from "./media-framing.ts";

export interface RenderWorkerClientOptions {
  readonly serviceUrl?: string;
  readonly getAuthToken?: (audience: string) => Promise<string>;
  readonly dialSession?: (origin: string) => ClientHttp2Session;
  /** Inject a deadline scheduler for deterministic transport tests. */
  readonly scheduleTimeout?: (callback: () => void, timeoutMs: number) => () => void;
}

/** Caller authorizes each input in its own scoped store before making this request. */
export class RenderWorkerClient {
  private readonly origin?: string;
  private readonly tokenProvider: (audience: string) => Promise<string>;
  private readonly dial: (origin: string) => ClientHttp2Session;
  private readonly scheduleTimeout: NonNullable<RenderWorkerClientOptions["scheduleTimeout"]>;

  constructor(private readonly store: ArtifactStore, options: RenderWorkerClientOptions = {}) {
    if (options.serviceUrl) {
      const url = new URL(options.serviceUrl);
      if (url.username || url.password || url.search || url.hash || (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)))) throw new Error("invalid render service URL");
      this.origin = url.origin;
    }
    this.tokenProvider = options.getAuthToken ?? (async audience => {
      const client = await new GoogleAuth().getIdTokenClient(audience);
      return client.idTokenProvider.fetchIdToken(audience);
    });
    this.dial = options.dialSession ?? (origin => connect(origin));
    this.scheduleTimeout = options.scheduleTimeout ?? ((callback, timeoutMs) => {
      const timer = setTimeout(callback, timeoutMs);
      return () => clearTimeout(timer);
    });
  }

  async render(request: StudioRenderJob, destination: ArtifactStore = this.store): Promise<StudioRenderOutcome> {
    if (!this.origin) throw new Error("render worker is not configured");
    const registry = loadStudioToolRegistry();
    const job = validateRenderRequest(request, registry);
    const files: ConstituentFile[] = [];
    for (const input of job.inputs) {
      const digest = input.digest as ArtifactDigest;
      const item = await this.store.get(digest);
      if (!item || item.digest !== digest || item.bytes !== input.bytes || item.mediaType !== input.mediaType || !await this.store.verify(digest)) throw new Error("render input is unavailable or does not match");
      const info = await stat(item.path);
      if (!info.isFile() || info.size !== input.bytes) throw new Error("render input is unavailable or does not match");
      files.push({ digest, path: item.path, size: item.bytes });
    }
    const header = Buffer.from(JSON.stringify(job)).toString("base64url");
    if (header.length > RENDER_METADATA_LIMIT) throw new Error("render job metadata exceeds its limit");
    const expectedRequestDigest = `sha256:${createHash("sha256").update(header).digest("hex")}`;
    const token = await this.tokenProvider(this.origin);
    if (!token || /[\r\n]/.test(token)) throw new Error("render worker IAM token issuance failed");
    const directory = await mkdtemp(join(tmpdir(), "backlot-render-client-"));
    let openSession: ClientHttp2Session | undefined;
    let openStream: ClientHttp2Stream | undefined;
    let cancelDeadline: (() => void) | undefined;
    const response = Promise.withResolvers<{ status: number; digest: string; contentType: string }>();
    const ended = Promise.withResolvers<void>();
    response.promise.catch(() => {});
    ended.promise.catch(() => {});
    const fail = (error: Error) => { response.reject(error); ended.reject(error); };
    try {
      const session = this.dial(this.origin);
      openSession = session;
      session.on("error", fail);
      const stream = session.request(renderRequestHeaders(token, header));
      openStream = stream;
      let receivedHeaders = false;
      let trailer = false;
      stream.once("response", headers => {
        receivedHeaders = true;
        response.resolve({ status: Number(headers[":status"]), digest: String(headers[RENDER_DIGEST_HEADER] ?? ""), contentType: String(headers["content-type"] ?? "") });
      });
      stream.on("trailers", headers => { trailer = headers["x-backlot-status"] === "ok"; });
      stream.on("end", () => {
        ended.resolve();
        if (!receivedHeaders) response.reject(new Error("render response closed before headers"));
      });
      stream.on("error", fail);
      stream.on("aborted", () => fail(new Error("render response aborted")));
      stream.on("close", () => {
        if (!receivedHeaders || !stream.readableEnded || stream.rstCode !== 0) fail(new Error("render response closed prematurely"));
      });
      cancelDeadline = this.scheduleTimeout(() => {
        const error = new Error("render worker request timed out");
        fail(error);
        if (!stream.destroyed) stream.destroy(error);
        if (!session.destroyed) session.destroy(error);
      }, job.deadlineMs + 30_000);
      const upload = writeFramedMediaStream(files, stream).then(() => stream.end()).catch((cause: unknown) => {
        const error = cause instanceof Error ? cause : new Error(String(cause));
        fail(error);
        if (!stream.destroyed) stream.destroy(error);
        if (!session.destroyed) session.destroy(error);
        throw error;
      });
      upload.catch(() => {});
      const headers = await response.promise;
      if (headers.status !== 200) {
        stream.resume();
        await ended.promise.catch(() => { });
        throw new Error(`render worker returned ${headers.status}`);
      }
      if (headers.digest !== expectedRequestDigest || headers.contentType !== "application/octet-stream") throw new Error("render response does not match the request");
      const parser = new FramedMediaStreamParser(stream);
      const validated = validateStudioRenderOutcome(await readRenderOutcome(parser));
      if (!validated.valid) throw new Error("invalid render outcome");
      const outcome = validated.value;
      const original = registry.commandsById[job.command]!;
      const render = loadStudioPack().code.render;
      const definition = Object.hasOwn(render, job.command) ? render[job.command] : undefined;
      const scripts = Object.fromEntries((definition?.scripts ?? []).map((name) => [name, join(packRoot(), "checks", "render", name)]));
      const command = definition?.command?.(original, scripts) ?? original;
      const rule = definition?.measuredRefusal;
      const refused = outcome.status === "refused" && outcome.reason === "measured_out_of_tolerance" && rule !== undefined;
      const expectedNames = refused ? [String(job.params[rule!.report])] : Object.entries(command.params).filter(([, param]) => param.kind === "output").map(([name]) => `${job.params[name]}${studioToolOutputSuffix(command, name)}`).sort();
      const actualNames = outcome.outputs.map(output => output.name).sort();
      if ((!refused && (outcome.status !== "ok" || outcome.reason !== null)) || outcome.jobId !== job.jobId || outcome.tool.id !== command.tool || outcome.tool.version !== registry.byId[command.tool]!.version || outcome.argv[0] !== command.argv[0] || JSON.stringify(actualNames) !== JSON.stringify(expectedNames) || new Set(actualNames).size !== actualNames.length || outcome.outputs.length > RENDER_FILE_COUNT || outcome.outputs.some(output => output.bytes > RENDER_FILE_LIMIT) || outcome.outputs.reduce((sum, output) => sum + output.bytes, 0) > RENDER_TOTAL_LIMIT) throw new Error("render outcome does not match the request");
      const repeated = studioRepeatedInput(command);
      const sequence = typeof job.params.input === "string" && job.params.input.includes("%");
      const mediaTypes = repeated
        ? job.inputs.map((_, index) => job.inputs.find(input => input.name === studioRepeatedInputName(repeated.name, index))?.mediaType)
        : [sequence ? job.inputs[0]?.mediaType : job.inputs.find(input => input.name === job.params.input)?.mediaType];
      const expectedArgv = studioToolArgvTemplate(command, mediaTypes, typeof job.params.format === "string" ? job.params.format : undefined);
      if (outcome.argv.length !== expectedArgv.length || expectedArgv.some((part, index) => {
        const actual = outcome.argv[index]!;
        if (typeof part === "string") {
          const script = Object.entries(scripts).find(([, local]) => local === part)?.[0];
          return script === undefined ? actual !== part : !isAbsolute(actual) || !actual.endsWith(`/checks/render/${script}`);
        }
        const value = part.file === undefined ? String(job.params[part.param]) : repeated ? studioRepeatedInputName(repeated.name, part.file) : "";
        const kind = command.params[part.param]!.kind;
        if (kind !== "input" && kind !== "output") return actual !== value;
        const coder = kind === "input" ? studioToolInputCoder(command, part.param) : "";
        const path = actual.startsWith(coder) ? actual.slice(coder.length) : "";
        return !isAbsolute(path) || basename(path) !== value;
      })) throw new Error("render command does not match the request");
      if (outcome.outputs.some(output => output.mediaType !== renderOutputMediaType(output.name))) throw new Error("render output media type does not match its name");
      const reportText = outcome.values.reportJson;
      if (reportText !== undefined || refused || (command.tool === "blender" && command.params.report?.kind === "output")) {
        const reportName = String(job.params[rule?.report ?? "report"]);
        const report = outcome.outputs.find((output) => output.name === reportName);
        if (typeof reportText !== "string" || !report || report.mediaType !== "application/json" || report.bytes > 256 * 1024 ||
          Buffer.byteLength(reportText) !== report.bytes || `sha256:${createHash("sha256").update(reportText, "utf8").digest("hex")}` !== report.digest) throw new Error("render report does not match its digest");
      }
      const paths: string[] = [];
      for (const [index, output] of outcome.outputs.entries()) {
        const path = join(directory, String(index));
        await readRenderFrame(parser, output, path);
        paths.push(path);
      }
      await finishRenderFrames(parser, stream);
      await Promise.all([upload, ended.promise]);
      if (!trailer) throw new Error("render response did not complete cleanly");
      for (const [index, output] of outcome.outputs.entries()) {
        const stored = await destination.put(paths[index]!, output.mediaType);
        if (stored.digest !== output.digest || stored.bytes !== output.bytes || stored.mediaType !== output.mediaType || !await destination.verify(stored.digest)) throw new Error("render output failed storage verification");
      }
      return outcome;
    } finally {
      cancelDeadline?.();
      try {
        if (openStream && !openStream.closed && !openStream.destroyed) openStream.close(openStream.readableEnded && openStream.writableFinished ? constants.NGHTTP2_NO_ERROR : constants.NGHTTP2_CANCEL);
        if (openSession && !openSession.closed && !openSession.destroyed) openSession.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  }
}
