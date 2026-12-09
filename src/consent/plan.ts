// Adapted from Review Voice, plugins/review-voice/src/consent/plan.ts at 707ba60
// (https://github.com/QuintinBotes/review-voice, MIT).
import type { Config } from '../config.ts';
import { hostOf } from '../context.ts';

/**
 * Every data category, with the plan version that first disclosed it. A new
 * category takes the next version, so a consent given before it does not cover
 * it: its capture stays off until the owner agrees to the plan again.
 */
export const DATA_CATEGORIES = [
  { id: 'statements', since: 1, text: 'Statements you ask memory to remember, each with its scope, type and an optional source reference' },
  { id: 'anchors', since: 1, text: 'For an anchored statement: the file path, line range, commit and a hash of the cited lines, not the lines themselves' },
  { id: 'origin', since: 1, text: "The working directory's git origin remote, read at session start, after a compaction and at a subagent's start to find its tenant" },
  { id: 'injections', since: 2, text: 'Which items a subagent was shown, and with pointOfAction on which an agent was shown when it read or edited anchored code, and with promptRecall on which items matched your prompt (the prompt is read on this machine and never kept), by item id with its anchored file paths, the session and agent ids, the estimated tokens and the time, in logs/injections.jsonl; never their text. memory purge removes the lines of the items it deletes, --older-than the lines older than its cut-off, and --all the file' },
  { id: 'import', since: 1, text: 'When you run memory import: the auto memory files of every Claude Code config bound here, and the review-standards, rejections, Review Voice policy and notes files, listed under imports in config.json; each statement is stored as a proposal that waits for your approval' },
  { id: 'embeddings', since: 13, text: "Embeddings, only when embeddings in config.json names a provider (off by default; a local Ollama with an embedding model you install, or voyage-4, which needs VOYAGE_API_KEY): the text of each active item you remember or approve, and the words of each memory_search query and the changed files' names of memory recall --diff, are sent to that provider and the vectors that come back are kept in the item's own file. A tenant's text is sent only to a provider on this machine (an address of 127.0.0.1, localhost or [::1]); one elsewhere gets the person file's text only. When rerank in config.json names a generative model (off by default; Inkling 2 Mini on the same local Ollama unless set, which you install), each memory_search query or memory recall --diff file list and the statements of the rows it found are sent to it to reorder them, under the same rule for a tenant's text. Quarantined text is never sent, and no hook uses either. Without a provider, a key or a network, nothing is sent and recall uses words and paths only" },
  { id: 'capture', since: 3, text: "At the end of a session in a repository that matches a tenant: the session transcript's user and assistant text, newest 48,000 characters at most, with credentials, emails and handles replaced, is sent to Anthropic's API (key ANTHROPIC_API_KEY, model set in config capture) so a small model can pick out lessons and decisions; text between <private> and </private> is left out, a session in which you typed DO NOT INDEX THIS CHAT is not sent, and with capture.skipTainted true neither is a session that read the web or another MCP server; what it keeps is stored as active items with agent trust, and the tokens used per run go to logs/capture.jsonl, never the transcript. At most capture.maxCallsPerDay calls (100) and maxTokensPerDay tokens (2,000,000) a local day; past either, capture waits for the next day, and memory capture --cost shows the spend. Turn it off with capture.enabled false in config.json" },
  { id: 'decisions', since: 5, text: "When you run memory import with decisions set under imports: Review Voice's SQLite store is opened read-only. It holds findings and decisions for every repository it reviewed; those of other repositories are read and then filtered out, and only the checkout's own repository's owner and team decisions are kept, each as a proposal that waits for your approval. The finding text came from a model, so it is checked as agent-written" },
  { id: 'orbit', since: 6, text: "When you run memory import --orbit: each listed checkout's Orbit knowledge store (.orbit/knowledge.sqlite unless imports names another) is opened read-only. Its validated repository lessons, the runs that supported or contradicted them and the failure fingerprints and check ids of runs that ended without succeeding are kept as proposals in the checkout's tenant, agent-trusted, waiting for your approval. Lessons of Orbit's global graph are not read. memory recall --orbit, called by Orbit, reads active items and the checkout's .orbit/config.yaml and writes nothing" },
  { id: 'failures', since: 7, text: "Failures that were fixed (#18): memory ci reads this repository's GitHub Actions runs with gh run list and, for a failed run followed by a passing run on another commit, the failed run's log with gh run view --log-failed; Orbit's run-end observations count the same way. The log line that names the failure, with credentials, emails, handles and committers' names replaced, is kept in a repair proposal that waits for your approval; the rest of the log is not kept. When you turn on the separate opt-in for failing commands (memory init --failing-commands on), a failed Bash command in a session is also kept as an episode: its scrubbed error line, the command's program and subcommand only (npm run build; never its arguments, flags, paths or environment), a hash of the command and the directory it ran in, the failure's fingerprint, the session id, the commit it failed at and the time, in the tenant's file, deleted after 30 days, and the same command passing later in that session, after a new commit, becomes a repair proposal. Commits and reverts are tracked without that opt-in: the commit hash of each commit made in a session, with the ids of the items shown in that session, and each revert of such a commit made by you (the commit's subject Revert or Reapply, its body naming the hash); a revert counts as a contradiction of those items, and two such reverts within seven days turn recall off until you run memory init --recall on. memory purge removes episodes with the items it deletes and --older-than removes episodes older than its cut-off" },
  { id: 'impact', since: 8, text: "When impactProvider is set in config.json, memory recall --diff runs that command, without a shell, once per call and sends it on standard input the repository's owner/name, the range and the paths the range changes; what it answers (dependents' paths and symbol keys) is used to rank items and is not stored. A provider backed by a code graph may start an index job of its own to answer, and a graph that has no snapshot yet answers pending, which memory reads as no snapshot. Without impactProvider, or before you agree to this plan, nothing is run" },
  { id: 'symbols', since: 9, text: "When impactProvider is set in config.json, the anchor refresh (#10) runs that command, which you chose, without a shell and with only PATH and HOME in its environment, once per question: at session start in a detached job, and when you remember an anchor at a symbol key or run memory anchors. It sends on standard input the repository's owner/name, the symbol keys, file paths, line numbers and snapshot ids of the checkout's anchored items; it answers with symbols' keys, signatures, line ranges and content hashes. memory sends nothing elsewhere and what the command does with what it receives is outside memory. Each automatic move of an anchor is logged in the tenant's file and can be undone with memory anchors undo. Without impactProvider, or before you agree to this plan, anchors are checked by path and hash only" },
  { id: 'transcripts', since: 10, text: "When you turn on the separate opt-in for transcripts (memory init --transcripts on), in a repository that matches a tenant: at the end of a session only the path of the session's transcript file, with the session id, the repository and the time, is recorded in the tenant's file; at the next session start or in the daily sweep memory reads that file on this machine, never sending it anywhere, takes only your own messages, replaces credentials, emails and handles in them, and keeps each correction you gave the agent (a sentence such as 'no, use the other branch') as a proposal that quotes your words verbatim, with the session id and line as its source, waiting for your approval. Nothing of the transcript is kept besides those quotes; agent output, subagent reports and tool results are never read as corrections, text between <private> and </private> and a transcript containing DO NOT INDEX THIS CHAT are skipped. After a compaction the compaction summary, redacted, is kept as an episode. The path records and episodes are deleted after 30 days; memory purge removes them with the tenant and --older-than removes those before its cut-off. With the opt-in off, or before you agree to this plan, nothing is recorded" },
  { id: 'scf', since: 11, text: "When you run memory export --to scf, or memory import --scf, for a tenant that has an SCF address in config.json (memory init --scf <tenant>=<url>, https only, or http to this machine), with the key in SCF_API_KEY: that tenant's proposed repository and organisation items are sent to that address as proposals: the statement, type, scope, repository name, rationale, anchored paths and symbols, and each evidence's source reference, role and time, with credentials replaced; an item that holds one is not sent. The tenant's person-file items and every other tenant's items are never sent. memory import --scf asks the same address for the decisions on those proposals and for the run outcomes on accepted ones, and applies them to the items it sent. Nothing is sent for a tenant without an address, or before you agree to this plan" },
  { id: 'personTranscripts', since: 12, text: "With the transcripts opt-in on, a session whose working directory matches no tenant is recorded the same way in the person file: the transcript's path, the session id, the repository if there is one and the time, deleted after 30 days. At the next session start or sweep memory reads your own messages in it on this machine, as above, and keeps each correction about your own habits as a person proposal quoting you verbatim; a correction that names a path, code, a tenant or a repository is not kept" },
  { id: 'transcriptModel', since: 12, text: "When transcriptModel is set in config.json and you run memory corrections (never in a hook): your own messages of each transcript recorded above, read and redacted as above, are sent to the model it names (Inkling 2 Mini by default, which you install; memory never downloads a model) at its address (a local Ollama at http://127.0.0.1:11434 by default), through the provider runner, so it can find corrections the rules miss. Only a quote found verbatim in your messages is kept, as a proposal. A tenant's messages are sent only to a model on this machine (an address of 127.0.0.1, localhost or [::1]); an address elsewhere is used for the person file only. Without transcriptModel, or before you agree to this plan, nothing is sent" },
  { id: 'shared', since: 14, text: "When you run memory import --shared in a repository that matches a tenant: the file .memory/shared.jsonl as committed at HEAD (never your uncommitted copy) is read through git. Each line's statement, type, anchors and the id it supersedes are kept as a proposal in that tenant, with team trust and the taint shared:<owner/repo>, waiting for your approval; text that reads as an instruction is quarantined. memory share, which you run in a terminal, writes that file from this repository's active repository items, and never commits or pushes it. Before you agree to this plan, the file is not read" },
  { id: 'codex', since: 15, text: "When you run memory import: Codex's own memories, the MEMORY.md and memory_summary.md files in memories and memories_v2 under its home directory (~/.codex unless CODEX_HOME is set). A model wrote them from past Codex chats, so each list item is stored as an agent-trusted proposal that waits for your approval: in the tenant of the repository it names or the checkout its block applies to, when this config is bound to that tenant, else as a person item when it names no organisation, else reported and not kept. Other files there are not read" },
  { id: 'seed', since: 16, text: "When you run memory seed --git (never in a hook): the commit subjects, bodies, dates, author and committer names and changed file paths of this repository's history, the last 12 months unless --since says otherwise, are read with git log on this machine, skipping merge commits and bots' commits. A commit whose message gives a reason (a revert with a body, or words such as because, so that, must, never) gives one sentence of it, kept only when no credential, email, handle or committer's name was in it, as an agent-trusted proposal with the commit hash and date as its evidence and the commit's files that still exist as its anchors, waiting for your approval; at most 20 per run. Names and the rest of the message are not kept. With transcriptModel set and the transcriptModel category agreed, each such commit message is sent to that model only when it is on this machine, to rewrite the sentence using the message's own words. Nothing else is sent; before you agree to this plan, git log is not read" },
  { id: 'captureEvidence', since: 17, text: 'Captured decisions can keep a local transcript path, file identity, record range and digest in their tenant. The evidence command reopens only those redacted records on request. Purging the evidence removes its locator.' },
  { id: 'linear', since: 17, text: 'An explicit local Linear export maps one workspace and project to the bound repository. Selected statements, author IDs, source URLs and revisions are kept as proposals. Deletion records withdraw their evidence.' },
  { id: 'localCapture', since: 17, text: 'When automatic capture explicitly selects Ollama, the redacted transcript is sent only to the configured local model on loopback. It never falls back to a hosted model.' },
  { id: 'handoff', since: 17, text: 'A handoff you explicitly save stores the goal, completed check, next step, HEAD, time and a hash of the worktree path in the bound tenant. It expires after 48 hours and can be read and cleared from that worktree.' },
  { id: 'subagentTypes', since: 19, text: 'The type of each subagent that started without the memory slice (for example a plugin\'s reviewer), with the session id and the time, in logs/injections.jsonl, so memory doctor can name the types to add to subagentTypes; never anything the subagent read or wrote. memory purge --older-than removes the lines older than its cut-off, and --all the file' },
  { id: 'links', since: 18, text: 'The owner can record a dependency between two approved repository items. Links are stored with both endpoints in the tenant and are read on request. Purging either endpoint deletes the link.' },
] as const;
export const PLAN_VERSION = Math.max(...DATA_CATEGORIES.map((c) => c.since));

/** The categories the owner's consent does not cover; a consent saved before plans had a version agreed to version 1. */
export const uncovered = (config: Config): (typeof DATA_CATEGORIES)[number][] =>
  DATA_CATEGORIES.filter((c) => c.since > (config.consent?.version ?? 1));
export const covers = (config: Config, id: (typeof DATA_CATEGORIES)[number]['id']): boolean =>
  !uncovered(config).some((c) => c.id === id);

export interface ConsentPlan {
  /** Which data categories this plan discloses; a consent records the version it agreed to. */
  version: number;
  tenants: Record<string, string[]>;
  /** The git hosts the tenant patterns name; a remote on any other host matches no tenant. */
  hosts: string[];
  configs: Record<string, string[]>;
  /** Exactly what will be read and kept, in the user's terms. */
  dataCategories: string[];
  /** Separate opt-ins, each off until the owner turns it on. */
  optIns: { transcripts: boolean; failingCommands: boolean };
  /** Whether sessions started by automation (headless runs, CI jobs) may capture and propose; off unless you turn it on. */
  automationSessions: boolean;
  /** Where each tenant's proposals go when the owner runs memory export --to scf; empty when none does. */
  scfDestinations: Record<string, string>;
  /** Checkouts with no origin remote yet, each with the repository it will become: its items go to that repository's tenant (#191). */
  declared: Record<string, string>;
  storageLocation: string;
  retention: string[];
  /** Each path by which agent sessions read memory, on or off, and the switch that changes it (#201). */
  recall: string[];
}

/**
 * The disclosure shown before anything is stored. It is concrete on purpose:
 * a user cannot agree to a scope they have to infer.
 */
export function buildConsentPlan(config: Config, storageLocation: string): ConsentPlan {
  return {
    version: PLAN_VERSION,
    tenants: config.tenants,
    hosts: [...new Set(Object.values(config.tenants).flat().map(hostOf))].sort(),
    configs: config.configs,
    dataCategories: DATA_CATEGORIES.map((c) => c.id === 'capture' && config.capture?.model === 'ollama'
      ? c.text.replace("Anthropic's API (key ANTHROPIC_API_KEY, model set in config capture)",
          `the local Ollama model ${config.capture.localModel} at ${config.capture.url ?? 'http://127.0.0.1:11434'}`)
      : c.text),
    optIns: { ...config.optIns },
    automationSessions: config.automation === true,
    scfDestinations: Object.fromEntries(Object.entries(config.scf ?? {}).map(([tenant, { url }]) => [tenant, url])),
    declared: { ...config.declared },
    storageLocation,
    recall: [
      `Session start and after a compaction: ${config.recallOff === undefined ? 'on' : 'off after two reverts (memory init --recall on)'}, within sessionBudget tokens`,
      `Subagents: ${['general-purpose', ...(config.subagentTypes ?? [])].join(', ')} (others by subagentTypes in config.json; never Explore, Plan or Review Voice's agents)`,
      `Reading or editing anchored code: ${config.pointOfAction === true ? 'on' : 'off'} (pointOfAction in config.json)`,
      `The owner's prompt: ${config.promptRecall === true ? 'on' : 'off'} (promptRecall in config.json)`,
      'A failing command: on (repair recipes and failure patterns)',
      'The memory_search, memory_get and memory_related tools: on',
    ],
    retention: [
      'Statements matching a known credential pattern, or carrying an email address, a handle or a webhook URL, are refused and never stored',
      'Person and global statements are refused unless they name no code, path, tenant or repository',
      'Items are kept until you purge them with memory purge --tenant, --repo, --item, --source or --all; a purge overwrites what it deletes, so it cannot be read back from the files memory keeps. Backups, file-system snapshots and swap are outside its reach',
      'A rejected item is kept as a tombstone, reduced to a hash of its statement, its type and its scope 30 days after rejection, so the statement is never proposed again',
      'memory purge --older-than N deletes evidence older than N days; an item left without evidence stays on disk as proposed and is no longer shown',
      'Each tenant has its own file; a session opens only the tenant its repository and config allow',
      'The store never leaves this machine; the only text that does is what the embeddings, capture and scf categories above list: item and query text to the embedding provider (for a tenant, only one on this machine), the redacted transcript to the capture model, and, when you run memory export --to scf, a tenant\'s proposals with their evidence to the SCF address set for it',
    ],
  };
}
