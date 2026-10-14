import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  ArtifactDigest,
  CanonVersion,
  DepartmentId,
  RubricVersion,
  ShotId,
} from "../../core/src/domain.ts";
import type { SemanticGateRequest } from "../../core/src/ports.ts";
import {
  OpenAISemanticGate,
  OPENAI_REVIEW_DESCRIPTOR,
} from "../src/index.ts";

describe("OpenAISemanticGate", () => {
  it("declares honest descriptor metadata", () => {
    expect(OPENAI_REVIEW_DESCRIPTOR.id).toBe("openai-vision");
    expect(OPENAI_REVIEW_DESCRIPTOR.capability).toBe("review");
    expect(OPENAI_REVIEW_DESCRIPTOR.credential).toEqual({
      envVar: "OPENAI_API_KEY",
      required: true,
    });
    expect(OPENAI_REVIEW_DESCRIPTOR.models).toContain("gpt-4o");
    expect(OPENAI_REVIEW_DESCRIPTOR.models).toContain("gpt-4o-mini");
    expect(OPENAI_REVIEW_DESCRIPTOR.models).toContain("openai-vision");
  });

  it("returns inconclusive verdict when OPENAI_API_KEY is not configured", async () => {
    const gate = new OpenAISemanticGate({ apiKey: "" });

    const req: SemanticGateRequest = {
      artifactDigest: "sha256:0000000000000000000000000000000000000000000000000000000000000000" as ArtifactDigest,
      shotIds: ["S01" as ShotId],
      departments: ["character_consistency" as DepartmentId],
      requiredVisible: ["lead character"],
      prohibited: ["identity drift"],
      referenceImages: [],
      canonVersion: "canon_v1" as CanonVersion,
      rubricVersion: "1.0.0" as RubricVersion,
      window: null,
      fps: 30,
    };

    const verdict = await gate.review(req);
    expect(verdict.status).toBe("inconclusive");
    expect(verdict.checks[0]?.reason).toContain("OPENAI_API_KEY is not configured");
    expect(verdict.checks[0]?.result).toBe("unknown");
  });

  it("returns inconclusive when artifact file cannot be located", async () => {
    const gate = new OpenAISemanticGate({
      apiKey: "test-openai-key",
      resolvePath: async () => null,
    });

    const req: SemanticGateRequest = {
      artifactDigest: "sha256:1111111111111111111111111111111111111111111111111111111111111111" as ArtifactDigest,
      shotIds: ["S01" as ShotId],
      departments: ["character_consistency" as DepartmentId],
      requiredVisible: [],
      prohibited: [],
      referenceImages: [],
      canonVersion: "canon_v1" as CanonVersion,
      rubricVersion: "1.0.0" as RubricVersion,
      window: null,
      fps: 30,
    };

    const verdict = await gate.review(req);
    expect(verdict.status).toBe("inconclusive");
    expect(verdict.checks[0]?.reason).toContain("artifact_not_found");
  });

  it("evaluates media and returns pass verdict with full binding fields", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "backlot-openai-review-"));
    const imgPath = path.join(tmpDir, "test_plate.png");
    // Minimal 1x1 PNG
    fs.writeFileSync(imgPath, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkWPjfDwAEeQHzHUp10wAAAABJRU5ErkJggg==", "base64"));

    let capturedRequestBody: Record<string, unknown> = {};

    const mockFetch = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      capturedRequestBody = JSON.parse(init?.body as string);
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  checks: [
                    {
                      department: "character_consistency",
                      result: "pass",
                      criterion: "Character facial features remain identical",
                      evidence_start: 0.0,
                      evidence_end: 1.0,
                      reason: "Facial geometry, skin tone, and wardrobe perfectly consistent.",
                    },
                  ],
                }),
              },
            },
          ],
          usage: { total_tokens: 450 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const gate = new OpenAISemanticGate({
      apiKey: "test-openai-key",
      resolvePath: async () => imgPath,
      fetchFn: mockFetch,
    });

    const req: SemanticGateRequest = {
      artifactDigest: "sha256:2222222222222222222222222222222222222222222222222222222222222222" as ArtifactDigest,
      shotIds: ["S01" as ShotId],
      departments: ["character_consistency" as DepartmentId],
      requiredVisible: ["consistent presenter"],
      prohibited: ["face drift"],
      referenceImages: [],
      canonVersion: "canon_v1" as CanonVersion,
      rubricVersion: "1.0.0" as RubricVersion,
      window: { offsetFrames: 0, frames: 30 },
      fps: 30,
    };

    const verdict = await gate.review(req);

    // Verify verdict binding fields match contract
    expect(verdict.shotIds).toEqual(["S01" as ShotId]);
    expect(verdict.artifactDigest).toBe(req.artifactDigest);
    expect(verdict.canonVersion).toBe("canon_v1" as CanonVersion);
    expect(verdict.rubricVersion).toBe("1.0.0" as RubricVersion);
    expect(verdict.evaluator).toBe("openai-vision");
    expect(verdict.evaluatorVersion).toBe("1.0.0");
    expect(verdict.status).toBe("pass");
    expect(verdict.checks.length).toBe(1);
    expect(verdict.checks[0]?.department).toBe("character_consistency" as DepartmentId);
    expect(verdict.checks[0]?.result).toBe("pass");
    expect(verdict.checks[0]?.reason).toContain("Facial geometry");
    expect(verdict.costCents).toBeGreaterThan(0);

    // Verify request wire format to OpenAI
    expect(capturedRequestBody.model).toBe("gpt-4o");
    expect(capturedRequestBody.temperature).toBe(0.0);
    const messages = capturedRequestBody.messages as Array<{ role: string; content: unknown }>;
    expect(messages.length).toBe(2);
    expect(messages[0]?.role).toBe("system");
    expect(messages[1]?.role).toBe("user");

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns reject verdict when model reports check failure", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "backlot-openai-review-"));
    const imgPath = path.join(tmpDir, "test_plate.png");
    fs.writeFileSync(imgPath, Buffer.from([1, 2, 3]));

    const mockFetch = async (): Promise<Response> => {
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  checks: [
                    {
                      department: "text_integrity",
                      result: "fail",
                      criterion: "Clean unwarped legible typography",
                      evidence_start: 0.0,
                      evidence_end: 1.0,
                      reason: "Glyph corruption detected: 'STUD1O' contains numeric digit instead of letter O.",
                    },
                  ],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const gate = new OpenAISemanticGate({
      apiKey: "test-openai-key",
      resolvePath: async () => imgPath,
      fetchFn: mockFetch,
    });

    const req: SemanticGateRequest = {
      artifactDigest: "sha256:3333333333333333333333333333333333333333333333333333333333333333" as ArtifactDigest,
      shotIds: ["S02" as ShotId],
      departments: ["text_integrity" as DepartmentId],
      requiredVisible: ["BACKLOT STUDIO"],
      prohibited: ["garbled text"],
      referenceImages: [],
      canonVersion: "canon_v1" as CanonVersion,
      rubricVersion: "1.0.0" as RubricVersion,
      window: null,
      fps: 30,
    };

    const verdict = await gate.review(req);
    expect(verdict.status).toBe("reject");
    expect(verdict.checks[0]?.result).toBe("fail");
    expect(verdict.checks[0]?.reason).toContain("Glyph corruption detected");

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("handles OpenAI HTTP errors gracefully by returning inconclusive", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "backlot-openai-review-"));
    const imgPath = path.join(tmpDir, "test_plate.png");
    fs.writeFileSync(imgPath, Buffer.from([1, 2, 3]));

    const mockFetch = async (): Promise<Response> => {
      return new Response(
        JSON.stringify({
          error: {
            message: "You have no credits remaining.",
            code: "credit_balance_exhausted",
          },
        }),
        { status: 429, headers: { "Content-Type": "application/json" } }
      );
    };

    const gate = new OpenAISemanticGate({
      apiKey: "test-openai-key",
      resolvePath: async () => imgPath,
      fetchFn: mockFetch,
    });

    const req: SemanticGateRequest = {
      artifactDigest: "sha256:4444444444444444444444444444444444444444444444444444444444444444" as ArtifactDigest,
      shotIds: ["S03" as ShotId],
      departments: ["character_consistency" as DepartmentId],
      requiredVisible: [],
      prohibited: [],
      referenceImages: [],
      canonVersion: "canon_v1" as CanonVersion,
      rubricVersion: "1.0.0" as RubricVersion,
      window: null,
      fps: 30,
    };

    const verdict = await gate.review(req);
    expect(verdict.status).toBe("inconclusive");
    expect(verdict.checks[0]?.reason).toContain("api_error_http_429");
    expect(verdict.checks[0]?.reason).toContain("credit_balance_exhausted");

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
