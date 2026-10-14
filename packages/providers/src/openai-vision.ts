import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { execFileSync } from "node:child_process";
import type {
  ArtifactDigest,
  CheckResult,
  DepartmentCheck,
  DepartmentId,
  RubricPack,
  Verdict,
} from "../../core/src/domain.ts";
import type { SemanticGate, SemanticGateRequest } from "../../core/src/ports.ts";
import {
  buildResponseSchema,
  buildRubricPrompt,
  resolveActivePack,
} from "../../gates/src/rubric.ts";
import type { ProviderDescriptor } from "./registry.ts";

export class OpenAIReviewError extends Error {
  readonly status: number;
  readonly code: string | number;
  readonly responseBody: string;

  constructor(status: number, code: string | number, message: string, responseBody: string) {
    super(`OpenAI review error (${status} ${code}): ${message}`);
    this.name = "OpenAIReviewError";
    this.status = status;
    this.code = code;
    this.responseBody = responseBody;
  }
}

export interface OpenAIVisionConfig {
  readonly apiKey?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly defaultModel?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetchFn?: ((input: string | URL | Request, init?: RequestInit) => Promise<Response>) | undefined;
  readonly resolvePath?: ((digest: ArtifactDigest) => Promise<string | null>) | undefined;
  readonly store?: {
    get(digest: ArtifactDigest): Promise<{ path: string; bytes?: number } | null>;
  } | undefined;
  readonly ffmpegBin?: string | undefined;
  readonly ffprobeBin?: string | undefined;
}

export const OPENAI_REVIEW_DESCRIPTOR: ProviderDescriptor = {
  id: "openai-vision",
  label: "OpenAI Vision Semantic Reviewer",
  capability: "review",
  models: [
    "gpt-4o",
    "gpt-4o-mini",
    "openai-vision",
  ],
  credential: {
    envVar: "OPENAI_API_KEY",
    required: true,
  },
};

export function computeContextDigest(req: SemanticGateRequest): ArtifactDigest {
  const hash = createHash("sha256");
  hash.update(req.artifactDigest);
  hash.update(req.canonVersion);
  hash.update(req.rubricVersion);
  if (req.window) {
    hash.update(`${req.window.offsetFrames}:${req.window.frames}`);
  }
  for (const ref of req.referenceImages) {
    hash.update(ref);
  }
  return `sha256:${hash.digest("hex")}` as ArtifactDigest;
}


/**
 * SemanticGate adapter backed by OpenAI Vision (GPT-4o / GPT-4o-mini).
 * Provides an independent alternative to Twelve Labs Pegasus.
 */
export class OpenAISemanticGate implements SemanticGate {
  readonly id = "openai-vision";
  readonly version = "1.0.0";
  readonly minSeconds = 0.5;
  readonly maxSeconds = 3600;
  readonly maxBytes = 50_000_000;

  private readonly apiKey: string | undefined;
  private readonly baseUrl: string;
  private readonly modelName: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  private readonly resolvePathFn: ((digest: ArtifactDigest) => Promise<string | null>) | undefined;
  private readonly store: {
    get(digest: ArtifactDigest): Promise<{ path: string; bytes?: number } | null>;
  } | undefined;
  private readonly ffmpegBin: string;
  private readonly ffprobeBin: string;

  constructor(config: OpenAIVisionConfig = {}) {
    this.apiKey = config.apiKey ?? process.env.OPENAI_API_KEY;
    this.baseUrl = (config.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
    this.modelName = config.defaultModel ?? "gpt-4o";
    this.timeoutMs = config.timeoutMs ?? 60_000;
    this.fetchFn = config.fetchFn ?? fetch;
    this.resolvePathFn = config.resolvePath;
    this.store = config.store;
    this.ffmpegBin = config.ffmpegBin ?? process.env.FFMPEG_PATH ?? (fs.existsSync("/opt/homebrew/bin/ffmpeg") ? "/opt/homebrew/bin/ffmpeg" : "ffmpeg");
    this.ffprobeBin = config.ffprobeBin ?? process.env.FFPROBE_PATH ?? (fs.existsSync("/opt/homebrew/bin/ffprobe") ? "/opt/homebrew/bin/ffprobe" : "ffprobe");
  }

  private async getFilePath(digest: ArtifactDigest): Promise<string | null> {
    if (this.resolvePathFn) {
      const p = await this.resolvePathFn(digest);
      if (p && fs.existsSync(p)) return p;
    }
    if (this.store) {
      const artifact = await this.store.get(digest);
      if (artifact?.path && fs.existsSync(artifact.path)) return artifact.path;
    }
    if (fs.existsSync(digest)) {
      return digest;
    }
    return null;
  }

  private getMediaDuration(filePath: string, fallbackFps: number): number {
    try {
      const stdout = execFileSync(
        this.ffprobeBin,
        [
          "-v", "error",
          "-select_streams", "v:0",
          "-show_entries", "format=duration",
          "-of", "csv=p=0",
          filePath,
        ],
        { encoding: "utf8" }
      );
      const val = parseFloat(stdout.trim());
      if (Number.isFinite(val) && val > 0) return val;
    } catch {
      // Fallback
    }
    return 5.0;
  }

  private extractFramesFromVideo(filePath: string, startSec: number, endSec: number, count = 4): string[] {
    const frames: string[] = [];
    const duration = Math.max(0.1, endSec - startSec);
    const step = count > 1 ? duration / (count - 1) : 0;

    for (let i = 0; i < count; i++) {
      const timestamp = startSec + i * step;
      try {
        const rawBytes = execFileSync(this.ffmpegBin, [
          "-v", "error",
          "-ss", timestamp.toFixed(3),
          "-i", filePath,
          "-vframes", "1",
          "-f", "image2",
          "-c:v", "mjpeg",
          "pipe:1",
        ]);
        const b64 = Buffer.from(rawBytes).toString("base64");
        frames.push(`data:image/jpeg;base64,${b64}`);
      } catch {
        // Continue if single frame extraction fails
      }
    }
    return frames;
  }

  private buildPromptText(
    req: SemanticGateRequest,
    windowStartSec: number,
    windowEndSec: number,
    pack: RubricPack
  ): string {
    const rubricText = buildRubricPrompt(req.departments, pack, req.rubricVersion);

    const requiredVisibleSection =
      req.requiredVisible.length > 0
        ? `REQUIRED VISIBLE FACTS (must be clearly present):\n${req.requiredVisible.map((r) => `- ${r}`).join("\n")}`
        : "REQUIRED VISIBLE FACTS: None specified.";

    const prohibitedSection =
      req.prohibited.length > 0
        ? `PROHIBITED ELEMENTS (must NOT appear):\n${req.prohibited.map((p) => `- ${p}`).join("\n")}`
        : "PROHIBITED ELEMENTS: None specified.";

    const windowSection =
      req.window !== null
        ? `EVALUATION WINDOW: Analyze only the interval from ${windowStartSec.toFixed(2)}s to ${windowEndSec.toFixed(2)}s. Evidence timestamps must lie inside this window.`
        : `EVALUATION WINDOW: Analyze the full duration from ${windowStartSec.toFixed(2)}s to ${windowEndSec.toFixed(2)}s.`;

    return [
      "OmniOpera Semantic Gate Review",
      "You are a rigorous film quality control gate. Evaluate the visual evidence against each requested department.",
      "",
      windowSection,
      "",
      requiredVisibleSection,
      "",
      prohibitedSection,
      "",
      rubricText,
      "",
      "STRICT INSTRUCTIONS:",
      "1. Return exactly one check object in 'checks' for each requested department: " +
        req.departments.join(", ") +
        ".",
      "2. 'result' must be 'pass' if all requirements are satisfied and no prohibited elements appear.",
      "3. 'result' must be 'fail' if any required element is missing, or any prohibited element is visible, or any department defect indicator is present.",
      "4. 'evidence_start' and 'evidence_end' must be timestamps in seconds relative to the start of the video, falling inside the evaluated window.",
      "5. 'reason' must provide specific observable evidence.",
    ].join("\n");
  }

  private makeInconclusive(req: SemanticGateRequest, contextDigest: ArtifactDigest, reason: string, rawResponse = ""): Verdict {
    const checks: DepartmentCheck[] = req.departments.map((dept) => ({
      department: dept,
      result: "unknown",
      criterion: null,
      evidenceStart: null,
      evidenceEnd: null,
      reason,
    }));

    return {
      shotIds: req.shotIds,
      artifactDigest: req.artifactDigest,
      contextDigest,
      canonVersion: req.canonVersion,
      rubricVersion: req.rubricVersion,
      status: "inconclusive",
      checks,
      evaluationOffsetFrames: req.window?.offsetFrames ?? 0,
      evaluationFrames: req.window?.frames ?? 0,
      evaluator: this.id,
      evaluatorVersion: this.version,
      costCents: 0,
      createdAt: new Date().toISOString(),
    };
  }

  async review(req: SemanticGateRequest): Promise<Verdict> {
    const contextDigest = computeContextDigest(req);
    const key = this.apiKey;
    if (!key || key.trim() === "") {
      return this.makeInconclusive(req, contextDigest, "OPENAI_API_KEY is not configured");
    }

    const filePath = await this.getFilePath(req.artifactDigest);
    if (!filePath) {
      return this.makeInconclusive(req, contextDigest, `artifact_not_found: unable to locate file for digest ${req.artifactDigest}`);
    }

    const isImage = /\.(png|jpe?g|webp)$/i.test(filePath);
    const mediaDurationSeconds = isImage ? 1.0 : this.getMediaDuration(filePath, req.fps);

    let windowStartSec = 0;
    let windowEndSec = mediaDurationSeconds;

    if (req.window !== null) {
      windowStartSec = req.window.offsetFrames / req.fps;
      windowEndSec = (req.window.offsetFrames + req.window.frames) / req.fps;
    }

    // Prepare visual inputs for GPT-4o
    const imageParts: Array<{ type: "image_url"; image_url: { url: string; detail?: "high" | "low" } }> = [];

    if (isImage) {
      const fileBytes = fs.readFileSync(filePath);
      const ext = filePath.split(".").pop()?.toLowerCase() ?? "png";
      const mime = ext === "jpg" || ext === "jpeg" ? "image/jpeg" : ext === "webp" ? "image/webp" : "image/png";
      imageParts.push({
        type: "image_url",
        image_url: {
          url: `data:${mime};base64,${fileBytes.toString("base64")}`,
          detail: "high",
        },
      });
    } else {
      const sampledFrames = this.extractFramesFromVideo(filePath, windowStartSec, windowEndSec, 4);
      for (const frameUrl of sampledFrames) {
        imageParts.push({
          type: "image_url",
          image_url: { url: frameUrl, detail: "high" },
        });
      }
    }

    // Add reference images if provided
    for (let i = 0; i < req.referenceImages.length && i < 3; i++) {
      const refDigest = req.referenceImages[i];
      if (!refDigest) continue;
      const refPath = await this.getFilePath(refDigest);
      if (refPath && fs.existsSync(refPath)) {
        try {
          const refBytes = fs.readFileSync(refPath);
          const ext = refPath.split(".").pop()?.toLowerCase() ?? "png";
          const mime = ext === "jpg" || ext === "jpeg" ? "image/jpeg" : "image/png";
          imageParts.push({
            type: "image_url",
            image_url: {
              url: `data:${mime};base64,${refBytes.toString("base64")}`,
              detail: "high",
            },
          });
        } catch {
          // Skip unreadable reference image
        }
      }
    }

    const activePack = resolveActivePack(req.pack);
    const promptText = this.buildPromptText(req, windowStartSec, windowEndSec, activePack);
    const rawSchema = buildResponseSchema(req.departments, activePack);

    // Adapt schema for OpenAI strict structured outputs
    const schemaWithNoAdditionalProperties = {
      type: "object",
      properties: {
        checks: {
          type: "array",
          items: {
            type: "object",
            properties: {
              department: {
                type: "string",
                enum: req.departments.map((d) => String(d)),
              },
              result: {
                type: "string",
                enum: ["pass", "fail", "unknown"],
              },
              criterion: { type: "string" },
              evidence_start: { type: "number" },
              evidence_end: { type: "number" },
              reason: { type: "string" },
            },
            required: [
              "department",
              "result",
              "criterion",
              "evidence_start",
              "evidence_end",
              "reason",
            ],
            additionalProperties: false,
          },
        },
      },
      required: ["checks"],
      additionalProperties: false,
    };

    const messages = [
      {
        role: "system",
        content: "You are a rigorous film quality control gate. Evaluate the media against each requested department.",
      },
      {
        role: "user",
        content: [
          { type: "text", text: promptText },
          ...imageParts,
        ],
      },
    ];

    const requestBody = {
      model: this.modelName,
      messages,
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "verdict",
          strict: true,
          schema: schemaWithNoAdditionalProperties,
        },
      },
      temperature: 0.0,
    };

    let rawResponseText = "";
    let responseStatus = 0;
    try {
      const response = await this.fetchFn(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(requestBody),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      responseStatus = response.status;
      rawResponseText = await response.text();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return this.makeInconclusive(req, contextDigest, `network_error: ${msg}`);
    }

    if (responseStatus !== 200) {
      return this.makeInconclusive(
        req,
        contextDigest,
        `api_error_http_${responseStatus}: ${rawResponseText}`,
        rawResponseText
      );
    }

    let parsed: {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { total_tokens?: number };
    };
    try {
      parsed = JSON.parse(rawResponseText);
    } catch {
      return this.makeInconclusive(req, contextDigest, "response_json_parse_error", rawResponseText);
    }

    const contentText = parsed.choices?.[0]?.message?.content;
    if (!contentText) {
      return this.makeInconclusive(req, contextDigest, "response_missing_content", rawResponseText);
    }

    let parsedVerdict: { checks?: Array<{
      department: string;
      result: CheckResult;
      criterion: string;
      evidence_start: number;
      evidence_end: number;
      reason: string;
    }> };
    try {
      parsedVerdict = JSON.parse(contentText);
    } catch {
      return this.makeInconclusive(req, contextDigest, "content_json_parse_error", rawResponseText);
    }

    if (!parsedVerdict.checks || !Array.isArray(parsedVerdict.checks)) {
      return this.makeInconclusive(req, contextDigest, "checks_not_an_array", rawResponseText);
    }

    const checks: DepartmentCheck[] = [];
    let hasFail = false;
    let hasUnknown = false;

    for (const dept of req.departments) {
      const found = parsedVerdict.checks.find((c) => c.department === String(dept));
      if (!found) {
        return this.makeInconclusive(req, contextDigest, `missing_department_check: ${dept}`, rawResponseText);
      }

      const result = found.result;
      if (result === "fail") hasFail = true;
      if (result === "unknown") hasUnknown = true;

      checks.push({
        department: dept,
        result,
        criterion: found.criterion ?? null,
        evidenceStart: typeof found.evidence_start === "number" ? found.evidence_start : null,
        evidenceEnd: typeof found.evidence_end === "number" ? found.evidence_end : null,
        reason: found.reason ?? "",
      });
    }

    const status: "pass" | "reject" | "inconclusive" = hasFail
      ? "reject"
      : hasUnknown
      ? "inconclusive"
      : "pass";

    const costCents = parsed.usage?.total_tokens ? Math.round((parsed.usage.total_tokens / 1000) * 0.25 * 100) / 100 : 0.5;

    return {
      shotIds: req.shotIds,
      artifactDigest: req.artifactDigest,
      contextDigest,
      canonVersion: req.canonVersion,
      rubricVersion: req.rubricVersion,
      status,
      checks,
      evaluationOffsetFrames: req.window?.offsetFrames ?? 0,
      evaluationFrames: req.window?.frames ?? 0,
      evaluator: this.id,
      evaluatorVersion: this.version,
      costCents,
      createdAt: new Date().toISOString(),
    };
  }
}
