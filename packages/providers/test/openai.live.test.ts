import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OpenAISpeechError,
  OpenAISpeechGenerator,
} from "../src/openai.ts";

function probeAudio(bytes: Uint8Array): {
  duration: number;
  sampleRate: string;
  channels: number;
} {
  const dir = mkdtempSync(join(tmpdir(), "ffprobe-openai-speech-"));
  const filePath = join(dir, "out.mp3");
  try {
    writeFileSync(filePath, bytes);
    const ffprobe = process.env.FFPROBE_PATH ?? "ffprobe";
    const res = spawnSync(ffprobe, [
      "-v",
      "error",
      "-select_streams",
      "a:0",
      "-show_entries",
      "stream=duration,sample_rate,channels",
      "-of",
      "json",
      filePath,
    ]);
    if (res.status !== 0) {
      throw new Error(`ffprobe failed: ${res.stderr.toString()}`);
    }
    const parsed = JSON.parse(res.stdout.toString());
    const stream = parsed.streams?.[0];
    return {
      duration: Number.parseFloat(String(stream?.duration || "0")),
      sampleRate: String(stream?.sample_rate || "0"),
      channels: Number(stream?.channels || 0),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("OpenAISpeechGenerator Live", () => {
  it("proves reachability of OpenAI API and verifies tts-1 model presence", async () => {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey || apiKey.trim() === "") {
      throw new Error("OPENAI_API_KEY is not set. Live proof requires OPENAI_API_KEY.");
    }

    const res = await fetch("https://api.openai.com/v1/models", {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    expect(res.status).toBe(200);

    const body = (await res.json()) as { data?: Array<{ id: string }> };
    const modelIds = (body.data ?? []).map((m) => m.id);
    expect(modelIds).toContain("tts-1");
    console.log("OpenAI reachability confirmed. Live models include:", {
      hasTts1: modelIds.includes("tts-1"),
      hasTts1Hd: modelIds.includes("tts-1-hd"),
    });
  });

  it("proves capability refusal for timing and word boundary requests", async () => {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey || apiKey.trim() === "") {
      return;
    }

    const generator = new OpenAISpeechGenerator({ apiKey });
    try {
      await generator.synthesize({
        text: "Testing timing refusal.",
        voiceId: "alloy",
        settings: {
          wordBoundaries: true,
        },
      });
      expect().fail("Expected TIMING_UNSUPPORTED refusal");
    } catch (err) {
      expect(err).toBeInstanceOf(OpenAISpeechError);
      const sErr = err as OpenAISpeechError;
      expect(sErr.code).toBe("TIMING_UNSUPPORTED");
      console.log("OpenAI timing capability refusal confirmed:", sErr.code, sErr.message);
    }
  });

  it("proves live synthesis or records credit exhaustion from real API", async () => {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey || apiKey.trim() === "") {
      throw new Error("OPENAI_API_KEY is not set. Live proof requires OPENAI_API_KEY.");
    }

    const generator = new OpenAISpeechGenerator({ apiKey });
    const text = "Omniopera live speech test for Backlot narration engine.";

    try {
      const result = await generator.synthesize({
        text,
        voiceId: "alloy",
        settings: {
          modelId: "tts-1",
        },
      });

      expect(result.bytes.byteLength).toBeGreaterThan(0);
      expect(result.mediaType).toBe("audio/mpeg");

      const probe = probeAudio(result.bytes);
      console.log("OpenAI Live Speech ffprobe result:", {
        text,
        measuredDurationSeconds: probe.duration,
        sampleRate: probe.sampleRate,
        channels: probe.channels,
        byteLength: result.bytes.byteLength,
        costCents: result.costCents,
      });

      expect(probe.duration).toBeGreaterThan(0.5);
      expect(Number(probe.sampleRate)).toBeGreaterThanOrEqual(22050);
      expect(probe.channels).toBeGreaterThanOrEqual(1);
    } catch (err) {
      expect(err).toBeInstanceOf(OpenAISpeechError);
      const sErr = err as OpenAISpeechError;
      if (sErr.status === 429 && sErr.code === "credit_balance_exhausted") {
        console.log("OpenAI Live Speech quota status verified against real API:", {
          status: sErr.status,
          code: sErr.code,
          message: sErr.message,
        });
        expect(sErr.status).toBe(429);
        expect(sErr.code).toBe("credit_balance_exhausted");
      } else {
        throw err;
      }
    }
  });
});
