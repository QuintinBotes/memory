import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setup, run, tools, sessionStart, fenced } from './helpers.mjs';

// #200: captured items are provisional until something shows they are worth the session slice.
const configure = (s, patch) => {
  const path = join(s.data, 'config.json');
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), ...patch }));
};
function capture(s, lines, session = 's1') {
  configure(s, { capture: { model: 'fake' } });
  const file = join(s.base, `${session}.jsonl`);
  const msg = (type, text) => JSON.stringify({ type, message: { content: [{ type: 'text', text }] } });
  const noise = Array.from({ length: 12 }, (_, i) => msg(i % 2 ? 'assistant' : 'user', `ok, looking at step ${i}; running the tests again`));
  writeFileSync(file, [...noise, ...lines.map((l) => msg('assistant', `LESSON: ${l}`)), msg('user', 'thanks')].join('\n') + '\n');
  const r = run(['capture', '--foreground'], { cwd: s.acmeApi, data: s.data, config: s.configA, input: JSON.stringify({ session_id: session, hook_event_name: 'SessionEnd', transcript_path: file, cwd: s.acmeApi }) });
  assert.equal(r.status, 0, r.stderr);
  return r;
}
const sql = (s, text, ...args) => {
  const db = new DatabaseSync(join(s.data, 'tenants/acme.sqlite'));
  try {
    return db.prepare(text).all(...args);
  } finally {
    db.close();
  }
};
const item = (s, statement) => sql(s, 'SELECT id, status, provisional_at, seen FROM items WHERE statement = ?', statement)[0];
const slice = (s) => sessionStart(s.acmeApi, s.data, s.configA).stdout;
const search = (s, query) => tools(s.acmeApi, s.data, s.configA, [['memory_search', { query }]])[0].text;
const cli = (s, ...args) => run(args, { cwd: s.acmeApi, data: s.data, config: s.configA });

const LOCK = 'The ledger lock must be held whenever consume runs';

test('a captured item is provisional: searchable, never in the session slice', () => {
  const s = setup();
  capture(s, [LOCK]);
  const it = item(s, LOCK);
  assert.equal(it.status, 'active');
  assert.ok(it.provisional_at !== null);
  assert.ok(!slice(s).includes(LOCK));
  assert.ok(fenced(search(s, 'ledger lock consume')).some((l) => l.includes(LOCK)));
});

test('the same lesson from a second session is promoted, with an audit event naming why', () => {
  const s = setup();
  capture(s, [LOCK], 's1');
  capture(s, [LOCK], 's2');
  const it = item(s, LOCK);
  assert.equal(it.seen, 2);
  assert.equal(it.provisional_at, null);
  assert.match(sql(s, "SELECT metadata_json FROM audit_events WHERE action = 'item_promoted' AND subject_id = ?", it.id)[0].metadata_json, /"by":"recurred"/);
  assert.ok(slice(s).includes(LOCK));
});

test('helped feedback promotes; approve promotes; reject drops so it is not captured as new again', () => {
  const s = setup();
  const A = 'Refunds go through the ledger service and never write the table directly';
  const B = 'Migrations run in a transaction and are reversible by default';
  capture(s, [LOCK, A, B]);
  const [fb] = tools(s.acmeApi, s.data, s.configA, [['memory_feedback', { id: item(s, LOCK).id, signal: 'helped' }]]);
  assert.equal(fb.isError, false, fb.text);
  assert.equal(item(s, LOCK).provisional_at, null);
  assert.match(cli(s, 'approve', item(s, A).id).stdout, /no longer provisional/);
  assert.equal(item(s, A).provisional_at, null);
  assert.match(cli(s, 'reject', item(s, B).id).stdout, /rejected/);
  assert.equal(item(s, B).status, 'rejected');
  capture(s, [B], 's9');
  assert.equal(sql(s, "SELECT count(*) AS n FROM items WHERE statement = ? AND status = 'active'", B)[0].n, 0, 'a dropped statement does not come back');
});

test('a provisional item reads as expired 30 days after capture; a promoted one does not', () => {
  const s = setup();
  const A = 'Refunds go through the ledger service and never write the table directly';
  capture(s, [LOCK, A]);
  const old = new Date(Date.now() - 31 * 86_400_000).toISOString();
  sql(s, 'UPDATE items SET provisional_at = ?', old);
  cli(s, 'approve', item(s, A).id);
  const found = search(s, 'ledger lock consume refunds service table');
  assert.ok(!found.includes(LOCK), found);
  assert.ok(found.includes(A), found);
});

test('episode notes are left out at capture; a rule that cites a PR is kept', () => {
  const s = setup();
  const notes = ['PRs #462 and #470 are held until #427 merges', 'The assistant tested the claim on a small made-up repository', 'As instructed, the branch was rebased before the merge'];
  const RULE = 'PRs that add a migration are never merged by the bot, as #483 showed';
  const r = capture(s, [...notes, RULE]);
  assert.match(r.stdout + r.stderr, /left out 3/);
  for (const n of notes) assert.equal(item(s, n), undefined, n);
  assert.ok(item(s, RULE));
});

test('review --triage groups provisional items with a key, and triage keep/drop/top decide a group', () => {
  const s = setup();
  capture(s, [
    'The ledger rounds amounts down to whole cents',
    'The ledger rejects negative amounts at the boundary',
    'The ledger writes one audit row per transfer',
    'Deploys wait for the staging soak before production',
  ]);
  const { groups } = JSON.parse(cli(s, 'review', '--triage', '--json').stdout);
  assert.ok(groups.length >= 1 && groups.length <= 30);
  assert.equal(groups.reduce((n, g) => n + g.ids.length, 0), 4);
  for (const g of groups) assert.match(g.key, /^g\d+$/);
  const text = cli(s, 'review', '--triage').stdout;
  assert.match(text, /Provisional items: 4 in \d+ groups/);
  assert.equal(fenced(text).length > 0, true);
  const [first, ...rest] = groups;
  assert.notEqual(cli(s, 'triage', first.key, 'keep').status, 0, 'refused outside a terminal');
  assert.equal(sql(s, 'SELECT count(*) AS n FROM items WHERE provisional_at IS NULL')[0].n, 0, 'a refused triage decides nothing');
  const kept = run(['triage', first.key, 'top=1', '--yes-non-interactive'], { cwd: s.acmeApi, data: s.data, config: s.configA });
  assert.equal(kept.status, 0, kept.stderr);
  const promoted = sql(s, 'SELECT count(*) AS n FROM items WHERE provisional_at IS NULL AND status = ?', 'active')[0].n;
  assert.equal(promoted, 1);
  assert.equal(sql(s, "SELECT count(*) AS n FROM items WHERE status = 'rejected'")[0].n, first.ids.length - 1);
  if (rest.length > 0) assert.ok(JSON.parse(cli(s, 'review', '--triage', '--json').stdout).groups.length >= 1);
});

test('sweep --provisional moves unreviewed captures to provisional, previews with --dry-run, and leaves owner items alone', () => {
  const s = setup();
  capture(s, [LOCK]);
  sql(s, 'UPDATE items SET provisional_at = NULL'); // as captured before #200
  assert.equal(cli(s, 'remember', '--', 'Releases are cut from main only').status, 0);
  const dry = cli(s, 'sweep', '--provisional', '--dry-run');
  assert.match(dry.stdout, /acme\/api: 1/);
  assert.match(dry.stdout, /1 captured item would become provisional; nothing was changed/);
  assert.equal(item(s, LOCK).provisional_at, null);
  assert.match(cli(s, 'sweep', '--provisional').stdout, /1 captured item are provisional now/);
  assert.ok(item(s, LOCK).provisional_at !== null);
  assert.equal(item(s, 'Releases are cut from main only').provisional_at, null);
});

test('share leaves provisional items out and counts them', () => {
  const s = setup();
  capture(s, [LOCK]);
  const r = run(['share', '--dry-run'], { cwd: s.acmeApi, data: s.data, config: s.configA });
  assert.equal(r.status, 0, r.stderr);
  const report = JSON.parse(r.stdout.slice(r.stdout.indexOf('{'), r.stdout.lastIndexOf('}') + 1));
  assert.equal(report.written, 0);
  assert.equal(report.withheld.provisional, 1);
});

test('#198 an item the owner stated or approved ranks before an agent capture of the same scope and support, even one marked helped', () => {
  const s = setup();
  capture(s, [LOCK]);
  const [fb] = tools(s.acmeApi, s.data, s.configA, [['memory_feedback', { id: item(s, LOCK).id, signal: 'helped' }]]);
  assert.equal(fb.isError, false, fb.text);
  const MINE = 'Releases are cut from the main branch only';
  assert.equal(cli(s, 'remember', '--', MINE).status, 0);
  const rows = fenced(slice(s)).filter((l) => l.startsWith('- '));
  assert.match(rows[0], new RegExp(MINE));
  assert.match(rows[1], new RegExp(LOCK));
  // Approving a capture is the owner's word too.
  const OTHER = 'Migrations run in a transaction and are reversible by default';
  capture(s, [OTHER], 's2');
  cli(s, 'approve', item(s, OTHER).id);
  const after = fenced(slice(s)).filter((l) => l.startsWith('- '));
  assert.ok(after.findIndex((l) => l.includes(OTHER)) < after.findIndex((l) => l.includes(LOCK)), after.join('\n'));
});
