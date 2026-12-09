import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setup, run } from './helpers.mjs';

// #199: a capture that rewords what an item already says is a repeat; a different number or a negation is not.
function capture(s, lines, session) {
  const path = join(s.data, 'config.json');
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), capture: { model: 'fake' } }));
  const file = join(s.base, `${session}.jsonl`);
  const msg = (type, text) => JSON.stringify({ type, message: { content: [{ type: 'text', text }] } });
  const noise = Array.from({ length: 12 }, (_, i) => msg(i % 2 ? 'assistant' : 'user', `ok, looking at step ${i}; running the tests again`));
  writeFileSync(file, [...noise, ...lines.map((l) => msg('assistant', `LESSON: ${l}`)), msg('user', 'thanks')].join('\n') + '\n');
  const r = run(['capture', '--foreground'], { cwd: s.acmeApi, data: s.data, config: s.configA, input: JSON.stringify({ session_id: session, hook_event_name: 'SessionEnd', transcript_path: file, cwd: s.acmeApi }) });
  assert.equal(r.status, 0, r.stderr);
}
const sql = (s, text, ...args) => {
  const db = new DatabaseSync(join(s.data, 'tenants/acme.sqlite'));
  try {
    return db.prepare(text).all(...args);
  } finally {
    db.close();
  }
};
const active = (s) => sql(s, "SELECT statement, seen, provisional_at FROM items WHERE status = 'active' ORDER BY created_at");

const A = 'The background monitor expires after 30 minutes and must be re-armed explicitly if the watch is still needed';
const A2 = 'Monitors expire after 30 minutes and must be re-armed if the watch is still needed';

test('a reworded capture from another session merges into the item, counts as seen twice, and promotes it', () => {
  const s = setup();
  capture(s, [A], 's1');
  capture(s, [A2], 's2');
  const rows = active(s);
  assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.equal(rows[0].seen, 2);
  assert.equal(rows[0].provisional_at, null);
});

test('a different number or a negation is a different claim, not a repeat', () => {
  const s = setup();
  capture(s, [A], 's1');
  capture(s, ['The background monitor expires after 45 minutes and must be re-armed explicitly if the watch is still needed'], 's2');
  capture(s, ['The background monitor never expires after 30 minutes and must not be re-armed explicitly if the watch is still needed'], 's3');
  assert.equal(sql(s, 'SELECT count(*) AS n FROM items')[0].n, 3, 'three items, none merged');
  assert.equal(sql(s, 'SELECT max(seen) AS m FROM items')[0].m, 1, 'nothing merged');
});

test('sweep --dedupe merges earlier repeats into the oldest, previews with --dry-run, and leaves owner items alone', () => {
  const s = setup();
  capture(s, [A], 's1');
  // As stored before #199: a second item with the same claim.
  const db = new DatabaseSync(join(s.data, 'tenants/acme.sqlite'));
  const [orig] = db.prepare('SELECT * FROM items').all();
  db.prepare(`INSERT INTO items (id, tenant, scope, scope_key, type, statement, statement_key, status, authority, origin_trust, anchors_json, valid_from, created_at, origin_repository, provisional_at)
    VALUES ('m-00000000aa', ?, 'repository', ?, ?, ?, 'k2', 'active', 'advisory', 'agent', '[]', ?, ?, ?, ?)`).run(orig.tenant, orig.scope_key, orig.type, A2, new Date(Date.now() + 1000).toISOString(), new Date(Date.now() + 1000).toISOString(), orig.scope_key, orig.provisional_at);
  db.prepare("INSERT INTO evidence (id, item_id, source_ref, author_role, quote_hash, captured_at, extractor) VALUES ('e-00000000aa', 'm-00000000aa', 'capture:claude-code:s9:s9.jsonl', 'agent', 'h', ?, 'deterministic')").run(new Date().toISOString());
  db.close();
  const dry = run(['sweep', '--dedupe', '--dry-run'], { cwd: s.acmeApi, data: s.data, config: s.configA });
  assert.match(dry.stdout, /m-00000000aa -> m-/);
  assert.match(dry.stdout, /1 captured item would be merged/);
  assert.equal(active(s).length, 2);
  const real = run(['sweep', '--dedupe'], { cwd: s.acmeApi, data: s.data, config: s.configA });
  assert.match(real.stdout, /1 captured item were merged/);
  const rows = active(s);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].seen, 2);
  assert.equal(rows[0].provisional_at, null, 'two sources: promoted');
  assert.match(sql(s, "SELECT status_reason FROM items WHERE id = 'm-00000000aa'")[0].status_reason, /merged into m-/);
});
