import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect, Layer, Stream } from 'effect';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  getBenchSlot,
  makeBenchAttempt,
  makeEngineHost,
  readBenchInput,
  readBenchRows,
  readBenchSlots,
} from '../bench/runs.ts';
import { tuneRows } from '../bin/tune.ts';
import { readTestSetup, seeded } from './fixtures.ts';
import { git, issuePath, writeIssueAt } from './kit.ts';
import { removeAfter, world } from './world.ts';
import * as services from '../src/services.ts';
import { makeFolderLayer } from '../examples/plugins/trackers/folder.ts';
import { fileStore } from '../src/store.ts';
import { Session } from '../src/session.ts';
import { hostSandbox } from './doubles/sandbox.ts';

it('reads only registered stores and keeps bench input in its own file', async () => {
  const { root, seed } = seeded('engine-host', { 'README.md': 'hello' });
  removeAfter(root);
  const tracker = join(root, 'tracker');
  git(root, 'init', '-q', '--bare', '-b', 'main', join(tracker, 'origin.git'));
  const configs = [{ name: 'a', data: join(root, 'a') }];
  mkdirSync(join(root, 'a'));
  symlinkSync(join(root, 'a'), join(root, 'alias'));
  expect(() => makeEngineHost([...configs, { name: 'b', data: join(root, 'alias') }])).toThrow('share the data dir');
  const bench = { input: { case: 'c', arm: 'human', repeat: 1 }, labels: { tag: 'x' } };
  const submission = { import: { checkout: seed, tracker, change: 'HEAD', from: 'HEAD' } };
  await expect(makeEngineHost(configs).submit('a', bench, submission)).rejects.toThrow(
    'bench cannot submit runs from here'
  );
  const host = makeEngineHost(configs, true);
  await expect(host.submit('b', bench, submission)).rejects.toThrow('no config b; registered: a');
  await expect(host.submit('a', { ...bench, labels: { Bad: 'x' } }, submission)).rejects.toThrow('Bad');
  const [run] = await host.submit('a', bench, submission);
  expect(() => host.readRuns('b')).toThrow('no config b');
  const [stored] = host.readRuns('a');
  expect(stored!.run.id).toBe(run!.id);
  expect(stored!.labels).toEqual({ tag: 'x' });
  expect(stored!.run).not.toHaveProperty('meta');
  expect(readBenchInput(stored!.data, stored!.run.id)).toEqual({ case: 'c', arm: 'human', repeat: 1 });
  const tune = { repo: 'acme/mono', cases: { c: 'fit' } };
  writeFileSync(join(root, 'tune.json'), JSON.stringify(tune));
  const restarted = makeEngineHost(configs);
  expect(readBenchInput(stored!.data, stored!.run.id)).toEqual(bench.input);
  expect(readBenchRows(restarted)).toMatchObject([{ case: 'c', repeat: 1, labels: { arm: 'human' } }]);
  expect(tuneRows(root).tune).toEqual(tune);
  expect(restarted.readRuns('a')[0]!.run).not.toHaveProperty('meta');
  expect(readBenchInput(stored!.data, 'ordinary')).toBeUndefined();
  writeFileSync(join(stored!.data, stored!.run.id, 'bench.json'), '{"case":"invalid"}');
  expect(() => readBenchInput(stored!.data, stored!.run.id)).toThrow('bench.json');
});

it('keeps an interrupted bench run associated with its attempt on restart', async () => {
  const where = world();
  const set = join(where.root, 'set');
  const data = join(set, 'data');
  const graph = join(import.meta.dirname, '..', 'examples', 'sandbox');
  const { input } = makeBenchAttempt(set, { case: 'c', arm: 'v2', repeat: 1 });
  writeIssueAt(issuePath(where.tracker, 7, 'events.jsonl'), '');
  writeIssueAt(
    issuePath(where.tracker, 7),
    '---\ntitle: Add a greeting\nstate: open\nauthor: morgan\nlabels: [agent:ready]\n---\n\nAdd hello.txt.\n'
  );
  const make = vi
    .spyOn(services, 'makeProductionLayers')
    .mockReturnValue(() =>
      Layer.mergeAll(
        makeFolderLayer(where.tracker),
        fileStore(data),
        hostSandbox(where.origin),
        Layer.succeed(Session, { open: () => Stream.fromEffect(Effect.interrupt) })
      )
    );
  onTestFinished(() => make.mockRestore());
  const setup = await readTestSetup({ AGENTGRAPH_REPO: 'acme/sandbox', AGENTGRAPH_DIR: graph });
  const host = makeEngineHost([{ name: 'bench', data }], true);
  await expect(host.submit('bench', { input }, { graph, issue: 7, setup })).rejects.toThrow();
  const stored = host.readRuns('bench');
  expect(stored).toHaveLength(1);
  expect(stored[0]!.run.status).toBe('running');
  const attempts = readBenchSlots(set).get(getBenchSlot(input));
  expect(attempts?.map(a => a.run?.id)).toEqual([stored[0]!.run.id]);
  expect(readBenchInput(data, stored[0]!.run.id)).toEqual(input);
  const retry = makeBenchAttempt(set, input);
  const restarted = makeEngineHost([{ name: 'bench', data }], true);
  await expect(restarted.submit('bench', { input: retry.input }, { graph, issue: 7, setup })).rejects.toThrow();
  expect(
    readBenchSlots(set)
      .get(getBenchSlot(input))
      ?.map(a => a.run?.id)
  ).toEqual([stored[0]!.run.id, undefined]);
  expect(readBenchInput(data, stored[0]!.run.id)).toEqual(input);
});
