// Letnum captcha (letters+numbers edition, the owner approved 2026-12-08).
//
// Each image shows 6 characters: a 4-char answer (letters+digits) in TWO
// target colors plus 2 distractor characters in other colors. The user picks
// the target-color characters left-to-right; the answer is e.g. "7XFB".
// The prompt (hint) names the two target colors, e.g.
// "只选绿色和白色的字符（字母和数字），按从左到右拼出答案".
//
// The primary image is a looping MP4 animation pre-generated on the VM
// (tools/generate-letnum-pool.py, served via sendAnimation). This module is
// the fallback the Worker itself can produce: pool refills and the
// empty-pool path still use it, because the Worker cannot run ffmpeg. A PNG
// sent with sendPhoto always renders inline, so verification never breaks
// when the MP4 rows run out.
//
// The Worker has no font engine, so letters are drawn from pre-rendered
// 1-bit DejaVu Sans Bold glyph masks (tools/make-letnum-font.py, 32 chars,
// 96px em) blitted with rotation + scaling. The render is 256x96 to match
// the MP4s; all layout numbers are the preview's (512x192) halved.
//
// Rules (must match the VM generator and the approved preview):
// - 12 readable colors; black and brown EXCLUDED (too dark to read).
// - Two target colors, split randomly 1+3, 2+2, or 3+1, order interleaved.
// - Distractor colors must be >=120 RGB distance from BOTH target colors
//   (a light-green distractor once looked identical to target green and
//   the answer was miscounted as 7BXFB instead of 7XFB).
// - Answer chars split into >=3 groups by distractors; >=2 distractors
//   sit between first and last answer char (rejection sampling).
// - Characters: size 26-36 (preview 52-72 halved), tilted +-35 deg,
//   x jitter +-10, y offsets shuffled spread [-14,-8,-3,3,8,14] + float.
// - Interference (ON TOP): 3 sine lines sweeping vertically 15%-85%,
//   1 diagonal line, each its own color; 10-12 flickering circles, most
//   overlapping characters; dot clusters.
// - Background: one of 7 vivid colors per image (the MP4 cycles through
//   them; a static PNG shows one).
//
// The PNG is palette-based (color type 3, 8-bit) using the same minimal
// encoder as before; the palette is built per image (bg + 12 colors +
// line colors + outline + noise grays, ~33 entries).

import { LETNUM_FONT, LETNUM_FONT_SIZE, type LetnumGlyph } from './letnumFont';

// --- Colors ----------------------------------------------------------------
// Character colors only (black and brown excluded: too dark to read).
export const COLORS: { name: string; rgb: [number, number, number] }[] = [
  { name: '红', rgb: [255, 0, 0] },
  { name: '橙', rgb: [255, 140, 0] },
  { name: '黄', rgb: [255, 220, 0] },
  { name: '绿', rgb: [0, 200, 0] },
  { name: '青', rgb: [0, 220, 220] },
  { name: '蓝', rgb: [0, 80, 255] },
  { name: '紫', rgb: [160, 0, 255] },
  { name: '粉', rgb: [255, 90, 180] },
  { name: '白', rgb: [255, 255, 255] },
  { name: '金', rgb: [218, 165, 32] },
  { name: '玫红', rgb: [255, 0, 127] },
  { name: '天蓝', rgb: [0, 191, 255] },
];

const COLOR_RGB = new Map(COLORS.map((c) => [c.name, c.rgb]));

// Vivid line/circle colors (may overlap answer hues on purpose).
const LINE_COLORS: [number, number, number][] = [
  [255, 0, 0],
  [0, 80, 255],
  [0, 200, 0],
  [255, 220, 0],
  [160, 0, 255],
  [255, 140, 0],
  [0, 220, 220],
  [255, 90, 180],
  [255, 255, 255],
  [0, 0, 0],
  [120, 255, 0],
  [255, 0, 128],
  [165, 42, 42],
  [218, 165, 32],
  [0, 191, 255],
];

// Background cycle (same 7 vivid colors the MP4 cycles through).
export const BG_CYCLE: [number, number, number][] = [
  [0, 150, 0], // bright green
  [200, 0, 140], // bright magenta
  [0, 80, 220], // bright blue
  [220, 0, 0], // bright red
  [0, 170, 170], // bright cyan
  [220, 120, 0], // bright orange
  [140, 0, 220], // bright purple
];

const OUTLINE_RGB: [number, number, number] = [60, 65, 75];
const NOISE_GRAYS: [number, number, number][] = [
  [190, 200, 215],
  [150, 165, 185],
  [215, 224, 235],
  [120, 130, 145],
];

export const PNG_WIDTH = 256;
export const PNG_HEIGHT = 96;

const LETTER_POOL = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const DIGIT_POOL = '23456789';
const DISTRACTOR_MIN_DISTANCE = 120;

function randInt(max: number): number {
  return crypto.getRandomValues(new Uint32Array(1))[0] % max;
}

function colorDistance(a: [number, number, number], b: [number, number, number]): number {
  const dr = a[0] - b[0];
  const dg = a[1] - b[1];
  const db = a[2] - b[2];
  return Math.sqrt(dr * dr + dg * dg + db * db);
}

// Fast PRNG for visual noise only (seeded from crypto once per image). The
// captcha code and answer tokens always come from crypto.getRandomValues.
function makePrng(): () => number {
  let state = crypto.getRandomValues(new Uint32Array(1))[0] || 1;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// --- Spec ------------------------------------------------------------------
export interface LetnumDistractor {
  ch: string;
  color: string;
}

export interface LetnumSpec {
  code: string; // 4-char answer, e.g. "7XFB"
  targets: [string, string]; // two target color names
  hint: string; // full prompt fragment for the user
  answerColors: string[]; // color name per answer char (length 4)
  distractors: LetnumDistractor[]; // 2 distractors
  positions: number[]; // sorted answer-char positions in the 6 slots
}

// Full captcha definition: answer, target colors, hint, distractor
// characters/colors, and the answer positions (mixed by rejection sampling).
export function randomLetnumSpec(): LetnumSpec {
  // Answer: 4 chars, 1-3 letters + rest digits, all distinct.
  const nLetters = 1 + randInt(3);
  const letters = [...LETTER_POOL];
  const digits = [...DIGIT_POOL];
  const ansChars: string[] = [];
  for (let i = 0; i < nLetters; i++) ansChars.push(letters.splice(randInt(letters.length), 1)[0]);
  for (let i = 0; i < 4 - nLetters; i++) ansChars.push(digits.splice(randInt(digits.length), 1)[0]);
  for (let i = ansChars.length - 1; i > 0; i--) {
    const j = randInt(i + 1);
    [ansChars[i], ansChars[j]] = [ansChars[j], ansChars[i]];
  }
  const code = ansChars.join('');
  // Two target colors + random split 1+3 / 2+2 / 3+1, order interleaved.
  const pool = COLORS.map((c) => c.name);
  const targets: [string, string] = [
    pool.splice(randInt(pool.length), 1)[0],
    pool.splice(randInt(pool.length), 1)[0],
  ];
  const split = [
    [1, 3],
    [2, 2],
    [3, 1],
  ][randInt(3)];
  const answerColors = [
    ...Array<string>(split[0]).fill(targets[0]),
    ...Array<string>(split[1]).fill(targets[1]),
  ];
  for (let i = answerColors.length - 1; i > 0; i--) {
    const j = randInt(i + 1);
    [answerColors[i], answerColors[j]] = [answerColors[j], answerColors[i]];
  }
  const hint = `只选${targets[0]}色和${targets[1]}色的字符（字母和数字），按从左到右拼出答案`;
  // 2 distractors: chars from letters/digits, colors far from both targets.
  const distractors: LetnumDistractor[] = [];
  const used = new Set<string>(targets);
  for (let k = 0; k < 2; k++) {
    const ch =
      randInt(2) === 0
        ? LETTER_POOL[randInt(LETTER_POOL.length)]
        : DIGIT_POOL[randInt(DIGIT_POOL.length)];
    const cands = COLORS.filter(
      (c) =>
        !used.has(c.name) &&
        targets.every((t) => colorDistance(c.rgb, COLOR_RGB.get(t)!) >= DISTRACTOR_MIN_DISTANCE),
    );
    const color = cands[randInt(cands.length)].name;
    used.add(color);
    distractors.push({ ch, color });
  }
  // Answer positions: >=3 groups, >=2 distractors between first and last.
  let positions: number[];
  for (;;) {
    const picked = new Set<number>();
    while (picked.size < 4) picked.add(randInt(6));
    positions = [...picked].sort((a, b) => a - b);
    const lo = positions[0];
    const hi = positions[3];
    let between = 0;
    for (let p = lo + 1; p < hi; p++) if (!picked.has(p)) between++;
    let groups = 1;
    for (let i = 1; i < 4; i++) if (positions[i] - positions[i - 1] > 1) groups++;
    if (between >= 2 && groups >= 3) break;
  }
  return { code, targets, hint, answerColors, distractors, positions };
}

// Answer options: correct code + 3 distractors (swap two chars, or replace
// one char with a letter/digit not already in the answer).
export function captchaDistractors(code: string, count = 3): string[] {
  const pool = LETTER_POOL + DIGIT_POOL;
  const out = new Set<string>();
  let guard = 0;
  while (out.size < count && guard++ < 200) {
    const chars = [...code];
    if (chars.length > 1 && randInt(2) === 0) {
      const i = randInt(chars.length);
      let j = randInt(chars.length);
      if (i === j) j = (j + 1) % chars.length;
      [chars[i], chars[j]] = [chars[j], chars[i]];
    } else {
      const pos = randInt(chars.length);
      const rest = [...pool].filter((c) => !chars.includes(c));
      chars[pos] = rest[randInt(rest.length)];
    }
    const candidate = chars.join('');
    if (candidate !== code) out.add(candidate);
  }
  return [...out];
}

// --- Bitmap font blitting --------------------------------------------------
// Decode a glyph's base64 packed bits once, cache the bytes.
const glyphCache = new Map<string, Uint8Array>();
function glyphBytes(glyph: LetnumGlyph): Uint8Array {
  let bytes = glyphCache.get(glyph.data);
  if (!bytes) {
    const bin = atob(glyph.data);
    bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    glyphCache.set(glyph.data, bytes);
  }
  return bytes;
}

// Bilinear sample of a 1-bit mask (0..1). Coordinates are in mask pixels.
function sampleMask(
  bytes: Uint8Array,
  rowBytes: number,
  w: number,
  h: number,
  sx: number,
  sy: number,
): number {
  const bit = (x: number, y: number): number => {
    if (x < 0 || x >= w || y < 0 || y >= h) return 0;
    return (bytes[y * rowBytes + (x >> 3)] >> (7 - (x & 7))) & 1;
  };
  const x0 = Math.floor(sx);
  const y0 = Math.floor(sy);
  const fx = sx - x0;
  const fy = sy - y0;
  const top = bit(x0, y0) * (1 - fx) + bit(x0 + 1, y0) * fx;
  const bot = bit(x0, y0 + 1) * (1 - fx) + bit(x0 + 1, y0 + 1) * fx;
  return top * (1 - fy) + bot * fy;
}

// Draw one character from its glyph mask, rotated by angleDeg and scaled to
// `size` px em height, centered at (cx, cy). Two passes: an outline pass
// (mask scaled 1.12x, outline color) then the fill pass.
function drawGlyph(
  set: (x: number, y: number, color: number) => void,
  ch: string,
  cx: number,
  cy: number,
  size: number,
  fill: number,
  outline: number,
  angleDeg: number,
): void {
  const glyph = LETNUM_FONT[ch];
  if (!glyph) return;
  const bytes = glyphBytes(glyph);
  const rowBytes = Math.ceil(glyph.w / 8);
  const rad = (angleDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  for (const [passScale, color] of [
    [1.12, outline],
    [1.0, fill],
  ] as const) {
    const scale = (size / LETNUM_FONT_SIZE) * passScale;
    const hw = (glyph.w * scale) / 2;
    const hh = (glyph.h * scale) / 2;
    const ex = Math.abs(hw * cos) + Math.abs(hh * sin);
    const ey = Math.abs(hw * sin) + Math.abs(hh * cos);
    const x0 = Math.floor(cx - ex - 2);
    const x1 = Math.ceil(cx + ex + 2);
    const y0 = Math.floor(cy - ey - 2);
    const y1 = Math.ceil(cy + ey + 2);
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const dx = (x + 0.5 - cx) / scale;
        const dy = (y + 0.5 - cy) / scale;
        const sx = dx * cos + dy * sin + glyph.w / 2;
        const sy = -dx * sin + dy * cos + glyph.h / 2;
        if (sampleMask(bytes, rowBytes, glyph.w, glyph.h, sx, sy) > 0.5) set(x, y, color);
      }
    }
  }
}

// --- Render ----------------------------------------------------------------
// Build the per-image palette: 0 bg, 1-12 character colors, then line
// colors, outline, noise grays. Returns the palette and the index map.
function buildPalette(bg: [number, number, number]): {
  palette: [number, number, number][];
  colorIndex: Map<string, number>;
  lineStart: number;
  outlineIndex: number;
  noiseStart: number;
} {
  const palette: [number, number, number][] = [bg];
  const colorIndex = new Map<string, number>();
  for (const c of COLORS) {
    colorIndex.set(c.name, palette.length);
    palette.push(c.rgb);
  }
  const lineStart = palette.length;
  for (const rgb of LINE_COLORS) palette.push(rgb);
  const outlineIndex = palette.length;
  palette.push(OUTLINE_RGB);
  const noiseStart = palette.length;
  for (const rgb of NOISE_GRAYS) palette.push(rgb);
  return { palette, colorIndex, lineStart, outlineIndex, noiseStart };
}

// Render one static frame (phase 0) of a letnum captcha at 256x96.
// Layout numbers are the approved preview's (512x192) halved.
export function renderLetnumPng(spec: LetnumSpec): Uint8Array {
  const rand = makePrng();
  const bg = BG_CYCLE[Math.floor(rand() * BG_CYCLE.length)];
  const { palette, colorIndex, lineStart, outlineIndex, noiseStart } = buildPalette(bg);
  const px = new Uint8Array(PNG_WIDTH * PNG_HEIGHT); // 0 = bg
  const set = (x: number, y: number, color: number) => {
    if (x >= 0 && x < PNG_WIDTH && y >= 0 && y < PNG_HEIGHT) px[y * PNG_WIDTH + x] = color;
  };
  const phase = 0;
  // Noise dots (under everything).
  for (let i = 0; i < 350; i++) {
    set(
      Math.floor(rand() * PNG_WIDTH),
      Math.floor(rand() * PNG_HEIGHT),
      noiseStart + Math.floor(rand() * NOISE_GRAYS.length),
    );
  }
  // Characters: 6 slots, answer chars at spec.positions, distractors else.
  const total = 6;
  const slots: { ch: string; color: string }[] = [];
  let ai = 0;
  let di = 0;
  for (let pos = 0; pos < total; pos++) {
    if (spec.positions.includes(pos)) {
      slots.push({ ch: spec.code[ai], color: spec.answerColors[ai] });
      ai++;
    } else {
      slots.push({ ch: spec.distractors[di].ch, color: spec.distractors[di].color });
      di++;
    }
  }
  const yOffsets = [-14, -8, -3, 3, 8, 14];
  for (let i = yOffsets.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [yOffsets[i], yOffsets[j]] = [yOffsets[j], yOffsets[i]];
  }
  const charCenters: number[] = [];
  for (let i = 0; i < total; i++) {
    const cx = Math.min(
      PNG_WIDTH - 24,
      Math.max(24, Math.round(((i + 0.5) * PNG_WIDTH) / total) + Math.floor(rand() * 13) - 6),
    );
    const cy =
      Math.round(PNG_HEIGHT / 2 + yOffsets[i] + 4 * Math.sin(phase + i * 1.4)) +
      Math.floor(rand() * 3) -
      1;
    const size = 26 + Math.floor(rand() * 11); // 26-36 (preview 52-72 halved)
    charCenters.push(cx);
    drawGlyph(
      set,
      slots[i].ch,
      cx,
      cy,
      size,
      colorIndex.get(slots[i].color)!,
      outlineIndex,
      rand() * 70 - 35,
    );
  }
  // Interference ON TOP of characters (approved preview order):
  // 3 sine lines sweeping vertically (15%-85%), each its own color.
  const lineCols: number[] = [];
  const linePool = [...Array(LINE_COLORS.length).keys()];
  for (let k = 0; k < 4; k++)
    lineCols.push(lineStart + linePool.splice(Math.floor(rand() * linePool.length), 1)[0]);
  for (let k = 0; k < 3; k++) {
    const amp = 3 + rand() * 7;
    const freq = 0.06 + rand() * 0.05;
    const ph = rand() * Math.PI * 2 + phase;
    const sweep = PNG_HEIGHT * (0.5 + 0.35 * Math.sin(phase * 1.3 + k * 2.1));
    for (let x = 0; x < PNG_WIDTH; x++) {
      const y = Math.round(sweep + amp * Math.sin(x * freq + ph));
      set(x, y, lineCols[k]);
      set(x, y + 1, lineCols[k]);
    }
  }
  // 1 diagonal line (drifts with phase; phase 0 here).
  const x0 = Math.floor(rand() * (PNG_WIDTH / 2));
  const y0 = Math.floor(rand() * (PNG_HEIGHT / 3));
  const drift = Math.round(5 * Math.sin(phase));
  const dx = 60 + Math.floor(rand() * 50);
  const dy = 40 + Math.floor(rand() * 30);
  const steps = Math.max(Math.abs(dx), Math.abs(dy));
  for (let s = 0; s <= steps; s++) {
    set(Math.round(x0 + drift + (dx * s) / steps), Math.round(y0 + (dy * s) / steps), lineCols[3]);
    set(
      Math.round(x0 + drift + (dx * s) / steps),
      Math.round(y0 + (dy * s) / steps) + 1,
      lineCols[3],
    );
  }
  // 10-12 flickering circles (phase 0: some visible), most overlapping chars.
  const nCircles = 10 + Math.floor(rand() * 3);
  for (let i = 0; i < nCircles; i++) {
    let cx: number;
    let cy: number;
    if (rand() < 0.7) {
      cx = charCenters[Math.floor(rand() * charCenters.length)] + Math.floor(rand() * 41) - 20;
      cy = PNG_HEIGHT / 2 + Math.floor(rand() * 35) - 17;
    } else {
      cx = Math.floor(rand() * PNG_WIDTH);
      cy = Math.floor(rand() * PNG_HEIGHT);
    }
    const r = 3 + Math.floor(rand() * 7);
    if (Math.sin(phase * 2 + i * 1.7) > -0.3) {
      const col = lineCols[Math.floor(rand() * lineCols.length)];
      // Ellipse outline (midpoint, 1px).
      for (let a = 0; a < 360; a += 4) {
        const rad = (a * Math.PI) / 180;
        set(Math.round(cx + r * Math.cos(rad)), Math.round(cy + r * Math.sin(rad)), col);
      }
    }
  }
  // Dot clusters.
  for (let c = 0; c < 3; c++) {
    const ccx = Math.floor(rand() * PNG_WIDTH);
    const ccy = Math.floor(rand() * PNG_HEIGHT);
    for (let d = 0; d < 8; d++) {
      set(
        ccx + Math.floor(rand() * 9) - 4,
        ccy + Math.floor(rand() * 9) - 4,
        lineCols[Math.floor(rand() * lineCols.length)],
      );
    }
  }
  return encodePng(px, PNG_WIDTH, PNG_HEIGHT, palette);
}

// --- Minimal palette-PNG encoder (no dependencies) -----------------------
// CRC-32 (IEEE, polynomial 0xEDB88320) for PNG chunks.
const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; i++) {
    a = (a + data[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// zlib stream with stored (uncompressed) DEFLATE blocks: deterministic and
// dependency-free. Flat color art barely compresses anyway.
function zlibStored(raw: Uint8Array): Uint8Array {
  const blocks = Math.max(1, Math.ceil(raw.length / 65535));
  const out = new Uint8Array(2 + blocks * 5 + raw.length + 4);
  out[0] = 0x78;
  out[1] = 0x01;
  let p = 2;
  for (let i = 0, off = 0; off < raw.length || i === 0; i++, off += 65535) {
    const len = Math.min(65535, raw.length - off);
    const final = off + len >= raw.length ? 1 : 0;
    out[p++] = final; // BFINAL bit, BTYPE 00 (stored)
    out[p++] = len & 0xff;
    out[p++] = (len >> 8) & 0xff;
    out[p++] = ~len & 0xff;
    out[p++] = (~len >> 8) & 0xff;
    out.set(raw.subarray(off, off + len), p);
    p += len;
    if (final) break;
  }
  const adler = adler32(raw);
  out[p++] = (adler >>> 24) & 0xff;
  out[p++] = (adler >>> 16) & 0xff;
  out[p++] = (adler >>> 8) & 0xff;
  out[p++] = adler & 0xff;
  return out.subarray(0, p);
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crcData = new Uint8Array(4 + data.length);
  crcData.set(out.subarray(4, 8 + data.length));
  view.setUint32(8 + data.length, crc32(crcData));
  return out;
}

// Encode a palette-index buffer as PNG (color type 3, bit depth 8, filter 0).
export function encodePng(
  indices: Uint8Array,
  width: number,
  height: number,
  palette: readonly [number, number, number][],
): Uint8Array {
  const raw = new Uint8Array(height * (width + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (width + 1)] = 0; // filter: none
    raw.set(indices.subarray(y * width, (y + 1) * width), y * (width + 1) + 1);
  }
  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, width);
  iv.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 3; // color type: palette
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  const plte = new Uint8Array(palette.length * 3);
  palette.forEach(([r, g, b], i) => {
    plte[i * 3] = r;
    plte[i * 3 + 1] = g;
    plte[i * 3 + 2] = b;
  });
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('PLTE', plte),
    pngChunk('IDAT', zlibStored(raw)),
    pngChunk('IEND', new Uint8Array(0)),
  ];
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let p = 0;
  for (const part of parts) {
    out.set(part, p);
    p += part.length;
  }
  return out;
}
