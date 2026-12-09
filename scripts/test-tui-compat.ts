import { expect } from "bun:test";
import { isKeyRepeat, matchesKey, truncateToWidth } from "../src/ui/tui-compat.ts";

console.log("Running tui-compat tests...");

const stripAnsi = (s: string) =>
  s
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");

// 1. matchesKey: legacy & Kitty sequences for every dashboard key
expect(matchesKey("\t", "tab")).toBe(true);
expect(matchesKey("\x1b[9u", "tab")).toBe(true);
expect(matchesKey("\x1b[9;1:1u", "tab")).toBe(true);
expect(matchesKey("\x1b[Z", "tab")).toBe(false);
expect(matchesKey("\x1b[9;2u", "tab")).toBe(false);

expect(matchesKey("\x1b[Z", "shift+tab")).toBe(true);
expect(matchesKey("\x1b[9;2u", "shift+tab")).toBe(true);
expect(matchesKey("\x1b[9;2:1u", "shift+tab")).toBe(true);
expect(matchesKey("\t", "shift+tab")).toBe(false);
expect(matchesKey("\x1b[9u", "shift+tab")).toBe(false);

for (const [name, legacy, kittyArrow, kittyCode] of [
  ["up", "\x1b[A", "\x1b[1;1:1A", "\x1b[57419u"],
  ["down", "\x1b[B", "\x1b[1;1:1B", "\x1b[57420u"],
  ["right", "\x1b[C", "\x1b[1;1:1C", "\x1b[57418u"],
  ["left", "\x1b[D", "\x1b[1;1:1D", "\x1b[57417u"],
] as const) {
  expect(matchesKey(legacy, name)).toBe(true);
  expect(matchesKey(kittyArrow, name)).toBe(true);
  expect(matchesKey(kittyCode, name)).toBe(true);
  expect(matchesKey(legacy.replace("[", "O"), name)).toBe(true);
  expect(matchesKey(kittyArrow.replace(";1:", ";2:"), name)).toBe(false);
}

expect(matchesKey(" ", "space")).toBe(true);
expect(matchesKey("\x1b[32u", "space")).toBe(true);
expect(matchesKey("\x1b[32;1:2u", "space")).toBe(true);
expect(matchesKey("\x1b[32;2u", "space")).toBe(false);
expect(matchesKey("\t", "space")).toBe(false);

expect(matchesKey("\r", "enter")).toBe(true);
expect(matchesKey("\n", "enter")).toBe(true);
expect(matchesKey("\x1b[13u", "enter")).toBe(true);
expect(matchesKey("\x1b[57414u", "enter")).toBe(true);
expect(matchesKey("\x1b[13;2u", "enter")).toBe(false);

expect(matchesKey("\x1b", "escape")).toBe(true);
expect(matchesKey("\x1b", "esc")).toBe(true);
expect(matchesKey("\x1b[27u", "escape")).toBe(true);
expect(matchesKey("\x1b[27;2u", "escape")).toBe(false);

for (const ch of ["q", "h", "j", "k", "l", "r", "d", "x", "y", "a"]) {
  const cp = ch.charCodeAt(0);
  expect(matchesKey(ch, ch)).toBe(true);
  expect(matchesKey(`\x1b[${cp}u`, ch)).toBe(true);
  expect(matchesKey(`\x1b[${cp};1:1u`, ch)).toBe(true);
  expect(matchesKey(`\x1b[${cp};1:2u`, ch)).toBe(true);
  expect(matchesKey(`\x1b[${cp};65u`, ch)).toBe(true); // CapsLock ignored
  expect(matchesKey(ch.toUpperCase(), ch)).toBe(false);
}

for (const digit of ["1", "2", "3", "4"]) {
  const cp = digit.charCodeAt(0);
  expect(matchesKey(digit, digit)).toBe(true);
  expect(matchesKey(`\x1b[${cp}u`, digit)).toBe(true);
  expect(matchesKey(`\x1b[${cp};2u`, digit)).toBe(false);
}

// Exact shift+y vs y
expect(matchesKey("Y", "shift+y")).toBe(true);
expect(matchesKey("Y", "y")).toBe(false);
expect(matchesKey("y", "y")).toBe(true);
expect(matchesKey("y", "shift+y")).toBe(false);
expect(matchesKey("\x1b[121;2u", "shift+y")).toBe(true);
expect(matchesKey("\x1b[121;2u", "y")).toBe(false);
expect(matchesKey("\x1b[89;2u", "shift+y")).toBe(true);
expect(matchesKey("\x1b[89;2u", "y")).toBe(false);
expect(matchesKey("\x1b[121:89;2u", "shift+y")).toBe(true);
expect(matchesKey("\x1b[121:89;2u", "y")).toBe(false);
expect(matchesKey("\x1b[121;1:1u", "y")).toBe(true);
expect(matchesKey("\x1b[121;1:1u", "shift+y")).toBe(false);
expect(matchesKey("\x1b[89;1u", "y")).toBe(false);
expect(matchesKey("\x1b[89;1u", "shift+y")).toBe(false);

// 2. isKeyRepeat
expect(isKeyRepeat("\x1b[100;1:2u")).toBe(true);
expect(isKeyRepeat("\x1b[100;:2u")).toBe(true);
expect(isKeyRepeat("\x1b[1;1:2A")).toBe(true);
expect(isKeyRepeat("\x1b[3;1:2~")).toBe(true);
expect(isKeyRepeat("\x1b[1;2:2H")).toBe(true);
expect(isKeyRepeat("\x1b[100;1:1u")).toBe(false);
expect(isKeyRepeat("\x1b[100;1:3u")).toBe(false);
expect(isKeyRepeat("\x1b[1;1:1A")).toBe(false);
expect(isKeyRepeat("\x1b[1;1:3A")).toBe(false);
expect(isKeyRepeat("\x1b[3;1:1~")).toBe(false);
expect(isKeyRepeat("\x1b[3;1:3~")).toBe(false);
expect(isKeyRepeat("d")).toBe(false);
expect(isKeyRepeat("\x1b[A")).toBe(false);
expect(isKeyRepeat("\x1b[200~text:2u\x1b[201~")).toBe(false);

// 3. truncateToWidth
expect(truncateToWidth("hello", 5)).toBe("hello");
expect(truncateToWidth("hello", 10)).toBe("hello");
expect(truncateToWidth("hello world", 6)).toBe("hello…");
expect(truncateToWidth("hello world", 8, "...")).toBe("hello...");
expect(truncateToWidth("", 5)).toBe("");

// ANSI styling preserved on exact fit and reset on truncation
const styled = "\x1b[31mhello world\x1b[0m";
expect(truncateToWidth(styled, 11)).toBe(styled);
const truncatedStyled = truncateToWidth(styled, 6);
expect(stripAnsi(truncatedStyled)).toBe("hello…");
expect(truncatedStyled.startsWith("\x1b[31mhello")).toBe(true);
expect(truncatedStyled.endsWith("\x1b[0m")).toBe(true);

// Truncation after reset does not emit redundant SGR reset
const twoPart = "\x1b[31mhi\x1b[0m there";
const truncatedTwoPart = truncateToWidth(twoPart, 6);
expect(stripAnsi(truncatedTwoPart)).toBe("hi th…");
expect(truncatedTwoPart).toBe("\x1b[31mhi\x1b[0m th…");

// OSC 8 hyperlink closed when truncated inside link
const linked = "\x1b]8;;https://example.com\x07click here\x1b]8;;\x07";
expect(truncateToWidth(linked, 6)).toBe("\x1b]8;;https://example.com\x07click\x1b]8;;\x07…");

// Wide CJK & emoji widths
expect(truncateToWidth("你好世界", 8)).toBe("你好世界");
expect(truncateToWidth("你好世界", 5)).toBe("你好…");
expect(truncateToWidth("你好世界", 4)).toBe("你…");
expect(truncateToWidth("🎉🚀✨", 4)).toBe("🎉…");
expect(truncateToWidth("⚠️  Unlink", 5)).toBe("⚠️  …");

// Tiny widths
expect(truncateToWidth("hello", 0)).toBe("");
expect(truncateToWidth("hello", -1)).toBe("");
expect(truncateToWidth("hello", 1)).toBe("…");
expect(truncateToWidth("a", 1)).toBe("a");
expect(truncateToWidth("你", 1)).toBe("…");
expect(truncateToWidth("hello", 2, "...")).toBe("..");

console.log("tui-compat tests: ok");
