// Wrapping, the full-screen mode, tap-to-move, pasting and mouse reports.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createVt, pasteSeq, clickSeq, wheelSeq, cellAt, cursorKey } from '../www/js/vt.js';

// Recorded from the real programs on an 80x24 terminal: [start, after key 1, after key 2, ...]
const rec = JSON.parse(fs.readFileSync(new URL('./fixtures/fullscreen.json', import.meta.url), 'utf8'));
const at = vt => { const b = vt.runs().before.map(r => r.text).join('').split('\n'); return [b.length, [...b.at(-1)].length + 1]; };
const play = (name, upto) => { const vt = createVt({ cols: 80, rows: 24 }); vt.write('before\r\n'); rec[name].slice(0, upto + 1).forEach(f => vt.write(f)); return vt; };
const row = (vt, n) => vt.text().split('\n')[n - 1].trimEnd();

test('nano: screen, click, scroll and typing land where nano put them', () => {
  let vt = play('nano', 0);
  assert.equal(vt.fullscreen, true);
  assert.match(row(vt, 1), /GNU nano .*dash-rec\.txt/);
  assert.equal(row(vt, 2), 'line 1 of the sample file');
  assert.match(row(vt, 24), /\^X Exit/);
  assert.deepEqual([vt.modes.mouse, vt.modes.sgrMouse, vt.modes.appCursor], [true, true, true]);
  vt = play('nano', 2);
  assert.deepEqual(at(vt), [10, 6], 'the recorded click at column 6, row 10');
  vt = play('nano', 5);
  assert.equal(row(vt, 2), 'line 21 of the sample file');
  assert.match(row(vt, 8), /^line X?27|^line X/);
});

test('vim: click, half-page scroll, insert, and leaving restores the normal output', () => {
  assert.deepEqual(at(play('vim', 1)), [10, 6]);
  const vt = play('vim', 3);
  assert.equal(row(vt, 1), 'line 12 of the sample file');
  assert.equal(row(vt, 10), 'hello line 21 of the sample file');
  const done = play('vim', 4);
  assert.equal(done.fullscreen, false);
  assert.match(done.text(), /^before\n/);
  assert.doesNotMatch(done.text(), /sample file/);
  assert.deepEqual([done.modes.mouse, done.modes.appCursor, done.modes.bracketed], [false, false, false]);
});

test('less: pages and wheel steps', () => {
  assert.equal(row(play('less', 1), 1), 'line 24 of the sample file');
  assert.equal(row(play('less', 2), 1), 'line 25 of the sample file');
  assert.equal(play('less', 3).fullscreen, false);
});

test('the same bytes cut at any point draw the same screen', () => {
  for (const name of Object.keys(rec)) {
    const all = rec[name].slice(0, -1).join(''), whole = createVt({ cols: 80, rows: 24 });
    whole.write(all);
    for (const size of [1, 7]) {
      const vt = createVt({ cols: 80, rows: 24 });
      for (let i = 0; i < all.length; i += size) vt.write(all.slice(i, i + size));
      assert.equal(vt.text(), whole.text(), name + ' in pieces of ' + size);
    }
  }
});

test('full screen: regions, insert and delete lines, line drawing, wide characters, resize', () => {
  const vt = createVt({ cols: 10, rows: 5 });
  vt.write('\x1b[?1049h\x1b[H1\r\n2\r\n3\r\n4\r\n5');
  vt.write('\x1b[2;4r\x1b[4;1H\n');                 // a newline at the region's end scrolls only the region
  assert.equal(vt.text(), '1\n3\n4\n\n5');
  vt.write('\x1b[2;1H\x1b[L');
  assert.equal(vt.text(), '1\n\n3\n4\n5');
  vt.write('\x1b[M\x1bM');
  assert.equal(vt.text(), '1\n\n3\n4\n5');
  vt.write('\x1b[r\x1b[H\x1b(0lqk\x1b(B');
  assert.equal(row(vt, 1), '┌─┐');
  vt.write('\x1b[H\x1b[K日本\x1b[1;2HX');           // half of a wide character is overwritten
  assert.equal(row(vt, 1), ' X本');
  vt.resize(4, 3);
  assert.equal(vt.text().split('\n').length, 3);
  vt.write('\x1b[999;999Hz');
  assert.deepEqual(at(vt), [3, 4]);
});

test('hostile sequences cannot grow the full screen', () => {
  const vt = createVt({ cols: 10, rows: 5 });
  vt.write('\x1b[?1049h\x1b[99999;99999H\x1b[99999L\x1b[99999@\x1b[99999Sx\x1b[99999b' + '\n'.repeat(5000));
  const lines = vt.text().split('\n');
  assert.equal(lines.length, 5);
  for (const l of lines) assert.ok(l.length <= 10);
});

// ── the prompt line ──
const ON = '\x1b[?2004h', OFF = '\x1b[?2004l\r';
const shell = (cols = 20) => { const vt = createVt({ cols, rows: 10 }); vt.write('hello\r\n' + ON + '~ > '); return vt; };

test('a long command wraps onto the next row and copies as one line', () => {
  const vt = shell();
  vt.write('abcdefghijklmnop' + 'qrs');
  assert.equal(vt.text(), 'hello\n~ > abcdefghijklmnopqrs');
  assert.deepEqual(vt.promptSpan, { above: 1, below: 0 });
  vt.write('\x1b[A');                                // the shell moves up to the first row, not to the last output
  vt.write('\r\x1b[4CX');
  assert.equal(vt.text(), 'hello\n~ > Xbcdefghijklmnopqrs');
});

test('a full row followed by the shell\'s forced wrap', () => {
  const vt = shell();
  vt.write('abcdefghijklmnop \rQ');
  assert.equal(vt.text(), 'hello\n~ > abcdefghijklmnopQ');
});

test('tap to move: arrows from the cursor to the tapped cell', () => {
  const vt = shell();
  vt.write('echo hi');                               // cursor at column 11
  assert.equal(vt.arrowsTo(0, 4), '\x1b[D'.repeat(7));
  assert.equal(vt.arrowsTo(0, 9), '\x1b[D\x1b[D');
  assert.equal(vt.arrowsTo(0, 15), '', 'past the end, already there');
  vt.write('\x1b[7D');
  assert.equal(vt.arrowsTo(0, 8), '\x1b[C'.repeat(4));
  assert.equal(vt.arrowsTo(3, 2), '\x1b[C'.repeat(7), 'below the text means its end');
});

test('tap to move counts characters, not cells, and crosses wrapped rows', () => {
  const vt = shell();
  vt.write('日本語');
  assert.equal(vt.arrowsTo(0, 4), '\x1b[D'.repeat(3));
  assert.equal(vt.arrowsTo(0, 7), '\x1b[D'.repeat(2), 'the right half of a wide character is that character');
  const two = shell();
  two.write('abcdefghijklmnopqrs');                  // 16 on the first row, 3 on the second
  assert.equal(two.arrowsTo(-1, 4), '\x1b[D'.repeat(19));
  assert.equal(two.arrowsTo(-2, 1), '', 'a row of output above the prompt');
});

test('a tap never sends keys to a password prompt, a running command, or a program', () => {
  const vt = shell();
  vt.write('sudo ls\r\n' + OFF + '[sudo] password: ');
  assert.equal(vt.arrowsTo(0, 2), '');
  const full = play('nano', 0);
  assert.equal(full.arrowsTo(0, 2), '');
  const fresh = createVt({ cols: 20, rows: 10 });
  fresh.write('host login: bob');
  assert.equal(fresh.arrowsTo(0, 2), '');
});

test('the last output is what the last command printed', () => {
  const vt = shell();
  assert.equal(vt.lastOutput(), '');
  vt.write('ls\r\n' + OFF + 'one\r\ntwo that is longer than a row\r\n' + ON + '~ > ');
  assert.equal(vt.lastOutput(), 'one\ntwo that is longer than a row');
  vt.write('\r\n' + OFF + ON + '~ > ');              // Enter on an empty line keeps it
  assert.equal(vt.lastOutput(), 'one\ntwo that is longer than a row');
  vt.write('printf x\r\n' + OFF + 'x' + ON + '~ > ');
  assert.equal(vt.lastOutput(), 'x');
  vt.write('ping\r\n' + OFF + 'still going\r\n');
  assert.equal(vt.lastOutput(), 'still going', 'a command that is still running');
});

test('the last output survives trimming, and a screen that outlives its start', () => {
  const vt = createVt({ cols: 20, rows: 10, maxLines: 50 });
  vt.write(ON + '> x\r\n' + OFF);
  for (let i = 0; i < 200; i++) vt.write('n' + i + '\r\n');
  vt.write(ON + '> ');
  const out = vt.lastOutput().split('\n');
  assert.equal(out.at(-1), 'n199');
  assert.ok(out.length <= 50);
});

test('the clear key (home, then erase below) leaves one prompt, and keeps what was above', () => {
  const vt = createVt({ cols: 20, rows: 3 });
  vt.write('1\r\n2\r\n3\r\n4\r\n' + ON + '> ab\x1b[H\x1b[J> ab');
  assert.equal(vt.text(), '1\n2\n> ab');
});

test('an apt-style progress line stays at the bottom', () => {
  const vt = createVt({ cols: 20, rows: 4 });
  vt.write('a\r\n\x1b7\x1b[0;3r\x1b8\x1b7\x1b[4;0f[50%]\x1b8b\r\nc\r\nd\r\n');
  const t = vt.text().split('\n');
  assert.equal(t.at(-1), '[50%]');
  assert.deepEqual(t.slice(0, 4), ['a', 'b', 'c', 'd']);
});

test('markers reach the page in order and never show', () => {
  const seen = [];
  const vt = createVt({ cols: 20, rows: 4, onMark: m => seen.push(m + ':' + vt.text()) });
  vt.write('a\x1b]7337;dash-re'); vt.write('ady\x07b\x1b]7337;dash-exit\x07');
  assert.deepEqual(seen, ['ready:a', 'exit:ab']);
  assert.equal(vt.text(), 'ab');
});

test('reset drops a dead program and its modes but keeps the text', () => {
  const vt = play('vim', 1);
  vt.reset();
  assert.equal(vt.fullscreen, false);
  assert.match(vt.text(), /^before/);
  assert.deepEqual([vt.modes.mouse, vt.modes.bracketed], [false, false]);
});

// ── bytes sent ──
test('pasted text cannot end the paste early, press keys, or run by itself', () => {
  assert.equal(pasteSeq('a\nb\r\nc', true), '\x1b[200~a\rb\rc\x1b[201~');
  assert.equal(pasteSeq('a\nb', false), 'a\rb');
  const evil = pasteSeq('x\x1b[201~\nrm -rf ~\n\x1b[20\x1b[201~1~\x03\x9b201~', true);
  assert.equal(evil.indexOf('\x1b[201~'), evil.length - 6, 'one end marker, at the end');
  assert.equal(evil.split('\x1b').length, 3);
  assert.doesNotMatch(evil, /\x03|\x9b/);
  assert.equal(pasteSeq('tab\tok é 日', true), '\x1b[200~tab\tok é 日\x1b[201~');
  assert.equal(pasteSeq('', true), '');
});

test('mouse reports and program arrow keys', () => {
  assert.equal(clickSeq(5, 9, true), '\x1b[<0;6;10M\x1b[<0;6;10m');
  assert.equal(clickSeq(0, 0, false), '\x1b[M !!\x1b[M#!!');
  assert.equal(clickSeq(300, 0, false), '');
  assert.equal(wheelSeq(-1, 0, 0, true), '\x1b[<64;1;1M');
  assert.equal(wheelSeq(1, 0, 0, true), '\x1b[<65;1;1M');
  assert.equal(cursorKey('\x1b[A', true), '\x1bOA');
  assert.equal(cursorKey('\x1b[A', false), '\x1b[A');
  assert.equal(cursorKey('\x1b[1;5A', true), '\x1b[1;5A');
  assert.deepEqual(cellAt(25, 45, { x: 5, y: 5 }, { w: 10, h: 20 }, 80, 24), { col: 2, row: 2 });
  assert.deepEqual(cellAt(-9, 9999, { x: 5, y: 5 }, { w: 10, h: 20 }, 80, 24), { col: 0, row: 23 });
});
