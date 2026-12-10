import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect, Stream } from 'effect';
import { expect, it, onTestFinished, vi } from 'vitest';
import { fileStore, Store } from '../src/store.ts';
import { tmp } from './kit.ts';

it('delivers accepted input on loop startup after the accepting process dies at its wake', async () => {
  const root = tmp('lost-input-wake');
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const graph = join(root, 'graph');
  const data = join(root, 'data');
  mkdirSync(join(graph, 'workflows'), { recursive: true });
  writeFileSync(join(graph, 'settings.yaml'), '{}');
  writeFileSync(join(graph, 'workflows', 'plain.md'), '---\non: {}\nsteps:\n  review:\n    wait: human\n---\n');
  const args = (verb: string, ...more: string[]) => [
    join(import.meta.dirname, '../bin/run.ts'),
    verb,
    ...more,
    '--dir',
    graph,
    '--data',
    data,
    '--config',
    join(import.meta.dirname, 'fixtures/lost-input-wake.ts'),
    '--runner',
    'process',
  ];
  const env = {
    ...process.env,
    AGENTGRAPH_STATE: join(root, 'state'),
    AGENTGRAPH_EVERY: '60',
    AGENTGRAPH_TEST_INPUT_ID: '',
  };
  const start = spawnSync(process.execPath, args('start', '--workflow', 'plain'), {
    cwd: graph,
    env,
    encoding: 'utf8',
    timeout: 15000,
  });
  expect(start.status, start.stderr).toBe(0);
  const store = await Effect.runPromise(Store.pipe(Effect.provide(fileStore(data))));
  const [record] = await Effect.runPromise(store.listRecords());
  expect(record).toMatchObject({ status: 'waiting', step: 'review' });
  const id = record!.id;
  const crash = spawnSync(process.execPath, args('loop'), {
    cwd: graph,
    env: { ...env, AGENTGRAPH_TEST_INPUT_ID: id },
    encoding: 'utf8',
    timeout: 15000,
  });
  expect(crash.status, crash.stderr).toBe(23);
  const trace = () => Effect.runPromise(Stream.runCollect(store.read(id)));
  const before = await trace();
  const calls = before.flatMap(line => ('call' in line && line.call.verb === 'input' ? [line.call] : []));
  expect(calls).toMatchObject([{ run: id, input: { text: 'Keep reviewing.' } }]);
  const accepted = calls[0]!.id;
  const receipts = (lines: typeof before) =>
    lines.flatMap(line => ('handled' in line && line.handled.events.includes(accepted) ? [line.handled] : []));
  expect(receipts(before)).toHaveLength(0);
  expect((await Effect.runPromise(store.getRecord(id)))?.answers ?? []).toEqual([]);
  const restarted = spawn(process.execPath, args('loop'), { cwd: graph, env });
  const closed = once(restarted, 'close');
  try {
    await vi.waitFor(async () => expect(receipts(await trace())).toEqual([{ events: [accepted] }]), { timeout: 15000 });
    expect((await Effect.runPromise(store.getRecord(id)))?.answers).toEqual([
      { question: '', answer: 'Keep reviewing.', call: accepted },
    ]);
  } finally {
    restarted.kill('SIGTERM');
    await closed;
  }
});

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
