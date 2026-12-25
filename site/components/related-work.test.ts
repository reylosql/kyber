import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { RW_COLS, RW_ROWS, RW_STATE_WORD, relatedWorkMarkdown } from './related-work.ts';

test('the Markdown table holds every row, mark and note the page draws, one cell each', () => {
  const lines = relatedWorkMarkdown().split('\n');
  assert.equal(lines.length, RW_ROWS.length + 2);
  for (const [i, row] of RW_ROWS.entries()) {
    const cells = lines[i + 2]!.split(/(?<!\\)\|/).slice(1, -1).map((c) => c.trim().replaceAll('\\|', '|'));
    assert.equal(cells.length, RW_COLS.length + 1, row.name);
    assert.ok(cells[0]!.includes(row.name), row.name);
    row.cells.forEach((c, j) => {
      assert.equal(cells[j + 1], c.note ? `${RW_STATE_WORD[c.s]}: ${c.note}` : RW_STATE_WORD[c.s], `${row.name}, ${RW_COLS[j]}`);
    });
  }
});

/** The systems the text names otherwise than the table does. */
const IN_TEXT: Record<string, string> = {
  'SQL Server QN': 'SQL Server',
  'Supabase Postgres Changes': 'Supabase Realtime',
  'Hasura Live Queries': 'Hasura',
};

test('the text under the table names every system in it', () => {
  const page = readFileSync(new URL('../content/docs/whitepaper.mdx', import.meta.url), 'utf8');
  const text = page.split('<RelatedWorkTable />')[1]!.split('\n## ')[0]!.replaceAll('`', '');
  for (const system of RW_ROWS.flatMap((r) => r.name.split(' / '))) {
    assert.ok(text.includes(IN_TEXT[system] ?? system), system);
  }
});
