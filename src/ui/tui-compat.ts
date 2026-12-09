/**
 * Self-contained terminal input & text truncation helpers compatible with
 * Pi (`@earendil-works/pi-coding-agent`), OmO, and Oh My Pi (`omp` 19.2.0+)
 * without importing any external TUI package.
 */

const MODIFIERS = {
  shift: 1,
  alt: 2,
  ctrl: 4,
  super: 8,
} as const;

const LOCK_MASK = 64 | 128;

const KITTY_CODEPOINTS: Record<string, string> = {
  "9": "tab",
  "13": "enter",
  "27": "escape",
  "32": "space",
  "127": "backspace",
  "57414": "enter",
  "57417": "left",
  "57418": "right",
  "57419": "up",
  "57420": "down",
  "57421": "pageup",
  "57422": "pagedown",
  "57423": "home",
  "57424": "end",
  "57425": "insert",
  "57426": "delete",
};

const KITTY_KEYPAD_DIGITS: Record<number, string> = {
  57399: "0",
  57400: "1",
  57401: "2",
  57402: "3",
  57403: "4",
  57404: "5",
  57405: "6",
  57406: "7",
  57407: "8",
  57408: "9",
};

const ARROW_LETTER_TO_NAME: Record<string, string> = {
  A: "up",
  B: "down",
  C: "right",
  D: "left",
};

const FUNC_TILDE_TO_NAME: Record<number, string> = {
  2: "insert",
  3: "delete",
  5: "pageup",
  6: "pagedown",
  7: "home",
  8: "end",
};

const LEGACY_KEYS: Record<string, readonly string[]> = {
  escape: ["\x1b"],
  esc: ["\x1b"],
  tab: ["\t"],
  enter: ["\r", "\n", "\x1bOM"],
  return: ["\r", "\n", "\x1bOM"],
  space: [" "],
  backspace: ["\x7f", "\x08"],
  up: ["\x1b[A", "\x1bOA"],
  down: ["\x1b[B", "\x1bOB"],
  right: ["\x1b[C", "\x1bOC"],
  left: ["\x1b[D", "\x1bOD"],
  home: ["\x1b[H", "\x1bOH", "\x1b[1~", "\x1b[7~"],
  end: ["\x1b[F", "\x1bOF", "\x1b[4~", "\x1b[8~"],
  insert: ["\x1b[2~"],
  delete: ["\x1b[3~"],
  pageup: ["\x1b[5~", "\x1b[[5~"],
  pagedown: ["\x1b[6~", "\x1b[[6~"],
};

const LEGACY_SHIFT_KEYS: Record<string, readonly string[]> = {
  tab: ["\x1b[Z"],
  up: ["\x1b[a"],
  down: ["\x1b[b"],
  right: ["\x1b[c"],
  left: ["\x1b[d"],
};

const LEGACY_CTRL_KEYS: Record<string, readonly string[]> = {
  up: ["\x1bOa"],
  down: ["\x1bOb"],
  right: ["\x1bOc"],
  left: ["\x1bOd"],
};

const LEGACY_ALT_KEYS: Record<string, readonly string[]> = {
  up: ["\x1bp"],
  down: ["\x1bn"],
  right: ["\x1bf", "\x1b[1;3C"],
  left: ["\x1bb", "\x1b[1;3D"],
};

/**
 * Detect Kitty keyboard protocol repeat events (event type `:2` in CSI sequences).
 */
export function isKeyRepeat(data: string): boolean {
  if (!data || data.includes("\x1b[200~")) {
    return false;
  }
  let pos = 0;
  while (pos < data.length) {
    const idx = data.indexOf("\x1b[", pos);
    if (idx === -1) return false;
    if (/^[0-9:]*;[0-9]*:2(?:u|~|[A-Z])/.test(data.slice(idx + 2))) {
      return true;
    }
    pos = idx + 2;
  }
  return false;
}

interface ParsedCsiKey {
  key: string;
  modifier: number;
}

function codepointToKey(cp: number, modifier: number, baseLayoutKey?: number): string | undefined {
  const mapped = KITTY_CODEPOINTS[String(cp)];
  if (mapped) return mapped;
  const kpDigit = KITTY_KEYPAD_DIGITS[cp];
  if (kpDigit) return kpDigit;
  if (cp >= 48 && cp <= 57) return String.fromCharCode(cp);
  if (cp >= 97 && cp <= 122) return String.fromCharCode(cp);
  if ((modifier & MODIFIERS.shift) !== 0 && cp >= 65 && cp <= 90) {
    return String.fromCharCode(cp + 32);
  }
  if (baseLayoutKey !== undefined && baseLayoutKey !== cp) {
    return codepointToKey(baseLayoutKey, modifier);
  }
  return undefined;
}

function parseCsiKey(data: string): ParsedCsiKey | null {
  if (!data.startsWith("\x1b[")) return null;
  const body = data.slice(2);

  // Kitty CSI-u: \x1b[<code>(:shifted)?(:base)?(;mod(:event)?)?u
  const csiU = body.match(/^(\d+)(?::\d*)?(?::(\d+))?(?:;(\d*)(?::\d+)?)?u$/);
  if (csiU) {
    const codepoint = Number.parseInt(csiU[1], 10);
    const baseLayoutKey = csiU[2] ? Number.parseInt(csiU[2], 10) : undefined;
    const modParam = csiU[3] ? Number.parseInt(csiU[3], 10) : 1;
    const modifier = Math.max(0, modParam - 1) & ~LOCK_MASK;
    const key = codepointToKey(codepoint, modifier, baseLayoutKey);
    return key ? { key, modifier } : null;
  }

  // Arrows with modifiers/event: \x1b[1;<mod>(:<event>)?[ABCD]
  const arrow = body.match(/^1;(\d+)(?::\d+)?([ABCD])$/);
  if (arrow) {
    const modParam = Number.parseInt(arrow[1], 10);
    const modifier = Math.max(0, modParam - 1) & ~LOCK_MASK;
    const key = ARROW_LETTER_TO_NAME[arrow[2]];
    return key ? { key, modifier } : null;
  }

  // Home/End with modifiers/event: \x1b[1;<mod>(:<event>)?[HF]
  const homeEnd = body.match(/^1;(\d+)(?::\d+)?([HF])$/);
  if (homeEnd) {
    const modParam = Number.parseInt(homeEnd[1], 10);
    const modifier = Math.max(0, modParam - 1) & ~LOCK_MASK;
    return { key: homeEnd[2] === "H" ? "home" : "end", modifier };
  }

  // xterm modifyOtherKeys: \x1b[27;<mod>;<keycode>~
  const modOther = body.match(/^27;(\d+);(\d+)~$/);
  if (modOther) {
    const modParam = Number.parseInt(modOther[1], 10);
    const codepoint = Number.parseInt(modOther[2], 10);
    const modifier = Math.max(0, modParam - 1) & ~LOCK_MASK;
    const key = codepointToKey(codepoint, modifier);
    return key ? { key, modifier } : null;
  }

  // Functional keys with optional modifiers/event: \x1b[<num>(;<mod>(:<event>)?)?~
  const func = body.match(/^(\d+)(?:;(\d*)(?::\d+)?)?~$/);
  if (func) {
    const num = Number.parseInt(func[1], 10);
    const key = FUNC_TILDE_TO_NAME[num];
    if (!key) return null;
    const modParam = func[2] ? Number.parseInt(func[2], 10) : 1;
    const modifier = Math.max(0, modParam - 1) & ~LOCK_MASK;
    return { key, modifier };
  }

  return null;
}

function normalizeKeyName(raw: string): string {
  if (raw === "esc") return "escape";
  if (raw === "return") return "enter";
  return raw;
}

function parseKeySpec(keySpec: string): { key: string; modifier: number } | null {
  const parts = keySpec.toLowerCase().split("+");
  const rawKey = parts[parts.length - 1];
  if (!rawKey) return null;

  let modifier = 0;
  for (let i = 0; i < parts.length - 1; i++) {
    const mod = parts[i];
    if (mod === "shift") modifier |= MODIFIERS.shift;
    else if (mod === "alt") modifier |= MODIFIERS.alt;
    else if (mod === "ctrl") modifier |= MODIFIERS.ctrl;
    else if (mod === "super") modifier |= MODIFIERS.super;
    else return null;
  }

  return { key: normalizeKeyName(rawKey), modifier };
}

/**
 * Match raw terminal input data against a key identifier (e.g. `"tab"`, `"shift+tab"`,
 * `"left"`, `"space"`, `"q"`, `"shift+y"`, `"1"`). Supports legacy ANSI sequences
 * as well as Kitty CSI-u / CSI-1;mod sequences.
 */
export function matchesKey(data: string, keySpec: string): boolean {
  if (!data) return false;
  const spec = parseKeySpec(keySpec);
  if (!spec) return false;

  const { key, modifier } = spec;

  // 1. Kitty / xterm CSI sequence match
  const csi = parseCsiKey(data);
  if (csi) {
    if (csi.modifier !== modifier) return false;
    return normalizeKeyName(csi.key) === key;
  }

  // 2. Legacy named keys
  if (key.length > 1) {
    if (modifier === 0) {
      return LEGACY_KEYS[key]?.includes(data) ?? false;
    }
    if (modifier === MODIFIERS.shift) {
      return LEGACY_SHIFT_KEYS[key]?.includes(data) ?? false;
    }
    if (modifier === MODIFIERS.ctrl) {
      return LEGACY_CTRL_KEYS[key]?.includes(data) ?? false;
    }
    if (modifier === MODIFIERS.alt) {
      return LEGACY_ALT_KEYS[key]?.includes(data) ?? false;
    }
    return false;
  }

  // 3. Single ASCII letter or digit
  const isLetter = key >= "a" && key <= "z";
  const isDigit = key >= "0" && key <= "9";
  if (!isLetter && !isDigit) return false;

  if (modifier === 0) {
    return data === key;
  }
  if (modifier === MODIFIERS.shift) {
    return isLetter && data === key.toUpperCase();
  }
  if (modifier === MODIFIERS.ctrl) {
    return isLetter && data === String.fromCharCode(key.charCodeAt(0) & 0x1f);
  }
  if (modifier === MODIFIERS.alt) {
    return data === `\x1b${key}`;
  }
  if (modifier === (MODIFIERS.ctrl | MODIFIERS.alt) && isLetter) {
    return data === `\x1b${String.fromCharCode(key.charCodeAt(0) & 0x1f)}`;
  }

  return false;
}

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const ZERO_WIDTH_CLUSTER_RE =
  /^(?:\p{Default_Ignorable_Code_Point}|\p{Control}|\p{Mark}|\p{Surrogate})+$/u;
const EMOJI_CLUSTER_RE = /\p{Emoji_Presentation}|\p{Extended_Pictographic}|\u20E3/u;
const LEADING_NON_PRINTING_RE =
  /^[\p{Default_Ignorable_Code_Point}\p{Control}\p{Format}\p{Mark}\p{Surrogate}]+/u;

function isWideCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x231a ||
    cp === 0x231b ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x23e9 && cp <= 0x23ec) ||
    cp === 0x23f0 ||
    cp === 0x23f3 ||
    cp === 0x25fd ||
    cp === 0x25fe ||
    cp === 0x2614 ||
    cp === 0x2615 ||
    (cp >= 0x2648 && cp <= 0x2653) ||
    cp === 0x267f ||
    cp === 0x2693 ||
    cp === 0x26a1 ||
    cp === 0x26aa ||
    cp === 0x26ab ||
    cp === 0x26bd ||
    cp === 0x26be ||
    cp === 0x26c4 ||
    cp === 0x26c5 ||
    cp === 0x26ce ||
    cp === 0x26d4 ||
    cp === 0x26ea ||
    cp === 0x26f2 ||
    cp === 0x26f3 ||
    cp === 0x26f5 ||
    cp === 0x26fa ||
    cp === 0x26fd ||
    cp === 0x2705 ||
    cp === 0x270a ||
    cp === 0x270b ||
    cp === 0x2728 ||
    cp === 0x274c ||
    cp === 0x274e ||
    (cp >= 0x2753 && cp <= 0x2755) ||
    cp === 0x2757 ||
    (cp >= 0x2795 && cp <= 0x2797) ||
    cp === 0x27b0 ||
    cp === 0x27bf ||
    cp === 0x2b1b ||
    cp === 0x2b1c ||
    cp === 0x2b50 ||
    cp === 0x2b55 ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3040 && cp <= 0x3247) ||
    (cp >= 0x3250 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0xa4cf) ||
    (cp >= 0xa960 && cp <= 0xa97f) ||
    (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6b) ||
    (cp >= 0xff01 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x16fe0 && cp <= 0x16ff1) ||
    (cp >= 0x17000 && cp <= 0x18cd5) ||
    (cp >= 0x18d00 && cp <= 0x18d08) ||
    (cp >= 0x1aff0 && cp <= 0x1b2fb) ||
    cp === 0x1f004 ||
    cp === 0x1f0cf ||
    cp === 0x1f18e ||
    (cp >= 0x1f191 && cp <= 0x1f19a) ||
    (cp >= 0x1f1e6 && cp <= 0x1f1ff) ||
    (cp >= 0x1f200 && cp <= 0x1f2ff) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f680 && cp <= 0x1f6ff) ||
    (cp >= 0x1f900 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

function graphemeWidth(segment: string): number {
  if (segment.length === 1) {
    const code = segment.charCodeAt(0);
    if (code >= 0x20 && code <= 0x7e) return 1;
    if (code === 0x09) return 3;
  }
  if (ZERO_WIDTH_CLUSTER_RE.test(segment)) return 0;
  if (EMOJI_CLUSTER_RE.test(segment)) return 2;

  const base = segment.replace(LEADING_NON_PRINTING_RE, "");
  const cp = base.codePointAt(0);
  if (cp === undefined) return 0;
  if (cp >= 0x1f1e6 && cp <= 0x1f1ff) return 2;
  return isWideCodePoint(cp) ? 2 : 1;
}

function extractEscapeLength(str: string, pos: number): number {
  if (pos >= str.length || str.charCodeAt(pos) !== 0x1b) return 0;
  const next = str[pos + 1];
  // CSI sequence: ESC [ <params> <intermediate> <final 0x40..0x7E>
  if (next === "[") {
    for (let j = pos + 2; j < str.length; j++) {
      const c = str.charCodeAt(j);
      if (c >= 0x40 && c <= 0x7e) {
        return j + 1 - pos;
      }
    }
    return 0;
  }
  // OSC (ESC ]) or APC (ESC _) terminated by BEL or ST (ESC \)
  if (next === "]" || next === "_") {
    for (let j = pos + 2; j < str.length; j++) {
      const c = str.charCodeAt(j);
      if (c === 0x07) return j + 1 - pos;
      if (c === 0x1b && str[j + 1] === "\\") return j + 2 - pos;
    }
    return 0;
  }
  return 0;
}

function visibleWidth(text: string): number {
  let width = 0;
  let i = 0;
  while (i < text.length) {
    if (text.charCodeAt(i) === 0x1b) {
      const len = extractEscapeLength(text, i);
      if (len > 0) {
        i += len;
        continue;
      }
    }
    let end = i;
    while (end < text.length) {
      if (text.charCodeAt(end) === 0x1b && extractEscapeLength(text, end) > 0) {
        break;
      }
      end++;
    }
    for (const { segment } of graphemeSegmenter.segment(text.slice(i, end))) {
      width += graphemeWidth(segment);
    }
    i = end;
  }
  return width;
}

interface TextSegment {
  text: string;
  width: number;
  leadingAnsi: string[];
}

function tokenizeVisibleGraphemes(text: string): {
  segments: TextSegment[];
  totalWidth: number;
} {
  const segments: TextSegment[] = [];
  let pendingAnsi: string[] = [];
  let totalWidth = 0;
  let i = 0;

  while (i < text.length) {
    if (text.charCodeAt(i) === 0x1b) {
      const len = extractEscapeLength(text, i);
      if (len > 0) {
        pendingAnsi.push(text.slice(i, i + len));
        i += len;
        continue;
      }
    }
    let end = i;
    while (end < text.length) {
      if (text.charCodeAt(end) === 0x1b && extractEscapeLength(text, end) > 0) {
        break;
      }
      end++;
    }
    for (const { segment } of graphemeSegmenter.segment(text.slice(i, end))) {
      const w = graphemeWidth(segment);
      segments.push({ text: segment, width: w, leadingAnsi: pendingAnsi });
      pendingAnsi = [];
      totalWidth += w;
    }
    i = end;
  }

  return { segments, totalWidth };
}

function updateEscapeState(
  codes: string[],
  state: { activeSgr: boolean; osc8Terminator: string | null },
): void {
  for (const code of codes) {
    if (code.startsWith("\x1b[") && code.endsWith("m")) {
      const params = code.slice(2, -1);
      if (params === "" || params === "0") {
        state.activeSgr = false;
      } else {
        state.activeSgr = true;
      }
    } else if (code.startsWith("\x1b]8;")) {
      const terminator = code.endsWith("\x07") ? "\x07" : "\x1b\\";
      const body = code.slice(4, terminator === "\x07" ? -1 : -2);
      const sep = body.indexOf(";");
      if (sep !== -1) {
        const url = body.slice(sep + 1);
        state.osc8Terminator = url ? terminator : null;
      }
    }
  }
}

/**
 * Truncate a string to fit within `maxWidth` terminal columns, preserving ANSI/OSC
 * escape sequences, measuring wide/CJK/emoji characters accurately, appending `ellipsis`
 * when truncated, and resetting SGR (`\x1b[0m`) if truncated inside styled text.
 */
export function truncateToWidth(text: string, maxWidth: number, ellipsis = "…"): string {
  if (maxWidth <= 0 || text.length === 0) return "";

  const { segments, totalWidth } = tokenizeVisibleGraphemes(text);
  if (totalWidth <= maxWidth) return text;

  const ellipsisWidth = visibleWidth(ellipsis);
  if (ellipsisWidth >= maxWidth) {
    let clipped = "";
    let clippedWidth = 0;
    for (const seg of tokenizeVisibleGraphemes(ellipsis).segments) {
      if (clippedWidth + seg.width > maxWidth) break;
      clipped += seg.text;
      clippedWidth += seg.width;
    }
    return clipped;
  }

  const budget = maxWidth - ellipsisWidth;
  let result = "";
  let usedWidth = 0;
  const state = { activeSgr: false, osc8Terminator: null as string | null };

  for (const seg of segments) {
    if (usedWidth + seg.width > budget) break;
    if (seg.leadingAnsi.length > 0) {
      result += seg.leadingAnsi.join("");
      updateEscapeState(seg.leadingAnsi, state);
    }
    result += seg.text;
    usedWidth += seg.width;
  }

  if (state.osc8Terminator) {
    result += `\x1b]8;;${state.osc8Terminator}`;
  }
  result += ellipsis;
  if (state.activeSgr) {
    result += "\x1b[0m";
  }

  return result;
}
