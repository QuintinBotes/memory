import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { inside } from './import/silos.ts';
import { repositoryKey } from './context.ts';

/**
 * Memory's one configuration file, machine-wide, in the data directory.
 *
 * `tenants` maps a tenant name to `owner/*` or `owner/repo` patterns, on github.com unless they start with a host
 * (`gitlab.com/acme/*`).
 * `configs` binds a Claude Code config directory to the tenants it may open.
 * `consent` holds the hash of the plan the owner confirmed; any change to
 * tenants, bindings or opt-ins changes the hash, and memory is inert until the
 * owner confirms the new plan.
 *
 * `imports` maps a repository checkout to the silo files `memory import`
 * reads there, each a path inside the checkout. No path has a default.
 */
export interface Config {
  tenants: Record<string, string[]>;
  configs: Record<string, string[]>;
  optIns: { transcripts: boolean; failingCommands: boolean };
  sessionBudget?: number;
  /** Subagent types, beyond general-purpose, that get the slice at their start. */
  subagentTypes?: string[];
  imports?: Record<string, RepositorySilos>;
  /** Further instruction files or directories, relative to the repository root (#144), matched like CLAUDE.md and never stored. */
  instructionFiles?: string[];
  /**
   * The semantic leg's embedder (#28), off when absent: a local Ollama at `url` (http://127.0.0.1:11434 unless set)
   * with an embedding model the owner installs, Voyage, or the offline test provider.
   */
  embeddings?: { provider: (typeof EMBEDDING_PROVIDERS)[number]; model?: string; url?: string };
  /**
   * The optional reranker (#28): a generative model on Ollama at `url` (http://127.0.0.1:11434 unless set; the server
   * #80's model pass uses) that reorders memory_search's and diff recall's top rows. `model` is inkling-2-mini unless set,
   * which the owner installs. Off when absent.
   */
  rerank?: { url?: string; model?: string };
  /** `version` is the consent plan's version agreed to; absent in a consent saved before plans had one. */
  consent?: { planHash: string; grantedAt: string; version?: number };
  /** Automatic capture at the end of a session; on unless `enabled` is false, and only once the owner has confirmed the plan that lists it. */
  capture?: CaptureConfig;
  /** Whether sessions started by automation may capture and propose (FR-008 of #22); off unless true, and part of the consent plan. */
  automation?: boolean;
  /** Recall at the point of action (#14): items anchored where an agent reads or edits; off unless true. */
  pointOfAction?: boolean;
  /** Recall at the prompt (#136): active unanchored items whose words the owner's prompt shares; off unless true. */
  promptRecall?: boolean;
  /** The code anchor provider `memory recall --diff` asks for a change's impact (#16): a command, run without a shell. */
  impactProvider?: { command: string[] };
  /** The SCF each tenant exports its proposals to (#13), by tenant name; a tenant without an entry sends nothing. Part of the consent plan. */
  scf?: Record<string, { url: string }>;
  /**
   * The model `memory corrections` asks for corrections the rules miss (#80): an Ollama address (a local one by default)
   * and a model name, or a provider command speaking docs/provider.md's protocol in place of memory's own Ollama client.
   * The pass is off unless this is set; `url` says where the model runs either way.
   */
  transcriptModel?: { url?: string; model?: string; command?: string[] };
  /** The repository each checkout with no origin remote yet will become (#191), by the realpath of its top. Part of the consent plan. */
  declared?: Record<string, string>;
  /** Set by memory itself when two memory-linked reverts came within seven days (#18); every recall stays off until the owner runs `memory init --recall on`. */
  recallOff?: { reason: string; at: string };
}

export const EMBEDDING_PROVIDERS = ['ollama', 'voyage', 'fake'] as const;
/** `model` names the filter ('haiku' or 'fake'); `apiModel` is the Anthropic model alias the haiku filter calls. */
export interface CaptureConfig {
  enabled?: boolean;
  model?: string;
  maxCandidates?: number;
  apiModel?: string;
  localModel?: string;
  url?: string;
  /** Past either cap in a local calendar day, counted from logs/capture.jsonl, capture makes no model call (#140). */
  maxCallsPerDay?: number;
  maxTokensPerDay?: number;
  /** Skip a session that read the web or another MCP server instead of labelling what it keeps (#143). */
  skipTainted?: boolean;
}
export const DEFAULT_CAPTURE = { enabled: true, model: 'haiku', localModel: '', url: 'http://127.0.0.1:11434', maxCandidates: 5, apiModel: 'claude-haiku-5-5', maxCallsPerDay: 100, maxTokensPerDay: 2_000_000, skipTainted: false };
export const captureSettings = (config: Config): typeof DEFAULT_CAPTURE => ({ ...DEFAULT_CAPTURE, ...config.capture });

/** `decisions` names a Review Voice store and `orbit` an Orbit knowledge store (default `.orbit/knowledge.sqlite`), SQLite files, absolute or relative to the checkout; the others are text files inside it. */
export const SILOS = ['rejections', 'standards', 'policy', 'notes', 'decisions', 'orbit'] as const;
export type RepositorySilos = Partial<Record<(typeof SILOS)[number], string>>;

export const DEFAULT_SESSION_BUDGET = 300;
export const SUBAGENT_BUDGET = 300;
/**
 * Read-only and review agents: a reviewer primed with the owner's preferences is no longer independent. Review Voice's
 * agents are refused bare too, as its own hooks accept them, so a user agent of the same name is refused as well.
 */
const REVIEW_VOICE_AGENTS = ['challenger', 'concise-editor', 'concurrency-analyst', 'diff-analyst', 'evidence-verifier', 'intent-extractor', 'security-analyst', 'structure-analyst', 'tie-breaker'];
export const neverSubagent = (type: string): boolean =>
  type === 'Explore' || type === 'Plan' || type.startsWith('review-voice:') || REVIEW_VOICE_AGENTS.includes(type);
export const subagentAllowed = (config: Config, type: string): boolean =>
  !neverSubagent(type) && (type === 'general-purpose' || (config.subagentTypes ?? []).includes(type));
/** The configured address as a URL, or why it is refused: https, or http to this machine only; no credentials, query or fragment. */
const plainHttp = (text: string): boolean => {
  try {
    const u = new URL(text);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.username === '' && u.password === '';
  } catch {
    return false;
  }
};

/** Whether an address is on the owner's machine, judged by its host: a loopback name or address. */
export const onThisMachine = (u: URL): boolean => ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);

export function scfUrl(text: string): URL | string {
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    return `"${text}" is not a URL`;
  }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && onThisMachine(u))) return 'an SCF address must be https (http only to this machine)';
  if (u.username !== '' || u.password !== '' || u.search !== '' || u.hash !== '') return 'an SCF address carries no credentials, query or fragment';
  // No empty or dot segment: "//host" in a path would read as another host once a route is appended.
  if (!/^(\/[A-Za-z0-9._~-]+)*\/?$/.test(u.pathname) || u.pathname.split('/').some((seg) => seg === '.' || seg === '..')) return 'an SCF address path holds only plain segments';
  return u;
}

/** What links to an SCF are scoped to: its origin and path prefix, no trailing slash. */
export const scfEndpoint = (u: URL): string => `${u.origin}${u.pathname.replace(/\/$/, '')}`;

export const TENANT_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** `owner/*` or `owner/repo` on github.com, or a host holding a dot, then groups, then `*` or a repository: `gitlab.com/acme/platform/*`. */
export const TENANT_PATTERN = /^(?:[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/[a-z0-9_][a-z0-9_.-]*)+|[a-z0-9][a-z0-9-]*)\/(?:\*|[a-z0-9_.-]+)$/i;

export class ConfigError extends Error {}

export const configPath = (data: string): string => join(data, 'config.json');

/** The Claude Code config this process runs under, as an absolute path. */
export function currentConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const dir = env['CLAUDE_CONFIG_DIR'];
  return resolve(dir !== undefined && dir.length > 0 ? dir : join(homedir(), '.claude'));
}

export function emptyConfig(): Config {
  return { tenants: {}, configs: {}, optIns: { transcripts: false, failingCommands: false } };
}

const isList = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === 'string');
const isListMap = (v: unknown): v is Record<string, string[]> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && Object.values(v).every(isList);

/** Null when there is no configuration yet; throws when the file is not one this code wrote. */
export function loadConfig(data: string): Config | null {
  const path = configPath(data);
  if (!existsSync(path)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new ConfigError(`${path} is not valid JSON`);
  }
  const c = raw as Partial<Config>;
  if (typeof raw !== 'object' || raw === null || !isListMap(c.tenants) || !isListMap(c.configs)) {
    throw new ConfigError(`${path} must hold "tenants" and "configs" maps of lists`);
  }
  for (const name of Object.keys(c.tenants)) {
    if (!TENANT_NAME.test(name)) throw new ConfigError(`tenant name "${name}" is not lower-case letters, digits and dashes`);
  }
  const optIns = c.optIns ?? { transcripts: false, failingCommands: false };
  const budget = c.sessionBudget;
  if (budget !== undefined && !(Number.isInteger(budget) && budget >= 0)) {
    throw new ConfigError('sessionBudget must be a whole number, 0 or more');
  }
  const types = c.subagentTypes;
  if (types !== undefined && !isList(types)) throw new ConfigError('subagentTypes must be a list of agent type names');
  const never = types?.find(neverSubagent);
  if (never !== undefined) throw new ConfigError(`subagentTypes names ${never}, which can never receive the slice`);
  const imports = c.imports;
  if (
    imports !== undefined &&
    !(
      typeof imports === 'object' && imports !== null && !Array.isArray(imports) &&
      Object.values(imports).every(
        (silos) =>
          typeof silos === 'object' && silos !== null &&
          Object.entries(silos).every(([k, v]) => (SILOS as readonly string[]).includes(k) && typeof v === 'string'),
      )
    )
  ) {
    throw new ConfigError(`imports must map a checkout path to file paths named ${SILOS.join(', ')}`);
  }
  const ins = c.instructionFiles;
  if (ins !== undefined && !(isList(ins) && ins.every((p) => p !== '' && inside(p)))) {
    throw new ConfigError('instructionFiles must be a list of paths relative to the repository root, none absolute or climbing out with ..');
  }
  const emb = c.embeddings;
  if (
    emb !== undefined &&
    !(
      typeof emb === 'object' && emb !== null && !Array.isArray(emb) &&
      (EMBEDDING_PROVIDERS as readonly string[]).includes(emb.provider) &&
      (emb.model === undefined || (typeof emb.model === 'string' && emb.model !== '')) &&
      (emb.url === undefined || (emb.provider === 'ollama' && typeof emb.url === 'string' && plainHttp(emb.url)))
    )
  ) {
    throw new ConfigError(`embeddings must be {"provider": ${EMBEDDING_PROVIDERS.map((p) => `"${p}"`).join(' or ')}, "model"?: a name, "url"?: Ollama's http(s) address without credentials}`);
  }
  const rr = c.rerank;
  if (
    rr !== undefined &&
    !(
      typeof rr === 'object' && rr !== null && !Array.isArray(rr) &&
      (rr.url === undefined || (typeof rr.url === 'string' && plainHttp(rr.url))) &&
      (rr.model === undefined || (typeof rr.model === 'string' && rr.model !== ''))
    )
  ) {
    throw new ConfigError('rerank must be {"url"?: an http(s) address without credentials, "model"?: a name}');
  }
  const capture = c.capture;
  if (capture !== undefined) {
    const ok = typeof capture === 'object' && capture !== null && !Array.isArray(capture);
    const { enabled, model, maxCandidates, apiModel, maxCallsPerDay, maxTokensPerDay, skipTainted } = ok ? capture : ({} as CaptureConfig);
    const cap = (n: unknown): boolean => n === undefined || (Number.isInteger(n) && (n as number) >= 1);
    if (
      !ok ||
      (enabled !== undefined && typeof enabled !== 'boolean') ||
      (model !== undefined && typeof model !== 'string') ||
      (capture.url !== undefined && (typeof capture.url !== 'string' || !plainHttp(capture.url) || !onThisMachine(new URL(capture.url)) || new URL(capture.url).origin !== capture.url.replace(/\/$/,''))) ||
      (model === 'ollama' && (typeof capture.localModel !== 'string' || !/^[a-zA-Z0-9._:/-]{1,120}$/.test(capture.localModel) || /cloud/i.test(capture.localModel))) ||
      (apiModel !== undefined && typeof apiModel !== 'string') ||
      (skipTainted !== undefined && typeof skipTainted !== 'boolean') ||
      (maxCandidates !== undefined && !(Number.isInteger(maxCandidates) && maxCandidates >= 1 && maxCandidates <= 20)) ||
      !cap(maxCallsPerDay) ||
      !cap(maxTokensPerDay)
    ) {
      throw new ConfigError('capture must name a local model on loopback for Ollama, or use { enabled: true|false, model: "haiku"|"fake", maxCandidates: 1 to 20, apiModel: a model alias, maxCallsPerDay and maxTokensPerDay: whole numbers of 1 or more, skipTainted: true|false }');
    }
  }
  if (c.automation !== undefined && typeof c.automation !== 'boolean') throw new ConfigError('automation must be true or false');
  if (c.pointOfAction !== undefined && typeof c.pointOfAction !== 'boolean') throw new ConfigError('pointOfAction must be true or false');
  if (c.promptRecall !== undefined && typeof c.promptRecall !== 'boolean') throw new ConfigError('promptRecall must be true or false');
  const impact = c.impactProvider;
  if (
    impact !== undefined &&
    !(typeof impact === 'object' && impact !== null && !Array.isArray(impact) && isList(impact.command) && impact.command.length > 0 && impact.command.every((a) => a !== ''))
  ) {
    throw new ConfigError('impactProvider must be {"command": [absolute program path, arguments...]}');
  }
  // A relative program would resolve inside the repository, which could then supply it.
  if (impact !== undefined && !isAbsolute(impact.command[0]!)) {
    throw new ConfigError('impactProvider.command[0] must be an absolute path');
  }
  const scf = c.scf;
  if (scf !== undefined) {
    const entries = typeof scf === 'object' && scf !== null && !Array.isArray(scf) ? Object.entries(scf) : null;
    const bad = entries === null ? 'scf must map a tenant name to {"url": an address}' : entries.map(([t, v]) => (!(t in c.tenants!) ? `scf names tenant "${t}", which does not exist` : typeof v?.url !== 'string' ? `scf.${t} needs a "url"` : typeof scfUrl(v.url) === 'string' ? `scf.${t}: ${scfUrl(v.url) as string}` : null)).find((m) => m !== null);
    if (bad !== undefined && bad !== null) throw new ConfigError(bad);
  }
  const tm = c.transcriptModel;
  if (tm !== undefined) {
    const ok = typeof tm === 'object' && tm !== null && !Array.isArray(tm);
    const { url, model, command } = ok ? tm : ({} as NonNullable<Config['transcriptModel']>);
    const http = (u: string): boolean => URL.canParse(u) && ['http:', 'https:'].includes(new URL(u).protocol) && new URL(u).username === '' && new URL(u).password === '';
    if (
      !ok ||
      (url !== undefined && !(typeof url === 'string' && http(url))) ||
      (model !== undefined && !(typeof model === 'string' && model !== '')) ||
      (command !== undefined && !(isList(command) && command.length > 0 && isAbsolute(command[0]!)))
    ) {
      throw new ConfigError('transcriptModel must be {"url"?: an http(s) address without credentials, "model"?: a name, "command"?: [absolute program path, arguments...]}');
    }
  }
  const declared = c.declared;
  if (
    declared !== undefined &&
    !(typeof declared === 'object' && declared !== null && !Array.isArray(declared) && Object.entries(declared).every(([path, repo]) => isAbsolute(path) && typeof repo === 'string' && repositoryKey(repo) === repo))
  ) {
    throw new ConfigError('declared must map a checkout\'s absolute path to the owner/repo or host/group/repo it will become');
  }
  const off = c.recallOff;
  if (off !== undefined && !(typeof off === 'object' && off !== null && typeof off.reason === 'string' && typeof off.at === 'string')) {
    throw new ConfigError('recallOff must be { reason: text, at: a time }');
  }
  return {
    tenants: c.tenants,
    configs: c.configs,
    optIns: { transcripts: optIns.transcripts === true, failingCommands: optIns.failingCommands === true },
    ...(budget !== undefined ? { sessionBudget: budget } : {}),
    ...(types !== undefined ? { subagentTypes: types } : {}),
    ...(imports !== undefined ? { imports } : {}),
    ...(ins !== undefined ? { instructionFiles: ins } : {}),
    ...(emb !== undefined ? { embeddings: emb } : {}),
    ...(rr !== undefined ? { rerank: rr } : {}),
    ...(c.consent !== undefined ? { consent: c.consent } : {}),
    ...(capture !== undefined ? { capture } : {}),
    ...(c.automation !== undefined ? { automation: c.automation } : {}),
    ...(c.pointOfAction !== undefined ? { pointOfAction: c.pointOfAction } : {}),
    ...(c.promptRecall !== undefined ? { promptRecall: c.promptRecall } : {}),
    ...(impact !== undefined ? { impactProvider: impact } : {}),
    ...(scf !== undefined ? { scf } : {}),
    ...(tm !== undefined ? { transcriptModel: tm } : {}),
    ...(declared !== undefined ? { declared } : {}),
    ...(off !== undefined ? { recallOff: off } : {}),
  };
}

export function saveConfig(data: string, config: Config): void {
  mkdirSync(data, { recursive: true, mode: 0o700 });
  const path = configPath(data);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

/** Order-free: the same tenants, bindings, opt-ins and declarations hash the same however they were written. */
export function planHash(config: Config): string {
  const sorted = (m: Record<string, string[]>) =>
    Object.keys(m)
      .sort()
      .map((k) => [k, [...(m[k] ?? [])].sort()]);
  const canonical = JSON.stringify({
    tenants: sorted(config.tenants),
    configs: sorted(config.configs),
    optIns: [config.optIns.transcripts, config.optIns.failingCommands],
    // Only when on, so a consent given before this existed still holds.
    ...(config.automation === true ? { automation: true } : {}),
    // Likewise: a destination for a tenant's items needs the owner's yes.
    ...(config.scf !== undefined && Object.keys(config.scf).length > 0 ? { scf: sorted(Object.fromEntries(Object.entries(config.scf).map(([k, v]) => [k, [v.url]]))) } : {}),
    // And a declaration, which decides the tenant a checkout's items go to.
    ...(config.declared !== undefined && Object.keys(config.declared).length > 0 ? { declared: sorted(Object.fromEntries(Object.entries(config.declared).map(([k, v]) => [k, [v]]))) } : {}),
  });
  return createHash('sha256').update(canonical).digest('hex');
}

/** Whether recall may show anything: consent holds and memory has not turned itself off after reverts. */
export const recallOn = (config: Config | null): config is Config => consented(config) && config.recallOff === undefined;

export const consented = (config: Config | null): config is Config =>
  config !== null && config.consent?.planHash === planHash(config);

/** Every tenant, owner and repository name: a person or global item must carry none of them. */
export function organisationTerms(config: Config, repository: string | null): string[] {
  const terms = new Set<string>(Object.keys(config.tenants));
  for (const patterns of Object.values(config.tenants)) {
    for (const p of patterns) for (const part of p.split('/')) if (part !== '*') terms.add(part);
  }
  if (repository !== null) for (const part of repository.split('/')) terms.add(part);
  return [...terms];
}
