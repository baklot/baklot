import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ElevenLabsMusicError,
  ElevenLabsMusicGenerator,
} from "../src/elevenlabs-music.ts";

function probeAudio(bytes: Uint8Array): {
  duration: number;
  sampleRate: string;
  channels: number;
} {
  const dir = mkdtempSync(join(tmpdir(), "ffprobe-el-music-"));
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

describe("ElevenLabsMusicGenerator Live", () => {
  it("synthesizes live music with real credential and returns measurable audio", async () => {
    const apiKey = process.env.ELEVENLABS_API_KEY;
    if (!apiKey || apiKey.trim() === "") {
      throw new Error("ELEVENLABS_API_KEY is not set. Live proof requires ELEVENLABS_API_KEY.");
    }

    const generator = new ElevenLabsMusicGenerator({ apiKey });
    const prompt = "acoustic guitar fingerpicking, calm background bed";
    const requestedSeconds = 3.0;

    const result = await generator.compose({
      prompt,
      seconds: requestedSeconds,
      instrumental: true,
    });

    expect(result.bytes.byteLength).toBeGreaterThan(0);
    expect(result.mediaType).toBe("audio/mpeg");
    expect(result.costCents).toBeGreaterThanOrEqual(1);

    const probe = probeAudio(result.bytes);
    console.log("ElevenLabs Live Music ffprobe result:", {
      prompt,
      requestedSeconds,
      measuredDurationSeconds: probe.duration,
      sampleRate: probe.sampleRate,
      channels: probe.channels,
      byteLength: result.bytes.byteLength,
      costCents: result.costCents,
    });

    expect(probe.duration).toBeGreaterThan(2.0);
    expect(probe.duration).toBeLessThan(15.0);
    expect(Number(probe.sampleRate)).toBeGreaterThanOrEqual(22050);
    expect(probe.channels).toBeGreaterThanOrEqual(1);
  });

  it("proves capability refusal for length outside supported bounds", async () => {
    const apiKey = process.env.ELEVENLABS_API_KEY;
    if (!apiKey || apiKey.trim() === "") {
      return;
    }

    const generator = new ElevenLabsMusicGenerator({ apiKey });
    try {
      await generator.compose({
        prompt: "calm guitar",
        seconds: 1.0, // below 3.0s minimum
        instrumental: true,
      });
      expect().fail("Expected length_out_of_range refusal");
    } catch (err) {
      expect(err).toBeInstanceOf(ElevenLabsMusicError);
      const mErr = err as ElevenLabsMusicError;
      expect(mErr.code).toBe("length_out_of_range");
      console.log("ElevenLabs capability refusal confirmed:", mErr.code, mErr.message);
    }
  });

  it("proves capability refusal for lyrics in an instrumental plan", async () => {
    const apiKey = process.env.ELEVENLABS_API_KEY;
    if (!apiKey || apiKey.trim() === "") {
      return;
    }

    const generator = new ElevenLabsMusicGenerator({ apiKey });
    try {
      await generator.composePlan({
        instrumental: true,
        sections: [
          {
            name: "Intro",
            durationMs: 5000,
            positiveStyles: ["acoustic guitar"],
            lines: ["These are vocal lyrics in an instrumental request"],
          },
        ],
      });
      expect().fail("Expected lyrics_in_instrumental_plan refusal");
    } catch (err) {
      expect(err).toBeInstanceOf(ElevenLabsMusicError);
      const mErr = err as ElevenLabsMusicError;
      expect(mErr.code).toBe("lyrics_in_instrumental_plan");
      console.log("ElevenLabs plan capability refusal confirmed:", mErr.code, mErr.message);
    }
  });
});
