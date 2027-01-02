// Display width of one code point: 2 for East-Asian Wide/Fullwidth and emoji, 0 for combining marks.
const WIDE = [
  [0x1100, 0x115f], [0x231a, 0x231b], [0x23e9, 0x23ec], [0x2614, 0x2615], [0x2648, 0x2653], [0x26a1, 0x26a1],
  [0x26bd, 0x26be], [0x2705, 0x2705], [0x2728, 0x2728], [0x274c, 0x274c], [0x2b50, 0x2b50],
  [0x2e80, 0x303e], [0x3041, 0x33ff], [0x3400, 0x4dbf], [0x4e00, 0x9fff], [0xa000, 0xa4cf], [0xac00, 0xd7a3],
  [0xf900, 0xfaff], [0xfe30, 0xfe6f], [0xff01, 0xff60], [0xffe0, 0xffe6],
  [0x1f300, 0x1f64f], [0x1f680, 0x1f6ff], [0x1f7e0, 0x1f7eb], [0x1f900, 0x1f9ff], [0x1fa70, 0x1faff],
  [0x20000, 0x3fffd]
];
const ZERO = [[0x300, 0x36f], [0x200b, 0x200f], [0x20d0, 0x20ff], [0xfe00, 0xfe0f], [0xfe20, 0xfe2f]];
const inRanges = (cp, ranges) => {
  for (const [lo, hi] of ranges) { if (cp < lo) return false; if (cp <= hi) return true; }
  return false;
};
export function charWidth(ch) {
  const cp = ch.codePointAt(0);
  if (cp < 0x300) return 1;
  if (inRanges(cp, ZERO)) return 0;
  return inRanges(cp, WIDE) ? 2 : 1;
}

/** DEC line-drawing set (ESC ( 0), used by full-screen programs for borders. */
const ACS = { '`': '◆', a: '▒', f: '°', g: '±', j: '┘', k: '┐', l: '┌', m: '└', n: '┼', o: '⎺', p: '⎻', q: '─', r: '⎼', s: '⎽', t: '├', u: '┤', v: '┴', w: '┬', x: '│', y: '≤', z: '≥', '~': '·' };
export const acsChar = ch => (Object.hasOwn(ACS, ch) ? ACS[ch] : ch);

// A line is an array of cells (one character each) with a parallel style array on `.s`. A character wider than
// one cell is followed by '' cells. `.soft` marks a row that continues the one above it (no newline between them).
export const makeLine = () => { const l = []; l.s = []; l.soft = false; return l; };

/** Overwriting part of a wide character blanks the rest of it, so nothing is left dangling. */
export function unsplit(line, i) {
  if (i >= line.length) return;
  let from = i;
  while (from > 0 && line[from] === '') from--;
  if (line[i] !== '' && line[i + 1] !== '') return;
  for (let k = from; k < line.length && (k === from || line[k] === ''); k++) { line[k] = ' '; line.s[k] = null; }
}
export function cutLine(line, at) { unsplitEdge(line, at); line.length = Math.min(line.length, at); line.s.length = line.length; }
export function unsplitEdge(line, at) { if (line[at] === '') unsplit(line, at); } // only when `at` falls inside a character
