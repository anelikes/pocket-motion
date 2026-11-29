import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  containsEmoji,
  emojiToTwemojiCode,
  renderRichTextJsx,
  splitEmojiRuns,
} from "../src/text/emoji.ts";

describe("color Emoji grapheme splitter", () => {
  test("detects plain CJK/Latin strings without false positives", () => {
    expect(containsEmoji("葬送的芙莉莲 Steins;Gate 123")).toBe(false);
    expect(splitEmojiRuns("葬送的芙莉莲")).toEqual([{ kind: "text", text: "葬送的芙莉莲" }]);
  });

  test("splits mixed Chinese, ASCII, ZWJ, skin-tone, flag, and keycap Emoji", () => {
    const runs = splitEmojiRuns("TOP1 🏆 葬送的芙莉莲🔥👍🏻 1️⃣ 🇨🇳");
    expect(runs).toEqual([
      { kind: "text", text: "TOP1 " },
      { kind: "emoji", grapheme: "🏆", code: "1f3c6" },
      { kind: "text", text: " 葬送的芙莉莲" },
      { kind: "emoji", grapheme: "🔥", code: "1f525" },
      { kind: "emoji", grapheme: "👍🏻", code: "1f44d-1f3fb" },
      { kind: "text", text: " " },
      { kind: "emoji", grapheme: "1️⃣", code: "31-20e3" },
      { kind: "text", text: " " },
      { kind: "emoji", grapheme: "🇨🇳", code: "1f1e8-1f1f3" },
    ]);
  });

  test("emojiToTwemojiCode strips VS16 outside ZWJ and keeps ZWJ sequences intact", () => {
    expect(emojiToTwemojiCode("❤️")).toBe("2764");
    expect(emojiToTwemojiCode("🔥")).toBe("1f525");
    expect(emojiToTwemojiCode("👨‍👩‍👧‍👦")).toBe("1f468-200d-1f469-200d-1f467-200d-1f466");
  });

  test("renderRichTextJsx uses single <Text> fast-path when no emoji and stages PNGs when present", () => {
    const fast = renderRichTextJsx({
      text: "纯中文标题",
      textClass: "font-bold text-[32px] text-white",
      emojiSizePx: 32,
    });
    expect(fast).toBe(`<Text class="font-bold text-[32px] text-white">{"纯中文标题"}</Text>`);

    const root = join(tmpdir(), `pm-emoji-test-${Date.now()}`);
    const emojiDir = join(root, "twemoji");
    const compDir = join(root, "comp");
    mkdirSync(emojiDir, { recursive: true });
    mkdirSync(compDir, { recursive: true });
    try {
      // Fake PNG bytes for fire emoji only; trophy missing -> omitted (no tofu)
      writeFileSync(join(emojiDir, "1f525.png"), new Uint8Array([137, 80, 78, 71]));
      const jsx = renderRichTextJsx({
        text: "热门🔥榜🏆",
        textClass: "text-[28px] text-white",
        emojiSizePx: 28,
        emojiDir,
        compositionDir: compDir,
      });
      expect(jsx).toContain(`src="emoji_1f525.png"`);
      expect(jsx).toContain(`w-[28px] h-[28px]`);
      expect(jsx).not.toContain("🏆");
      expect(existsSync(join(compDir, "emoji_1f525.png"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
