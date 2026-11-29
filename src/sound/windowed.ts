/**
 * O(T) lossless 120s-windowed `.flac` audio mixer for long / many-track films.
 *
 * A single ffmpeg `amix` filter over 100-300 narration/SFX tracks across a
 * 10-60 minute timeline scales as O(N * T) in CPU and open file descriptors.
 * This module splits the timeline into independent `windowSec` (default 120s)
 * windows, mixes only tracks overlapping each window into lossless 48 kHz
 * stereo `.flac` segments in parallel, and concatenates them losslessly into a
 * single final AAC encode + video copy pass (`-movflags +faststart`).
 *
 * Zero AAC priming-sample boundary drift; exact looping BGM phase continuity
 * across windows; exact fade-in, fade-out, and narration ducking envelopes.
 */

import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ffmpegVersion } from "../footage/ingest.ts";
import type { SidecarSound, SoundBed } from "../manifest/sidecar.ts";
import {
  bedVolumeExpression,
  formatFilterNumber,
  framesToMs,
  type DuckWindow,
} from "./mix.ts";
import { hashDecodedAudio, soundManifestPath, type MuxResult } from "./mux.ts";
import type { ResolvedSoundElement } from "./resolve.ts";

export const DEFAULT_WINDOW_SEC = 120;
export const WINDOWED_TRACK_THRESHOLD = 16;
export const WINDOWED_DURATION_THRESHOLD_SEC = 180;

export interface WindowedBedSpec extends SoundBed {
  /** Loop the bed seamlessly across the full duration (default false). */
  readonly loop?: boolean;
}

export interface WindowedTrackSpec {
  readonly id: string;
  readonly path: string;
  readonly startSec: number;
  readonly durationSec: number;
  readonly gain: number;
  /** Optional duck factor applied to the bed while this track plays (1 = no duck). */
  readonly duck?: number;
}

export interface WindowedAudioInput {
  readonly durationSec: number;
  readonly bed?: {
    readonly spec: WindowedBedSpec;
    readonly path: string;
    readonly sourceDurationSec: number;
  };
  readonly tracks: readonly WindowedTrackSpec[];
}

export interface WindowPlan {
  readonly index: number;
  readonly startSec: number;
  readonly endSec: number;
  readonly durationSec: number;
  readonly overlappingTracks: readonly WindowedTrackSpec[];
  readonly duckWindows: readonly DuckWindow[];
}

/** Decide whether a SidecarSound should route through the windowed FLAC mixer. */
export function shouldUseWindowedMix(
  sound: SidecarSound,
  durationSec: number,
  options?: { trackThreshold?: number; durationThresholdSec?: number },
): boolean {
  const trackCount =
    (sound.bed ? 1 : 0) +
    sound.narration.length +
    sound.dialogue.length +
    sound.cues.length;
  const maxTracks = options?.trackThreshold ?? WINDOWED_TRACK_THRESHOLD;
  const maxDur = options?.durationThresholdSec ?? WINDOWED_DURATION_THRESHOLD_SEC;
  return trackCount > maxTracks || durationSec > maxDur;
}

/** Convert pocket-motion's SidecarSound + probed ResolvedSoundElement[] into WindowedAudioInput. */
export function fromSidecarSound(
  sound: SidecarSound,
  probed: readonly ResolvedSoundElement[],
  fps: number,
  durationFrames: number,
  options?: { bedLoop?: boolean },
): WindowedAudioInput {
  const byPtr = new Map(probed.map((el) => [el.pointer, el]));
  const durationSec = framesToMs(durationFrames, fps) / 1000;
  const tracks: WindowedTrackSpec[] = [];

  let bed: WindowedAudioInput["bed"];
  if (sound.bed) {
    const el = byPtr.get("/sound/bed/src");
    if (!el || !el.path || el.durationSec === undefined) {
      throw new Error("PocketJS Motion: windowed mix requires probed bed path and duration");
    }
    bed = {
      spec: { ...sound.bed, loop: options?.bedLoop === true },
      path: el.path,
      sourceDurationSec: el.durationSec,
    };
  }

  for (let i = 0; i < sound.narration.length; i++) {
    const line = sound.narration[i]!;
    const el = byPtr.get(`/sound/narration/${i}/src`);
    if (!el || !el.path || el.durationSec === undefined) {
      throw new Error(`PocketJS Motion: windowed mix requires probed narration ${JSON.stringify(line.id)}`);
    }
    tracks.push({
      id: line.id,
      path: el.path,
      startSec: framesToMs(line.startFrame, fps) / 1000,
      durationSec: el.durationSec,
      gain: line.gain,
      duck: line.duck,
    });
  }

  for (let i = 0; i < sound.dialogue.length; i++) {
    const line = sound.dialogue[i]!;
    const el = byPtr.get(`/sound/dialogue/${i}/src`);
    if (!el || !el.path || el.durationSec === undefined || el.compositionFrame === undefined) {
      throw new Error(`PocketJS Motion: windowed mix requires probed dialogue ${JSON.stringify(line.id)}`);
    }
    tracks.push({
      id: line.id,
      path: el.path,
      startSec: framesToMs(el.compositionFrame, fps) / 1000,
      durationSec: el.durationSec,
      gain: line.gain,
    });
  }

  for (let i = 0; i < sound.cues.length; i++) {
    const cue = sound.cues[i]!;
    const el = byPtr.get(`/sound/cues/${i}/src`);
    if (!el || !el.path || el.durationSec === undefined) {
      throw new Error(`PocketJS Motion: windowed mix requires probed cue ${JSON.stringify(cue.id)}`);
    }
    tracks.push({
      id: cue.id,
      path: el.path,
      startSec: framesToMs(cue.atFrame, fps) / 1000,
      durationSec: el.durationSec,
      gain: cue.gain,
    });
  }

  return { durationSec, bed, tracks };
}

/** Partition the timeline into `[startSec, endSec)` windows and assign overlapping tracks & clipped duck envelopes. */
export function buildWindowPlans(
  input: WindowedAudioInput,
  windowSec = DEFAULT_WINDOW_SEC,
): WindowPlan[] {
  if (!(input.durationSec > 0) || !Number.isFinite(input.durationSec)) {
    throw new Error(`PocketJS Motion: invalid audio durationSec ${input.durationSec}`);
  }
  if (!(windowSec > 0) || !Number.isFinite(windowSec)) {
    throw new Error(`PocketJS Motion: invalid windowSec ${windowSec}`);
  }
  const plans: WindowPlan[] = [];
  const count = Math.max(1, Math.ceil(input.durationSec / windowSec));
  for (let i = 0; i < count; i++) {
    const startSec = i * windowSec;
    const endSec = Math.min(input.durationSec, (i + 1) * windowSec);
    const durationSec = endSec - startSec;
    if (durationSec <= 1e-6) continue;

    const overlappingTracks: WindowedTrackSpec[] = [];
    const duckWindows: DuckWindow[] = [];
    for (const tr of input.tracks) {
      const trEnd = tr.startSec + tr.durationSec;
      if (trEnd <= startSec + 1e-6 || tr.startSec >= endSec - 1e-6) continue;
      overlappingTracks.push(tr);
      if (tr.duck !== undefined && tr.duck !== 1) {
        const localStart = Math.max(0, tr.startSec - startSec);
        const localEnd = Math.min(durationSec, trEnd - startSec);
        if (localEnd > localStart) {
          duckWindows.push({ startSec: localStart, endSec: localEnd, duck: tr.duck });
        }
      }
    }
    plans.push({
      index: i,
      startSec,
      endSec,
      durationSec,
      overlappingTracks,
      duckWindows,
    });
  }
  return plans;
}

/**
 * Build the ffmpeg argv that renders one window into a lossless 48 kHz stereo
 * `.flac` file of exact length `plan.durationSec`.
 */
export function buildWindowFfmpegArgs(
  input: WindowedAudioInput,
  plan: WindowPlan,
  outFlacPath: string,
): string[] {
  const args = ["ffmpeg", "-y", "-v", "error", "-fflags", "+bitexact"];
  const filters: string[] = [];
  const mixInputs: string[] = [];

  // Input 0: exact-duration 48 kHz stereo silence base so silent windows or
  // track gaps stay sample-exact.
  args.push(
    "-f",
    "lavfi",
    "-t",
    formatFilterNumber(plan.durationSec),
    "-i",
    "anullsrc=channel_layout=stereo:sample_rate=48000",
  );
  mixInputs.push("[0:a]");
  let nextIdx = 1;

  // Optional bed track
  if (input.bed && input.bed.sourceDurationSec > 0) {
    const { spec, path, sourceDurationSec } = input.bed;
    const bedAbsPos = spec.startAt + plan.startSec;
    const coversWindow = spec.loop === true || bedAbsPos < sourceDurationSec - 1e-6;
    if (coversWindow) {
      if (spec.loop) {
        const phase = ((bedAbsPos % sourceDurationSec) + sourceDurationSec) % sourceDurationSec;
        args.push("-stream_loop", "-1", "-ss", formatFilterNumber(phase), "-i", path);
      } else {
        args.push("-ss", formatFilterNumber(bedAbsPos), "-i", path);
      }
      const bedDur = spec.loop
        ? plan.durationSec
        : Math.min(plan.durationSec, Math.max(0, sourceDurationSec - bedAbsPos));

      const chain: string[] = [
        "aformat=sample_rates=48000:channel_layouts=stereo",
        `atrim=start=0:duration=${formatFilterNumber(bedDur)}`,
        "asetpts=PTS-STARTPTS",
      ];

      // Base gain + clipped ducking envelope
      if (plan.duckWindows.length > 0) {
        const expr = bedVolumeExpression(spec.gain, plan.duckWindows).replace(/,/g, "\\,");
        chain.push(`volume=volume='${expr}':eval=frame`);
      } else {
        chain.push(`volume=${formatFilterNumber(spec.gain)}`);
      }

      // Clipped linear fade-in (when window overlaps [0, fadeInSec))
      const fadeInSec = spec.fadeInMs / 1000;
      if (fadeInSec > 0 && plan.startSec < fadeInSec) {
        const fiEnd = Math.min(bedDur, fadeInSec - plan.startSec);
        if (plan.startSec === 0 && fiEnd >= fadeInSec - 1e-6) {
          chain.push(`afade=t=in:st=0:d=${formatFilterNumber(fadeInSec)}`);
        } else {
          // Exact partial ramp across a window boundary
          const startRatio = plan.startSec / fadeInSec;
          const rampExpr = `if(lt(t,${formatFilterNumber(fiEnd)}),${formatFilterNumber(startRatio)}+t/${formatFilterNumber(fadeInSec)},1)`;
          chain.push(`volume=volume='${rampExpr.replace(/,/g, "\\,")}':eval=frame`);
        }
      }

      // Clipped linear fade-out (when window overlaps [totalDur - fadeOutSec, totalDur))
      const fadeOutSec = spec.fadeOutMs / 1000;
      const fadeOutStartGlobal = Math.max(0, input.durationSec - fadeOutSec);
      if (fadeOutSec > 0 && plan.endSec > fadeOutStartGlobal) {
        const foLocalStart = fadeOutStartGlobal - plan.startSec;
        if (foLocalStart >= 0) {
          chain.push(
            `afade=t=out:st=${formatFilterNumber(foLocalStart)}:d=${formatFilterNumber(fadeOutSec)}`,
          );
        } else {
          const elapsedInFade = -foLocalStart;
          const rampExpr = `max(0,1-(${formatFilterNumber(elapsedInFade)}+t)/${formatFilterNumber(fadeOutSec)})`;
          chain.push(`volume=volume='${rampExpr.replace(/,/g, "\\,")}':eval=frame`);
        }
      }

      filters.push(`[${nextIdx}:a]${chain.join(",")}[bed]`);
      mixInputs.push("[bed]");
      nextIdx++;
    }
  }

  // Overlapping narration / dialogue / cue tracks
  for (let i = 0; i < plan.overlappingTracks.length; i++) {
    const tr = plan.overlappingTracks[i]!;
    const trimStart = Math.max(0, plan.startSec - tr.startSec);
    const localStart = Math.max(0, tr.startSec - plan.startSec);
    const maxPlayable = Math.max(0, plan.durationSec - localStart);
    const trimDur = Math.min(Math.max(0, tr.durationSec - trimStart), maxPlayable);
    if (trimDur <= 1e-6) continue;

    args.push("-i", tr.path);
    const chain: string[] = [
      "aformat=sample_rates=48000:channel_layouts=stereo",
      `atrim=start=${formatFilterNumber(trimStart)}:duration=${formatFilterNumber(trimDur)}`,
      "asetpts=PTS-STARTPTS",
      `volume=${formatFilterNumber(tr.gain)}`,
    ];
    const delayMs = Math.round(localStart * 1000);
    if (delayMs > 0) {
      chain.push(`adelay=${delayMs}|${delayMs}`);
    }
    const label = `[t${i}]`;
    filters.push(`[${nextIdx}:a]${chain.join(",")}${label}`);
    mixInputs.push(label);
    nextIdx++;
  }

  if (mixInputs.length === 1) {
    filters.push(`[0:a]anull[outa]`);
  } else {
    filters.push(
      `${mixInputs.join("")}amix=inputs=${mixInputs.length}:duration=first:normalize=0:dropout_transition=0,` +
        `atrim=start=0:duration=${formatFilterNumber(plan.durationSec)},asetpts=PTS-STARTPTS[outa]`,
    );
  }

  args.push(
    "-filter_complex",
    filters.join(";"),
    "-map",
    "[outa]",
    "-c:a",
    "flac",
    "-ar",
    "48000",
    "-ac",
    "2",
    outFlacPath,
  );
  return args;
}

async function runFfmpeg(args: readonly string[], label: string): Promise<void> {
  const proc = Bun.spawn([...args], { stdout: "pipe", stderr: "pipe" });
  const err = await new Response(proc.stderr).text();
  const code = await proc.exited;
  if (code !== 0) {
    throw new Error(
      `PocketJS Motion: ${label} exited ${code}${err.trim() ? `\n${err.trim()}` : ""}`,
    );
  }
}

/**
 * Render all windows in parallel (bounded concurrency) to lossless `.flac`,
 * concatenate losslessly, encode AAC 192k once, and mux under `videoPath`.
 */
export async function muxSoundWindowed(options: {
  readonly videoPath: string;
  readonly outputPath: string;
  readonly input: WindowedAudioInput;
  readonly windowSec?: number;
  readonly concurrency?: number;
  /** Skip decoding the final AAC to PCM for sha256 (faster in production). */
  readonly skipAudioHash?: boolean;
}): Promise<MuxResult> {
  const windowSec = options.windowSec ?? DEFAULT_WINDOW_SEC;
  const concurrency = Math.max(1, options.concurrency ?? 2);
  const plans = buildWindowPlans(options.input, windowSec);
  const workDir = await mkdtemp(join(tmpdir(), "pm-win-audio-"));

  try {
    await mkdir(workDir, { recursive: true });
    const flacPaths = plans.map((p) => join(workDir, `win-${String(p.index).padStart(4, "0")}.flac`));

    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, plans.length) }, async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= plans.length) return;
        const plan = plans[idx]!;
        const args = buildWindowFfmpegArgs(options.input, plan, flacPaths[idx]!);
        await runFfmpeg(args, `windowed-audio[${plan.index}]`);
      }
    });
    await Promise.all(workers);

    const concatListPath = join(workDir, "concat.txt");
    const listText = flacPaths
      .map((p) => `file '${p.replace(/'/g, "'\\''")}'`)
      .join("\n") + "\n";
    await Bun.write(concatListPath, listText);

    const tmpOut = `${options.outputPath}.mixing.mp4`;
    await runFfmpeg(
      [
        "ffmpeg",
        "-y",
        "-v",
        "error",
        "-fflags",
        "+bitexact",
        "-i",
        options.videoPath,
        "-f",
        "concat",
        "-safe",
        "0",
        "-i",
        concatListPath,
        "-map",
        "0:v:0",
        "-map",
        "1:a:0",
        "-c:v",
        "copy",
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        "-ar",
        "48000",
        "-ac",
        "2",
        "-t",
        formatFilterNumber(options.input.durationSec),
        "-movflags",
        "+faststart",
        tmpOut,
      ],
      "windowed-audio-mux",
    );
    await rename(tmpOut, options.outputPath);

    const hashed = options.skipAudioHash
      ? { sha256: "", bytes: 0 }
      : await hashDecodedAudio(options.outputPath);
    const manifest = {
      sha256: hashed.sha256,
      bytes: hashed.bytes,
      ffmpeg: await ffmpegVersion(),
    };
    const manifestPath = soundManifestPath(options.outputPath);
    await Bun.write(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    return {
      ...manifest,
      outputPath: options.outputPath,
      manifestPath,
    };
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}
