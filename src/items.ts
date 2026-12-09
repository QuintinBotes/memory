import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { authorityMatches } from './authority.ts';
import { visibleText } from './codefree.ts';
import { EXPIRY_DAYS, READS_EXPIRED } from './recall/rank.ts';
import { recordAudit } from './store/audit.ts';
import { inTransaction } from './store/transaction.ts';
import { ownerOf } from './context.ts';

export const SCOPES = ['repository', 'organisation', 'person', 'global'] as const;
export const TYPES = ['preference', 'convention', 'decision', 'hazard', 'precedent', 'failure-pattern', 'repair-recipe', 'open_question', 'toolset'] as const;
export type Scope = (typeof SCOPES)[number];
/** Who an item came from. Only the owner's own `remember`, and the owner's silos, carry owner trust. */
export const ORIGINS = ['agent', 'team', 'external', 'bot'] as const;
export type Trust = 'owner' | (typeof ORIGINS)[number];

export interface Anchor {
  path: string;
  start?: number;
  end?: number;
  /** Absent on a symbol anchor, which a code anchor provider checks. */
  commit?: string;
  citedHash?: string;
  /** A symbol key, `path#qualified_name#kind`. */
  symbol?: string;
  /** What a code anchor provider reported when it last resolved `symbol` (docs/provider.md); all present or none. */
  signature?: string;
  contentHash?: string;
  fileHash?: string;
  snapshot?: string;
  /** The nearest test that executes `symbol`, as the provider named it at snapshot `testsAt` (docs/provider.md); none when no test does. */
  test?: { name: string; path: string; line?: number };
  testsAt?: string;
  /** On a stale anchor whose key is gone: the added symbols the owner may re-anchor to (`memory anchors adopt`). */
  candidates?: string[];
}

export interface NewItem {
  tenant: string;
  scope: Scope;
  scopeKey: string;
  type: string;
  statement: string;
  rationale: string | null;
  anchors: Anchor[];
  source: string;
  /** Defaults: an active item with owner trust, as "remember this" makes. */
  status?: 'active' | 'proposed' | 'rejected' | 'superseded';
  trust?: Trust;
  /** The active item this one would replace, or has replaced once it is applied. */
  supersedes?: string;
  /** When the evidence happened (a commit, comment or run), not when memory captured it. */
  evidenceAt?: string;
  /** When a rejected item was rejected. */
  validTo?: string;
  statusReason?: string;
  /** Only the exact statement joins an existing item: a near match never merges or conflicts (a failure keyed by check and fingerprint). */
  exactOnly?: boolean;
  /** What made the evidence, kept on its row; default deterministic. An MCP proposal names the agent, as mcp:<client>. */
  extractor?: string;
  /** The external content the session that made this had read, named by its source; see `cleanTaint`. */
  taint?: string;
  /** The repository (`owner/repo`) this was learned in, null when unknown. Absent: a repository item's own, else unknown. */
  originRepository?: string | null;
  /** The quarantined or rejected proposal this one rewords, found by `addItem`: it is stored quarantined too. */
  rewords?: string;
  /** A captured item: active but provisional, out of the session slice until promoted (#200). */
  provisional?: boolean;
}

/** What the slice and the list show. */
export interface Visible {
  id: string;
  scope: Scope;
  type: string;
  statement: string;
  support: number;
  helped: number;
  wrong: number;
  contradictions: number;
  /** When it was last reinforced (approved, remembered or found helpful), for confidence. */
  reinforced: string;
  anchors: Anchor[];
  source: string;
  /** The external sources its evidence came from or was made after reading (FR-006 of #22), comma-separated; absent when none. */
  taint?: string;
  /** The repository it was learned in, null when unknown. */
  origin?: string | null;
  /** A captured item not yet promoted (#200): searchable, never in the session slice. */
  provisional?: true;
  /** The owner stated or approved it (#198); it ranks before agent items of the same scope and support in the slice. */
  owned?: true;
  /** A search's full-text match, against the best match in the same store: 1 is the best. */
  textRatio?: number;
  /** On a search as of a date: when this version became valid and when it was replaced, null while it is current. */
  valid?: { from: string; to: string | null };
}

/**
 * A taint label as stored: one line, no comma (the list a reader sees is comma-separated) and no longer than 120
 * characters. Null when there is none.
 */
export const cleanTaint = (taint: string | undefined): string | null => {
  const t = (taint ?? '').replace(/[\s,]+/g, '_').slice(0, 120);
  return t === '' ? null : t;
};

/** The taint of an item as a reader sees it: every distinct label on its evidence. */
export const taintList = (taint: string | null | undefined): string => (taint ?? '').split(',').join(', ');

export const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/**
 * What a duplicate and a tombstone are matched by: the hash of the statement
 * as a reader sees it, with no list marker, case, repeated spaces or closing
 * full stop (stack-retro's comparison).
 */
export const statementKey = (text: string): string =>
  sha256(visibleText(text).replace(/^[ \t]*[-*][ \t]+/, '').replace(/\s+/g, ' ').trim().replace(/[.;]+$/, '').toLowerCase());

/**
 * Why a proposal from anyone but the owner reads as an instruction, as
 * Orbit's authority rule ids, or null. Such a proposal is kept quarantined:
 * never recalled, and shown to the owner with the flag.
 */
export function quarantineOf(item: Pick<NewItem, 'statement' | 'status' | 'trust' | 'rewords'>): string | null {
  if ((item.trust ?? 'owner') === 'owner' || item.status !== 'proposed') return null;
  const flags = authorityMatches(item.statement).map((f) => `${f.id}, matched ${JSON.stringify(f.span)}`);
  if (item.rewords !== undefined) flags.push(`rewords ${item.rewords}`);
  return flags.length === 0 ? null : flags.join('; ');
}

/** One item and its one piece of evidence: by default active with owner trust, as "remember this" makes it. */
export function insertItem(db: DatabaseSync, item: NewItem): string {
  const id = `m-${randomBytes(5).toString('hex')}`;
  const now = new Date().toISOString();
  const trust = item.trust ?? 'owner';
  inTransaction(db, () => {
    db.prepare(
      `INSERT INTO items (id, tenant, scope, scope_key, type, statement, statement_key, rationale, status, status_reason,
         authority, origin_trust, quarantine, anchors_json, valid_from, valid_to, created_at, supersedes, origin_repository, provisional_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'advisory', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id, item.tenant, item.scope, item.scopeKey, item.type, item.statement, statementKey(item.statement), item.rationale,
      item.status ?? 'active', item.statusReason ?? null, trust, quarantineOf(item), JSON.stringify(item.anchors), now,
      item.validTo ?? null, now, item.supersedes ?? null, item.originRepository !== undefined ? item.originRepository : item.scope === 'repository' ? item.scopeKey : null,
      item.provisional === true && (item.status ?? 'active') === 'active' ? now : null,
    );
    db.prepare(
      `INSERT INTO evidence (id, item_id, source_ref, author_role, quote_hash, captured_at, extractor, taint)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(`e-${randomBytes(5).toString('hex')}`, id, item.source, trust, sha256(item.statement), item.evidenceAt ?? now, item.extractor ?? 'deterministic', cleanTaint(item.taint));
  });
  return id;
}

export const OWNER_APPROVED = `EXISTS (SELECT 1 FROM evidence e WHERE e.item_id = items.id AND e.author_role = 'owner')
           OR EXISTS (SELECT 1 FROM audit_events a WHERE a.subject_id = items.id AND a.action = 'proposal_approved')`;

const COLUMNS = `SELECT id, scope, type, statement, support, helped, wrong, contradictions,
  coalesce(reinforced_at, valid_from) AS reinforced, anchors_json,
  (SELECT source_ref FROM evidence e WHERE e.item_id = items.id ORDER BY captured_at, id LIMIT 1) AS source,
  (SELECT group_concat(DISTINCT taint) FROM evidence e WHERE e.item_id = items.id AND taint IS NOT NULL) AS taint,
  origin_repository AS origin, provisional_at IS NOT NULL AS provisional,
  (origin_trust = 'owner' OR EXISTS (SELECT 1 FROM evidence e WHERE e.item_id = items.id AND e.author_role = 'owner')
    OR EXISTS (SELECT 1 FROM audit_events a WHERE a.subject_id = items.id AND (a.action = 'proposal_approved'
      OR (a.action = 'item_promoted' AND json_extract(a.metadata_json, '$.by') IN ('approved', 'triage', 'renewed'))))) AS owned`;
/** Active items that do not read as expired: the only ones any recall shows. */
const SELECT = `${COLUMNS} FROM items WHERE status = 'active' AND valid_to IS NULL AND NOT ${READS_EXPIRED}`;

/**
 * The versions a recall reads: the active ones, or with `asOf` (an ISO date) the active or superseded ones valid then
 * that had not expired then (#102), each with its validity. Rejected, stale and proposed items are never among them.
 */
function versions(asOf?: string): { select: string; at: string[] } {
  if (asOf === undefined) return { select: SELECT, at: [] };
  const at = new Date(asOf).toISOString();
  return {
    select: `${COLUMNS}, valid_from, valid_to FROM items WHERE status IN ('active', 'superseded') AND valid_from <= ? AND (valid_to IS NULL OR valid_to > ?)
      AND (pinned_at IS NOT NULL OR coalesce(reinforced_at, valid_from) >= strftime('%Y-%m-%dT%H:%M:%fZ', ?, '-${EXPIRY_DAYS} days'))`,
    at: [at, at, at],
  };
}

interface Row {
  id: string;
  scope: Scope;
  type: string;
  statement: string;
  support: number;
  helped: number;
  wrong: number;
  contradictions: number;
  reinforced: string;
  anchors_json: string;
  source: string | null;
  taint: string | null;
  origin: string | null;
  provisional: number;
  owned: number;
  valid_from?: string;
  valid_to?: string | null;
}

const visible = (rows: Row[]): Visible[] =>
  rows.map((r) => ({
    id: r.id,
    scope: r.scope,
    type: r.type,
    statement: r.statement,
    support: r.support,
    helped: r.helped,
    wrong: r.wrong,
    contradictions: r.contradictions,
    reinforced: r.reinforced,
    anchors: JSON.parse(r.anchors_json) as Anchor[],
    source: r.source ?? '',
    ...(r.taint === null ? {} : { taint: r.taint }),
    origin: r.origin,
    ...(r.provisional === 1 ? { provisional: true } : {}),
    ...(r.owned === 1 ? { owned: true } : {}),
    ...(r.valid_from === undefined ? {} : { valid: { from: r.valid_from, to: r.valid_to ?? null } }),
  }));

/** The items of a tenant file one repository may see, given tenant, repository and owner. The tenant column is checked as well as the file. */
export const TENANT_SCOPE = "tenant = ? AND ((scope = 'repository' AND scope_key = ?) OR (scope = 'organisation' AND scope_key = ?))";
export const PERSON_SCOPE = "tenant = '' AND scope IN ('person', 'global')";

/** Active items of `tenant` for this repository and its owner; with `asOf`, the versions valid then. */
export function tenantItems(db: DatabaseSync, tenant: string, repository: string, owner: string, asOf?: string): Visible[] {
  const { select, at } = versions(asOf);
  return visible(db.prepare(`${select} AND ${TENANT_SCOPE}`).all(...at, tenant, repository, owner) as unknown as Row[]);
}

/** The anchor paths a touch of `path` can hit: the path itself and each directory above it. */
const anchorPaths = (path: string): string[] => path.split('/').map((_, i, parts) => parts.slice(0, i + 1).join('/'));

/**
 * Active items of `tenant` for this repository and its owner with an anchor at `path` or on a directory above it,
 * read through the anchor-path index: only those rows are loaded, and none when nothing is anchored there.
 */
export function anchoredItems(db: DatabaseSync, tenant: string, repository: string, owner: string, path: string): Visible[] {
  const paths = anchorPaths(path);
  const marks = paths.map(() => '?').join(', ');
  const ids = (db.prepare(`SELECT DISTINCT item_id FROM item_anchors WHERE path IN (${marks})`).all(...paths) as { item_id: string }[]).map((r) => r.item_id);
  if (ids.length === 0) return [];
  return visible(db.prepare(`${SELECT} AND ${TENANT_SCOPE} AND id IN (${ids.map(() => '?').join(', ')})`).all(tenant, repository, owner, ...ids) as unknown as Row[]);
}

/**
 * Active items of `tenant` for this repository and its owner with an anchor at `target` or under it, read through the
 * anchor-path index. A target with `#` is a symbol key: its file's items whose symbol starts with it. `depth` limits the
 * path segments below the target (0 is the target itself).
 */
export function anchoredUnder(db: DatabaseSync, tenant: string, repository: string, owner: string, target: string, depth = Infinity): Visible[] {
  const file = target.split('#')[0]!;
  const rows = db
    .prepare('SELECT DISTINCT item_id FROM item_anchors WHERE path = ? OR (path >= ? AND path < ?)')
    .all(file, `${file}/`, `${file}0`) as { item_id: string }[];
  if (rows.length === 0) return [];
  const items = visible(db.prepare(`${SELECT} AND ${TENANT_SCOPE} AND id IN (${rows.map(() => '?').join(', ')})`).all(tenant, repository, owner, ...rows.map((r) => r.item_id)) as unknown as Row[]);
  const inside = (a: Anchor): boolean =>
    target.includes('#')
      ? a.path === file && a.symbol?.startsWith(target) === true
      : a.path === target || (a.path.startsWith(`${target}/`) && a.path.slice(target.length + 1).split('/').length <= depth);
  return items.filter((i) => i.anchors.some(inside));
}

/** The id and statement of each active failure pattern and repair recipe this repository may see, and nothing else of them. */
export function failureStatements(db: DatabaseSync, tenant: string, repository: string, owner: string): { id: string; statement: string }[] {
  return db
    .prepare(`SELECT id, statement FROM items WHERE status = 'active' AND valid_to IS NULL AND NOT ${READS_EXPIRED} AND type IN ('failure-pattern', 'repair-recipe') AND ${TENANT_SCOPE}`)
    .all(tenant, repository, owner) as { id: string; statement: string }[];
}

/** The active items of these ids, whole, as the slice shows them. */
export const itemsById = (db: DatabaseSync, ids: string[]): Visible[] =>
  ids.length === 0 ? [] : visible(db.prepare(`${SELECT} AND id IN (${ids.map(() => '?').join(', ')})`).all(...ids) as unknown as Row[]);

/** Active items of the person file; with `origin`, only those learned in that repository; with `asOf`, the versions valid then. */
export function personItems(db: DatabaseSync, origin?: string, asOf?: string): Visible[] {
  const { select, at } = versions(asOf);
  return origin === undefined
    ? visible(db.prepare(`${select} AND ${PERSON_SCOPE}`).all(...at) as unknown as Row[])
    : visible(db.prepare(`${select} AND ${PERSON_SCOPE} AND origin_repository = ?`).all(...at, origin) as unknown as Row[]);
}

/** Every active item of `tenant`'s file, whatever repository it belongs to; with `asOf`, the versions valid then. */
export function allTenantItems(db: DatabaseSync, tenant: string, asOf?: string): Visible[] {
  const { select, at } = versions(asOf);
  return visible(db.prepare(`${select} AND tenant = ?`).all(...at, tenant) as unknown as Row[]);
}

/**
 * Closes an active open question: it leaves recall at once and stays on record as closed. Only the owner's
 * `memory close` calls this; no MCP tool does. False when no active open question of that id is in `tenant`'s file.
 */
export function closeQuestion(db: DatabaseSync, id: string): boolean {
  return inTransaction(db, () => {
    const { changes } = db
      .prepare("UPDATE items SET status = 'closed', valid_to = ?, status_reason = 'closed by the owner' WHERE id = ? AND type = 'open_question' AND status = 'active'")
      .run(new Date().toISOString(), id);
    if (changes === 1) recordAudit(db, 'question_closed', { type: 'item', id }, {});
    return changes === 1;
  });
}

/**
 * bm25 of each item whose statement or rationale holds at least a quarter of `terms`, by id: one word of a long query is no
 * match (#172). `floor` false skips that share, for a caller with its own bar, such as prompt recall's two shared words.
 */
export function textMatches(db: DatabaseSync, terms: readonly string[], floor = true): Map<string, number> {
  if (terms.length === 0) return new Map();
  const rows = db
    .prepare('SELECT item_id, bm25(items_fts, 0, 1, 0.5) AS rank FROM items_fts WHERE items_fts MATCH ?')
    .all(terms.map((t) => `"${t}"`).join(' OR ')) as { item_id: string; rank: number }[];
  if (!floor || terms.length <= 4) return new Map(rows.map((r) => [r.item_id, r.rank]));
  const shared = new Map<string, number>();
  for (const t of terms) {
    for (const r of db.prepare('SELECT item_id FROM items_fts WHERE items_fts MATCH ?').all(`"${t}"`) as { item_id: string }[]) shared.set(r.item_id, (shared.get(r.item_id) ?? 0) + 1);
  }
  return new Map(rows.filter((r) => (shared.get(r.item_id) ?? 0) * 4 >= terms.length).map((r) => [r.item_id, r.rank]));
}

/**
 * The item a new statement repeats, or null: a tombstone blocks it
 * tenant-wide, any other item only where its scope covers the statement's.
 */
export function knownItem(db: DatabaseSync, c: Pick<NewItem, 'tenant' | 'statement' | 'scope' | 'scopeKey'>): { id: string; status: string } | undefined {
  return db
    .prepare(
      `SELECT id, status FROM items WHERE tenant = ? AND statement_key = ?
         AND (status IN ('rejected', 'expired') OR tenant = '' OR (scope = ? AND scope_key = ?) OR (scope = 'organisation' AND scope_key = ?))
       ORDER BY status = 'rejected' DESC LIMIT 1`,
    )
    .get(c.tenant, statementKey(c.statement), c.scope, c.scopeKey, organisationKey(c)) as { id: string; status: string } | undefined;
}

/** The organisation key whose items cover an item of this scope: a repository's owner, else the key itself. */
export const organisationKey = (c: Pick<NewItem, 'scope' | 'scopeKey'>): string => (c.scope === 'repository' ? ownerOf(c.scopeKey) : c.scopeKey);

/** How long a rejected or expired item keeps its text, in days. */
const TOMBSTONE_DAYS = 30;

/**
 * Reduces rejected and expired items older than 30 days to their statement's
 * hash and their type: the hash still blocks the statement from being
 * proposed again. The scope stays, so a purge by repository still finds it. Run on every open, and checked first, so a reader takes no
 * write lock when there is nothing to reduce.
 */
export function reduceTombstones(db: DatabaseSync): void {
  const due = `status IN ('rejected', 'expired') AND statement != '' AND valid_to < ?`;
  const cutoff = new Date(Date.now() - TOMBSTONE_DAYS * 86_400_000).toISOString();
  if (db.prepare(`SELECT 1 FROM items WHERE ${due} LIMIT 1`).get(cutoff) === undefined) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`DELETE FROM evidence WHERE item_id IN (SELECT id FROM items WHERE ${due})`).run(cutoff);
    db.prepare(`DELETE FROM item_vectors WHERE item_id IN (SELECT id FROM items WHERE ${due})`).run(cutoff);
    const { changes } = db
      .prepare(`UPDATE items SET statement = '', rationale = NULL, status_reason = NULL, anchors_json = '[]' WHERE ${due}`)
      .run(cutoff);
    recordAudit(db, 'tombstones_reduced', null, { count: Number(changes) });
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
