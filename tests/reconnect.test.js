import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createReconnect, reconnectDelay } from '../www/js/reconnect.js';
import { copyText } from '../www/js/copy.js';

function rig() {
  const r = { n: 0, timers: [], shown: true };
  r.rc = createReconnect({ connect: () => r.n++, visible: () => r.shown, setT: (f, ms) => r.timers.push({ f, ms, on: true }) - 1, clearT: i => { r.timers[i].on = false; } });
  r.fire = () => { const t = r.timers.at(-1); if (t.on) { t.on = false; t.f(); } };
  return r;
}

test('waits grow from 1 s to 30 s and start over after a good connection', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 9].map(a => reconnectDelay(a)), [1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  const r = rig();
  for (let i = 0; i < 3; i++) { r.rc.lost(); r.fire(); }
  assert.deepEqual(r.timers.map(t => t.ms), [1000, 2000, 4000]);
  assert.equal(r.n, 3);
  r.rc.opened(); r.rc.lost();
  assert.equal(r.timers.at(-1).ms, 1000);
});

test('a hidden page does not retry; showing it retries at once', () => {
  const r = rig();
  r.shown = false;
  r.rc.lost();
  assert.equal(r.timers.length, 0);
  r.rc.resume();
  assert.equal(r.n, 0, 'still hidden');
  r.shown = true; r.rc.resume();
  assert.equal(r.n, 1);
});

test('after exit, refusal or takeover nothing brings it back', () => {
  const r = rig();
  r.rc.lost(); r.rc.stop(); r.fire(); r.rc.resume();
  assert.equal(r.n, 0);
});

test('a login that timed out comes back only when the page is next shown', () => {
  const r = rig();
  r.rc.idle();
  assert.equal(r.timers.length, 0);
  r.rc.resume();
  assert.equal(r.n, 1);
});

test('copyText uses the clipboard on https and the copy command on plain http', async () => {
  let got = null;
  assert.equal(await copyText('hi', { nav: { clipboard: { writeText: async t => { got = t; } } }, doc: {} }), true);
  assert.equal(got, 'hi');
  const box = { style: {}, setAttribute() {}, focus() {}, setSelectionRange(a, b) { this.sel = [a, b]; }, remove() { this.gone = true; } };
  let back = 0;
  const doc = { createElement: () => box, body: { appendChild() {} }, execCommand: c => c === 'copy', activeElement: { focus() { back++; } } };
  assert.equal(await copyText('héllo', { nav: {}, doc }), true);
  assert.deepEqual([box.value, box.sel, box.gone, back], ['héllo', [0, 5], true, 1]);
  assert.equal(await copyText('x', { nav: { clipboard: { writeText: async () => { throw new Error('no'); } } }, doc: { ...doc, execCommand: () => false } }), false);
  assert.equal(await copyText('', { nav: {}, doc }), false);
});
