// The fixed grid a full-screen program (nano, vim, htop, less) draws on. No DOM access.
import { charWidth, makeLine, unsplit, unsplitEdge, cutLine } from './chars.js';

const MAX_SIDE = 1000;
const side = n => Math.min(MAX_SIDE, Math.max(1, Math.trunc(n) || 1));

export function createScreen(cols, rows) {
  cols = side(cols); rows = side(rows);
  let lines = Array.from({ length: rows }, makeLine);
  let row = 0, col = 0;          // col may equal cols: the next character wraps
  let top = 0, bottom = rows - 1; // scroll region
  let saved = { row: 0, col: 0 };
  let lastChar = '';

  const clampRow = r => Math.min(rows - 1, Math.max(0, r));
  const clampCol = c => Math.min(cols - 1, Math.max(0, c));
  // Erased cells take the current background, as programs that paint a coloured page expect.
  const fillOf = st => (st && (st.bg !== null || st.inverse) ? st : null);
  function pad(line, to) { while (line.length < to) { line.push(' '); line.s.push(null); } }
  function erase(line, from, to, st) {
    to = Math.min(to, cols);
    const fill = fillOf(st);
    if (!fill && to >= line.length) { cutLine(line, from); return; }
    pad(line, fill ? to : Math.min(to, line.length));
    unsplitEdge(line, from); unsplitEdge(line, to);
    for (let i = from; i < to; i++) { line[i] = ' '; line.s[i] = fill; }
  }
  function blank(st) { const l = makeLine(); if (fillOf(st)) erase(l, 0, cols, st); return l; }
  function scroll(n, from, to, st) { // n > 0: content moves up
    n = Math.max(-(to - from + 1), Math.min(to - from + 1, n));
    for (; n > 0; n--) { lines.splice(from, 1); lines.splice(to, 0, blank(st)); }
    for (; n < 0; n++) { lines.splice(to, 1); lines.splice(from, 0, blank(st)); }
  }
  const index = () => { if (row === bottom) scroll(1, top, bottom, null); else row = clampRow(row + 1); };

  function put(ch, style) {
    const w = charWidth(ch);
    if (w === 0) {
      const line = lines[row];
      let k = Math.min(col, line.length) - 1;
      while (k > 0 && line[k] === '') k--;
      if (k >= 0) line[k] += ch;
      return;
    }
    if (w > cols) return;
    if (col + w > cols) { index(); col = 0; }
    const line = lines[row];
    pad(line, col);
    unsplit(line, col);
    if (w === 2) { unsplit(line, col + 1); line[col + 1] = ''; line.s[col + 1] = style; }
    line[col] = ch; line.s[col] = style;
    col += w;
    lastChar = ch;
  }

  /** → true when the control character was handled. */
  function control(ch) {
    if (ch === '\r') col = 0;
    else if (ch === '\n' || ch === '\v' || ch === '\f') index(); // the pty already turned \n into \r\n where it should
    else if (ch === '\b') col = Math.max(0, clampCol(col) - 1);
    else if (ch === '\t') col = clampCol((Math.floor(col / 8) + 1) * 8);
    else return false;
    return true;
  }

  function esc(c) {
    if (c === '7') saved = { row, col };
    else if (c === '8') { row = clampRow(saved.row); col = clampCol(saved.col); }
    else if (c === 'D') index();
    else if (c === 'E') { index(); col = 0; }
    else if (c === 'M') { if (row === top) scroll(-1, top, bottom, null); else row = clampRow(row - 1); }
    else if (c === 'c') clear();
  }

  function csi(params, final, style) {
    const ps = params.split(';').map(x => Math.min(MAX_SIDE, parseInt(x, 10) || 0));
    const p0 = ps[0], n = Math.max(1, p0);
    if (!'mr'.includes(final) && col >= cols) col = cols - 1;
    const line = lines[row];
    switch (final) {
      case 'A': row = Math.max(row >= top ? top : 0, row - n); break;
      case 'B': case 'e': row = Math.min(row <= bottom ? bottom : rows - 1, row + n); break;
      case 'C': case 'a': col = clampCol(col + n); break;
      case 'D': col = clampCol(col - n); break;
      case 'E': row = clampRow(row + n); col = 0; break;
      case 'F': row = clampRow(row - n); col = 0; break;
      case 'G': case '`': col = clampCol(n - 1); break;
      case 'd': row = clampRow(n - 1); break;
      case 'H': case 'f': row = clampRow(n - 1); col = clampCol((ps[1] || 1) - 1); break;
      case 'J':
        if (p0 === 0) { erase(line, col, cols, style); for (let i = row + 1; i < rows; i++) lines[i] = blank(style); }
        else if (p0 === 1) { for (let i = 0; i < row; i++) lines[i] = blank(style); erase(line, 0, col + 1, style); }
        else for (let i = 0; i < rows; i++) lines[i] = blank(style);
        break;
      case 'K': erase(line, p0 === 0 ? col : 0, p0 === 1 ? col + 1 : cols, style); break;
      case 'X': erase(line, col, col + n, style); break;
      case 'L': if (row >= top && row <= bottom) scroll(-n, row, bottom, style); break;
      case 'M': if (row >= top && row <= bottom) scroll(n, row, bottom, style); break;
      case 'S': scroll(n, top, bottom, style); break;
      case 'T': scroll(-n, top, bottom, style); break;
      case 'P':
        if (col < line.length) { unsplitEdge(line, col); unsplitEdge(line, col + n); line.splice(col, n); line.s.splice(col, n); }
        break;
      case '@':
        if (col < line.length) {
          const k = Math.min(n, cols - col);
          unsplitEdge(line, col);
          line.splice(col, 0, ...Array(k).fill(' ')); line.s.splice(col, 0, ...Array(k).fill(fillOf(style)));
          cutLine(line, cols);
        }
        break;
      case 'b': if (lastChar) for (let i = 0; i < n; i++) put(lastChar, style); break;
      case 'r': {
        const t = Math.max(1, p0) - 1, b = (ps[1] || rows) - 1;
        if (t < b && b < rows) { top = t; bottom = b; } else { top = 0; bottom = rows - 1; }
        row = 0; col = 0;
        break;
      }
      case 's': esc('7'); break;
      case 'u': esc('8'); break;
      default: break;
    }
  }

  function clear() { lines = Array.from({ length: rows }, makeLine); row = 0; col = 0; top = 0; bottom = rows - 1; }

  return {
    put, control, esc, csi, clear,
    resize(c, r) {
      c = side(c); r = side(r);
      if (c === cols && r === rows) return;
      if (r < lines.length) { const cut = Math.max(0, Math.min(row - r + 1, lines.length - r)); lines = lines.slice(cut, cut + r); row -= cut; }
      while (lines.length < r) lines.push(makeLine());
      cols = c; rows = r; top = 0; bottom = r - 1;
      for (const l of lines) cutLine(l, cols);
      row = clampRow(row); col = clampCol(col);
    },
    get lines() { return lines; },
    get row() { return row; },
    get col() { return clampCol(col); },
    text: () => lines.map(l => l.join('')).join('\n')
  };
}
