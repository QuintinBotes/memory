import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { currentConfigDir, type Config } from './config.ts';
import { covers } from './consent/plan.ts';
import { git, resolveContext } from './context.ts';
import { Refusal, refusal } from './gate.ts';
import { sha256 } from './items.ts';
import { fence, ITEMS_LABEL, safe } from './render/rows.ts';
import { openStore } from './store/db.ts';
import { tenantFile } from './store/paths.ts';
import { inTransaction } from './store/transaction.ts';

const EMPTY = 'No current handoff.';
const DAY = 86_400_000;

export function handoff(args: string[], data: string, config: Config, cwd: string): string {
  const [action, ...rest] = args;
  if (!['save', 'read', 'clear'].includes(action ?? '')) throw new Refusal('use handoff save, read or clear', 2);
  const { values } = parseArgs({ args: rest, options: {
    goal: { type: 'string' }, done: { type: 'string' }, next: { type: 'string' }, replace: { type: 'string' },
  } });
  if (action !== 'save' && rest.length) throw new Refusal('only handoff save takes options', 2);
  if (!covers(config, 'handoff')) throw new Refusal('confirm the handoff category with memory init --confirm');
  const context = resolveContext(cwd, config, currentConfigDir());
  if (!context.tenant || !context.repository) throw new Refusal('a handoff requires a bound repository');
  if (action === 'read' && config.recallOff) throw new Refusal('recall is off');
  const top = git(cwd, 'rev-parse', '--show-toplevel')?.trim();
  const head = git(cwd, 'rev-parse', '--verify', 'HEAD')?.trim();
  if (!top || !head) throw new Refusal('a handoff requires a committed worktree');
  const key = sha256(realpathSync(top));
  const repository = context.repository;
  const now = new Date();
  const fields = [values.goal, values.done, values.next];
  if (action === 'save') {
    for (const value of fields) {
      const reason = refusal(value ?? '', undefined, true);
      if (reason) throw new Refusal(`handoff requires --goal, --done and --next: ${reason}`, 2);
    }
  }
  const db = openStore(tenantFile(data, context.tenant), action === 'save');
  if (!db) return EMPTY;
  try {
    return inTransaction(db, () => {
      db.prepare('DELETE FROM handoffs WHERE expires <= ?').run(now.toISOString());
      const row = db.prepare('SELECT * FROM handoffs WHERE repository=? AND worktree=?').get(repository, key);
      if (action === 'read') {
        if (!row) return EMPTY;
        const lines = [`revision ${row.revision}`, `saved ${row.at} at ${row.head}${head === row.head ? '' : ' (HEAD has moved)'}`,
          `goal: ${row.goal}`, `completed: ${row.completed}`, `next: ${row.next}`, `expires ${row.expires}`];
        return fence(ITEMS_LABEL, lines.map(safe).join('\n') + '\n');
      }
      if (action === 'clear') {
        db.prepare('DELETE FROM handoffs WHERE repository=? AND worktree=?').run(repository, key);
        return 'Handoff cleared.';
      }
      if (row?.revision !== values.replace) throw new Refusal('handoff changed; read it and pass its revision with --replace');
      const revision = randomUUID();
      db.prepare(`INSERT OR REPLACE INTO handoffs (repository,worktree,revision,at,expires,head,goal,completed,next)
        VALUES (?,?,?,?,?,?,?,?,?)`).run(repository,key,revision,now.toISOString(),new Date(now.getTime()+2*DAY).toISOString(),
          head,values.goal!,values.done!,values.next!);
      return `Saved handoff revision ${revision}.`;
    });
  } finally { db.close(); }
}
