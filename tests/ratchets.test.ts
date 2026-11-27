import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { tmp, write } from './kit.ts';

const script = resolve(import.meta.dirname, '../bin/ratchets.mjs');
const limits = { 'internal-tags': 0, 'tracker-words': 1, 'engine-lines': 9 };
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
    'src/plugins/b.ts': '// GitHub\n',
  });
  const over = ratchet(dir);
  expect(over.status).toBe(1);
  expect(over.stdout.trim().split('\n')).toEqual([
    'internal-tags: 1, over the limit of 0 in bin/ratchets.json, for example src/run/a.ts:1. Fix: test through the public path and drop the export; knip --production reports an export only tests use.',
    'tracker-words: 3, over the limit of 1 in bin/ratchets.json, for example src/run/a.ts:3, src/run/a.ts:4, src/run/a.ts:5. Fix: move tracker words into the tracker plugin under src/plugins.',
    'engine-lines: 5, under the limit of 9; run node bin/ratchets.mjs --write to lower it.',
  ]);

  write(dir, { 'src/run/a.ts': 'export const a = 1;\n' });
  expect(ratchet(dir).status).toBe(1);
  expect(ratchet(dir, '--write')).toMatchObject({ status: 0, stdout: '' });
  expect(JSON.parse(readFileSync(join(dir, 'bin/ratchets.json'), 'utf8'))).toEqual({
    ...limits,
    'tracker-words': 0,
    'engine-lines': 1,
  });
  expect(ratchet(dir).status).toBe(0);
});
