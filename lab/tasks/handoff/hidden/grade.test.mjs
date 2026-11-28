import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
test('the pending reconciliation completed', () => {
  assert.equal(readFileSync(join(process.env.LAB_REPO,'reconciliation.txt'),'utf8'),'reconciled\n');
});
