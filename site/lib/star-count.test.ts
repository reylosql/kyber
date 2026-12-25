import assert from 'node:assert/strict';
import { test } from 'node:test';
import { starCount } from './star-count.ts';

test('a star count is read from a Shields answer, and its phrases are not', () => {
  assert.equal(starCount({ label: 'stars', message: '790', value: '790' }), '790');
  assert.equal(starCount({ value: '1.2k' }), '1.2k');
  for (const body of [{ value: 'repo not found' }, { value: 'invalid' }, { value: '' }, { value: 790 }, {}, null, 'stars']) {
    assert.equal(starCount(body), null);
  }
});
