/**
 * Tag and release the version on main (#192).
 *
 * A release is a PR that bumps the version in the three manifests and moves
 * Unreleased into a dated CHANGELOG section. When it lands on main, this
 * creates the annotated tag `v<version>` on the commit that set the version,
 * and a GitHub release whose notes are that CHANGELOG section. If the tag
 * exists it does nothing, so every other push to main is a no-op.
 *
 * Needs full history, a token in GH_TOKEN, and push rights (release-tag.yml).
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** The version all three manifests name; throws when they disagree. */
export function manifestVersion(root) {
  const json = (path) => JSON.parse(readFileSync(join(root, path), 'utf8'));
  const versions = {
    'package.json': json('package.json').version,
    '.claude-plugin/plugin.json': json('.claude-plugin/plugin.json').version,
    '.claude-plugin/marketplace.json': json('.claude-plugin/marketplace.json').plugins?.find((p) => p.name === 'memory')?.version,
  };
  const version = versions['package.json'];
  if (Object.values(versions).some((v) => v !== version)) {
    throw new Error(`the manifests disagree on the version: ${JSON.stringify(versions)}`);
  }
  return version;
}

/** The body of the `## [version] - date` section, up to the next `## [`; throws when there is none. */
export function changelogSection(text, version) {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line.startsWith(`## [${version}] - `));
  if (start < 0) throw new Error(`CHANGELOG.md has no "## [${version}] - <date>" section`);
  const next = lines.findIndex((line, i) => i > start && line.startsWith('## ['));
  return lines.slice(start + 1, next < 0 ? undefined : next).join('\n').trim();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // It pushes a tag and publishes a release: only the release workflow runs it, never a terminal.
  if (process.env.GITHUB_ACTIONS !== 'true') {
    console.error('release-tag runs only in the release workflow on main; it pushes a tag and publishes a release.');
    process.exit(1);
  }
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const sh = (cmd, args, input) => execFileSync(cmd, args, { cwd: root, encoding: 'utf8', input }).trim();

  const version = manifestVersion(root);
  const tag = `v${version}`;
  const notes = changelogSection(readFileSync(join(root, 'CHANGELOG.md'), 'utf8'), version);

  if (sh('git', ['ls-remote', '--tags', 'origin', `refs/tags/${tag}`])) {
    console.log(`${tag} exists; nothing to release.`);
    process.exit(0);
  }

  // The first-parent commit on main that set this version, not whatever landed after it.
  const commit = sh('git', ['log', '-1', '--first-parent', '--format=%H', `-S"version": "${version}"`, '--', 'package.json']) || sh('git', ['rev-parse', 'HEAD']);

  sh('git', ['-c', 'user.name=github-actions[bot]', '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com', 'tag', '-a', tag, commit, '-m', `Release ${version}`]);
  sh('git', ['push', 'origin', `refs/tags/${tag}`]);
  sh('gh', ['release', 'create', tag, '--verify-tag', '--title', tag, '--notes-file', '-'], notes);
  console.log(`Tagged ${commit} as ${tag} and released it.`);
}
