import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';
import {setup,remember,tools,tokens} from './helpers.mjs';

const payload=text=>JSON.parse(text.split('\n').slice(1,-2).join('\n'));
test('three search hits can be opened together with the same evidence, within a whole-item budget', t => {
  const s=setup();
  const make=(cwd,fact,source)=>remember(cwd,s.data,s.configA,fact,'--source',source).stdout.match(/m-[a-f0-9]+/)[0];
  const ids=['Cobalt releases require a ledger check.','Release artifacts use the copper signature.','The release window starts after reconciliation.'].map((v,i)=>make(s.acmeApi,v,'release-record-'+i));
  const foreign=make(s.betaWeb,'The other release uses a different key.','other-tenant');
  const call=(name,args)=>tools(s.acmeApi,s.data,s.configA,[[name,args]])[0];
  const search=call('memory_search',{query:'release ledger artifacts reconciliation'});
  for(const id of ids) assert.ok(search.text.includes(id));
  const individual=ids.map(id=>call('memory_get',{id,format:'json'})).map(r=>payload(r.text));
  const batch=call('memory_get',{ids:[ids[0],ids[1],ids[0],ids[2]],format:'json',budget:2000});
  assert.equal(batch.isError,false,batch.text);
  assert.deepEqual(payload(batch.text),{items:individual,deferred:[]});
  const rows=call('memory_get',{ids}).text;
  for(const id of ids) assert.ok(rows.includes(call('memory_get',{id}).text.split('\n').slice(1,-2).join('\n')));
  assert.equal(call('memory_get',{ids:[foreign,...ids]}).text,call('memory_get',{ids:['unknown-id',...ids]}).text);
  t.diagnostic(`search + 3 single reads: 4 calls; search + batch: 2 calls; batch rows: ${tokens(rows)} estimated tokens`);
  const db=new DatabaseSync(join(s.data,'tenants/acme.sqlite'));
  for(let i=0;i<80;i++) db.prepare(`INSERT INTO evidence (id,item_id,source_ref,author_role,quote_hash,captured_at,extractor)
    VALUES (?,?,?,'agent','hash','2026-01-01','fixture')`).run('batch-'+i,ids[0],'長い記録'.repeat(12)+i);
  db.close();
  for(const format of ['json','rows']){
    const limited=call('memory_get',{ids,format,budget:256});
    assert.equal(limited.isError,false,limited.text);
    assert.ok(tokens(limited.text)<=256);
    assert.doesNotMatch(limited.text,/長い記録/);
    assert.ok(limited.text.includes(ids[0]));
    if(format==='json')assert.ok(payload(limited.text).deferred.includes(ids[0]));
  }
});
