import {test} from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {readFileSync, writeFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {setup,remember,tools,run,commit,tokens} from './helpers.mjs';

test('follow an approved dependency in either direction across unrelated files', t => {
  const s=setup(), opts={cwd:s.acmeApi,data:s.data,config:s.configA};
  commit(s.acmeApi,{'src/rules.ts':'export const timeout = 30;','src/hazards.ts':'export const once = true;'});
  const make=(statement,file,source)=>remember(s.acmeApi,s.data,s.configA,statement,'--anchor',file+':1-1','--source',source).stdout.match(/m-[a-f0-9]+/)[0];
  const policy=make('The checkout waits thirty seconds.','src/rules.ts','policy-fixture');
  const hazard=make('Delivery tokens permit a single redemption.','src/hazards.ts','hazard-fixture');
  const decoy=make('A fixture uses blue paper.','src/hazards.ts','unrelated-fixture');
  const read=(id,cwd=s.acmeApi)=>tools(cwd,s.data,s.configA,[['memory_related',{id}]])[0].text;
  assert.doesNotMatch(read(policy),/hazard-fixture/);
  for(let i=0;i<2;i++) { const r = run(['link',policy,'depends-on',hazard],opts); assert.equal(r.status,0,r.stderr); }
  const forward=read(policy);
  assert.match(forward,/depends-on.*Delivery tokens.*hazard-fixture/);
  assert.ok(!forward.includes(decoy));
  assert.match(read(hazard),/required-by.*checkout waits/);
  assert.doesNotMatch(read(policy,s.acmeWeb),/Delivery tokens/);
  assert.doesNotMatch(read(policy,s.betaWeb),/Delivery tokens/);
  assert.notEqual(run(['link',policy,'depends-on',policy],opts).status,0);
  assert.equal(run(['unlink',policy,'depends-on',hazard],opts).status,0);
  assert.doesNotMatch(read(policy),/Delivery tokens/);
  assert.equal(run(['link',policy,'depends-on',hazard],opts).status,0);
  const pathHit=run(['related','src/rules.ts'],opts).stdout;
  assert.match(pathHit,/policy-fixture/);
  assert.doesNotMatch(pathHit,/hazard-fixture/);
  assert.doesNotMatch(read(decoy),/hazard-fixture|policy-fixture/);
  const sources = ['policy-fixture','hazard-fixture'];
  const recovered = text => sources.filter(source => text.includes(source)).length;
  assert.equal(recovered(pathHit),1);
  assert.equal(recovered(pathHit+forward),2);
  t.diagnostic(`multi-source replay: path alone 1/2 citations (${tokens(pathHit)} tokens); following the link 2/2 (+${tokens(forward)} tokens); unrelated start 0/2`);
  assert.ok(tokens(forward)<=300);
  commit(s.acmeApi,{'src/hazards.ts':null});
  assert.doesNotMatch(read(policy),/Delivery tokens|hazard-fixture/);
  assert.equal(run(['purge','--item',hazard,'--confirm'],opts).status,0);
  const db=new DatabaseSync(join(s.data,'tenants/acme.sqlite'));
  assert.equal(db.prepare('SELECT count(*) n FROM item_links').get().n,0);
  db.close();
});


test('link operations distinguish an absent link, a busy refresh and missing consent', () => {
  const s = setup();
  const options = {cwd: s.acmeApi, config: s.configA, data: s.data};
  const saved = remember(s.acmeApi, s.data, s.configA, 'The ledger stores integer cents.');
  const id = saved.stdout.match(/m-[a-f0-9]+/)[0];
  assert.match(run(['unlink', id, 'depends-on', 'missing'], options).stdout, /No such link/);

  const related = () => tools(s.acmeApi, s.data, s.configA, [['memory_related', {id}]])[0];
  writeFileSync(join(s.data, 'tenants', 'acme.sqlite.refresh.lock'), String(process.pid));
  const busy = related();
  assert.equal(busy.isError, true);
  assert.match(busy.text, /refresh.*retry/i);

  const file = join(s.data, 'config.json');
  const config = JSON.parse(readFileSync(file, 'utf8'));
  config.consent.version = 17;
  writeFileSync(file, JSON.stringify(config));
  const consent = related();
  assert.equal(consent.isError, true);
  assert.match(consent.text, /memory init --confirm/);
});
