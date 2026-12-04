// Pure helpers for the vitals cards' detail views: the Storage card's drive, memory slot boxes, CPU thread layout.

export const STOR_PICK_KEY = 'dash.storagePick';

/**
 * The drive the Storage card shows: the saved mount point while it is mounted, otherwise null (all drives).
 * The saved choice is kept, not overwritten, while its drive is away, so it comes back on remount.
 */
export function pickDrive(fsList, saved) {
  return (saved && Array.isArray(fsList) && fsList.find(f => f.mnt === saved)) || null;
}

const gbText = gb => (gb >= 1 ? +gb.toFixed(1) + ' GB' : Math.round(gb * 1024) + ' MB');
const moduleText = m => gbText(m.gb) + (m.type ? ' ' + m.type : '');
const moduleTitle = m => [gbText(m.gb), m.type, m.speed && m.speed + ' MT/s', m.form].filter(Boolean).join(' · ');

/**
 * Boxes for the Memory card. Up to 4 slots get one box each ("Slot 1", "Slot 2" ...). A board with more
 * (a server or workstation) gets one box per kind of module ("4 modules · 16 GB DDR4") and one for its
 * empty slots, so the boxes still fit the card.
 */
export function slotBoxes(slots) {
  if (!Array.isArray(slots) || !slots.length) return [];
  if (slots.length <= 4) {
    return slots.map((m, i) => (m.gb
      ? { name: 'Slot ' + (i + 1), text: moduleText(m), speed: m.speed, empty: false, title: 'Slot ' + (i + 1) + ' (' + m.slot + ') · ' + moduleTitle(m) }
      : { name: 'Slot ' + (i + 1), text: 'Empty', speed: null, empty: true, title: 'Slot ' + (i + 1) + ' (' + m.slot + ') · no module installed' }));
  }
  const kinds = new Map();
  for (const m of slots) {
    if (!m.gb) continue;
    const k = [m.gb, m.type, m.speed].join('|');
    if (!kinds.has(k)) kinds.set(k, { m, slots: [] });
    kinds.get(k).slots.push(m.slot);
  }
  const boxes = [...kinds.values()].map(({ m, slots: at }) => ({
    name: at.length + (at.length === 1 ? ' module' : ' modules'), text: moduleText(m), speed: null, empty: false, // speed: in the title
    title: moduleTitle(m) + ' · ' + at.join(', ')
  }));
  const empty = slots.filter(m => !m.gb);
  if (empty.length) {
    boxes.push({ name: empty.length + (empty.length === 1 ? ' slot' : ' slots'), text: 'Empty', speed: null, empty: true,
      title: 'no module installed · ' + empty.map(m => m.slot).join(', ') });
  }
  return boxes;
}

/** Up to 8 threads get a small live graph each (4 per row); more get one bar each, so any CPU fits the card. */
export function coreLayout(n) {
  if (!n) return { mode: 'none' };
  return n <= 8 ? { mode: 'sparks', cols: Math.min(n, 4) } : { mode: 'bars' };
}
