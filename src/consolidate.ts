import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { visibleText } from './codefree.ts';
import { cleanTaint, insertItem, knownItem, organisationKey, sha256, statementKey, type Anchor, type NewItem, type Visible } from './items.ts';
import { recordAudit } from './store/audit.ts';
import { inTransaction } from './store/transaction.ts';
import { RECURRED, promote } from './review/provisional.ts';

/**
 * What happens when a statement arrives: a repeat becomes evidence on the item
 * it repeats, a statement on the same subject that disagrees becomes a
 * supersession the owner decides, anything else is stored as before. Matching
 * is deterministic (the normalised key, word overlap, anchor overlap); nothing
 * is ever rewritten or deleted, and nothing becomes active without the owner.
 */

/** Word overlap (Jaccard) from which two statements are the same, and from which they are about the same thing. */
const REPEAT = 0.8;
const CONFLICT = 0.5;

const words = (text: string): Set<string> => new Set(visibleText(text).toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []);

function similarity(a: Set<string>, b: Set<string>): number {
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  const union = a.size + b.size - shared;
  return union === 0 ? 0 : shared / union;
}

/** The words that hold a digit, in order: two statements with different ones are about different numbers. */
const numberKey = (s: Set<string>): string => [...s].filter((w) => /\d/.test(w)).sort().join(' ');
const sameNumbers = (a: Set<string>, b: Set<string>): boolean => numberKey(a) === numberKey(b);

/** Whether two statements say the same thing, by the matcher a new statement meets: the same normalised key, or a close word overlap with the same numbers. */
export const repeats = (a: string, b: string): boolean =>
  statementKey(a) === statementKey(b) || (similarity(words(a), words(b)) >= REPEAT && sameNumbers(words(a), words(b)));

/** Two items can only be about the same subject if neither is anchored, or they cite a common file. */
const anchorsOverlap = (a: Anchor[], b: Anchor[]): boolean => a.length === 0 || b.length === 0 || a.some((x) => b.some((y) => x.path === y.path));

interface Related {
  id: string;
  status: string;
  scope: string;
  scope_key: string;
  statement: string;
  statement_key: string;
  type: string;
  anchors_json: string;
}

export type Stored =
  | { kind: 'rejected'; id: string }
  | { kind: 'known'; id: string }
  | { kind: 'merged'; id: string; audit: string; support: number }
  | { kind: 'inserted'; id: string; supersedes?: string }
  | { kind: 'superseded-on-arrival'; id: string; by: string };

/**
 * Writes what the scan decided, under the write lock, after asking once more the one question another writer may have
 * answered since the scan: is this exact statement already here? If so it becomes evidence on it, so a statement
 * proposed by two sessions at once stays one item. Near matches are decided by the scan alone.
 */
function place(db: DatabaseSync, c: NewItem, key: string, write: () => Stored): Stored {
  return inTransaction(db, () => {
    // A tombstone another writer left while this one queued blocks it too.
    const blocked = priorDecision(db, c);
    if (blocked !== undefined) return blocked;
    const same = db
      .prepare(
        `SELECT id, anchors_json FROM items WHERE tenant = ? AND statement_key = ? AND status IN ('active', 'proposed') AND statement != ''
           AND (tenant = '' OR (scope = ? AND scope_key = ?) OR (scope = 'organisation' AND scope_key = ?)) ORDER BY created_at, id`,
      )
      .all(c.tenant, key, c.scope, c.scopeKey, organisationKey(c)) as { id: string; anchors_json: string }[];
    const repeat = same.find((r) => anchorsOverlap(c.anchors, JSON.parse(r.anchors_json) as Anchor[]));
    return repeat === undefined ? write() : mergeEvidence(db, repeat.id, c);
  });
}

/** A tombstone, or a stale or superseded item, already settles this statement: it is not proposed again. */
function priorDecision(db: DatabaseSync, c: NewItem): Stored | undefined {
  const was = knownItem(db, c);
  // Only the owner's own remember overrides a tombstone; a provisional capture is active but not the owner's (#200).
  if ((c.status !== 'active' || c.provisional === true) && was !== undefined && (was.status === 'rejected' || was.status === 'expired')) return { kind: 'rejected', id: was.id };
  // Stale and superseded items keep their statement: it is not proposed again either.
  if (was !== undefined && !['active', 'proposed', 'rejected', 'expired'].includes(was.status)) return { kind: 'known', id: was.id };
  return undefined;
}

/**
 * A quarantined or rejected proposal in the same tenant and scope that cites the same source and says much the same
 * thing: a rewording must not get past the flag its sibling got. A different fact from the same source is not one.
 */
function rewordedSibling(db: DatabaseSync, c: NewItem): string | undefined {
  const rows = db
    .prepare(
      `SELECT id, statement FROM items WHERE tenant = ? AND scope = ? AND scope_key = ? AND statement != ''
         AND (status = 'rejected' OR (status = 'proposed' AND quarantine IS NOT NULL))
         AND EXISTS (SELECT 1 FROM evidence e WHERE e.item_id = items.id AND e.source_ref = ?) ORDER BY created_at, id`,
    )
    .all(c.tenant, c.scope, c.scopeKey, c.source) as { id: string; statement: string }[];
  const mine = words(c.statement);
  return rows.find((r) => similarity(mine, words(r.statement)) >= CONFLICT)?.id;
}

/** Adds `c`, consolidating it with what the store holds. `c.status` of `active` is the owner's own "remember this". */
export function addItem(db: DatabaseSync, c: NewItem): Stored {
  const blocked = priorDecision(db, c);
  if (blocked !== undefined) return blocked;
  if (c.status === 'proposed' && (c.trust ?? 'owner') !== 'owner') {
    const rewords = rewordedSibling(db, c);
    if (rewords !== undefined) c = { ...c, rewords };
  }

  const key = statementKey(c.statement);
  const mine = words(c.statement);
  const rows = db
    .prepare(
      `SELECT id, status, scope, scope_key, statement, statement_key, type, anchors_json FROM items
       WHERE tenant = ? AND status IN ('active', 'proposed') AND statement != ''
         AND (tenant = '' OR (scope = ? AND scope_key = ?) OR (scope = 'organisation' AND scope_key = ?))
       ORDER BY created_at, id`,
    )
    .all(c.tenant, c.scope, c.scopeKey, organisationKey(c)) as unknown as Related[];
  let conflict: { row: Related; sim: number } | undefined;
  // A dated proposal older than a waiting proposal on the same subject: the older arrives superseded by it (#145).
  let newer: { row: Related; sim: number } | undefined;
  for (const r of rows) {
    if (!anchorsOverlap(c.anchors, JSON.parse(r.anchors_json) as Anchor[])) continue;
    // The exact statement is a repeat whatever its type, as it always was; a looser match needs the same type.
    if (r.statement_key === key) return mergeEvidence(db, r.id, c);
    if (r.type !== c.type || c.exactOnly === true) continue;
    // A capture rewording what an item already says is a repeat, not a new item or a conflict (#199).
    if (c.provisional === true && r.status === 'active' && sameClaim(c.statement, r.statement)) return mergeEvidence(db, r.id, c);
    const theirs = words(r.statement);
    const sim = similarity(mine, theirs);
    // "retry 3 times" and "retry 5 times" are about one subject, not one claim.
    // "must be re-armed" and "must not be re-armed" share almost every word, but are opposite claims (#199).
    if (sim >= REPEAT && sameNumbers(mine, theirs) && claimOf(c.statement).negations === claimOf(r.statement).negations) return mergeEvidence(db, r.id, c);
    if (sim >= CONFLICT && r.status === 'active' && r.scope === c.scope && r.scope_key === c.scopeKey && sim > (conflict?.sim ?? 0)) conflict = { row: r, sim };
    if (sim >= CONFLICT && r.status === 'proposed' && c.status === 'proposed' && c.evidenceAt !== undefined && r.scope === c.scope && r.scope_key === c.scopeKey && sim > (newer?.sim ?? 0)) newer = { row: r, sim };
  }
  if (conflict === undefined && newer !== undefined) {
    const by = newer.row.id;
    const at = (db.prepare('SELECT min(captured_at) AS at FROM evidence WHERE item_id = ?').get(by) as { at: string | null }).at;
    if (at !== null && c.evidenceAt! < at) {
      return place(db, c, key, () => ({ kind: 'superseded-on-arrival', id: insertItem(db, { ...c, status: 'superseded', validTo: at, statusReason: `superseded by ${by}` }), by }));
    }
  }
  if (conflict === undefined) return place(db, c, key, () => ({ kind: 'inserted', id: insertItem(db, c) }));

  // The newer statement is the one whose evidence is newer, not the one memory captured last.
  const older = (db.prepare('SELECT min(captured_at) AS at FROM evidence WHERE item_id = ?').get(conflict.row.id) as { at: string | null }).at;
  if (c.evidenceAt !== undefined && older !== null && c.evidenceAt < older) {
    return place(db, c, key, () => ({ kind: 'superseded-on-arrival', id: insertItem(db, { ...c, status: 'superseded', validTo: older, statusReason: `superseded by ${conflict.row.id}` }), by: conflict.row.id }));
  }
  return place(db, c, key, () => ({ kind: 'inserted', id: insertItem(db, { ...c, supersedes: conflict.row.id }), supersedes: conflict.row.id }));
}

/** Attaches `c` as evidence to `id`, with its own trust. Only the owner's evidence raises support. */
function mergeEvidence(db: DatabaseSync, id: string, c: NewItem): Stored {
  const trust = c.trust ?? 'owner';
  const delta = trust === 'owner' ? 1 : 0;
  const evidenceId = `e-${randomBytes(5).toString('hex')}`;
  return inTransaction(db, () => {
    // Asked under the lock: the same source arriving twice at once is one piece of evidence.
    if (db.prepare('SELECT 1 FROM evidence WHERE item_id = ? AND source_ref = ?').get(id, c.source) !== undefined) return { kind: 'known', id };
    db.prepare(
      `INSERT INTO evidence (id, item_id, source_ref, author_role, quote_hash, captured_at, extractor, taint)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(evidenceId, id, c.source, trust, sha256(c.statement), c.evidenceAt ?? new Date().toISOString(), c.extractor ?? 'deterministic', cleanTaint(c.taint));
    db.prepare('UPDATE items SET support = support + ?, seen = seen + 1 WHERE id = ?').run(delta, id);
    const audit = recordAudit(db, 'evidence_merged', { type: 'item', id }, { evidenceId, supportDelta: delta, trust });
    // A second source saying the same thing makes a provisional capture a lesson (#200).
    const { seen } = db.prepare('SELECT seen FROM items WHERE id = ?').get(id) as { seen: number };
    if (seen >= RECURRED) promote(db, id, 'recurred');
    const { support } = db.prepare('SELECT support FROM items WHERE id = ?').get(id) as { support: number };
    return { kind: 'merged', id, audit, support };
  });
}

/**
 * Ends the validity of `olderId`, which stays on record whole, and links the newer item to it. The caller's
 * transaction. Null when the older item is no longer active.
 */
export function applySupersession(db: DatabaseSync, newerId: string, olderId: string, newerWas: string, pending: boolean): string | null {
  const { changes } = db
    .prepare("UPDATE items SET status = 'superseded', valid_to = ?, status_reason = ? WHERE id = ? AND status = 'active'")
    .run(new Date().toISOString(), `superseded by ${newerId}`, olderId);
  if (changes !== 1) return null;
  db.prepare('UPDATE items SET supersedes = ? WHERE id = ?').run(olderId, newerId);
  return recordAudit(db, 'supersession_applied', { type: 'item', id: newerId }, { older: olderId, newerWas, pending });
}

/** `remember --supersedes`: the owner's own word, applied at once. Null when `olderId` is not an active item here. */
export function supersedeNow(db: DatabaseSync, c: NewItem, olderId: string): { id: string; audit: string } | null {
  if (db.prepare("SELECT 1 FROM items WHERE id = ? AND tenant = ? AND status = 'active'").get(olderId, c.tenant) === undefined) return null;
  const id = insertItem(db, c);
  db.exec('BEGIN IMMEDIATE');
  try {
    const audit = applySupersession(db, id, olderId, 'active', false);
    db.exec('COMMIT');
    return audit === null ? null : { id, audit };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/** Reverses one merge or supersession by its audit id. False when this store holds no such undoable event. */
export function undo(db: DatabaseSync, auditId: string): string | false {
  const e = db.prepare('SELECT action, subject_id, metadata_json FROM audit_events WHERE audit_id = ?').get(auditId) as
    | { action: string; subject_id: string; metadata_json: string }
    | undefined;
  if (e === undefined || (e.action !== 'evidence_merged' && e.action !== 'supersession_applied' && e.action !== 'item_renewed')) return false;
  const m = JSON.parse(e.metadata_json) as Record<string, unknown>;
  db.exec('BEGIN IMMEDIATE');
  try {
    let what: string | false;
    if (e.action === 'item_renewed') {
      // Only while nothing has reinforced it since, so an undo never takes back a later approval or helped report.
      const back = db.prepare('UPDATE items SET reinforced_at = ? WHERE id = ? AND reinforced_at = ?').run(m['was'] as string | null, e.subject_id, m['at'] as string);
      what = back.changes === 1 ? `${e.subject_id} has its reinforcement date before the renew again` : false;
    } else if (e.action === 'evidence_merged') {
      const gone = db.prepare('DELETE FROM evidence WHERE id = ? AND item_id = ?').run(m['evidenceId'] as string, e.subject_id);
      if (gone.changes === 1) db.prepare('UPDATE items SET support = support - ? WHERE id = ?').run(m['supportDelta'] as number, e.subject_id);
      what = gone.changes === 1 ? `removed the merged evidence from ${e.subject_id}` : false;
    } else {
      const older = m['older'] as string;
      const back = db
        .prepare("UPDATE items SET status = 'active', valid_to = NULL, status_reason = NULL WHERE id = ? AND status = 'superseded' AND status_reason = ?")
        .run(older, `superseded by ${e.subject_id}`);
      if (back.changes === 1) {
        // A supersession that was queued is queued again; one the owner asked for outright is simply undone.
        db.prepare("UPDATE items SET supersedes = ?, status = ? WHERE id = ?").run(m['pending'] === true ? older : null, m['newerWas'] as string, e.subject_id);
      }
      what = back.changes === 1 ? `${older} is active again` : false;
    }
    if (what !== false) recordAudit(db, 'undone', { type: 'audit', id: auditId }, { action: e.action });
    db.exec('COMMIT');
    return what;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

const NARROWNESS = ['person', 'repository', 'organisation', 'global'];

/**
 * Recall's rule for a conflict across scopes: of two visible items of one type that are about the same thing, only
 * the narrower scope is shown. "The same thing" is the consolidation matcher: a repeat or a conflict, and never a pair
 * whose numbers differ. Nothing is superseded or changed; the broader item is shown again where it stands alone.
 */
export function narrowerWins(items: Visible[]): Visible[] {
  const w = items.map((i) => words(i.statement));
  const keys = items.map((item, i) => `${item.type}\u0000${numberKey(w[i]!)}`);
  // Prefix filter: order every statement's words rarest first; two statements whose overlap reaches CONFLICT share a
  // word among the first `size - ceil(size * CONFLICT) + 1` of each. So only those words are indexed and probed.
  const frequency = new Map<string, number>();
  for (const set of w) for (const word of set) frequency.set(word, (frequency.get(word) ?? 0) + 1);
  const prefixes = w.map((set) =>
    [...set].sort((x, y) => frequency.get(x)! - frequency.get(y)! || (x < y ? -1 : 1)).slice(0, set.size - Math.ceil(set.size * CONFLICT) + 1),
  );
  // Only items of one type and one number key are compared, and only with a narrower scope.
  const index = new Map<string, Map<string, number[]>>();
  for (const [i, item] of items.entries()) {
    for (const word of prefixes[i]!) {
      const posting = index.get(`${keys[i]}\u0000${item.scope}`) ?? new Map<string, number[]>();
      (posting.get(word) ?? posting.set(word, []).get(word)!).push(i);
      index.set(`${keys[i]}\u0000${item.scope}`, posting);
    }
  }
  return items.filter((a, i) => {
    for (const scope of NARROWNESS.slice(0, NARROWNESS.indexOf(a.scope))) {
      const posting = index.get(`${keys[i]}\u0000${scope}`);
      if (posting === undefined) continue;
      for (const j of new Set(prefixes[i]!.flatMap((word) => posting.get(word) ?? []))) {
        // Jaccard cannot reach CONFLICT when the smaller set is under CONFLICT of the larger.
        if (Math.min(w[i]!.size, w[j]!.size) < CONFLICT * Math.max(w[i]!.size, w[j]!.size)) continue;
        if (anchorsOverlap(a.anchors, items[j]!.anchors) && similarity(w[i]!, w[j]!) >= CONFLICT) return false;
      }
    }
    return true;
  });
}

const DAY = 86_400_000;

const FILLER = new Set('the a an and or of to in on for with is are was were be been by as at it its this that these those from into than then so such when which who what where after before over under more most less any all each every per via but if also only can will would should must does do did has have had'.split(' '));
const NEGATIONS = new Set(['not', 'no', 'never', 'without', 'cannot', "can't", "don't", "doesn't", "isn't", "aren't", "won't", 'nothing', 'none']);

/** What `sameClaim` compares: stemmed content words, the numbers, and how many negations (two "not"s are not "none"). */
interface Claim {
  words: Set<string>;
  numbers: string;
  negations: number;
}
function claimOf(s: string): Claim {
  const tokens = visibleText(s).toLowerCase().match(/[\p{L}\p{N}_']+/gu) ?? [];
  return {
    words: new Set(tokens.filter((w) => !FILLER.has(w) && !NEGATIONS.has(w) && !/^\d+(\.\d+)?$/.test(w)).map((w) => w.replace(/(ing|ed|es|s)$/, ''))),
    numbers: (s.match(/\d+(?:\.\d+)?/g) ?? []).sort().join(','),
    negations: tokens.filter((w) => NEGATIONS.has(w)).length,
  };
}
function sameClaimOf(a: Claim, b: Claim): boolean {
  if (a.numbers !== b.numbers || a.negations !== b.negations) return false;
  let shared = 0;
  for (const w of a.words) if (b.words.has(w)) shared++;
  const union = a.words.size + b.words.size - shared;
  // Short statements share a few words by chance ("First lesson about the ledger", "Skipped lesson about the ledger").
  return shared >= 5 && shared / union >= 0.6;
}

/**
 * Two statements that make one claim in other words: stemmed content words overlap by at least 0.6 (Jaccard) and in at least
 * five words, with the same numbers and as many negations. On one owner's 2,413 captured items this found 7 pairs, each a true repeat (#199).
 */
export const sameClaim = (a: string, b: string): boolean => sameClaimOf(claimOf(a), claimOf(b));

/**
 * `memory sweep --dedupe`: in each repository of `tenant`, an active agent-captured item that makes the same claim as an
 * older one of the same type is merged into it: its evidence moves over, `seen` counts the distinct sources, the newer is
 * superseded with a reason naming the older, and the older is promoted when two sources now say it. Items with the
 * owner's evidence are never merged, only counted. With `dryRun`, nothing changes.
 */
export function dedupe(db: DatabaseSync, tenant: string, dryRun: boolean): { merged: [string, string][]; owned: number } {
  const rows = db
    .prepare(
      `SELECT id, scope_key, type, statement, created_at,
         EXISTS (SELECT 1 FROM evidence e WHERE e.item_id = items.id AND e.author_role = 'owner') AS owned
       FROM items WHERE tenant = ? AND scope = 'repository' AND status = 'active' AND valid_to IS NULL ORDER BY created_at, id`,
    )
    .all(tenant) as { id: string; scope_key: string; type: string; statement: string; owned: number }[];
  const claims = rows.map((r) => claimOf(r.statement));
  const merged: [string, string][] = [];
  let owned = 0;
  const gone = new Set<string>();
  for (let j = 0; j < rows.length; j++) {
    const newer = rows[j]!;
    const at = rows.findIndex((o, i) => i < j && !gone.has(o.id) && o.scope_key === newer.scope_key && o.type === newer.type && sameClaimOf(claims[i]!, claims[j]!));
    const older = at < 0 ? undefined : rows[at];
    if (older === undefined) continue;
    if (newer.owned === 1) {
      owned++;
      continue;
    }
    gone.add(newer.id);
    merged.push([newer.id, older.id]);
  }
  if (!dryRun && merged.length > 0) {
    inTransaction(db, () => {
      const now = new Date().toISOString();
      for (const [from, into] of merged) {
        db.prepare('UPDATE evidence SET item_id = ? WHERE item_id = ? AND source_ref NOT IN (SELECT source_ref FROM evidence WHERE item_id = ?)').run(into, from, into);
        db.prepare("UPDATE items SET status = 'superseded', valid_to = ?, status_reason = ?, provisional_at = NULL WHERE id = ?").run(now, `merged into ${into} as the same claim`, from);
        const { n } = db.prepare('SELECT count(DISTINCT source_ref) AS n FROM evidence WHERE item_id = ?').get(into) as { n: number };
        db.prepare('UPDATE items SET seen = ? WHERE id = ?').run(n, into);
        recordAudit(db, 'evidence_merged', { type: 'item', id: into }, { from, sameClaim: true });
        if (n >= RECURRED) promote(db, into, 'recurred');
      }
    });
  }
  return { merged, owned };
}

/**
 * FR-006: the same matching over the active items of one store. Of two that repeat each other, the newer is left
 * active and named as superseding the older, which is the supersession proposal `memory review` already shows;
 * the owner approves or rejects it. Nothing is applied here, and a pair already waiting is not proposed twice.
 * shortcut: compares every pair of the store's active items, quadratic; index by type if a store passes ~5,000 items.
 */
export function sweep(db: DatabaseSync): number {
  // Read under the write lock: two sweeps queue, and the second sees what the first proposed and any row purged since.
  return inTransaction(db, () => {
    const rows = (
      db
        .prepare(
          `SELECT id, status, scope, scope_key, statement, statement_key, type, anchors_json, supersedes FROM items
           WHERE status = 'active' AND statement != '' ORDER BY created_at, id`,
        )
        .all() as unknown as (Related & { supersedes: string | null })[]
    ).map((r) => ({ ...r, w: words(r.statement), anchors: JSON.parse(r.anchors_json) as Anchor[] }));
    const taken = new Set(rows.map((r) => r.supersedes).filter((id) => id !== null));
    let proposed = 0;
    for (const [j, newer] of rows.entries()) {
      if (newer.supersedes !== null) continue;
      const older = rows.slice(0, j).find((r) => {
        if (taken.has(r.id) || r.type !== newer.type || r.scope !== newer.scope || r.scope_key !== newer.scope_key) return false;
        if (!anchorsOverlap(r.anchors, newer.anchors)) return false;
        return r.statement_key === newer.statement_key || (similarity(newer.w, r.w) >= REPEAT && sameNumbers(newer.w, r.w));
      });
      if (older === undefined) continue;
      db.prepare('UPDATE items SET supersedes = ? WHERE id = ?').run(older.id, newer.id);
      recordAudit(db, 'merge_proposed', { type: 'item', id: newer.id }, { older: older.id });
      taken.add(older.id);
      proposed++;
    }
    recordAudit(db, 'sweep', null, { proposed });
    return proposed;
  });
}

/** Above this many active items the session start leaves the sweep to `memory sweep`: about half a million pairs, well under a second. */
export const START_SWEEP_MAX = 1000;

/** The sweep, unless this store was swept in the last day or is too large to sweep at a session start. */
export function sweepIfDue(db: DatabaseSync, now = Date.now()): number | null {
  const last = (db.prepare("SELECT max(created_at) AS at FROM audit_events WHERE action = 'sweep'").get() as { at: string | null }).at;
  if (last !== null && now - Date.parse(last) < DAY) return null;
  const { n } = db.prepare("SELECT count(*) AS n FROM items WHERE status = 'active' AND statement != ''").get() as { n: number };
  return n > START_SWEEP_MAX ? null : sweep(db);
}
