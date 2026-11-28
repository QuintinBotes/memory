import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setup, run, tools } from './helpers.mjs';

test('selected offline Linear revisions are reviewable, retryable and removable', () => {
  const s = setup();
  const file = join(s.base, 'linear.json');
  const options = {cwd:s.acmeApi, data:s.data, config:s.configA};
  const args = ['import','--linear',file,'--workspace','example','--project','ledger','--tenant','acme','--repo','acme/api','--confirm'];
  const record = {id:'c-1',url:'https://linear.app/example/issue/API-1#comment-c-1',revision:'2026-01-01T00:00:00Z',author:'reviewer-1',kind:'decision',statement:'Ledger entries are kept in integer cents.'};
  const save = (...records) => writeFileSync(file,JSON.stringify({workspace:'example',project:'ledger',records}));
  const apply = () => { const r=run(args,options); assert.equal(r.status,0,r.stderr); };
  save(record); apply(); apply();
  assert.equal(run(['list'],options).stdout.includes('integer cents'),false);
  assert.match(run(['review'],options).stdout,/reviewer-1/);
  const dbBefore = new DatabaseSync(join(s.data,'tenants/acme.sqlite'));
  const {id} = dbBefore.prepare('SELECT id FROM items WHERE statement=?').get(record.statement);
  dbBefore.close();
  assert.equal(run(['approve',id],options).status,0);
  const [hit] = tools(s.acmeApi,s.data,s.configA,[['memory_search',{query:'integer cents ledger'}]]);
  assert.match(hit.text,/integer cents/);
  assert.match(hit.text,/API-1/);
  save({...record,kind:'suggestion',revision:'2026-02-01T00:00:00Z',statement:'Ledger entries use decimal strings.'}); apply();
  assert.match(run(['review'],options).stdout,/decimal strings/);
  assert.doesNotMatch(run(['review'],options).stdout,/integer cents/);
  assert.notEqual(run(args,{...options,cwd:s.base}).status,0);
  save({...record,kind:'deleted',revision:'2026-03-01T00:00:00Z'}); apply();
  save(record); apply();
  const db = new DatabaseSync(join(s.data,'tenants/acme.sqlite'));
  assert.equal(db.prepare('SELECT count(*) n FROM evidence WHERE source_ref=?').get(record.url).n,0);
  db.close();
});

test('two Linear comments need separate permalinks in preview and on a later import', () => {
  const s=setup();
  const file=join(s.base,'linear.json');
  const args=['import','--linear',file,'--workspace','example','--project','ledger','--tenant','acme','--repo','acme/api'];
  const record={id:'one',url:'https://linear.app/example/issue/API-1',author:'a',revision:'2026-01-01T00:00:00Z',kind:'decision',statement:'The ledger uses cents.'};
  const doc=records=>writeFileSync(file,JSON.stringify({workspace:'example',project:'ledger',records}));
  const runImport=confirm=>run(confirm?[...args,'--confirm']:args,{cwd:s.acmeApi,data:s.data,config:s.configA});
  doc([record,{...record,id:'two'}]);
  assert.match(runImport(false).stderr,/distinct.*URL/);
  doc([record]); assert.equal(runImport(true).status,0);
  doc([{...record,id:'two'}]); assert.match(runImport(true).stderr,/distinct.*URL/);
});
