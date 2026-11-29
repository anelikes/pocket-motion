/**
 * Color Emoji detection & inline PNG sprite splitting for PocketJS compositions.
 *
 * PocketJS font atlases store 8-bit grayscale coverage (monochrome outlines)
 * and CJK fonts like Noto Sans SC do not cover color Emoji. User-authored
 * titles, tier labels, and subtitles frequently contain Emoji (`🔥`, `🏆`,
 * `😂`, `👍🏻`, `🇨🇳`, `1️⃣`).
 *
 * Rather than rendering tofu (`□`), generators split text by Unicode grapheme
 * clusters (`Intl.Segmenter`) into alternating `<Text>` runs and inline
 * `<Image>` Emoji PNG nodes backed by a local Twemoji/OpenMoji PNG directory.
 */

import { copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";

export type RichTextRun =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "emoji"; readonly grapheme: string; readonly code: string };

const GRAPHEME_SEGMENTER = new Intl.Segmenter("zh", { granularity: "grapheme" });
const EMOJI_RE = /\p{Extended_Pictographic}|\p{Regional_Indicator}|[0-9#*]\uFE0F?\u20E3/u;

/** True when a single grapheme cluster represents a color Emoji sequence. */
export function isEmojiGrapheme(grapheme: string): boolean {
  return EMOJI_RE.test(grapheme);
}

/**
 * Convert an Emoji grapheme cluster to its canonical Twemoji lowercase hex
 * filename stem (e.g. `"🔥"` -> `"1f525"`, `"❤️"` -> `"2764"`,
 * `"👨‍👩‍👧‍👦"` -> `"1f468-200d-1f469-200d-1f467-200d-1f466"`).
 *
 * Follows Twemoji convention: drop U+FE0F (VS16) unless the sequence contains
 * U+200D (ZWJ), where Twemoji preserves internal VS16 selectors.
 */
export function emojiToTwemojiCode(grapheme: string): string {
  const cps: number[] = [];
  for (const ch of grapheme) {
    cps.push(ch.codePointAt(0)!);
  }
  const hasZwj = cps.includes(0x200d);
  const filtered = hasZwj ? cps : cps.filter((cp) => cp !== 0xfe0f);
  return filtered.map((cp) => cp.toString(16)).join("-");
}

/** Split `input` into merged text runs and individual Emoji grapheme runs. */
export function splitEmojiRuns(input: string): RichTextRun[] {
  if (!input) return [];
  const runs: RichTextRun[] = [];
  let textBuf = "";
  const flush = () => {
    if (textBuf.length > 0) {
      runs.push({ kind: "text", text: textBuf });
      textBuf = "";
    }
  };
  for (const { segment } of GRAPHEME_SEGMENTER.segment(input)) {
    if (isEmojiGrapheme(segment)) {
      flush();
      runs.push({
        kind: "emoji",
        grapheme: segment,
        code: emojiToTwemojiCode(segment),
      });
    } else {
      textBuf += segment;
    }
  }
  flush();
  return runs;
}

/** True when `input` contains at least one color Emoji grapheme cluster. */
export function containsEmoji(input: string): boolean {
  return EMOJI_RE.test(input);
}

/**
 * Look up an Emoji PNG in `emojiDir` and stage it into `compositionDir` as
 * `emoji_<code>.png` so PocketJS's build packs it into `.pak`.
 *
 * Returns the composition-relative PNG filename (`emoji_<code>.png`), or `null`
 * if no matching PNG exists in `emojiDir`.
 */
export function stageEmojiAsset(
  code: string,
  emojiDir: string | undefined,
  compositionDir: string,
): string | null {
  if (!emojiDir) return null;
  const candidates = [code, code.replace(/-fe0f/g, "")];
  for (const stem of candidates) {
    const src = join(emojiDir, `${stem}.png`);
    if (existsSync(src)) {
      const assetName = `emoji_${stem.replace(/[^a-z0-9_-]/gi, "_")}.png`;
      const dest = join(compositionDir, assetName);
      if (!existsSync(dest)) {
        copyFileSync(src, dest);
      }
      return assetName;
    }
  }
  return null;
}

export interface RenderRichTextOptions {
  readonly text: string;
  /** Tailwind class string applied to `<Text>` runs. */
  readonly textClass: string;
  /** Rendered square pixel size for inline Emoji `<Image>` nodes. */
  readonly emojiSizePx: number;
  /** Optional directory containing Twemoji-named `<hex>.png` files. */
  readonly emojiDir?: string;
  /** Composition directory where used Emoji PNGs are staged. */
  readonly compositionDir?: string;
  /** Extra Tailwind classes for the outer flex-row wrapper when Emoji are present. */
  readonly rowClass?: string;
  /** How to handle an Emoji whose PNG is not found in `emojiDir` (default `"omit"` to avoid tofu). */
  readonly onMissingEmoji?: "omit" | "keep-text";
}

/**
 * Render a single-line string into PocketJS JSX.
 *
 * Fast path: if the string contains no Emoji, emits a single `<Text>` node
 * with zero extra wrapper overhead. When Emoji are present, emits a
 * `flex-row items-center` container with `<Text>` runs and inline `<Image>`
 * Emoji sprites.
 */
export function renderRichTextJsx(options: RenderRichTextOptions): string {
  const { text, textClass, emojiSizePx, emojiDir, compositionDir, rowClass, onMissingEmoji = "omit" } = options;
  if (!containsEmoji(text)) {
    return `<Text class="${textClass}">{${JSON.stringify(text)}}</Text>`;
  }
  const runs = splitEmojiRuns(text);
  const children: string[] = [];
  const gapPx = Math.max(1, Math.round(emojiSizePx * 0.06));
  const size = Math.max(1, Math.round(emojiSizePx));
  for (const run of runs) {
    if (run.kind === "text") {
      children.push(`<Text class="${textClass}">{${JSON.stringify(run.text)}}</Text>`);
    } else {
      const asset = compositionDir ? stageEmojiAsset(run.code, emojiDir, compositionDir) : null;
      if (asset) {
        children.push(`<Image class="w-[${size}px] h-[${size}px]" src="${asset}" />`);
      } else if (onMissingEmoji === "keep-text") {
        children.push(`<Text class="${textClass}">{${JSON.stringify(run.grapheme)}}</Text>`);
      }
    }
  }
  if (children.length === 0) {
    return `<Text class="${textClass}">{""}</Text>`;
  }
  if (children.length === 1) {
    return children[0]!;
  }
  const cls = ["flex-row items-center", `gap-[${gapPx}px]`, rowClass].filter(Boolean).join(" ");
  return `<View class="${cls}">${children.join("")}</View>`;
}
