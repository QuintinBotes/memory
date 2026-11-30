// Copied from Orbit, src/knowledge/codefree.ts and visibleText from
// src/knowledge/authority.ts at 5bd5dff (https://github.com/QuintinBotes/orbit, MIT).
// Memory runs it on person and global items, with every configured tenant,
// owner and repository name as a forbidden term.

/** Text as a reader sees it: compatibility forms folded, invisible format characters removed. */
export function visibleText(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/\p{Cf}/gu, '')
    .replace(/[‘’ʼ′]/g, "'");
}


/**
 * Heuristic check that a lesson carries no repository code, paths or
 * identifiers. A lesson's own `code_free` flag is a claim made by a model; the
 * global graph is shared across repositories, so the claim is re-checked
 * here before anything leaves the repository it was learned in.
 *
 * Reasons name the category only, never the matched text, so a refusal can be
 * logged without repeating what it refused.
 */

// Product and technology names that look like identifiers but are vocabulary.
const VOCABULARY = new Set(
  [
    'JavaScript', 'TypeScript', 'CoffeeScript', 'ActionScript', 'GitHub', 'GitLab', 'BitBucket', 'PostgreSQL', 'MySQL', 'SQLite', 'MariaDB', 'MongoDB',
    'DynamoDB', 'CouchDB', 'GraphQL', 'OAuth', 'OpenID', 'OpenAPI', 'WebSocket', 'WebSockets', 'WebAssembly', 'WebKit', 'WebRTC', 'NodeJS', 'iOS',
    'macOS', 'iPadOS', 'watchOS', 'tvOS', 'PowerShell', 'DevOps', 'NoSQL', 'JSDoc', 'TypeDoc', 'PyPI', 'PyTest', 'NumPy', 'SciPy', 'FastAPI',
    'CircleCI', 'TravisCI', 'AppVeyor', 'CloudFormation', 'CloudFront', 'CloudWatch', 'ElasticSearch', 'OpenSearch', 'RabbitMQ', 'ActiveMQ',
    'LocalStorage', 'SessionStorage', 'IndexedDB', 'ReactDOM', 'NextJS', 'NuxtJS', 'VueJS', 'SvelteKit', 'TailwindCSS', 'PostCSS', 'ESLint',
    'TSLint', 'StyleLint', 'YouTube', 'LinkedIn', 'JetBrains', 'IntelliJ', 'PhpStorm', 'WebStorm', 'PyCharm', 'VSCode', 'DataDog', 'PagerDuty',
    'OpenTelemetry', 'ClickHouse', 'BigQuery', 'CockroachDB', 'TimescaleDB', 'InfluxDB', 'MacBook', 'iPhone', 'iPad', 'eBay', 'PayPal',
    'WordPress', 'DigitalOcean', 'CloudFlare', 'TestFlight', 'XCTest', 'JUnit', 'NUnit', 'xUnit', 'TestNG', 'PHPUnit', 'RSpec', 'MiniTest',
    'GoogleTest', 'PlayWright', 'WebDriver', 'ChromeDriver', 'GeckoDriver', 'DevTools', 'VoiceOver', 'TalkBack', 'NVDA', 'JAWS',
  ].map((w) => w.toLowerCase()),
);

const DOTTED_VOCABULARY = new Set(['node.js', 'next.js', 'nuxt.js', 'vue.js', 'express.js', 'nest.js', 'react.js', 'ember.js', 'd3.js', 'three.js', 'chart.js', 'socket.io', 'e.g', 'i.e', 'etc', 'vs']);

const FILE_EXTENSIONS =
  'ts|tsx|mts|cts|js|jsx|mjs|cjs|py|pyi|rb|go|rs|java|kt|kts|swift|c|h|cc|cpp|hpp|cs|fs|php|scala|clj|ex|exs|erl|hs|lua|dart|r|m|mm|json|jsonc|ya?ml|toml|ini|cfg|conf|env|lock|sql|sh|bash|zsh|ps1|bat|md|mdx|rst|txt|css|scss|sass|less|html?|vue|svelte|astro|xml|gradle|proto|graphql|gql|tf|hcl|dockerfile|csv|ipynb';

// Each check returns the token that tripped it, or null.
const hit = (re: RegExp, t: string): string | null => re.exec(t)?.[0].trim() ?? null;
const CHECKS: { reason: string; find: (text: string) => string | null }[] = [
  { reason: 'code fence or inline code', find: (t) => hit(/```|~~~|`[^`\n]+`/, t) },
  {
    reason: 'path-like token',
    find: (t) => [/(?:^|[\s("'])(?:\.{1,2}\/|~\/|\/[\w.-]+\/)\S*/, /\b[\w.-]+(?:\/[\w.*-]+){2,}/, /\b[\w-]+\/[\w-]+\.\w{1,6}\b/, /\*\*\/|\/\*\*/, /\b[A-Za-z]:\\\S*/].map((re) => hit(re, t)).find((x) => x !== null) ?? null,
  },
  { reason: 'file name', find: (t) => (onlyVocabularyDots(t) ? null : hit(new RegExp(String.raw`(?:^|[^\w.])[\w-]+\.(?:${FILE_EXTENSIONS})\b`, 'i'), t)) },
  // Prose uses "test (unit)" and "test(s)"; code uses "run()" and "fn(a, b)".
  { reason: 'call or member syntax', find: (t) => hit(/\b[A-Za-z_$][\w$]*\((?:\s*|[\w$]+(?:,\s*[\w$]+)+)\)/, t) ?? hit(/::|=>|\$\{/, t) },
  { reason: 'dotted identifier', find: (t) => dottedIdentifier(t) },
  { reason: 'camelCase or PascalCase identifier', find: (t) => casedIdentifier(t) },
  { reason: 'snake_case or SCREAMING_CASE identifier', find: (t) => hit(/\b[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]+\b/, t) },
  { reason: 'hash or long hex value', find: (t) => hit(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{12,}\b/i, t) },
];

function onlyVocabularyDots(text: string): boolean {
  const re = new RegExp(String.raw`(?:^|[^\w.])([\w-]+\.(?:${FILE_EXTENSIONS}))\b`, 'gi');
  for (const m of text.matchAll(re)) {
    // Group 1 always participates in a match.
    if (!DOTTED_VOCABULARY.has(m[1]!.toLowerCase())) return false;
  }
  return true;
}

function dottedIdentifier(text: string): string | null {
  for (const m of text.matchAll(/\b([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+)\b/g)) {
    const token = m[1]!;
    if (DOTTED_VOCABULARY.has(token.toLowerCase())) continue;
    const parts = token.split('.');
    // "e.g" and sentence joins like "end.Then" without a space are not identifiers.
    if (parts.every((p) => p.length <= 1)) continue;
    if (parts.length === 2 && /^[A-Z]/.test(parts[1]!) && /^[a-z]+$/.test(parts[0]!) && parts[0]!.length > 3) continue;
    return token;
  }
  return null;
}

function casedIdentifier(text: string): string | null {
  for (const m of text.matchAll(/\b[A-Za-z][A-Za-z0-9]*\b/g)) {
    const w = m[0];
    if (VOCABULARY.has(w.toLowerCase())) continue;
    // camelCase: lower then an upper later (getUser, userId).
    if (/^[a-z]+[A-Z]/.test(w)) return w;
    // PascalCase with an internal hump after a lowercase run (UserService), but not
    // acronyms (HTTP, API) or acronym-led words (HTTPS, JSONs).
    if (/^[A-Z][a-z0-9]+[A-Z]/.test(w)) return w;
  }
  return null;
}

/**
 * Reasons the text does not look code-free. `repoTerms` are names known to
 * belong to the repository (file basenames, symbols, package names); any of
 * them appearing as a whole word fails the check. Checks run on the visible
 * text, so a zero-width character cannot split a name or an identifier.
 */
export function codeFreeViolations(text: string, repoTerms: readonly string[] = []): string[] {
  const visible = visibleText(text);
  const reasons = codeFreeTokens(visible).map((f) => f.reason);
  if (mentionsRepoTerm(visible, repoTerms)) reasons.push('repository identifier');
  return reasons;
}

/** Each failed check with the token that failed it, for a caller that names what to remove. */
export function codeFreeTokens(text: string): { reason: string; token: string }[] {
  const visible = visibleText(text);
  return CHECKS.flatMap((c) => {
    const token = c.find(visible);
    return token === null ? [] : [{ reason: c.reason, token }];
  });
}

/** Whether any repository term appears in `text` as a whole word (case-insensitive, on the visible text). */
export function mentionsRepoTerm(text: string, repoTerms: readonly string[]): boolean {
  const lower = visibleText(text).toLowerCase();
  for (const term of repoTerms) {
    const t = term.trim().toLowerCase();
    if (t.length < 3) continue;
    const escaped = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(?:^|[^\\w])${escaped}(?:[^\\w]|$)`).test(lower)) return true;
  }
  return false;
}
