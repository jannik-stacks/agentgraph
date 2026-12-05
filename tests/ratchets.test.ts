import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { tmp, write } from './kit.ts';

const script = resolve(import.meta.dirname, '../bin/ratchets.mjs');
const limits = {
  'internal-tags': 0,
  'tracker-words': 1,
  'engine-tracker-lines': 1,
  'studio-cli-tracker-words': 0,
  'engine-lines': 9,
  'paragraph-join': 0,
  'record-check': 0,
  'bare-number': 0,
};
const ratchet = (dir: string, ...args: string[]) =>
  spawnSync(process.execPath, [script, ...args], { cwd: dir, encoding: 'utf8' });

it('fails on a count over its limit with three examples and the fix, and lowers a limit the tree went under only on --write', () => {
  const dir = tmp('ratchets');
  write(dir, {
    'bin/ratchets.json': JSON.stringify(limits),
    'src/run/a.ts': [
      '/** @internal */',
      'export const a = 1;',
      '// GitHub',
      '// a pull request',
      '// Octokit',
      '',
    ].join('\n'),
    'src/plugins/b.ts': "export const b = [1].filter(Boolean).join('\\n\\n');\nexport const n = Schema.Number;\n",
    'bin/c.mjs': "export const c = v => typeof v === 'object' && v !== null && !Array.isArray(v);\n",
    'studio/src/d.ts': "export const d = 'issue_comment';\n",
  });
  const over = ratchet(dir);
  expect(over.status).toBe(1);
  expect(over.stdout.trim().split('\n')).toEqual([
    'internal-tags: 1, over the limit of 0 in bin/ratchets.json, for example src/run/a.ts:1. Fix: test through the public path and drop the export; knip --production reports an export only tests use.',
    'tracker-words: 3, over the limit of 1 in bin/ratchets.json, for example src/run/a.ts:3, src/run/a.ts:4, src/run/a.ts:5. Fix: move tracker words into the tracker plugin under src/plugins.',
    'studio-cli-tracker-words: 1, over the limit of 0 in bin/ratchets.json, for example studio/src/d.ts:1. Fix: move tracker words into the tracker plugin under src/plugins.',
    'engine-lines: 5, under the limit of 9; run node bin/ratchets.mjs --write to lower it.',
    'paragraph-join: 1, over the limit of 0 in bin/ratchets.json, for example src/plugins/b.ts:1. Fix: call formatParagraphs from src/workflow.ts.',
    'record-check: 1, over the limit of 0 in bin/ratchets.json, for example bin/c.mjs:1. Fix: call isRecord from src/meta.ts.',
    'bare-number: 1, over the limit of 0 in bin/ratchets.json, for example src/plugins/b.ts:2. Fix: decode settings and hook numbers with Schema.Finite or Schema.Int and a bound such as Schema.isGreaterThan(0).',
  ]);

  write(dir, {
    'src/run/a.ts': 'export const a = 1;\n',
    'src/plugins/b.ts': '',
    'bin/c.mjs': '',
    'studio/src/d.ts': '',
  });
  expect(ratchet(dir).status).toBe(1);
  expect(ratchet(dir, '--write')).toMatchObject({ status: 0, stdout: '' });
  expect(JSON.parse(readFileSync(join(dir, 'bin/ratchets.json'), 'utf8'))).toEqual({
    ...limits,
    'tracker-words': 0,
    'engine-tracker-lines': 0,
    'engine-lines': 1,
  });
  expect(ratchet(dir).status).toBe(0);
});
