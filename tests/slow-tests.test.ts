import { spawnSync } from 'node:child_process';
import { symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { tmp, write } from './kit.ts';

const root = resolve(import.meta.dirname, '..');

it('reports a test at half its timeout and warns without failing at 80 percent', () => {
  const dir = tmp('slow');
  symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'));
  write(dir, {
    'a.test.ts': [
      "import { it } from 'vitest';",
      'const wait = (ms: number) => new Promise(r => setTimeout(r, ms));',
      "it('fast', () => {}, 4000);",
      "it('half', () => wait(2200), 4000);",
      "it('close', () => wait(3400), 4000);",
    ].join('\n'),
  });
  const { status, stdout } = spawnSync(
    process.execPath,
    [
      join(root, 'node_modules/vitest/vitest.mjs'),
      'run',
      '--root',
      dir,
      `--reporter=${join(root, 'bin/slow-tests.mjs')}`,
    ],
    { cwd: dir, encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '' } }
  );
  expect(status).toBe(0);
  expect(stdout).toContain('warning: a test passed at 80 percent of its timeout or more');
  expect(stdout).toMatch(/8\d% \d+ of 4000 ms: a\.test\.ts > close\n {2}5\d% \d+ of 4000 ms: a\.test\.ts > half\n/);
  expect(stdout).not.toContain('> fast');
});
