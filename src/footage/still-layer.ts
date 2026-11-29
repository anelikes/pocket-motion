/**
 * Host-owned streaming still-image slide layer (`StillSlideLayer`).
 *
 * Solves the `.pak` / WASM linear-memory explosion for compositions with many
 * full-screen B-roll images (e.g. 50+ 1920×1080 slides = 400+ MiB if baked
 * statically into `.pak`). Instead, the composition declares a single
 * placeholder `<Image debugName="..." />`, and this host layer loads at most
 * ONE slide texture at a time on slide-window entry and frees it on exit —
 * holding WASM texture RAM at a constant ~8 MiB for 1080p regardless of how
 * many slides a video contains.
 *
 * Accepts either pre-decoded raw RGBA files (`*.rgba`, exact `width*height*4`
 * bytes, fastest) or PNG files (`*.png`, decoded via upstream's `decodePng`).
 */

import { readFileSync } from "node:fs";
import type { FootageOps } from "./layer.ts";
import { pocketjsRoot } from "../runtime/boot.ts";

interface TreeNode {
  i: number;
  n?: string;
  k?: TreeNode[];
}

const PSM_8888 = 3;
const IMG_FLAG_LINEAR = 1 << 1;

export interface StillSlideSpec {
  /** First composition frame displaying this slide (inclusive). */
  readonly startFrame: number;
  /** End composition frame (exclusive). */
  readonly endFrame: number;
  /** Absolute path to a `.rgba` (width*height*4) or `.png` file on disk. */
  readonly path: string;
}

export interface StillSlideLayerOptions {
  /** Exact `debugName` of the placeholder `<Image>` node in the composition. */
  readonly nodeName: string;
  /** Expected image width in pixels. */
  readonly width: number;
  /** Expected image height in pixels. */
  readonly height: number;
  /** Ordered, non-overlapping slide windows. */
  readonly slides: readonly StillSlideSpec[];
  /** Composition tree from a single `getTree()` after mount. */
  readonly tree: unknown;
  readonly ops: FootageOps;
  readonly linear?: boolean;
  readonly asHost?: <T>(fn: () => T) => T;
}

let cachedDecodePng: ((bytes: Uint8Array) => { width: number; height: number; rgba: Uint8Array }) | null = null;

function decodePngSync(bytes: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  if (!cachedDecodePng) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require(`${pocketjsRoot()}/framework/compiler/pak.ts`) as {
      decodePng: (b: Uint8Array) => { width: number; height: number; rgba: Uint8Array };
    };
    cachedDecodePng = mod.decodePng;
  }
  return cachedDecodePng(bytes);
}

export class StillSlideLayer {
  readonly #nodeId: number;
  readonly #width: number;
  readonly #height: number;
  readonly #slides: readonly StillSlideSpec[];
  readonly #ops: FootageOps;
  readonly #linear: boolean;
  readonly #asHost: <T>(fn: () => T) => T;
  #activeIndex = -1;
  #liveHandle = -1;
  #closed = false;

  private constructor(o: StillSlideLayerOptions, nodeId: number) {
    this.#nodeId = nodeId;
    this.#width = o.width;
    this.#height = o.height;
    this.#slides = [...o.slides].sort((a, b) => a.startFrame - b.startFrame);
    this.#ops = o.ops;
    this.#linear = o.linear === true;
    this.#asHost = o.asHost ?? ((fn) => fn());
  }

  static create(o: StillSlideLayerOptions): StillSlideLayer {
    const byName = new Map<string, number>();
    walk(o.tree as TreeNode | null, byName);
    const nodeId = byName.get(o.nodeName);
    if (nodeId === undefined) {
      throw new Error(
        `PocketJS Motion: StillSlideLayer could not find node with debugName ${JSON.stringify(o.nodeName)}`,
      );
    }
    if (o.linear && typeof o.ops.uploadTextureFlags !== "function") {
      throw new Error(
        "PocketJS Motion: StillSlideLayer linear sampling requires uploadTextureFlags (patches/0004)",
      );
    }
    return new StillSlideLayer(o, nodeId);
  }

  /** Index of the active slide at `frame`, or -1 if outside all windows. */
  slideIndexAt(frame: number): number {
    // Binary search over sorted non-overlapping [startFrame, endFrame) windows.
    let lo = 0;
    let hi = this.#slides.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.#slides[mid]!.startFrame <= frame) lo = mid + 1;
      else hi = mid;
    }
    const idx = lo - 1;
    if (idx < 0) return -1;
    const s = this.#slides[idx]!;
    return frame >= s.startFrame && frame < s.endFrame ? idx : -1;
  }

  /** Ensure the texture for `frame` is resident; no-op when staying on the same slide. */
  present(frame: number): void {
    if (this.#closed) {
      throw new Error("PocketJS Motion: StillSlideLayer.present after close");
    }
    const idx = this.slideIndexAt(frame);
    if (idx === this.#activeIndex && (idx === -1 || this.#liveHandle >= 0)) {
      return;
    }
    this.#asHost(() => {
      if (this.#liveHandle >= 0) {
        this.#ops.freeTexture?.(this.#liveHandle);
        this.#liveHandle = -1;
      }
      if (idx < 0) {
        this.#activeIndex = -1;
        return;
      }
      const slide = this.#slides[idx]!;
      const raw = new Uint8Array(readFileSync(slide.path));
      let rgba: Uint8Array;
      let w = this.#width;
      let h = this.#height;
      if (/\.png$/i.test(slide.path)) {
        const decoded = decodePngSync(raw);
        rgba = decoded.rgba;
        w = decoded.width;
        h = decoded.height;
      } else {
        const expected = this.#width * this.#height * 4;
        if (raw.byteLength !== expected) {
          throw new Error(
            `PocketJS Motion: StillSlideLayer raw file ${slide.path} is ${raw.byteLength} bytes, expected ${expected} (${this.#width}x${this.#height} RGBA)`,
          );
        }
        rgba = raw;
      }
      const handle = this.#linear
        ? this.#ops.uploadTextureFlags!(rgba, w, h, PSM_8888, IMG_FLAG_LINEAR)
        : this.#ops.uploadTexture(rgba, w, h, PSM_8888);
      if (handle < 0) {
        throw new Error(`PocketJS Motion: StillSlideLayer uploadTexture failed for ${slide.path} (${w}x${h})`);
      }
      this.#ops.setImage(this.#nodeId, handle);
      this.#liveHandle = handle;
      this.#activeIndex = idx;
    });
  }

  get activeSlide(): number {
    return this.#activeIndex;
  }

  get liveHandle(): number {
    return this.#liveHandle;
  }

  close(): void {
    if (this.#closed) return;
    if (this.#liveHandle >= 0) {
      this.#asHost(() => {
        this.#ops.freeTexture?.(this.#liveHandle);
      });
      this.#liveHandle = -1;
    }
    this.#activeIndex = -1;
    this.#closed = true;
  }

  [Symbol.dispose](): void {
    this.close();
  }
}

function walk(node: TreeNode | null | undefined, out: Map<string, number>): void {
  if (!node || typeof node !== "object") return;
  if (typeof node.n === "string") out.set(node.n, node.i);
  for (const child of node.k ?? []) walk(child, out);
}
