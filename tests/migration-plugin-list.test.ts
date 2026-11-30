import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { tmp } from './kit.ts';

const script = join(import.meta.dirname, '..', 'migrations', '7-plugin-list.mjs');

it('moves host plugin settings out of instance and graph files, keeps graph settings and backs up once', () => {
  const dir = tmp('migration-plugin-list');
  mkdirSync(join(dir, 'acme'));
  const instance = join(dir, 'acme', 'instance.yaml');
  const graph = join(dir, 'settings.yaml');
  const before =
    'checkout: /repo\nplugins:\n  github:\n    listen: { port: 8080 }\n  eyes: false\n  limits:\n    max: { usd-per-run: 50 }\n';
  writeFileSync(instance, before);
  writeFileSync(
    graph,
    'plugins:\n  limits:\n    usd-per-run: 5\n  eyes: false\n  github:\n    listen: { port: 9090 }\n'
  );
  const run = () => execFileSync(process.execPath, [script, instance, graph], { encoding: 'utf8' });
  const said = run();
  run();
  expect([
    readFileSync(instance, 'utf8'),
    readFileSync(graph, 'utf8'),
    readFileSync(`${instance}.bak-7-plugin-list`, 'utf8'),
    said.split('\n').filter(line => line.includes('plugins.limits')),
  ]).toEqual([
    'checkout: /repo\n',
    'plugins:\n  limits:\n    usd-per-run: 5\n',
    before,
    [`${instance}: plugins.limits removed; set limits-max: {"usd-per-run":50} in settings.yaml`],
  ]);
});
