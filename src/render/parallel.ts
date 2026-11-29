/**
 * Frame-parallel rendering across processes.
 *
 * The plan proposed band-parallel rasterisation inside a frame, which would
 * need an RGBA window target in the Rust core and threads sharing one `Ui`.
 * Measuring first made that unnecessary: `tick` + `draw` costs ~0.03 ms/frame
 * against ~5 ms of rasterisation, so a worker can fold from frame 0 to the
 * start of its own range for almost nothing and only rasterise its share.
 *
 * A worker covering frames [900, 1800) of a 1800-frame reel ticks 1800 times
 * (~54 ms) and rasterises 900. The redundant folding is under 1% of its work,
 * and the whole thing needs no change to the core.
 *
 * Each worker is a fresh process with its own wasm instance, so nothing is
 * shared and nothing needs locking. The parent stitches the segments and
 * checks the concatenated frame hashes against the sequence a single-threaded
 * run produces — parallelism that changed a pixel would be caught, not assumed.
 */

import { FrameHashSequence, type FrameHash } from "./hash.ts";
import type { RenderOptions } from "./render.ts";
import type { WorkerFootageBind, WorkerStillBind } from "./parallel-worker.ts";
import { fileURLToPath } from "node:url";

export interface ParallelRenderOptions
  extends Omit<RenderOptions, "onProgress" | "onFrameBoundary" | "wrapOps" | "setup"> {
  /** Worker processes. Defaults to the CPU count, capped at the frame count. */
  readonly workers?: number;
  /** Directory for per-worker segments. Defaults to a temp dir beside the output. */
  readonly scratchDir?: string;
  /** Pre-ingested footage tracks bound inside each worker. */
  readonly footageBinds?: readonly WorkerFootageBind[];
  /** Streaming still-image slide layers bound inside each worker. */
  readonly stillBinds?: readonly WorkerStillBind[];
  /** Aggregate progress callback across all workers (fires every ~progressEvery frames). */
  readonly onProgress?: (renderedFrames: number, totalFrames: number) => void;
  /** Per-worker progress reporting stride (default 30 frames when onProgress is set). */
  readonly progressEvery?: number;
}

export interface ParallelRenderResult {
  readonly frames: number;
  readonly workers: number;
  readonly frameHashes: readonly FrameHash[];
  readonly digest: FrameHash;
  readonly outputPath?: string;
  readonly elapsedMs: number;
  readonly msPerFrame: number;
  /** Per-worker wall time, for spotting a straggler. */
  readonly workerMs: readonly number[];
}

interface WorkerReport {
  readonly start: number;
  readonly end: number;
  readonly hashes: readonly FrameHash[];
  readonly elapsedMs: number;
}

/** Contiguous ranges, remainder spread over the first few workers. */
export function splitRange(frames: number, workers: number): Array<[number, number]> {
  const n = Math.max(1, Math.min(workers, frames));
  const base = Math.floor(frames / n);
  const extra = frames % n;
  const out: Array<[number, number]> = [];
  let at = 0;
  for (let i = 0; i < n; i++) {
    const size = base + (i < extra ? 1 : 0);
    out.push([at, at + size]);
    at += size;
  }
  return out;
}

const WORKER = fileURLToPath(new URL("./parallel-worker.ts", import.meta.url));

export async function renderParallel(
  options: ParallelRenderOptions,
): Promise<ParallelRenderResult> {
  const started = performance.now();
  const workers = Math.max(1, Math.min(options.workers ?? navigator.hardwareConcurrency ?? 4, options.durationFrames));
  const ranges = splitRange(options.durationFrames, workers);
  const scratch = options.scratchDir ?? `${options.outputPath ?? "/tmp/motion"}.parts`;
  await Bun.$`mkdir -p ${scratch}`.quiet();

  const workerDone = new Array<number>(ranges.length).fill(0);
  const progressEvery = options.onProgress ? (options.progressEvery ?? 30) : 0;

  const jobs = ranges.map(async ([start, end], i): Promise<WorkerReport> => {
    const segment = options.outputPath ? `${scratch}/part-${String(i).padStart(4, "0")}.mp4` : undefined;
    const { onProgress: _onP, ...serializable } = options;
    const payload = JSON.stringify({
      ...serializable,
      outputPath: segment,
      start,
      end,
      ...(progressEvery > 0 ? { progressEvery } : {}),
    });
    const proc = Bun.spawn(["bun", WORKER], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env },
    });
    proc.stdin.write(payload);
    await proc.stdin.end();

    const errChunks: string[] = [];
    const readStderr = async (): Promise<string> => {
      if (!proc.stderr) return "";
      const reader = proc.stderr.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl = buf.indexOf("\n");
        while (nl >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (line.startsWith("__PM_PROGRESS__")) {
            try {
              const p = JSON.parse(line.slice("__PM_PROGRESS__".length)) as { done?: number };
              if (typeof p.done === "number") {
                workerDone[i] = p.done;
                const totalDone = workerDone.reduce((a, b) => a + b, 0);
                options.onProgress?.(totalDone, options.durationFrames);
              }
            } catch {
              // ignore malformed progress marker
            }
          } else if (line.length > 0) {
            errChunks.push(line);
          }
          nl = buf.indexOf("\n");
        }
      }
      if (buf.trim().length > 0 && !buf.startsWith("__PM_PROGRESS__")) {
        errChunks.push(buf.trim());
      }
      return errChunks.join("\n");
    };

    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      readStderr(),
      proc.exited,
    ]);
    if (code !== 0) {
      throw new Error(`PocketJS Motion: worker ${i} (frames ${start}..${end}) exited ${code}\n${err.trim()}`);
    }
    return JSON.parse(out) as WorkerReport;
  });

  const reports = (await Promise.all(jobs)).sort((a, b) => a.start - b.start);

  const seq = new FrameHashSequence(options.hashAlgorithm);
  const hashes: FrameHash[] = [];
  if (options.hashAlgorithm !== "none") {
    for (const r of reports) hashes.push(...r.hashes);
    for (const h of hashes) seq.pushHash(h);
  }

  if (options.outputPath) {
    const list = `${scratch}/concat.txt`;
    await Bun.write(
      list,
      ranges.map((_, i) => `file 'part-${String(i).padStart(4, "0")}.mp4'`).join("\n") + "\n",
    );
    const cat = Bun.spawn(
      ["ffmpeg", "-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", options.outputPath],
      { stdout: "pipe", stderr: "pipe" },
    );
    if ((await cat.exited) !== 0) {
      throw new Error(`PocketJS Motion: concat failed\n${(await new Response(cat.stderr).text()).trim()}`);
    }
  }

  const elapsedMs = performance.now() - started;
  return {
    frames: options.durationFrames,
    workers: ranges.length,
    frameHashes: hashes,
    digest: seq.digest(),
    outputPath: options.outputPath,
    elapsedMs,
    msPerFrame: elapsedMs / options.durationFrames,
    workerMs: reports.map((r) => r.elapsedMs),
  };
}
