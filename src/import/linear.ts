import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { Refusal, refusal } from '../gate.ts';
import { addItem } from '../consolidate.ts';
import { inTransaction } from '../store/transaction.ts';
import { openStore } from '../store/db.ts';
import { tenantFile } from '../store/paths.ts';

const token = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(v) && refusal(v) === null;
interface LinearRecord { id: string; url: string; author?: string; kind: 'decision' | 'suggestion' | 'deleted'; statement?: string; revision: string }
function parseRecord(value: unknown, workspace: string): LinearRecord {
  const r = value as LinearRecord;
  if (!r || !token(r.id) || typeof r.url !== 'string' || r.url.length > 450 || refusal(r.url) !== null ||
      !new RegExp('^https://linear\\.app/' + workspace + '/issue/[A-Za-z0-9-]+(?:/[a-zA-Z0-9-]+)?(?:#comment-[A-Za-z0-9-]+)?$').test(r.url) ||
      typeof r.revision !== 'string' || !/^\d{4}-\d{2}-\d{2}T.+Z$/.test(r.revision) || !Number.isFinite(Date.parse(r.revision)) ||
      !['decision','suggestion','deleted'].includes(r.kind)) throw new Refusal('invalid Linear record or workspace URL', 2);
  if (r.kind !== 'deleted' && (!token(r.author) || typeof r.statement !== 'string' || !r.statement.trim() || r.statement.length > 300 ||
      /[\r\n]/.test(r.statement) || refusal(r.statement) !== null)) throw new Refusal('invalid Linear statement or author ID', 2);
  return { ...r, revision: new Date(r.revision).toISOString() };
}

export function importLinear(data: string, tenant: string, repo: string, workspace: string, project: string, file: string, confirm: boolean) {
  if (!token(workspace) || !token(project)) throw new Refusal('invalid Linear workspace or project', 2);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let records: LinearRecord[];
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 2_000_000) throw new Refusal('expected a local export up to 2 MB', 2);
    const doc = JSON.parse(readFileSync(fd, 'utf8'));
    if (doc?.workspace !== workspace || doc.project !== project || !Array.isArray(doc.records) || doc.records.length > 1000)
      throw new Refusal('export must match the selected workspace and project and contain at most 1000 records', 2);
    records = doc.records.map((r: unknown) => parseRecord(r, workspace));
  } finally { closeSync(fd); }
  const owners = new Map<string, string>();
  for (const record of records) {
    if (owners.has(record.url) && owners.get(record.url) !== record.id) throw new Refusal('distinct Linear records need distinct source URLs; use the permalink for each comment', 2);
    owners.set(record.url, record.id);
  }
  if (!confirm) return {workspace, project, tenant, repository: repo, selected: records.length, preview: true};
  const db = openStore(tenantFile(data, tenant), true)!;
  try {
    return inTransaction(db, () => {
      let changed = 0;
      for (const r of records) {
        const existing = db.prepare('SELECT record FROM linear_records WHERE repo=? AND workspace=? AND project=? AND source=?').get(repo,workspace,project,r.url);
        if (existing && existing.record !== r.id) throw new Refusal('distinct Linear records need distinct source URLs; use the permalink for each comment', 2);
        const key = [repo, workspace, project, r.id];
        const old = db.prepare('SELECT revision,source,evidence_id FROM linear_records WHERE repo=? AND workspace=? AND project=? AND record=?').get(...key);
        if (old && String(old.revision) >= r.revision) continue;
        if (old?.evidence_id) {
          const prior = db.prepare('DELETE FROM evidence WHERE id=? RETURNING item_id').get(old.evidence_id);
          if (prior) db.prepare("DELETE FROM items WHERE id=? AND status NOT IN ('expired','rejected') AND NOT EXISTS (SELECT 1 FROM evidence WHERE item_id=items.id)").run(prior.item_id!);
        }
        const extractor = `linear:${workspace}:${project}:${r.id}`;
        let evidence = null;
        if (r.kind !== 'deleted') {
          const item = addItem(db, {tenant,scope:'repository',scopeKey:repo,originRepository:repo,type:r.kind === 'decision' ? 'decision' : 'open_question',
            statement:r.statement!.trim(),rationale:null,anchors:[],source:r.url,trust:'external',status:'proposed',exactOnly:true,
            extractor,evidenceAt:r.revision,taint:`linear:${r.kind}:${r.id}:${r.author}:${r.revision}`});
          evidence = db.prepare('SELECT id FROM evidence WHERE item_id=? AND source_ref=? AND extractor=?').get(item.id,r.url,extractor)?.id ?? null;
        }
        db.prepare(`INSERT INTO linear_records (repo,workspace,project,record,revision,source,evidence_id) VALUES (?,?,?,?,?,?,?)
          ON CONFLICT(repo,workspace,project,record) DO UPDATE SET revision=excluded.revision,source=excluded.source,evidence_id=excluded.evidence_id`)
          .run(...key,r.revision,r.url,evidence);
        changed++;
      }
      return {changed, selected:records.length, workspace,project,repository:repo};
    });
  } finally { db.close(); }
}
