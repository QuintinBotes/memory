// Adapted from Review Voice, plugins/review-voice/src/consent/purge.ts at 707ba60
// (https://github.com/QuintinBotes/review-voice, MIT).
import type { DatabaseSync } from 'node:sqlite';
import { recordAudit } from '../store/audit.ts';

export interface PurgeScope {
  tenant?: string | undefined;
  repository?: string | undefined;
  item?: string | undefined;
  /** Evidence from this source reference is deleted. */
  source?: string | undefined;
  /** With `source`: an item left without evidence is deleted instead of returning to proposed. */
  withDerived?: boolean | undefined;
  /** Evidence captured before this ISO time is deleted; computed once, so preview and delete agree. */
  before?: string | undefined;
  all?: boolean | undefined;
}

export interface PurgePreview {
  items: number;
  evidence: number;
  /** Items left with no evidence, which return to proposed instead of being deleted. */
  returnedToProposed: number;
  /** The ids behind `returnedToProposed`, so a follow-up `--item` can reach them: `memory review` does not list an item without evidence. */
  returnedToProposedIds: string[];
  /** Promoted checks built from an item the purge deletes or takes evidence from, for the owner to review. */
  checks: string[];
  /** Episodes this purge deletes. */
  episodes: number;
  handoffs: number;
  /** Every episode in the store by the repository it came from, so the owner sees what a `--repo` purge leaves. */
  episodesByRepository: Record<string, number>;
  /** Episodes stored before their repository was recorded: a `--repo` purge keeps them, `--tenant` removes them. */
  episodesNotAttributable: number;
}

interface Clause {
  where: string;
  params: string[];
}

const count = (db: DatabaseSync, sql: string, ...params: string[]): number =>
  (db.prepare(sql).get(...params) as { n: number }).n;

/** Items deleted outright by this scope, as a WHERE clause on `items`. */
function itemClause(scope: PurgeScope): Clause {
  if (scope.all === true || scope.tenant !== undefined) return { where: '1=1', params: [] };
  // A repository's own items, and the person and global items learned in it (origin_repository; unknown stays).
  if (scope.repository !== undefined) {
    return { where: "(scope = 'repository' AND scope_key = ?) OR (scope IN ('person', 'global') AND origin_repository = ?)", params: [scope.repository, scope.repository] };
  }
  if (scope.item !== undefined) return { where: 'id = ?', params: [scope.item] };
  return { where: '1=0', params: [] };
}

/** Evidence deleted by this scope on its own, as a WHERE clause on `evidence`, or null when it deletes only with items. */
function evidenceClause(scope: PurgeScope): Clause | null {
  if (scope.before !== undefined) return { where: 'captured_at < ?', params: [scope.before] };
  if (scope.source !== undefined) return { where: 'source_ref = ?', params: [scope.source] };
  return null;
}

/** On `items`: items with evidence the clause deletes, and of those, items it leaves with none. */
const touched = (e: Clause): Clause => ({ where: `id IN (SELECT item_id FROM evidence WHERE ${e.where})`, params: e.params });
const orphaned = (e: Clause): Clause => ({
  where: `${touched(e).where} AND NOT EXISTS (SELECT 1 FROM evidence k WHERE k.item_id = items.id AND NOT (${e.where}))`,
  params: [...e.params, ...e.params],
});
const SHOWN = "status IN ('active', 'stale')";

/** Episodes deleted by this scope, as a WHERE clause on `episodes`. */
function episodeClause(scope: PurgeScope): Clause {
  if (scope.all === true || scope.tenant !== undefined) return { where: '1=1', params: [] };
  // An episode of unknown repository (null) never matches: it cannot be attributed, so only --tenant removes it.
  if (scope.repository !== undefined) return { where: 'repository = ?', params: [scope.repository] };
  if (scope.before !== undefined) return { where: 'at < ?', params: [scope.before] };
  return { where: '1=0', params: [] };
}

/**
 * Counts what a purge would remove, so the user sees the damage before
 * agreeing to it rather than after.
 */
export function previewPurge(db: DatabaseSync, scope: PurgeScope): PurgePreview {
  const i = itemClause(scope);
  const e = evidenceClause(scope);
  let items = count(db, `SELECT COUNT(*) AS n FROM items WHERE ${i.where}`, ...i.params);
  let evidence = count(db, `SELECT COUNT(*) AS n FROM evidence WHERE item_id IN (SELECT id FROM items WHERE ${i.where})`, ...i.params);
  let returnedToProposedIds: string[] = [];
  let reached = i;
  if (e !== null) {
    const o = orphaned(e);
    evidence = count(db, `SELECT COUNT(*) AS n FROM evidence WHERE ${e.where}`, ...e.params);
    if (scope.withDerived === true) items = count(db, `SELECT COUNT(*) AS n FROM items WHERE ${o.where}`, ...o.params);
    else {
      returnedToProposedIds = (db.prepare(`SELECT id FROM items WHERE ${SHOWN} AND ${o.where} ORDER BY id`).all(...o.params) as { id: string }[]).map((r) => r.id);
    }
    reached = touched(e);
  }
  const checks = (
    db.prepare(`SELECT DISTINCT promoted_to AS c FROM items WHERE promoted_to IS NOT NULL AND ${reached.where} ORDER BY c`).all(...reached.params) as { c: string }[]
  ).map((r) => r.c);
  const x = episodeClause(scope);
  const episodesByRepository: Record<string, number> = {};
  for (const r of db.prepare('SELECT repository, COUNT(*) AS n FROM episodes WHERE repository IS NOT NULL GROUP BY repository ORDER BY repository').all() as { repository: string; n: number }[]) {
    episodesByRepository[r.repository] = r.n;
  }
  return {
    items, evidence, returnedToProposed: returnedToProposedIds.length, returnedToProposedIds, checks,
    handoffs: count(db, `SELECT COUNT(*) AS n FROM handoffs WHERE ${x.where}`, ...x.params),
    episodes: count(db, `SELECT COUNT(*) AS n FROM episodes WHERE ${x.where}`, ...x.params), episodesByRepository,
    episodesNotAttributable: count(db, 'SELECT COUNT(*) AS n FROM episodes WHERE repository IS NULL'),
  };
}

/**
 * Deletes in one transaction. Evidence goes with its item; an item that loses
 * all its evidence returns to `proposed`, because an item without evidence
 * must not be recalled, or with `withDerived` is deleted. Secure deletion
 * (see openStore) overwrites what is deleted. The stores use a write-ahead log, which still holds the deleted pages
 * until it is checkpointed and truncated; that cannot finish while a reader holds a snapshot, so the purge retries for
 * a bounded time and then fails with `PurgeResidueError` rather than report success with the text still on disk.
 */
export function executePurge(db: DatabaseSync, scope: PurgeScope): PurgePreview {
  const preview = previewPurge(db, scope);
  const i = itemClause(scope);
  const e = evidenceClause(scope);
  db.exec('BEGIN');
  try {
    if (scope.item) db.prepare('DELETE FROM linear_records WHERE evidence_id IN (SELECT id FROM evidence WHERE item_id=?)').run(scope.item);
    db.prepare(`DELETE FROM items WHERE ${i.where}`).run(...i.params);
    if (e !== null) {
      const t = touched(e);
      const o = orphaned(e);
      db.prepare(
        `UPDATE items SET support = MAX(1, support - (SELECT COUNT(*) FROM evidence k WHERE k.item_id = items.id AND ${e.where})) WHERE ${t.where}`,
      ).run(...e.params, ...t.params);
      // Only an item that was shown goes back: a tombstone stays one.
      if (scope.withDerived === true) db.prepare(`DELETE FROM items WHERE ${o.where}`).run(...o.params);
      else db.prepare(`UPDATE items SET status = 'proposed' WHERE ${SHOWN} AND ${o.where}`).run(...o.params);
      // A tombstone this source touched keeps only its hash, type and scope, as reduceTombstones leaves one after 30 days.
      if (scope.source !== undefined) {
        db.prepare(
          `UPDATE items SET statement = '', rationale = NULL, status_reason = NULL, anchors_json = '[]' WHERE status IN ('rejected', 'expired') AND statement != '' AND ${t.where}`,
        ).run(...t.params);
        db.prepare(`DELETE FROM evidence WHERE item_id IN (SELECT id FROM items WHERE status IN ('rejected', 'expired') AND ${t.where})`).run(...t.params);
      }
      db.prepare(`DELETE FROM evidence WHERE ${e.where}`).run(...e.params);
    }
    // Failure episodes (#18) hold no item id: a purge of the whole tenant takes them all, --repo those of that repository, --older-than those before its cut-off.
    const x = episodeClause(scope);
    db.prepare(`DELETE FROM handoffs WHERE ${x.where}`).run(...x.params);
    db.prepare(`DELETE FROM episodes WHERE ${x.where}`).run(...x.params);
    // Transcript records and compaction episodes (#12) likewise.
    if (scope.all || scope.tenant) db.exec('DELETE FROM linear_records');
    else if (scope.repository) db.prepare('DELETE FROM linear_records WHERE repo=?').run(scope.repository);
    else if (scope.source) db.prepare('DELETE FROM linear_records WHERE source=?').run(scope.source);
    else if (scope.before) db.prepare('DELETE FROM linear_records WHERE revision<?').run(scope.before);
    if (scope.all === true || scope.tenant !== undefined) db.prepare('DELETE FROM transcripts').run();
    else if (scope.repository !== undefined) db.prepare('DELETE FROM transcripts WHERE repository = ?').run(scope.repository);
    else if (scope.before !== undefined) db.prepare('DELETE FROM transcripts WHERE at < ?').run(scope.before);
    // A vector is derived from an active item's text: an item that went back to proposed, or became a tombstone, keeps none.
    db.prepare("DELETE FROM item_vectors WHERE item_id NOT IN (SELECT id FROM items WHERE status = 'active')").run();
    // A deleted item's audit trail goes with it: an anchor_moved entry names its cited file.
    db.prepare("DELETE FROM audit_events WHERE subject_type = 'item' AND subject_id NOT IN (SELECT id FROM items)").run();
    // In the same transaction: a purge that cannot be audited does not happen.
    // The entry survives the purge it records, and never names the source: a hash of a pull request URL is guessable.
    const audited = scope.source === undefined ? scope : { ...scope, source: 'withheld' };
    const { returnedToProposedIds: _ids, episodesByRepository: _by, ...counts } = preview;
    recordAudit(db, 'purge', null, { scope: audited, removed: counts });
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  truncateLog(db);
  return preview;
}

/** The purge's deletions are committed but a reader keeps the write-ahead log from being emptied, so the purged bytes are still on disk. */
export class PurgeResidueError extends Error {}

/** How long a purge waits for readers to let go of the write-ahead log. */
const CHECKPOINT_WAIT_MS = 5000;

function truncateLog(db: DatabaseSync): void {
  const deadline = Date.now() + CHECKPOINT_WAIT_MS;
  db.exec('PRAGMA busy_timeout = 250');
  for (;;) {
    // busy = 1 when a reader pinned the log; the log is truncated only when the checkpoint ran to the end.
    const { busy } = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy: number };
    if (busy === 0) return;
    if (Date.now() >= deadline) {
      throw new PurgeResidueError(
        'the purge was applied, but another process is still reading the store, so the deleted text remains in its write-ahead log; close other memory sessions and run the same purge again',
      );
    }
  }
}
