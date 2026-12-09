import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { remember, run, setup, tools } from './helpers.mjs';

// #191: a checkout with no origin remote declared as the repository it will become.
const ok = (r) => assert.equal(r.status, 0, r.stderr);
const init = (s, ...args) => run(['init', ...args], { cwd: s.base, data: s.data, config: s.configA });
const doctor = (s, cwd, config = s.configA) => run(['doctor'], { cwd, data: s.data, config, env: { ANTHROPIC_API_KEY: 'unused' } });
const line = (stdout, id) => stdout.split('\n').find((l) => l.split(/\s+/)[1] === id) ?? '';
const configOf = (s) => JSON.parse(readFileSync(join(s.data, 'config.json'), 'utf8'));
const addRemote = (dir, url) => execFileSync('git', ['remote', 'add', 'origin', url], { cwd: dir, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
const search = (s, cwd, query) => tools(cwd, s.data, s.configA, [['memory_search', { query }]])[0];

test('SC1: --declare shows in the plan, saves only with --confirm, and gives the checkout its repository and tenant', () => {
  const s = setup();
  const top = realpathSync(s.noRemote);
  // A path inside the checkout declares its top.
  mkdirSync(join(s.noRemote, 'docs'));
  const preview = init(s, '--declare', `${join(s.noRemote, 'docs')}=acme/Local`);
  ok(preview);
  assert.deepEqual(JSON.parse(preview.stdout).declared, { [top]: 'acme/local' });
  assert.match(preview.stderr, /Nothing was saved/);
  assert.equal(configOf(s).declared, undefined);
  assert.match(line(doctor(s, s.noRemote).stdout, 'tenant'), /^off .*no origin remote here/);

  ok(init(s, '--declare', `${s.noRemote}=acme/local`, '--confirm'));
  assert.deepEqual(configOf(s).declared, { [top]: 'acme/local' });
  assert.match(line(doctor(s, s.noRemote).stdout, 'tenant'), new RegExp(`^ok\\s+tenant\\s+${top.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')} is declared as acme/local, tenant acme`));

  ok(remember(s.noRemote, s.data, s.configA, 'Ledger design keeps entries append only', '--scope', 'repository'));
  const found = search(s, s.noRemote, 'ledger design append');
  assert.ok(found.text.includes('Ledger design keeps entries append only'), found.text);
  assert.doesNotMatch(found.text, /Only the person file was searched/);
  // A config not bound to acme gets no tenant from the declaration either.
  assert.match(line(doctor(s, s.noRemote, s.configB).stdout, 'binding'), /^fail .*not bound to acme/);
});

test('SC1: a declaration edited into config.json by hand leaves memory inert until confirmed', () => {
  const s = setup();
  const file = join(s.data, 'config.json');
  writeFileSync(file, JSON.stringify({ ...configOf(s), declared: { [realpathSync(s.noRemote)]: 'acme/local' } }));
  assert.match(line(doctor(s, s.noRemote).stdout, 'consent'), /^fail .*changed since you agreed/);
});

test('SC1: a remote naming the declared repository changes nothing; one naming another fails closed until declared again', () => {
  const s = setup();
  const top = realpathSync(s.noRemote);
  ok(init(s, '--declare', `${s.noRemote}=acme/local`, '--confirm'));
  ok(remember(s.noRemote, s.data, s.configA, 'Ledger design keeps entries append only', '--scope', 'repository'));

  addRemote(s.noRemote, 'https://github.com/acme/other.git');
  const d = doctor(s, s.noRemote);
  assert.match(line(d.stdout, 'tenant'), new RegExp(`^off .*is declared as acme/local, but its origin remote is https://github.com/acme/other.git; memory init --declare .*=acme/other --confirm updates the declaration`));
  const refused = remember(s.noRemote, s.data, s.configA, 'Another repository statement', '--scope', 'repository');
  assert.notEqual(refused.status, 0, refused.stdout);
  const quiet = search(s, s.noRemote, 'ledger design append');
  assert.ok(!quiet.text.includes('Ledger design keeps'), quiet.text);
  assert.match(quiet.text, /Only the person file was searched: .*is declared as acme\/local/);

  // Declaring again to the remote's repository needs its own --confirm; the item stays where it was put.
  ok(init(s, '--declare', `${s.noRemote}=acme/other`, '--confirm'));
  assert.deepEqual(configOf(s).declared, { [top]: 'acme/other' });
  assert.match(line(doctor(s, s.noRemote).stdout, 'tenant'), /^ok\s+tenant\s+acme\/other is tenant acme/);
  assert.ok(!search(s, s.noRemote, 'ledger design append').text.includes('Ledger design keeps'));
  assert.ok(tools(s.noRemote, s.data, s.configA, [['memory_search', { query: 'ledger design append', repository: 'acme/local' }]])[0].text.includes('Ledger design keeps'));
});

test('SC1: --declare refuses a path outside a checkout, a malformed repository and a checkout whose remote names another; off removes it', () => {
  const s = setup();
  const outside = join(s.base, 'not-a-checkout');
  mkdirSync(outside);
  assert.equal(init(s, '--declare', `${outside}=acme/local`).status, 2);
  assert.equal(init(s, '--declare', `${s.noRemote}=not a repo`).status, 2);
  assert.equal(init(s, '--declare', 'acme/local').status, 2);
  const remote = init(s, '--declare', `${s.acmeApi}=acme/web`);
  assert.equal(remote.status, 2);
  assert.match(remote.stderr, /already has an origin remote, https:\/\/github.com\/acme\/api.git, that names another repository/);
  ok(init(s, '--declare', `${s.acmeApi}=acme/api`, '--confirm'));
  ok(init(s, '--declare', `${s.noRemote}=gitlab.com/acme/platform/local`, '--confirm'));
  assert.equal(Object.keys(configOf(s).declared).length, 2);
  ok(init(s, '--declare', `${s.acmeApi}=off`, '--declare', `${s.noRemote}=off`, '--confirm'));
  assert.equal(configOf(s).declared, undefined);
});

test('SC2: without a declaration the plan declares nothing and a checkout with no remote has no tenant', () => {
  const s = setup();
  assert.deepEqual(JSON.parse(init(s).stdout).declared, {});
  assert.match(line(doctor(s, s.noRemote).stdout, 'tenant'), /^off .*no origin remote here that names a repository; only the person file applies/);
});
