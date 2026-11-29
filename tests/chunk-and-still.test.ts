import { describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StillSlideLayer } from "../src/footage/still-layer.ts";
import { FrameHashSequence, hashFrame } from "../src/render/hash.ts";

describe("hashAlgorithm: none", () => {
  test("skips frame hashing and holds zero frame hashes in memory", () => {
    const buf = new Uint8Array(1024);
    expect(hashFrame(buf, "none")).toBe("");
    const seq = new FrameHashSequence("none");
    for (let i = 0; i < 100; i++) {
      expect(seq.push(buf)).toBe("");
    }
    expect(seq.frames).toHaveLength(0);
    expect(seq.digest()).toBe("");
  });
});

describe("StillSlideLayer", () => {
  test("uploads at most one texture at a time, skips redundant uploads inside a slide, and frees on exit", () => {
    const dir = join(tmpdir(), `pm-still-test-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    try {
      const s0 = join(dir, "s0.rgba");
      const s1 = join(dir, "s1.rgba");
      writeFileSync(s0, new Uint8Array(4 * 4 * 4).fill(10));
      writeFileSync(s1, new Uint8Array(4 * 4 * 4).fill(200));

      const uploaded: number[] = [];
      const freed: number[] = [];
      const bound: Array<[number, number]> = [];
      let nextHandle = 100;

      const layer = StillSlideLayer.create({
        nodeName: "broll-still",
        width: 4,
        height: 4,
        slides: [
          { startFrame: 10, endFrame: 20, path: s0 },
          { startFrame: 30, endFrame: 40, path: s1 },
        ],
        tree: { i: 1, k: [{ i: 7, n: "broll-still" }] },
        ops: {
          uploadTexture: (_buf, w, h) => {
            expect(w).toBe(4);
            expect(h).toBe(4);
            const hnd = nextHandle++;
            uploaded.push(hnd);
            return hnd;
          },
          setImage: (id, tex) => bound.push([id, tex]),
          freeTexture: (hnd) => freed.push(hnd),
        },
      });

      // Before first slide -> no upload
      layer.present(0);
      layer.present(9);
      expect(uploaded).toEqual([]);
      expect(layer.activeSlide).toBe(-1);

      // Enter slide 0 -> exactly 1 upload, subsequent frames inside slide 0 are no-ops
      layer.present(10);
      layer.present(11);
      layer.present(19);
      expect(uploaded).toEqual([100]);
      expect(bound).toEqual([[7, 100]]);
      expect(freed).toEqual([]);

      // Gap between slides -> frees slide 0 immediately
      layer.present(20);
      layer.present(25);
      expect(freed).toEqual([100]);
      expect(layer.activeSlide).toBe(-1);
      expect(layer.liveHandle).toBe(-1);

      // Enter slide 1 -> uploads slide 1
      layer.present(30);
      layer.present(35);
      expect(uploaded).toEqual([100, 101]);
      expect(bound).toEqual([
        [7, 100],
        [7, 101],
      ]);

      // Close frees live texture
      layer.close();
      expect(freed).toEqual([100, 101]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
