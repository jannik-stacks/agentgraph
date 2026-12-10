import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect } from 'effect';
import { expect, it, onTestFinished } from 'vitest';
import { fileStore, Store } from '../src/store.ts';
import { tmp } from './kit.ts';

it('starts, answers, explicitly moves and shows plain-folder runs across process restarts without Git', async () => {
  const root = tmp('plain-cli');
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const graph = join(root, 'graph');
  const data = join(root, 'data');
  const bin = join(root, 'bin');
  const gitCalls = join(root, 'git-calls');
  mkdirSync(join(graph, 'workflows'), { recursive: true });
  mkdirSync(join(graph, 'checks'));
  writeFileSync(join(graph, 'checks', 'inspect.md'), '---\nrun: cat result.txt\nmode: warn\n---\n');
  writeFileSync(
    join(graph, 'workflows', 'checkable.md'),
    `---\n${JSON.stringify({ on: {}, steps: { inspect: { run: 'true', checks: ['inspect'] } } })}\n---\n`
  );
  mkdirSync(bin);
  writeFileSync(join(bin, 'git'), '#!/bin/sh\nprintf called >> "$AGENTGRAPH_TEST_GIT"\nexit 99\n', { mode: 0o755 });
  writeFileSync(join(graph, 'settings.yaml'), '{}');
  const config = join(root, 'agentgraph.config.ts');
  writeFileSync(
    config,
    `
import workspace from ${JSON.stringify(join(import.meta.dirname, '../src/plugins/workspace.ts'))};
import { makePlainRunner } from ${JSON.stringify(join(import.meta.dirname, 'fixtures/plain-runner.ts'))};
import { definePlugin } from ${JSON.stringify(join(import.meta.dirname, '../src/plugin.ts'))};
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
const observer = definePlugin({ name: 'observer', hooks: { 'instances.changed': (_, { files }) => { mkdirSync(files.dir, { recursive: true }); appendFileSync(join(files.dir, 'calls'), 'called\\n'); } } });
export default { harnesses: [], plugins: [workspace, makePlainRunner(), observer] };
`
  );
  const writeGraph = (version: string) =>
    writeFileSync(
      join(graph, 'workflows', 'plain.md'),
      `---\n${JSON.stringify({
        on: {},
        steps: {
          write: { run: `printf '${version}-start' >> result.txt; printf 'Tests passed'` },
          review: { wait: 'human' },
          finish: { run: `printf '${version}-finish' >> result.txt; printf 'Finished ${version}'` },
        },
      })}\n---\n`
    );
  const command = (...args: string[]) => {
    const ran = spawnSync(
      process.execPath,
      [
        join(import.meta.dirname, '../bin/run.ts'),
        ...args,
        '--dir',
        graph,
        '--data',
        data,
        '--config',
        config,
        '--runner',
        'process',
      ],
      {
        cwd: graph,
        encoding: 'utf8',
        timeout: 15000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, AGENTGRAPH_TEST_GIT: gitCalls },
      }
    );
    expect(ran.status, ran.stderr).toBe(0);
    return ran.stdout;
  };
  const records = () =>
    Effect.runPromise(Effect.flatMap(Store, store => store.listRecords()).pipe(Effect.provide(fileStore(data))));
  writeGraph('old');
  expect(command('start', '--workflow', 'plain')).toContain('review waiting');
  const [first] = await records();
  expect(first).not.toHaveProperty('subject');
  const observed = join(data, 'plugins', 'observer', 'calls');
  const before = readFileSync(observed, 'utf8');
  expect(command('show', first!.id)).toContain('Tests passed');
  expect(readFileSync(observed, 'utf8')).toBe(before);
  writeGraph('new');
  expect(command('answer', first!.id, 'Keep reviewing.')).toContain('review waiting');
  expect(readFileSync(join(first!.workspace!.dir, 'result.txt'), 'utf8')).toBe('old-start');
  expect(command('move', first!.id, 'pass')).toContain('Finished old');
  expect(readFileSync(join(first!.workspace!.dir, 'result.txt'), 'utf8')).toBe('old-startold-finish');
  expect(command('show', first!.id)).toContain('Keep reviewing.');
  expect(command('check', 'inspect', '--runs', '--workflow', 'plain')).toContain(first!.id);
  command('check', 'inspect', '--runs', '--workflow', 'plain');
  const checked = await Effect.runPromise(
    Effect.flatMap(Store, store => store.readChecks(first!.id)).pipe(Effect.provide(fileStore(data)))
  );
  expect(checked.filter(entry => entry.check.check === 'inspect')).toMatchObject([
    { later: true, check: { pass: true } },
  ]);
  expect(command('restart', first!.id)).toContain('review waiting');
  const restarted = (await records()).find(run => run.parent === first!.id)!;
  expect(readFileSync(join(restarted.workspace!.dir, 'result.txt'), 'utf8')).toBe('old-start');
  expect(command('archive', first!.id)).toContain('archived');
  command('unarchive', first!.id);
  expect((await records()).find(run => run.id === first!.id)?.archived).toBeUndefined();
  command('start', '--workflow', 'plain');
  const next = (await records()).find(run => run.id !== first!.id && run.parent === undefined)!;
  expect(readFileSync(join(next.workspace!.dir, 'result.txt'), 'utf8')).toBe('new-start');
  expect(command('stop', next.id, 'Done')).toContain('stopped');
  command('loop', '--once');
  const shown = command('show');
  expect(shown).toContain(first!.id);
  expect(shown).toContain(next.id);
  expect(existsSync(gitCalls)).toBe(false);
  expect(existsSync(join(graph, '.git'))).toBe(false);
});
