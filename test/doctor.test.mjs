import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { remember, run, setup } from './helpers.mjs';

// A key is set so capture's line does not depend on whether this machine has claude on PATH.
const doctor = (s, cwd, { config = s.configA, env = { ANTHROPIC_API_KEY: 'unused' }, path, json = false } = {}) =>
  run(['doctor', ...(json ? ['--json'] : [])], { cwd, data: s.data, config, env, path });
const line = (stdout, id) => stdout.split('\n').find((l) => l.split(/\s+/)[1] === id) ?? '';
const fixOf = (stdout, id) => {
  const lines = stdout.split('\n');
  const next = lines[lines.indexOf(line(stdout, id)) + 1] ?? '';
  return next.trim().startsWith('fix: ') ? next.trim().slice(5) : '';
};
const editConfig = (s, change) => {
  const file = join(s.data, 'config.json');
  const config = JSON.parse(readFileSync(file, 'utf8'));
  change(config);
  writeFileSync(file, JSON.stringify(config));
};

test('SC1: a consented, bound repository with everything working exits 0 with every line ok or off', () => {
  const s = setup();
  const r = doctor(s, s.acmeApi);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const statuses = r.stdout.split('\n').filter((l) => /^\S/.test(l)).map((l) => l.split(/\s+/)[0]);
  assert.ok(statuses.length >= 10);
  assert.deepEqual([...new Set(statuses)].filter((st) => st !== 'ok' && st !== 'off'), []);
  assert.match(line(r.stdout, 'tenant'), /^ok\s+tenant\s+acme\/api is tenant acme/);
  assert.match(line(r.stdout, 'binding'), /^ok/);
  assert.match(line(r.stdout, 'mcp'), /^ok .*answers initialize/);
});

test('SC2: a remote that matches no tenant fails the tenant line, naming the remote and the init that would match it', () => {
  const s = setup();
  const r = doctor(s, s.loose);
  assert.equal(r.status, 1);
  assert.match(line(r.stdout, 'tenant'), /^fail\s+tenant\s+loose\/tool \(remote https:\/\/github\.com\/loose\/tool\.git\) matches no tenant/);
  // --bind replaces the config's list, so the fix keeps the tenants already bound.
  assert.equal(fixOf(r.stdout, 'tenant'), 'memory init --tenant loose=loose/* --bind acme,beta,loose --confirm');
});

test('a config not bound to the tenant fails the binding line; no remote is off, not a failure', () => {
  const s = setup();
  const b = doctor(s, s.acmeApi, { config: s.configB });
  assert.equal(b.status, 1);
  assert.match(line(b.stdout, 'binding'), /^fail .* is not bound to acme/);
  assert.equal(fixOf(b.stdout, 'binding'), 'memory init --bind beta,acme --confirm');
  const n = doctor(s, s.noRemote);
  assert.equal(n.status, 0, n.stdout);
  assert.match(line(n.stdout, 'tenant'), /^off .*no origin remote here that names a repository/);
});

test('SC3: a consent one plan version behind names each category not yet agreed and memory init --confirm', () => {
  const s = setup();
  editConfig(s, (c) => (c.consent.version = 12));
  const r = doctor(s, s.acmeApi);
  assert.equal(r.status, 1);
  assert.match(line(r.stdout, 'consent'), /^fail .*agreed to plan version 12 of \d+; not yet agreed: embeddings(, [a-zA-Z-]+)*$/);
  assert.equal(fixOf(r.stdout, 'consent'), 'memory init --confirm');
});

test('SC4: no key and no claude on PATH fails capture with that reason; capture disabled in config.json is off', () => {
  const s = setup();
  const bin = join(s.base, 'bin');
  mkdirSync(bin);
  symlinkSync(execFileSync('which', ['git'], { encoding: 'utf8' }).trim(), join(bin, 'git'));
  const r = doctor(s, s.acmeApi, { env: {}, path: bin });
  assert.equal(r.status, 1);
  assert.match(line(r.stdout, 'capture'), /^fail\s+capture\s+no ANTHROPIC_API_KEY and no claude on PATH/);
  editConfig(s, (c) => (c.capture = { enabled: false }));
  const o = doctor(s, s.acmeApi, { env: {}, path: bin });
  assert.equal(o.status, 0, o.stdout);
  assert.match(line(o.stdout, 'capture'), /^off\s+capture\s+capture\.enabled is false in config\.json/);
});

test('SC5: recall turned off by two reverts says so and names memory init --recall on', () => {
  const s = setup();
  editConfig(s, (c) => (c.recallOff = { reason: 'two memory-linked reverts within seven days', at: '2026-11-01T00:00:00.000Z' }));
  const r = doctor(s, s.acmeApi);
  assert.equal(r.status, 1);
  assert.match(line(r.stdout, 'recall'), /^fail\s+recall\s+off since 2026-11-01T00:00:00\.000Z: two memory-linked reverts within seven days/);
  assert.match(fixOf(r.stdout, 'recall'), /^memory init --recall on/);
});

test('SC6: the last capture run is shown from logs/capture.jsonl: kept n, or skipped with its reason', () => {
  const s = setup();
  mkdirSync(join(s.data, 'logs'));
  const log = join(s.data, 'logs', 'capture.jsonl');
  const kept = { at: '2026-11-02T10:00:00.000Z', session: 's1', agent: 'claude-code', model: 'claude-haiku-5-5', inputTokens: 900, outputTokens: 40, candidates: 3, saved: 2, merged: 1 };
  const skipped = { at: '2026-11-02T11:00:00.000Z', session: 's1', agent: 'claude-code', skipped: 'shorter than 4000 characters', saved: 0 };
  writeFileSync(log, `${JSON.stringify(skipped)}\n${JSON.stringify(kept)}\n`);
  assert.match(line(doctor(s, s.acmeApi).stdout, 'capture'), /last run 2026-11-02T10:00:00\.000Z: kept 2, merged 1$/);
  writeFileSync(log, `${JSON.stringify(kept)}\n${JSON.stringify(skipped)}\n`);
  assert.match(line(doctor(s, s.acmeApi).stdout, 'capture'), /last run 2026-11-02T11:00:00\.000Z: skipped, shorter than 4000 characters$/);
});

test('SC7: --json prints one object per check with id, status and fix, the same bytes for the same state', () => {
  const s = setup();
  const a = doctor(s, s.loose, { json: true });
  const b = doctor(s, s.loose, { json: true });
  assert.equal(a.status, 1);
  assert.equal(a.stdout, b.stdout);
  const checks = a.stdout.trim().split('\n').map((l) => JSON.parse(l));
  for (const c of checks) {
    assert.equal(typeof c.id, 'string');
    assert.ok(['ok', 'off', 'fail'].includes(c.status));
    assert.ok(c.fix === null || typeof c.fix === 'string');
  }
  assert.equal(checks.find((c) => c.id === 'tenant').status, 'fail');
  assert.equal(new Set(checks.map((c) => c.id)).size, checks.length);
});

test('SC8: doctor changes no file, opens only the tenant bound here and the person file, and prints no statement', () => {
  const s = setup();
  const statement = 'Releases are cut from the main branch only';
  assert.equal(remember(s.acmeApi, s.data, s.configA, statement).status, 0);
  assert.equal(remember(s.betaWeb, s.data, s.configA, 'Deploys wait for the staging soak').status, 0);
  assert.equal(remember(s.acmeApi, s.data, s.configA, 'Prefers short commit titles', '--scope', 'person').status, 0);
  const snapshot = () => {
    const out = {};
    for (const name of readdirSync(s.data, { recursive: true })) {
      const p = join(s.data, name);
      try {
        out[name] = readFileSync(p).toString('base64');
      } catch {
        out[name] = 'dir';
      }
    }
    return out;
  };
  const before = snapshot();
  const opens = join(s.base, 'opens.log');
  writeFileSync(opens, '');
  const r = run(['doctor'], { cwd: s.acmeApi, data: s.data, config: s.configA, env: { ANTHROPIC_API_KEY: 'unused', OPEN_LOG: opens } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(snapshot(), before);
  assert.match(line(r.stdout, 'items'), /acme\/api: 1 active, 0 proposed, 0 stale, 0 expired; person file: 1 active/);
  if (typeof DatabaseSync.prototype.location === 'function') {
    const opened = readFileSync(opens, 'utf8').trim().split('\n').map((p) => realpathSync(p));
    assert.deepEqual(opened.sort(), [join(s.data, 'person.sqlite'), join(s.data, 'tenants', 'acme.sqlite')].map((p) => realpathSync(p)).sort());
  }
  for (const text of [statement, 'staging soak', 'short commit titles']) assert.ok(!r.stdout.includes(text) && !r.stderr.includes(text));
});

test('#182 #183 a catalog marketplace with no pinned version reads off, a pinned newer version fails naming both, and the own marketplace is unchanged', () => {
  const s = setup();
  const plugins = join(s.configA, 'plugins');
  const market = (name, files) => {
    for (const [path, body] of Object.entries(files)) {
      mkdirSync(join(plugins, 'marketplaces', name, path, '..'), { recursive: true });
      writeFileSync(join(plugins, 'marketplaces', name, path), JSON.stringify(body));
    }
  };
  const install = (name) => {
    mkdirSync(plugins, { recursive: true });
    writeFileSync(join(plugins, 'installed_plugins.json'), JSON.stringify({ plugins: { [`memory@${name}`]: [{ version: '0.10.0' }] } }));
  };
  market('catalog', { '.claude-plugin/marketplace.json': { plugins: [{ name: 'memory', source: { source: 'github', repo: 'acme/memory' } }] } });
  market('pinned', { '.claude-plugin/marketplace.json': { plugins: [{ name: 'memory', version: '0.11.0', source: { source: 'github', repo: 'acme/memory' } }] } });
  market('own', { '.claude-plugin/plugin.json': { version: '0.10.0' } });
  install('catalog');
  assert.match(line(doctor(s, s.acmeApi).stdout, 'version'), /^off .*installed 0\.10\.0; the catalog marketplace does not pin a version/);
  install('pinned');
  assert.match(line(doctor(s, s.acmeApi).stdout, 'version'), /^fail .*installed 0\.10\.0, the pinned marketplace holds 0\.11\.0/);
  install('own');
  assert.match(line(doctor(s, s.acmeApi).stdout, 'version'), /^ok .*installed 0\.10\.0, as the own marketplace holds/);
});

test('#201 doctor shows whether prompt recall is on and which subagent types get the slice', () => {
  const s = setup();
  let r = doctor(s, s.acmeApi);
  assert.match(line(r.stdout, 'promptRecall'), /^off\s+promptRecall/);
  assert.match(fixOf(r.stdout, 'promptRecall'), /"promptRecall": true/);
  assert.match(line(r.stdout, 'subagents'), /^ok\s+subagents\s+the slice reaches general-purpose;/);
  editConfig(s, (c) => Object.assign(c, { promptRecall: true, subagentTypes: ['stack:scout'] }));
  r = doctor(s, s.acmeApi);
  assert.match(line(r.stdout, 'promptRecall'), /^ok\s+promptRecall\s+on/);
  assert.match(line(r.stdout, 'subagents'), /general-purpose, stack:scout;/);
});

test('#201 doctor names the subagent types that started without the slice in the last 7 days, once the plan covers it', () => {
  const s = setup();
  const start = (type) => run(['subagent-start'], { cwd: s.acmeApi, data: s.data, config: s.configA, input: JSON.stringify({ session_id: 's1', agent_id: 'a1', agent_type: type, cwd: s.acmeApi }) });
  for (const t of ['stack:scout', 'Explore', 'general-purpose']) assert.equal(start(t).status, 0);
  const log = join(s.data, 'logs', 'injections.jsonl');
  const lines = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.event === 'not-allowed');
  assert.deepEqual(lines.map((e) => e.agentType).sort(), ['Explore', 'stack:scout']);
  for (const e of lines) assert.deepEqual(Object.keys(e).sort(), ['agentType', 'at', 'event', 'session', 'via']);
  const r = doctor(s, s.acmeApi);
  assert.match(line(r.stdout, 'subagents'), /^off\s+subagents\s+the slice reaches general-purpose; in the last 7 days stack:scout started without it; Explore can never get it/);
  assert.match(fixOf(r.stdout, 'subagents'), /add "stack:scout" to "subagentTypes"/);
});

test('#201 the plan memory init prints lists each recall path, on or off, and its switch', () => {
  const s = setup();
  const r = run(['init', '--bind', 'acme'], { cwd: s.acmeApi, data: s.data, config: s.configA });
  const plan = JSON.parse(r.stdout);
  assert.ok(Array.isArray(plan.recall) && plan.recall.length >= 5, r.stdout);
  assert.ok(plan.recall.some((l) => /^The owner's prompt: off \(promptRecall/.test(l)));
  assert.ok(plan.recall.some((l) => /^Reading or editing anchored code: off \(pointOfAction/.test(l)));
});

test('doctor reads a store an earlier release wrote, before anything migrates it, and leaves it as it was', () => {
  const s = setup();
  assert.equal(remember(s.acmeApi, s.data, s.configA, 'Releases are cut from main', '--scope', 'repository').status, 0);
  for (const file of [join(s.data, 'tenants/acme.sqlite'), join(s.data, 'person.sqlite')]) {
    const db = new DatabaseSync(file);
    db.exec('ALTER TABLE items DROP COLUMN provisional_at; ALTER TABLE items DROP COLUMN seen; ALTER TABLE items DROP COLUMN pinned_at; PRAGMA user_version = 21; PRAGMA wal_checkpoint(TRUNCATE);');
    db.close();
  }
  const r = doctor(s, s.acmeApi);
  assert.doesNotMatch(r.stderr, /no such column/);
  assert.match(line(r.stdout, 'items'), /acme\/api: 1 active/);
  const after = new DatabaseSync(join(s.data, 'tenants/acme.sqlite'), { readOnly: true });
  assert.equal(after.prepare('PRAGMA user_version').get().user_version, 21, 'doctor never migrates');
  after.close();
});
