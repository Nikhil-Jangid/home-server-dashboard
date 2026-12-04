import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STOR_PICK_KEY, pickDrive, slotBoxes, coreLayout } from '../www/js/vitals.js';

const fs = [{ mnt: '/', os: true, pct: 20 }, { mnt: '/srv/data', os: false, pct: 60 }];

test('pickDrive keeps the saved drive while it is mounted, otherwise all drives (null)', () => {
  assert.equal(STOR_PICK_KEY, 'dash.storagePick');
  assert.equal(pickDrive(fs, '/srv/data').mnt, '/srv/data');
  assert.equal(pickDrive(fs, '/media/usb'), null);
  assert.equal(pickDrive(fs, null), null);
  assert.equal(pickDrive(fs, ''), null);
  assert.equal(pickDrive(undefined, '/'), null);
});

const mod = (slot, gb, type = 'DDR4', speed = 3200) => ({ slot, gb, type: gb ? type : null, speed: gb ? speed : null, form: null });

test('up to four slots get a box each, numbered, with empty ones marked', () => {
  const b = slotBoxes([mod('DIMM A', 8), mod('DIMM B', null)]);
  assert.deepEqual(b.map(x => [x.name, x.text, x.empty]), [['Slot 1', '8 GB DDR4', false], ['Slot 2', 'Empty', true]]);
  assert.equal(b[0].speed, 3200);
  assert.match(b[0].title, /DIMM A/);
});

test('a single module, a small one and an unknown type all read sensibly', () => {
  assert.deepEqual(slotBoxes([{ slot: 'DIMM 0', gb: 0.5, type: null, speed: null, form: null }]).map(x => x.text), ['512 MB']);
  assert.deepEqual(slotBoxes([]), []);
  assert.deepEqual(slotBoxes(undefined), []);
});

test('a board with many slots groups identical modules and the empty slots, so it still fits', () => {
  const slots = [mod('A1', 16), mod('A2', null), mod('B1', 16), mod('B2', null), mod('C1', 16), mod('C2', null), mod('D1', 32, 'DDR4', 2933), mod('D2', null)];
  const b = slotBoxes(slots);
  assert.deepEqual(b.map(x => [x.name, x.text, x.empty]), [['3 modules', '16 GB DDR4', false], ['1 module', '32 GB DDR4', false], ['4 slots', 'Empty', true]]);
  assert.match(b[0].title, /A1, B1, C1/);
});

test('coreLayout: a graph per thread up to 8, bars beyond, nothing without data', () => {
  assert.deepEqual(coreLayout(0), { mode: 'none' });
  assert.deepEqual(coreLayout(1), { mode: 'sparks', cols: 1 });
  assert.deepEqual(coreLayout(4), { mode: 'sparks', cols: 4 });
  assert.deepEqual(coreLayout(8), { mode: 'sparks', cols: 4 });
  assert.deepEqual(coreLayout(64), { mode: 'bars' });
});
