import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { tmp, write } from './kit.ts';

const script = resolve(import.meta.dirname, '../skills/primitives-map/primitives.ts');
const run = (dir: string, ...args: string[]) =>
  spawnSync(process.execPath, [script, dir, ...args], {
    encoding: 'utf8',
    env: { ...process.env, NODE_OPTIONS: '' },
  });
const clean = {
  'src/a.ts': 'export const a = 1;\n',
  'src/b.ts': 'export const b = 1;\n',
  'src/primitives.yaml':
    '- name: alpha\n  what: First.\n  files: [a.ts]\n- name: beta\n  what: Second.\n  files: [b.ts]\n  relies: [alpha]\n',
  'primitives/.keep': '',
};
const checkFixture = (files: Record<string, string>) => {
  const dir = tmp('primitives');
  write(dir, { ...clean, ...files });
  run(dir);
  const checked = run(dir, '--check');
  return { dir, status: checked.status, lines: checked.stdout.trim().split('\n') };
};

it('passes on a map that is complete and current', () => {
  expect(checkFixture({})).toMatchObject({ status: 0, lines: [''] });
});

it.each([
  ['a file in no primitive', { 'src/c.ts': 'export {};\n' }, 'file in no primitive: src/c.ts'],
  [
    'a file in several primitives',
    { 'src/primitives.yaml': clean['src/primitives.yaml'] + '- name: gamma\n  what: Third.\n  files: [a.ts]\n' },
    'file in several primitives: src/a.ts (alpha, gamma)',
  ],
  [
    'a glob that matches nothing',
    { 'src/primitives.yaml': clean['src/primitives.yaml'] + '- name: gamma\n  what: Third.\n  files: [none.ts]\n' },
    'gamma: glob matches nothing: none.ts',
  ],
  [
    'an unknown relies',
    {
      'src/primitives.yaml':
        clean['src/primitives.yaml'] +
        '  labels: []\n- name: gamma\n  what: Third.\n  files: [a.ts]\n  relies: [nope]\n',
    },
    'gamma: unknown relies: nope',
  ],
  [
    'an unknown under',
    {
      'src/primitives.yaml':
        clean['src/primitives.yaml'] + '- name: gamma\n  what: Third.\n  under: nope\n  files: [a.ts]\n',
    },
    'gamma: unknown under: nope',
  ],
  [
    'a duplicate name',
    { 'src/primitives.yaml': clean['src/primitives.yaml'] + '- name: alpha\n  what: Again.\n  files: [b.ts]\n' },
    'duplicate name: alpha',
  ],
  ['a yaml error', { 'src/primitives.yaml': 'a: [\n' }, 'src/primitives.yaml:'],
  [
    'a missing what',
    { 'src/primitives.yaml': '- name: alpha\n  files: [a.ts, b.ts]\n' },
    'src/primitives.yaml: entry needs name and what: "alpha"',
  ],
  [
    'an unknown key',
    { 'src/primitives.yaml': clean['src/primitives.yaml'] + '  colour: red\n' },
    'beta: unknown key: colour',
  ],
  [
    'an empty node',
    { 'src/primitives.yaml': clean['src/primitives.yaml'] + '- name: gamma\n  what: Third.\n' },
    'gamma: no files and no children',
  ],
  [
    'an under cycle',
    {
      'src/primitives.yaml':
        '- name: alpha\n  what: First.\n  under: beta\n  files: [a.ts]\n- name: beta\n  what: Second.\n  under: alpha\n  files: [b.ts]\n',
    },
    'under cycle: alpha > beta > alpha',
  ],
  [
    'a directory entry',
    {
      'src/sub/x.ts': '',
      'src/primitives.yaml': clean['src/primitives.yaml'] + '- name: gamma\n  what: Third.\n  files: [sub]\n',
    },
    'gamma: files entry is a directory: sub',
  ],
  [
    'an entry outside its directory',
    { 'src/primitives.yaml': clean['src/primitives.yaml'] + '- name: gamma\n  what: Third.\n  files: ["../x.ts"]\n' },
    'gamma: file outside its directory: ../x.ts',
  ],
])('reports %s', (_name, files, line) => {
  const { status, lines } = checkFixture(files);
  expect(status).toBe(1);
  expect(lines.some(l => l.startsWith(line))).toBe(true);
});

it('reports the primitives that changed since primitives.json was written', () => {
  const { dir } = checkFixture({});
  write(dir, { 'src/primitives.yaml': clean['src/primitives.yaml'].replace('Second.', 'Changed.') });
  const checked = run(dir, '--check');
  expect(checked.status).toBe(1);
  expect(checked.stdout.trim().split('\n')).toEqual([
    'primitive differs: beta',
    'primitives.json is outdated: run npm run primitives',
  ]);
});
