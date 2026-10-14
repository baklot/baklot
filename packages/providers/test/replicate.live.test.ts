import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ReplicateError,
  ReplicateMusicGenerator,
  ReplicateSpeechGenerator,
} from "../src/replicate.ts";

function probeAudio(bytes: Uint8Array): {
  duration: number;
  sampleRate: string;
  channels: number;
} {
  const dir = mkdtempSync(join(tmpdir(), "ffprobe-replicate-audio-"));
  const filePath = join(dir, "out.wav");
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

describe("Replicate Audio Providers Live", () => {
  it("proves reachability of Replicate API and verifies hosted audio models", async () => {
    const apiToken = process.env.REPLICATE_API_TOKEN;
    if (!apiToken || apiToken.trim() === "") {
      throw new Error("REPLICATE_API_TOKEN is not set. Live proof requires REPLICATE_API_TOKEN.");
    }

    const resAccount = await fetch("https://api.replicate.com/v1/account", {
      headers: { Authorization: `Bearer ${apiToken}` },
    });
    expect(resAccount.status).toBe(200);
    const account = (await resAccount.json()) as { username?: string };
    expect(account.username).toBeDefined();

    const resMusic = await fetch("https://api.replicate.com/v1/models/meta/musicgen", {
      headers: { Authorization: `Bearer ${apiToken}` },
    });
    expect(resMusic.status).toBe(200);

    const resSpeech = await fetch("https://api.replicate.com/v1/models/jaaari/kokoro-82m", {
      headers: { Authorization: `Bearer ${apiToken}` },
    });
    expect(resSpeech.status).toBe(200);

    console.log("Replicate reachability confirmed for audio models:", {
      username: account.username,
      musicgenStatus: resMusic.status,
      kokoroStatus: resSpeech.status,
    });
  });

  it("proves capability refusal for MusicGen duration exceeding 30s limit", async () => {
    const apiToken = process.env.REPLICATE_API_TOKEN;
    if (!apiToken || apiToken.trim() === "") {
      return;
    }

    const generator = new ReplicateMusicGenerator({ apiToken });
    try {
      await generator.compose({
        prompt: "acoustic guitar",
        seconds: 45, // exceeds 30s limit
        instrumental: true,
      });
      expect().fail("Expected DURATION_OUT_OF_RANGE refusal");
    } catch (err) {
      expect(err).toBeInstanceOf(ReplicateError);
      const rErr = err as ReplicateError;
      expect(rErr.code).toBe("DURATION_OUT_OF_RANGE");
      console.log("Replicate capability refusal confirmed:", rErr.code, rErr.message);
    }
  });

  it("proves live synthesis or records billing quota from real Replicate API", async () => {
    const apiToken = process.env.REPLICATE_API_TOKEN;
    if (!apiToken || apiToken.trim() === "") {
      throw new Error("REPLICATE_API_TOKEN is not set. Live proof requires REPLICATE_API_TOKEN.");
    }

    const generator = new ReplicateSpeechGenerator({ apiToken });
    const text = "Omniopera live speech test on Kokoro.";

    try {
      const result = await generator.synthesize({
        text,
        voiceId: "af_heart",
        settings: {},
      });

      expect(result.bytes.byteLength).toBeGreaterThan(0);
      const probe = probeAudio(result.bytes);
      console.log("Replicate Live Speech ffprobe result:", {
        text,
        measuredDurationSeconds: probe.duration,
        sampleRate: probe.sampleRate,
        channels: probe.channels,
        byteLength: result.bytes.byteLength,
        costCents: result.costCents,
      });

      expect(probe.duration).toBeGreaterThan(0.5);
    } catch (err) {
      expect(err).toBeInstanceOf(ReplicateError);
      const rErr = err as ReplicateError;
      if (rErr.status === 402 || rErr.status === 429) {
        console.log("Replicate Live Speech status verified against real API:", {
          status: rErr.status,
          code: rErr.code,
          message: rErr.message,
        });
        expect([402, 429]).toContain(rErr.status);
      } else {
        throw err;
      }
    }
  });
});
