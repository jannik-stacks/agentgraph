import { spawnSync } from 'node:child_process';
import { cpSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { tmp, write } from './kit.ts';

const root = resolve(import.meta.dirname, '..');

it.each([
  [0, 0, 0],
  [1, 0, 1],
  [0, 1, 1],
])('states its real exit code on the last line, tests %i and static %i give %i', (tests, rest, code) => {
  const dir = tmp('check');
  cpSync(join(root, 'bin/check.sh'), join(dir, 'bin/check.sh'));
  write(dir, {
    'stubs/vitest': `#!/bin/sh\nexit ${tests}\n`,
    'stubs/npm': `#!/bin/sh\nexit ${rest}\n`,
  });
  spawnSync('chmod', ['+x', join(dir, 'stubs/vitest'), join(dir, 'stubs/npm')]);
  const { status, stdout } = spawnSync('sh', [join(dir, 'bin/check.sh')], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${join(dir, 'stubs')}:${process.env.PATH}` },
  });
  expect({ status, last: stdout.trim().split('\n').at(-1) }).toEqual({ status: code, last: `check: exit ${code}` });
});
