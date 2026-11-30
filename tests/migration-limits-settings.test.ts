import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { tmp } from './kit.ts';

const script = join(import.meta.dirname, '..', 'migrations', '6-limits-settings.mjs');

it('moves usd-per-run under plugins.limits and max to limits-max, keeps the core limits and backs up once', () => {
  const dir = tmp('migration-limits');
  const full = join(dir, 'full.yaml');
  const only = join(dir, 'only.yaml');
  const untouched = join(dir, 'untouched.yaml');
  const moved = join(dir, 'moved.yaml');
  writeFileSync(
    full,
    '# graph\nlimits:\n  minutes: 30\n  usd-per-run: 5 # per run\n  max: { usd-per-run: 20, minutes: 60 }\n  parallel: 1\nplugins:\n  board: {}\n'
  );
  writeFileSync(only, 'limits:\n  usd-per-run: 2\nstacks: true\n');
  writeFileSync(untouched, 'limits:\n  minutes: 30\n');
  writeFileSync(moved, 'plugins:\n  limits:\n    max: { usd-per-run: 40 }\n');
  const run = () => execFileSync(process.execPath, [script, full, only, untouched, moved], { encoding: 'utf8' });
  run();
  run();
  expect([
    readFileSync(full, 'utf8'),
    readFileSync(only, 'utf8'),
    readFileSync(untouched, 'utf8'),
    readFileSync(moved, 'utf8'),
    readFileSync(`${only}.bak-6-limits-settings`, 'utf8'),
  ]).toEqual([
    '# graph\nlimits:\n  minutes: 30\n  parallel: 1\nplugins:\n  board: {}\n  limits:\n    usd-per-run: 5 # per run\nlimits-max: { usd-per-run: 20, minutes: 60 }\n',
    'stacks: true\nplugins:\n  limits:\n    usd-per-run: 2\n',
    'limits:\n  minutes: 30\n',
    'limits-max: { usd-per-run: 40 }\n',
    'limits:\n  usd-per-run: 2\nstacks: true\n',
  ]);
});
