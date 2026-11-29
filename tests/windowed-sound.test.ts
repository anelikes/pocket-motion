import { describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildWindowFfmpegArgs,
  buildWindowPlans,
  muxSoundWindowed,
  shouldUseWindowedMix,
  type WindowedAudioInput,
} from "../src/sound/windowed.ts";

async function runCmd(args: string[]): Promise<string> {
  const p = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  if (code !== 0) throw new Error(`${args.join(" ")} failed (${code}): ${err}`);
  return out.trim();
}

describe("windowed FLAC audio mixer", () => {
  test("shouldUseWindowedMix triggers on >16 tracks or >180s duration", () => {
    const empty = { narration: [], dialogue: [], cues: [] };
    expect(shouldUseWindowedMix(empty, 60)).toBe(false);
    expect(shouldUseWindowedMix(empty, 200)).toBe(true);
    const many = {
      narration: Array.from({ length: 17 }, (_, i) => ({
        id: `n${i}`,
        src: "a.mp3",
        startFrame: i * 10,
        gain: 1,
        duck: 1,
      })),
      dialogue: [],
      cues: [],
    };
    expect(shouldUseWindowedMix(many, 30)).toBe(true);
  });

  test("splits boundary-crossing tracks, clips duck windows, and keeps loop phase exact", () => {
    const input: WindowedAudioInput = {
      durationSec: 25,
      bed: {
        spec: { src: "bgm.mp3", startAt: 2, gain: 0.6, fadeInMs: 500, fadeOutMs: 1000, loop: true },
        path: "/tmp/bgm.mp3",
        sourceDurationSec: 8,
      },
      tracks: [
        { id: "n0", path: "/tmp/n0.mp3", startSec: 8, durationSec: 4, gain: 1, duck: 0.3 }, // crosses 10s boundary!
        { id: "n1", path: "/tmp/n1.mp3", startSec: 21, durationSec: 2, gain: 1 },
      ],
    };
    const plans = buildWindowPlans(input, 10);
    expect(plans).toHaveLength(3);
    expect(plans[0]!.overlappingTracks.map((t) => t.id)).toEqual(["n0"]);
    expect(plans[0]!.duckWindows).toEqual([{ startSec: 8, endSec: 10, duck: 0.3 }]);
    expect(plans[1]!.overlappingTracks.map((t) => t.id)).toEqual(["n0"]);
    expect(plans[1]!.duckWindows).toEqual([{ startSec: 0, endSec: 2, duck: 0.3 }]);
    expect(plans[2]!.overlappingTracks.map((t) => t.id)).toEqual(["n1"]);

    // Window 1 starts at 10s -> bedAbsPos = 2 + 10 = 12s -> phase = 12 % 8 = 4s
    const w1Args = buildWindowFfmpegArgs(input, plans[1]!, "/tmp/w1.flac");
    const ssIdx = w1Args.indexOf("-ss");
    expect(ssIdx).toBeGreaterThan(-1);
    expect(w1Args[ssIdx + 1]).toBe("4");
    expect(w1Args).toContain("-stream_loop");
  });

  test("real ffmpeg end-to-end 2-window FLAC mix and MP4 mux preserves exact video/audio duration", async () => {
    const dir = join(tmpdir(), `pm-win-audio-test-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    try {
      const videoPath = join(dir, "video.mp4");
      const bgmPath = join(dir, "bgm.mp3");
      const narPath = join(dir, "nar.mp3");

      // 6s silent video @ 30fps
      await runCmd([
        "ffmpeg", "-y", "-v", "error",
        "-f", "lavfi", "-i", "color=c=black:s=320x180:r=30:d=6",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
        videoPath,
      ]);
      // 2.5s looping BGM (shorter than 6s video!)
      await runCmd([
        "ffmpeg", "-y", "-v", "error",
        "-f", "lavfi", "-i", "sine=frequency=220:sample_rate=48000:duration=2.5",
        "-c:a", "libmp3lame", "-b:a", "128k",
        bgmPath,
      ]);
      // 2s narration crossing the 3s window boundary (starts at 2s -> ends at 4s)
      await runCmd([
        "ffmpeg", "-y", "-v", "error",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2",
        "-c:a", "libmp3lame", "-b:a", "128k",
        narPath,
      ]);

      const res = await muxSoundWindowed({
        videoPath,
        outputPath: videoPath,
        windowSec: 3, // forces 2 windows [0,3) and [3,6)
        concurrency: 2,
        input: {
          durationSec: 6,
          bed: {
            spec: { src: bgmPath, startAt: 0, gain: 0.4, fadeInMs: 400, fadeOutMs: 600, loop: true },
            path: bgmPath,
            sourceDurationSec: 2.5,
          },
          tracks: [
            { id: "n0", path: narPath, startSec: 2, durationSec: 2, gain: 1.0, duck: 0.3 },
          ],
        },
      });

      expect(res.sha256).toHaveLength(64);
      expect(res.bytes).toBeGreaterThan(48000 * 4 * 5); // >5s stereo 48kHz s16le
      expect(statSync(videoPath).size).toBeGreaterThan(1000);

      const probe = await runCmd([
        "ffprobe", "-v", "error",
        "-show_entries", "stream=codec_type,sample_rate,channels:format=duration",
        "-of", "compact=p=0",
        videoPath,
      ]);
      expect(probe).toContain("codec_type=video");
      expect(probe).toContain("codec_type=audio|sample_rate=48000|channels=2");
      const durMatch = /duration=([\d.]+)/.exec(probe);
      expect(durMatch).not.toBeNull();
      expect(Math.abs(Number(durMatch![1]) - 6.0)).toBeLessThan(0.05);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
