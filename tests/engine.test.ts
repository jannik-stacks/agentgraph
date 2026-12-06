import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { makeEngineHost, readBenchInput } from '../bench/runs.ts';
import { seeded } from './fixtures.ts';
import { git } from './kit.ts';
import { removeAfter } from './world.ts';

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
  expect(readBenchInput(stored!.data, 'ordinary')).toBeUndefined();
  writeFileSync(join(stored!.data, stored!.run.id, 'bench.json'), '{"case":"invalid"}');
  expect(() => readBenchInput(stored!.data, stored!.run.id)).toThrow('bench.json');
});
