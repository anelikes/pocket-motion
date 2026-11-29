#!/usr/bin/env bun
/**
 * One worker of a frame-parallel render. Reads its job from stdin, folds to the
 * start of its range, rasterises and encodes its share via `renderChunk`, and
 * reports its frame hashes + timing on stdout.
 *
 * Supports pre-ingested `footageBinds` (FootageLayer) and `stillBinds`
 * (StillSlideLayer) so compositions with streaming video/image B-roll render
 * in parallel at constant RAM.
 */

import { FootageLayer } from "../footage/layer.ts";
import type { IngestManifest } from "../footage/ingest.ts";
import { StillSlideLayer, type StillSlideSpec } from "../footage/still-layer.ts";
import type { SidecarShutter } from "../manifest/sidecar.ts";
import { hardenedBootWorld } from "../runtime/boot.ts";
import { renderChunk } from "./chunk.ts";
import type { FrameHash, HashAlgorithm } from "./hash.ts";

export interface WorkerFootageBind {
  readonly manifest: IngestManifest;
  readonly rawPath: string;
  readonly nodePrefix: string;
  readonly startFrame: number;
  readonly endFrame: number;
  readonly sourceFrame: number;
  readonly linear?: boolean;
}

export interface WorkerStillBind {
  readonly nodeName: string;
  readonly width: number;
  readonly height: number;
  readonly linear?: boolean;
  readonly slides: readonly StillSlideSpec[];
}

interface Job {
  start: number;
  end: number;
  outputPath?: string;
  compositionId: string;
  bundlePath: string;
  pakPath?: string;
  width: number;
  height: number;
  hz: number;
  durationFrames: number;
  renderScale?: number;
  rasterDensity?: number;
  /** Each worker renders exposures for its own range; nothing is shared. */
  shutter: SidecarShutter | null;
  crf?: number;
  preset?: string;
  encoder?: string;
  scaleTo?: [number, number];
  hashAlgorithm?: HashAlgorithm;
  footageBinds?: readonly WorkerFootageBind[];
  stillBinds?: readonly WorkerStillBind[];
  /** Emit progress JSON lines to stderr every N frames when > 0. */
  progressEvery?: number;
}

const job = JSON.parse(await new Response(Bun.stdin.stream()).text()) as Job;
const footageBinds = job.footageBinds ?? [];
const stillBinds = job.stillBinds ?? [];
const needsTree = footageBinds.length > 0 || stillBinds.length > 0;

let scratchTree: unknown = null;
if (needsTree) {
  const scratch = await hardenedBootWorld({
    bundlePath: job.bundlePath,
    pakPath: job.pakPath,
    width: job.width,
    height: job.height,
    hz: job.hz,
    renderScale: job.renderScale,
    shutter: null,
  });
  scratchTree = scratch.getTree();
}

const activeFootage: Array<{ layer: FootageLayer; bind: WorkerFootageBind }> = [];
const activeStills: StillSlideLayer[] = [];

try {
  const report = await renderChunk({
    compositionId: job.compositionId,
    bundlePath: job.bundlePath,
    pakPath: job.pakPath,
    width: job.width,
    height: job.height,
    hz: job.hz,
    durationFrames: job.durationFrames,
    renderScale: job.renderScale,
    shutter: job.shutter,
    start: job.start,
    end: job.end,
    outputPath: job.outputPath,
    crf: job.crf,
    preset: job.preset,
    encoder: job.encoder,
    scaleTo: job.scaleTo,
    hashAlgorithm: job.hashAlgorithm,
    setup: needsTree
      ? async (source) => {
          await source.seekFrame(0);
          for (const bind of footageBinds) {
            const layer = await FootageLayer.create({
              manifest: bind.manifest,
              rawPath: bind.rawPath,
              nodePrefix: bind.nodePrefix,
              tree: scratchTree,
              ops: source.world.ops as never,
              linear: bind.linear,
            });
            activeFootage.push({ layer, bind });
          }
          for (const bind of stillBinds) {
            const layer = StillSlideLayer.create({
              nodeName: bind.nodeName,
              width: bind.width,
              height: bind.height,
              linear: bind.linear,
              slides: bind.slides,
              tree: scratchTree,
              ops: source.world.ops as never,
            });
            activeStills.push(layer);
          }
        }
      : undefined,
    onFrameBoundary: needsTree
      ? (frame) => {
          for (const { layer, bind } of activeFootage) {
            if (frame >= bind.startFrame && frame < bind.endFrame) {
              const srcFps = bind.manifest.fps > 0 ? bind.manifest.fps : job.hz;
              const clipFrames = Math.max(1, bind.manifest.frames || 1);
              const rel = Math.floor(((frame - bind.startFrame) * srcFps) / job.hz);
              layer.present((bind.sourceFrame + rel) % clipFrames);
            }
          }
          for (const still of activeStills) {
            still.present(frame);
          }
        }
      : undefined,
    onProgress:
      job.progressEvery && job.progressEvery > 0
        ? (done, total, frame) => {
            if (done === total || done % job.progressEvery! === 0) {
              process.stderr.write(
                `__PM_PROGRESS__${JSON.stringify({ start: job.start, end: job.end, done, total, frame })}\n`,
              );
            }
          }
        : undefined,
  });

  process.stdout.write(
    JSON.stringify({
      start: report.start,
      end: report.end,
      hashes: report.hashes as readonly FrameHash[],
      elapsedMs: report.elapsedMs,
    }),
  );
} finally {
  for (const { layer } of activeFootage) layer.close();
  for (const still of activeStills) still.close();
}
