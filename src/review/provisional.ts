import type { DatabaseSync } from 'node:sqlite';
import { inTransaction } from '../store/transaction.ts';
import { recordAudit } from '../store/audit.ts';

/**
 * Captured items start provisional (#200): searchable, but kept out of the session and subagent slice until something
 * shows they are worth it. One not promoted within this many days of capture reads as expired, with no write.
 */
export const PROVISIONAL_DAYS = 30;
/** Distinct sources that make a captured item a lesson rather than one session's note. */
export const RECURRED = 2;

export type PromotedBy = 'recurred' | 'helped' | 'approved' | 'renewed' | 'triage';

/** Ends `id`'s provisional state, with an audit event naming why; false when it was not provisional. Run inside or outside a transaction. */
export function promote(db: DatabaseSync, id: string, by: PromotedBy): boolean {
  const { changes } = db.prepare("UPDATE items SET provisional_at = NULL WHERE id = ? AND provisional_at IS NOT NULL AND status = 'active'").run(id);
  if (changes === 1) recordAudit(db, 'item_promoted', { type: 'item', id }, { by });
  return changes === 1;
}

/** The owner drops a provisional item: rejected, so the same statement is not captured as new again. False when it was not provisional. */
export function drop(db: DatabaseSync, id: string, reason: string | null): boolean {
  return inTransaction(db, () => {
    const { changes } = db
      .prepare("UPDATE items SET status = 'rejected', valid_to = ?, status_reason = ?, provisional_at = NULL WHERE id = ? AND provisional_at IS NOT NULL AND status = 'active'")
      .run(new Date().toISOString(), reason ?? 'dropped while provisional', id);
    if (changes === 1) recordAudit(db, 'proposal_rejected', { type: 'item', id }, { decision: 'reject', provisional: true });
    return changes === 1;
  });
}

const RULE = /\b(always|never|must|should|every|any|all|only|don't|do not|avoid|prefer|because|so that|unless|whenever)\b/i;
const NAMES_EPISODE = /(#\d+|\b[0-9a-f]{7,40}\b|\b(this|that|the current|today's) (session|run|turn|conversation)\b)/i;
const NARRATES = /^(the (assistant|user|owner|agent|subagent)|as instructed|i |we (just|then))\b/i;

/**
 * Whether a captured statement records one episode rather than a lesson: it narrates the session, or its subject is a
 * numbered PR, issue, commit or run and it states no rule. Such statements are not stored (#200).
 */
export function episodic(statement: string): boolean {
  if (NARRATES.test(statement.trim())) return true;
  return NAMES_EPISODE.test(statement) && !RULE.test(statement);
}

/** One triage group: provisional items of one repository and type that share a topic word. */
export interface TriageGroup {
  key: string;
  repository: string;
  type: string;
  topic: string;
  ids: string[];
  /** Up to three statements, most recurred first, so the owner can judge the group. */
  sample: { id: string; statement: string; seen: number; helped: number }[];
}

const STOP = new Set('the a an and or of to in on for with is are was were be by as at it its this that from not no so when then than into only also can will would should must does do did has have had which who what where after before over under more most less any all each every per via but if'.split(' '));
const words = (s: string): string[] => [...new Set(s.toLowerCase().match(/[\p{L}\p{N}_]{4,}/gu) ?? [])].filter((w) => !STOP.has(w));

/** At most this many groups, so a large backlog is a page of decisions, not thousands. */
export const MAX_GROUPS = 30;

/**
 * The provisional items of `tenant`, grouped by repository, type and topic: each item goes to its most common word within
 * its repository and type (ignoring words in more than half of them), and the smallest groups fold into "other" until at
 * most MAX_GROUPS remain. Keys are stable for the same store: g1, g2, ... in order of size, then name.
 */
export function triageGroups(db: DatabaseSync, tenant: string): TriageGroup[] {
  const rows = db
    .prepare(
      `SELECT id, scope_key, type, statement, seen, helped FROM items
       WHERE tenant = ? AND status = 'active' AND valid_to IS NULL AND provisional_at IS NOT NULL ORDER BY id`,
    )
    .all(tenant) as { id: string; scope_key: string; type: string; statement: string; seen: number; helped: number }[];
  const buckets = new Map<string, typeof rows>();
  for (const r of rows) buckets.set(`${r.scope_key}\u0000${r.type}`, [...(buckets.get(`${r.scope_key}\u0000${r.type}`) ?? []), r]);
  let groups: { repository: string; type: string; topic: string; rows: typeof rows }[] = [];
  for (const [bucket, members] of buckets) {
    const [repository, type] = bucket.split('\u0000') as [string, string];
    const df = new Map<string, number>();
    for (const m of members) for (const w of words(m.statement)) df.set(w, (df.get(w) ?? 0) + 1);
    const byTopic = new Map<string, typeof rows>();
    for (const m of members) {
      const usable = words(m.statement).filter((w) => members.length < 4 || df.get(w)! * 2 <= members.length);
      const topic = usable.sort((a, b) => df.get(b)! - df.get(a)! || (a < b ? -1 : 1))[0] ?? 'other';
      byTopic.set(topic, [...(byTopic.get(topic) ?? []), m]);
    }
    for (const [topic, list] of byTopic) groups.push({ repository, type, topic, rows: list });
  }
  const order = (a: (typeof groups)[number], b: (typeof groups)[number]): number =>
    b.rows.length - a.rows.length || (`${a.repository} ${a.type} ${a.topic}` < `${b.repository} ${b.type} ${b.topic}` ? -1 : 1);
  groups.sort(order);
  // Fold the smallest topic groups into one "other" per repository and type until the page fits. Each pass turns one
  // topic group into "other", so it ends; more buckets than MAX_GROUPS leaves one "other" each.
  for (;;) {
    if (groups.length <= MAX_GROUPS) break;
    const smallest = [...groups].reverse().find((g) => g.topic !== 'other');
    if (smallest === undefined) break;
    const home = groups.find((g) => g !== smallest && g.repository === smallest.repository && g.type === smallest.type && g.topic === 'other');
    if (home !== undefined) {
      home.rows.push(...smallest.rows);
      groups.splice(groups.indexOf(smallest), 1);
    } else smallest.topic = 'other';
    groups.sort(order);
  }
  return groups.map((g, i) => ({
    key: `g${i + 1}`,
    repository: g.repository,
    type: g.type,
    topic: g.topic,
    ids: g.rows.map((r) => r.id).sort(),
    sample: [...g.rows].sort((a, b) => b.seen - a.seen || b.helped - a.helped || (a.id < b.id ? -1 : 1)).slice(0, 3).map(({ id, statement, seen, helped }) => ({ id, statement, seen, helped })),
  }));
}

/**
 * The backlog step: active, agent-trusted items that came only from automatic capture, with no helped report, no owner
 * evidence or approval, and no pin, become provisional now, so they get the same 30 days. Returns the ids per repository;
 * with `dryRun` nothing changes. Reversible: memory approve <id> promotes any of them.
 */
export function backlog(db: DatabaseSync, tenant: string, dryRun: boolean): Map<string, string[]> {
  const rows = db
    .prepare(
      `SELECT id, scope_key FROM items
       WHERE tenant = ? AND status = 'active' AND valid_to IS NULL AND provisional_at IS NULL AND pinned_at IS NULL
         AND origin_trust = 'agent' AND helped = 0
         AND NOT EXISTS (SELECT 1 FROM evidence e WHERE e.item_id = items.id AND (e.author_role = 'owner' OR e.source_ref NOT LIKE 'capture:%'))
         AND NOT EXISTS (SELECT 1 FROM audit_events a WHERE a.subject_id = items.id AND a.action IN ('proposal_approved', 'item_promoted', 'item_renewed'))
       ORDER BY scope_key, id`,
    )
    .all(tenant) as { id: string; scope_key: string }[];
  const out = new Map<string, string[]>();
  for (const r of rows) out.set(r.scope_key, [...(out.get(r.scope_key) ?? []), r.id]);
  if (!dryRun && rows.length > 0) {
    inTransaction(db, () => {
      const at = new Date().toISOString();
      const mark = db.prepare('UPDATE items SET provisional_at = ? WHERE id = ? AND provisional_at IS NULL');
      for (const r of rows) mark.run(at, r.id);
      recordAudit(db, 'items_made_provisional', null, { count: rows.length });
    });
  }
  return out;
}
