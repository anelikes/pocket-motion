/**
 * Single frame-range chunk renderer (`[start, end)`).
 *
 * Shared by both local multi-worker `renderParallel` (2C2G / multi-core CVM)
 * and stateless cloud chunk workers (e.g. 512MB SCF without headless Chrome).
 *
 * Folding from `0..start` ticks the WASM core (~0.035 ms/frame) without
 * rasterising or touching disk-backed footage/still layers; only frames in
 * `[start, end)` trigger `onFrameBoundary`, `source.read()`, optional hashing,
 * and raw RGBA piping to ffmpeg.
 */

import { WasmFrameSource, type WasmFrameSourceOptions } from "../runtime/frame-source.ts";
import { createEncodeSink, type EncodeSink, type OutputFormat } from "./encode.ts";
import { hashFrame, type FrameHash, type HashAlgorithm } from "./hash.ts";

export interface ChunkRenderOptions extends Omit<WasmFrameSourceOptions, "compositionId"> {
  readonly compositionId: string;
  /** First frame to rasterise (inclusive, 0 <= start < end <= durationFrames). */
  readonly start: number;
  /** Last frame to rasterise (exclusive). */
  readonly end: number;
  readonly outputPath?: string;
  readonly crf?: number;
  readonly preset?: string;
  readonly encoder?: string;
  readonly scaleTo?: readonly [width: number, height: number];
  readonly format?: Exclude<OutputFormat, "png-seq">;
  readonly alpha?: boolean;
  /** `"sha256"` (default), `"fast"`, or `"none"` (production zero-hash mode). */
  readonly hashAlgorithm?: HashAlgorithm;
  /** Called once after boot & audit, before folding. */
  readonly setup?: (source: WasmFrameSource) => void | Promise<void>;
  /** Called only for frames in `[start, end)` before `seekFrame(f)`. */
  readonly onFrameBoundary?: (frame: number) => void;
  /** Called after each rendered frame in `[start, end)`. */
  readonly onProgress?: (renderedInChunk: number, chunkTotal: number, frame: number) => void;
}

export interface ChunkRenderResult {
  readonly start: number;
  readonly end: number;
  readonly frames: number;
  readonly hashes: readonly FrameHash[];
  readonly outputPath?: string;
  readonly elapsedMs: number;
  readonly foldMs: number;
  readonly renderMs: number;
  readonly msPerFrame: number;
}

export async function renderChunk(options: ChunkRenderOptions): Promise<ChunkRenderResult> {
  const { start, end, durationFrames } = options;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > durationFrames) {
    throw new RangeError(
      `PocketJS Motion: invalid chunk range [${start}, ${end}) for durationFrames=${durationFrames}`,
    );
  }

  const started = performance.now();
  const source = await WasmFrameSource.create(options);
  source.audit();
  await options.setup?.(source);

  const hashAlgo = options.hashAlgorithm ?? "sha256";
  const skipHash = hashAlgo === "none";
  const physicalW = options.width * (options.renderScale ?? 1);
  const physicalH = options.height * (options.renderScale ?? 1);
  const sink: EncodeSink | null = options.outputPath
    ? createEncodeSink({
        width: physicalW,
        height: physicalH,
        fps: options.hz,
        outputPath: options.outputPath,
        crf: options.crf,
        preset: options.preset,
        encoder: options.encoder,
        scaleTo: options.scaleTo,
        format: options.format,
        alpha: options.alpha,
      })
    : null;

  const hashes: FrameHash[] = [];
  const chunkTotal = end - start;
  let foldEnd = started;
  let finished = false;
  try {
    // Fast-fold 0..start without rasterising or disk-bound frame callbacks.
    for (let f = 0; f < start; f++) {
      await source.seekFrame(f);
    }
    foldEnd = performance.now();

    for (let f = start; f < end; f++) {
      options.onFrameBoundary?.(f);
      await source.seekFrame(f);
      const rgba = source.read();
      if (!skipHash) hashes.push(hashFrame(rgba, hashAlgo));
      if (sink) await sink.write(rgba);
      options.onProgress?.(f - start + 1, chunkTotal, f);
    }
    if (sink) await sink.finish();
    finished = true;
  } finally {
    if (sink && !finished) await sink.abort();
    await source.dispose();
  }

  const ended = performance.now();
  const elapsedMs = ended - started;
  const foldMs = foldEnd - started;
  const renderMs = ended - foldEnd;
  return {
    start,
    end,
    frames: chunkTotal,
    hashes,
    outputPath: options.outputPath,
    elapsedMs,
    foldMs,
    renderMs,
    msPerFrame: elapsedMs / chunkTotal,
  };
}
