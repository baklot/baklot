import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ElevenLabsError, ElevenLabsSpeechGenerator } from "../src/elevenlabs.ts";

function probeMp3(bytes: Uint8Array): {
  duration: number;
  sampleRate: string;
  channels: number;
} {
  const dir = mkdtempSync(join(tmpdir(), "ffprobe-el-"));
  const filePath = join(dir, "out.mp3");
  try {
    writeFileSync(filePath, bytes);
    const ffprobe = "/opt/homebrew/bin/ffprobe";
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

describe("ElevenLabsSpeechGenerator", () => {
  it("synthesizes live speech with real credential and returns measurable audio", async () => {
    const apiKey = process.env.ELEVENLABS_API_KEY;
    if (!apiKey) {
      throw new Error("ELEVENLABS_API_KEY is not available in environment");
    }

    const generator = new ElevenLabsSpeechGenerator({ apiKey });
    // Voice ID: Roger (CwhRBWXzGAHq8TQ4Fs17), verified present on account
    const voiceId = "CwhRBWXzGAHq8TQ4Fs17";
    const text = "Omniopera live speech test.";

    const result = await generator.synthesize({
      text,
      voiceId,
      settings: {
        modelId: "eleven_turbo_v2_5",
      },
    });

    expect(result.bytes.byteLength).toBeGreaterThan(0);
    expect(result.mediaType).toBe("audio/mpeg");
    expect(result.costCents).toBeGreaterThanOrEqual(1);

    // Run ACTUAL ffprobe on the returned audio bytes
    const probe = probeMp3(result.bytes);
    console.log("ElevenLabs Live ffprobe result:", {
      durationSeconds: probe.duration,
      sampleRate: probe.sampleRate,
      channels: probe.channels,
      byteLength: result.bytes.byteLength,
      costCents: result.costCents,
    });

    expect(probe.duration).toBeGreaterThan(0.5);
    expect(probe.channels).toBeGreaterThanOrEqual(1);
  });

  it("throws ElevenLabsError when API key is missing", async () => {
    const generator = new ElevenLabsSpeechGenerator({ apiKey: "" });
    try {
      await generator.synthesize({
        text: "Test without key",
        voiceId: "voice-1",
        settings: {},
      });
      expect().fail("Expected ElevenLabsError but succeeded");
    } catch (err) {
      expect(err).toBeInstanceOf(ElevenLabsError);
      expect((err as ElevenLabsError).status).toBe(401);
    }
  });

  it("throws ElevenLabsError when voiceId is missing", async () => {
    const generator = new ElevenLabsSpeechGenerator();
    try {
      await generator.synthesize({
        text: "Test without voice",
        voiceId: "",
        settings: {},
      });
      expect().fail("Expected ElevenLabsError but succeeded");
    } catch (err) {
      expect(err).toBeInstanceOf(ElevenLabsError);
      expect((err as ElevenLabsError).status).toBe(400);
    }
  });
});
