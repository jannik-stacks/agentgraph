import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { tmp, write } from './kit.ts';

const root = resolve(import.meta.dirname, '..');
const withoutStyle = (rules: Record<string, unknown> = {}) =>
  Object.fromEntries(Object.entries(rules).filter(([name]) => !name.startsWith('style/')));
const { jsPlugins: _, ...repo } = JSON.parse(readFileSync(join(root, '.oxlintrc.json'), 'utf8'));
const config = {
  ...repo,
  rules: withoutStyle(repo.rules),
  overrides: repo.overrides.map((o: { rules: Record<string, unknown> }) => ({ ...o, rules: withoutStyle(o.rules) })),
};

it('flags fetch and process.env outside the allowlisted files', () => {
  const dir = tmp('lint-rules');
  write(dir, {
    '.oxlintrc.json': JSON.stringify(config),
    'src/run/a.ts': [
      "export const a = () => fetch('https://example.com');",
      "export const b = () => globalThis.fetch('https://example.com');",
      "export const c = (fetch: typeof globalThis.fetch) => fetch('https://example.com');",
      'export const e = process.env.HOME;',
    ].join('\n'),
    'src/owner.ts': 'export const f = process.env.HOME;\n',
    'src/plugins/runners/remote.ts': "export const d = () => fetch('https://example.com');\n",
  });
  const { stdout } = spawnSync(process.execPath, [join(root, 'node_modules/oxlint/bin/oxlint'), '-f', 'json', 'src'], {
    cwd: dir,
    encoding: 'utf8',
  });
  const { diagnostics } = JSON.parse(stdout) as {
    diagnostics: { code: string; filename: string; labels: { span: { line: number } }[] }[];
  };
  expect(diagnostics.map(d => `${d.filename}:${d.labels[0]!.span.line} ${d.code}`).sort()).toEqual([
    'src/run/a.ts:1 eslint(no-restricted-globals)',
    'src/run/a.ts:2 eslint(no-restricted-properties)',
    'src/run/a.ts:4 node(no-process-env)',
  ]);
});
