import type { DatabaseSync } from 'node:sqlite';
import { recheck } from '../anchors.ts';
import { managedBy } from '../anchors/refresh.ts';
import { currentConfigDir, DEFAULT_SESSION_BUDGET, type Config } from '../config.ts';
import { covers } from '../consent/plan.ts';
import type { Context } from '../context.ts';
import { Refusal } from '../gate.ts';
import { judge, loadInstructions } from '../instructions.ts';
import { itemsById, OWNER_APPROVED } from '../items.ts';
import { fence, ITEMS_LABEL, safe } from '../render/rows.ts';
import { estimate, row } from '../slice.ts';
import { openStore } from '../store/db.ts';
import { tenantFile } from '../store/paths.ts';
import { withRefreshLock } from '../store/refresh-lock.ts';
import { inTransaction } from '../store/transaction.ts';

const MAX_NEIGHBORS = 10;

function approvedHere(db: DatabaseSync, tenant: string, repository: string, id: string): boolean {
  return db.prepare(`SELECT 1 FROM items WHERE id=? AND tenant=? AND scope='repository' AND scope_key=?
     AND quarantine IS NULL AND (${OWNER_APPROVED})`).get(id,tenant,repository) !== undefined;
}

/** Read current, owner-approved endpoints in the selected checkout. Links cannot expand its scope. */
export function itemLinks(data: string, config: Config, context: Context, cwd: string, id: string, edit?: {to:string; remove:boolean}): string {
  if (!covers(config,'links')) throw new Refusal('confirm item links with memory init --confirm');
  const {tenant,repository} = context;
  if (!tenant || !repository) {
    if (edit) throw new Refusal('links require a bound repository');
    return '';
  }
  const file = tenantFile(data,tenant);
  const db = openStore(file,false);
  if (!db) {
    if (edit) throw new Refusal('link endpoints must be approved in this repository');
    return '';
  }
  try {
    const result = withRefreshLock(file, () => inTransaction(db, () => {
      const instructions = loadInstructions(cwd,currentConfigDir(),config.instructionFiles);
      const managed = managedBy(data,repository);
      const visible = (target: string) => {
        if (!approvedHere(db,tenant,repository,target)) return undefined;
        recheck(db,tenant,repository,cwd,{id:target,managed});
        const [item] = itemsById(db,[target]);
        if (item && !judge(instructions,item.statement,item.anchors.map(a=>a.path))) return item;
        return undefined;
      };
      if (edit) {
        if (edit.remove) {
          const { changes } = db.prepare('DELETE FROM item_links WHERE repository=? AND src=? AND dst=?').run(repository, id, edit.to);
          return changes ? 'Link removed.' : 'No such link.';
        }
        if (id === edit.to || !visible(id) || !visible(edit.to)) throw new Refusal('give two distinct approved and current repository items');
        db.prepare('INSERT OR IGNORE INTO item_links (repository,src,dst) VALUES (?,?,?)').run(repository,id,edit.to);
        return 'Link saved.';
      }
      if (!visible(id)) return '';
      const edges = db.prepare(`SELECT dst AS target,'depends-on' AS direction FROM item_links WHERE repository=? AND src=?
        UNION ALL SELECT src,'required-by' FROM item_links WHERE repository=? AND dst=? ORDER BY direction,target`);
      const lines: string[] = [];
      let output = '';
      for (const edge of edges.iterate(repository,id,repository,id)) {
        const item = visible(String(edge.target));
        if (!item) continue;
        const citation = item.source === 'remember' ? ' (source: remember)' : '';
        const line = safe(`${edge.direction} ${row(item).trimEnd()}${citation}`);
        const next = fence(ITEMS_LABEL,[...lines,line,''].join('\n'));
        if (estimate(next) > (config.sessionBudget ?? DEFAULT_SESSION_BUDGET)) continue;
        lines.push(line);
        output = next;
        if (lines.length === MAX_NEIGHBORS) break;
      }
      return output;
    }));
    if (result === undefined) throw new Refusal('repository citations are being refreshed; retry the link operation');
    return result;
  } finally { db.close(); }
}
