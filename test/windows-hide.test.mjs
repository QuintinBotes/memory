import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// On Windows a child process without windowsHide flashes a console window, at every hook.
test('every child process memory starts outside the eval tools hides its window on Windows', () => {
  const files = readdirSync('src', { recursive: true }).filter((f) => f.endsWith('.ts') && !f.startsWith('eval'));
  const missing = [];
  for (const f of files) {
    const text = readFileSync(join('src', f), 'utf8');
    for (const m of text.matchAll(/\b(spawn|spawnSync|execFileSync|execFile)\(/g)) {
      const call = text.slice(m.index, text.indexOf(');', m.index));
      if (!call.includes('windowsHide: true')) missing.push(`${f}: ${call.slice(0, 60)}`);
    }
  }
  assert.deepEqual(missing, []);
});
