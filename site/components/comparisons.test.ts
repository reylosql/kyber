import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ROWS, TOOLS, type Cell } from './compare-rows.ts';
import { RW_COLS, RW_ROWS, type RwCell } from './related-work.ts';

/** The systems and the columns both tables cover, by their names in each. */
const SYSTEMS = {
  kyber: 'Kyber',
  notify: 'Postgres LISTEN / NOTIFY',
  supabase: 'Supabase Postgres Changes',
  neon: 'Neon Realtime',
  electric: 'Electric',
  zero: 'Rocicorp Zero',
  convex: 'Convex',
  hasura: 'Hasura Live Queries',
};
const COLUMNS: Record<string, (typeof RW_COLS)[number]> = {
  'Any Postgres SELECT': 'Any SQL',
  'Query results as row diffs': 'Row diffs',
  'Runs inside vanilla Postgres': 'In PG',
  'Postgres roles & RLS': 'PG RLS',
};

test("the homepage's marks agree with the whitepaper's", () => {
  assert.deepEqual(TOOLS.map((t) => t.id).filter((id) => id !== 'polling').sort(), Object.keys(SYSTEMS).sort());
  for (const [label, col] of Object.entries(COLUMNS)) {
    const row = ROWS.find((r) => r.label === label);
    assert.ok(row, label);
    for (const [id, name] of Object.entries(SYSTEMS)) {
      const home: Cell | undefined = row.cells[id];
      const paper: RwCell | undefined = RW_ROWS.find((r) => r.name === name)?.cells[RW_COLS.indexOf(col)];
      assert.ok(home && paper, `${name}, ${label}`);
      // The homepage has no partial mark, so a partial may be either, with a note that says why.
      if (paper.s === 'partial') assert.ok(home !== true && home.note, `${name}, ${label}: a partial needs a note`);
      else assert.equal(home === true || home.ok, paper.s === 'yes', `${name}, ${label}`);
    }
  }
});

test('every note fits its tooltip, and every no says why', () => {
  const notes = RW_ROWS.flatMap((r) => r.cells.map((c) => c.note ?? ''));
  for (const row of ROWS) for (const cell of Object.values(row.cells)) if (cell !== true) notes.push(cell.note);
  for (const note of notes) assert.ok(note.length > 0 && note.length <= 100, `${note.length}: ${note}`);
});
