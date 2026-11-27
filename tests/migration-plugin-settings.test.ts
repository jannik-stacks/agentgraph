import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { tmp } from './kit.ts';

const script = join(import.meta.dirname, '..', 'migrations', '3-plugin-settings.mjs');

it('moves a graph auth pick under plugins, keeps the rest and backs up once', () => {
  const dir = tmp('migration-plugins');
  const listed = join(dir, 'listed.yaml');
  const plain = join(dir, 'plain.yaml');
  const untouched = join(dir, 'untouched.yaml');
  writeFileSync(
    listed,
    '# studio\n\nstacks: false\nauth: cloudflare-access\nplugins:\n  cloudflare-access:\n    team: acme\n  board: {}\n'
  );
  writeFileSync(plain, 'stacks: true\nauth: password\n');
  writeFileSync(untouched, 'stacks: true\n');
  const run = () => execFileSync(process.execPath, [script, listed, plain, untouched], { encoding: 'utf8' });
  run();
  run();
  expect([
    readFileSync(listed, 'utf8'),
    readFileSync(plain, 'utf8'),
    readFileSync(untouched, 'utf8'),
    readFileSync(`${plain}.bak-3-plugin-settings`, 'utf8'),
  ]).toEqual([
    '# studio\n\nstacks: false\nplugins:\n  cloudflare-access:\n    team: acme\n  board: {}\n',
    'stacks: true\nplugins:\n  password: {}\n',
    'stacks: true\n',
    'stacks: true\nauth: password\n',
  ]);
});
