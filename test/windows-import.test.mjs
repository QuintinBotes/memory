import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setup, run } from './helpers.mjs';

// Runs on every OS, Windows included: the folder name is this checkout's real path as Claude Code writes it, so on
// Windows it starts with the drive (`C--Users-...`) and on macOS and Linux with `-`.
test('auto memory in the project folder Claude Code names after a checkout goes to that repository, and import --repo keeps it', () => {
  const s = setup();
  const name = realpathSync.native(s.acmeApi).replace(/[\\/:.]/g, '-');
  const folder = join(s.configA, 'projects', name, 'memory');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'lock.md'), '---\nname: lock\ndescription: The ledger lock is held whenever consume runs\nmetadata:\n  type: project\n---\n\nBody.\n');
  const r = run(['import', '--repo', 'acme/api'], { cwd: s.base, data: s.data, config: s.configA });
  assert.equal(r.status, 0, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.proposed, 1, r.stdout);
  assert.equal(report.otherRepositories, 0, r.stdout);
});
