import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { changelogSection, manifestVersion } from '../scripts/release-tag.mjs';
import { run } from './helpers.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

const changelog = `# Changelog

## [Unreleased]

- Something new.

## [1.2.0] - 2026-01-02

### Added

- A feature (#1).

## [1.1.0] - 2026-01-01

- The first.
`;

test('#192 the release notes are the version\'s CHANGELOG section, without its heading or the next section', () => {
  assert.equal(changelogSection(changelog, '1.2.0'), '### Added\n\n- A feature (#1).');
  assert.equal(changelogSection(changelog, '1.1.0'), '- The first.');
  assert.throws(() => changelogSection(changelog, '1.3.0'), /no "## \[1\.3\.0\] - <date>" section/);
  assert.throws(() => changelogSection(changelog, '1.2'), /no "## \[1\.2\] - <date>" section/);
});

test('#192 the current version has a CHANGELOG section to release', () => {
  const version = manifestVersion(root);
  assert.notEqual(changelogSection(readFileSync(join(root, 'CHANGELOG.md'), 'utf8'), version), '');
});

test('#192 the release fails when the three manifests disagree on the version', () => {
  const dir = mkdtempSync(join(tmpdir(), 'memory-release-'));
  mkdirSync(join(dir, '.claude-plugin'));
  const write = (pkg, plugin, market) => {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: pkg }));
    writeFileSync(join(dir, '.claude-plugin/plugin.json'), JSON.stringify({ version: plugin }));
    writeFileSync(join(dir, '.claude-plugin/marketplace.json'), JSON.stringify({ plugins: [{ name: 'memory', version: market }] }));
  };
  write('1.2.0', '1.2.0', '1.2.0');
  assert.equal(manifestVersion(dir), '1.2.0');
  write('1.2.0', '1.1.0', '1.2.0');
  assert.throws(() => manifestVersion(dir), /disagree.*plugin\.json.*1\.1\.0/);
  write('1.2.0', '1.2.0', '1.1.0');
  assert.throws(() => manifestVersion(dir), /disagree.*marketplace\.json.*1\.1\.0/);
});

test('#192 an unknown command names this version and points at the changelog, then prints usage', () => {
  const r = run(['no-such-command']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /unknown command no-such-command/);
  assert.match(r.stderr, new RegExp(`This is memory ${manifestVersion(root).replaceAll('.', '\\.')}; a newer version may have it: https://github\\.com/QuintinBotes/memory/blob/main/CHANGELOG\\.md`));
  assert.match(r.stderr, /\n\nusage: memory <command>/);
});
