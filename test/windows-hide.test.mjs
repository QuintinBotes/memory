import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** The text of the call whose `(` is at `open`, to its matching `)`, skipping brackets inside strings and comments. */
function callAt(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === '"' || c === "'" || c === '`') {
      for (i++; i < text.length && text[i] !== c; i++) if (text[i] === '\\') i++;
    } else if (c === '/' && text[i + 1] === '/') i = text.indexOf('\n', i);
    else if (c === '/' && text[i + 1] === '*') i = text.indexOf('*/', i) + 1;
    else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return text.slice(open, i + 1);
  }
  return text.slice(open);
}

// On Windows a child process without windowsHide flashes a console window, at every hook.
test('every child process memory starts outside the eval tools hides its window on Windows, with the option written in the call', () => {
  const files = readdirSync('src', { recursive: true }).filter((f) => f.endsWith('.ts') && !f.startsWith('eval'));
  const problems = [];
  for (const f of files) {
    const text = readFileSync(join('src', f), 'utf8');
    for (const imp of text.matchAll(/import\s*\{([^}]*)\}\s*from\s*'node:child_process'/g)) {
      for (const spec of imp[1].split(',').map((x) => x.trim()).filter(Boolean)) {
        const [name, alias = name] = spec.split(/\s+as\s+/);
        // A shell runs its command through cmd.exe on Windows: memory never starts one.
        if (name === 'exec' || name === 'execSync') problems.push(`${f}: imports ${name}`);
        for (const call of text.matchAll(new RegExp(`\\b${alias}\\(`, 'g'))) {
          const body = callAt(text, call.index + alias.length);
          if (!/\bwindowsHide: true\b/.test(body)) problems.push(`${f}: ${body.slice(0, 70)}`);
        }
      }
    }
    if (/from\s*'node:child_process'/.test(text) && /import\s*\*\s*as|require\(['"](node:)?child_process/.test(text)) problems.push(`${f}: imports child_process as a namespace`);
  }
  assert.deepEqual(problems, []);
});
