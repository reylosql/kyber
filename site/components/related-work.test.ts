import assert from 'node:assert/strict';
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
