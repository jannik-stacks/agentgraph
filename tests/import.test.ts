import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { makeInstanceHost, runLocalActions } from '../src/engine.ts';
import { ensureInstance } from '../src/instance.ts';
import { writeImportedRun } from '../bin/instance.ts';
import { readRunResults } from '../bin/results.ts';
import { fileStore, Store } from '../src/store.ts';
import { runLaterChecks } from '../src/run/check.ts';
import { makeTestGraph, seeded } from './fixtures.ts';
import { git, tmp } from './kit.ts';
import { runStudioAction, startStudioServer } from './studio.ts';
import { services } from './world.ts';
import { definePlugin, readPlugins } from '../src/plugin.ts';
import { engine } from '../src/requests.ts';
import { serving } from '../src/run/served.ts';

const dirs: string[] = [];
const servers: { close: () => Promise<void> }[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => server.close()));
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const serveStudio = async (data: string) => {
  vi.stubEnv('AGI_STUDIO_DIR', join(import.meta.dirname, '..', 'examples', 'sandbox'));
  vi.stubEnv('AGI_STUDIO_DATA', data);
  const { server, base } = await startStudioServer();
  servers.push(server);
  return {
    runs: () => runStudioAction(`${base}/api/actions`, actions => actions.runs()),
    opened: (id: string) => runStudioAction(`${base}/api/actions`, actions => actions.run({ id })),
    results: () => runStudioAction(`${base}/api/actions`, actions => actions.results()),
  };
};

it('keeps bounded display metadata under the calling plugin across reads', async () => {
  const w = seeded('metadata', { 'README.md': 'hi\n' });
  dirs.push(w.root);
  const i = await ensureInstance(join(w.root, 'agentgraph'), 'test', w.seed);
  const id = await writeImportedRun(i, 'HEAD', { from: 'HEAD' });
  const graph = makeTestGraph('kit');
  serving.set(i.data, {
    name: 'metadata',
    repo: 'local/test',
    every: 1,
    data: i.data,
    graph,
    tracker: 'folder',
    drive: async () => [],
  });
  onTestFinished(() => void serving.delete(i.data));
  const registry = await readPlugins([definePlugin({ name: 'alpha' }), definePlugin({ name: 'beta' })]);
  const call = (plugin: string) => registry.openRequests(plugin, { data: i.data, env: {} }).call;
  await call('alpha')(engine.setRunMetadata, {
    id,
    metadata: { ticket: { label: 'Ticket', value: '32', url: 'https://example.com/32' } },
  });
  await call('beta')(engine.setRunMetadata, { id, metadata: { status: { label: 'Status', value: 'Ready' } } });
  await call('alpha')(engine.setRunMetadata, {
    id,
    metadata: { link: { label: 'Reference', value: 'See item', url: 'https://example.com/item' } },
  });
  await expect(
    call('beta')(engine.setRunMetadata, {
      id,
      metadata: { bad: { label: 'Bad', value: 'Bad', url: 'javascript:alert(1)' } },
    })
  ).rejects.toThrow();
  await expect(
    call('beta')(engine.setRunMetadata, { id, metadata: { bad: { label: 'Bad', value: 'x'.repeat(513) } } })
  ).rejects.toThrow();
  await expect(
    call('beta')(engine.setRunMetadata, {
      id,
      metadata: { bad: { label: 'Bad', value: 'Bad', url: 'https://user:pass@example.com/' } },
    })
  ).rejects.toThrow();
  const metadata = {
    alpha: { link: { label: 'Reference', value: 'See item', url: 'https://example.com/item' } },
    beta: { status: { label: 'Status', value: 'Ready' } },
  };
  const record = await Effect.runPromise(
    Effect.flatMap(Store, store => store.getRecord(id)).pipe(Effect.provide(fileStore(i.data)))
  );
  expect(record?.metadata).toEqual(metadata);
  const studio = await serveStudio(i.data);
  expect((await studio.opened(id))?.run.metadata).toEqual(metadata);
});

it('scores a source-less imported change and reads its history after restart', async () => {
  const w = seeded('import-scored', { 'README.md': 'hi\n' });
  dirs.push(w.root);
  const i = await ensureInstance(join(w.root, 'agentgraph'), 'test', w.seed);
  const base = git(w.seed, 'rev-parse', 'HEAD');
  writeFileSync(join(w.seed, 'hello.txt'), 'hello\n');
  git(w.seed, 'add', 'hello.txt');
  git(w.seed, 'commit', '-qm', 'add hello');
  const id = await writeImportedRun(i, 'HEAD', { from: base });
  const graph = makeTestGraph('kit', {
    types: { run: 'test -f hello.txt' },
    safety: { run: 'test ! -f missing.txt' },
  });
  const where = { data: i.data, tracker: i.tracker, origin: join(i.tracker, 'origin.git') };
  await services(where, []).run(runLaterChecks(graph, id, ['types']));
  await services(where, []).run(runLaterChecks(graph, id, ['safety']));
  const restarted = services(where, []);
  const [record, history] = await restarted.run(
    Effect.flatMap(Store, store => Effect.all([store.getRecord(id), store.readChecks(id)]))
  );
  expect(record).toMatchObject({ id, workflow: 'import', status: 'done' });
  expect(record).not.toHaveProperty('subject');
  expect(history.map(entry => [entry.check.check, entry.check.pass, entry.later])).toEqual([
    ['types', true, true],
    ['safety', true, true],
  ]);
  const cli = (...args: string[]) =>
    spawnSync(
      process.execPath,
      [join(import.meta.dirname, '..', 'bin', 'run.ts'), 'label', join(i.data, id), ...args],
      {
        encoding: 'utf8',
        env: { ...process.env, NODE_OPTIONS: '' },
      }
    );
  expect([cli('purpose=review').status, cli().stdout]).toEqual([0, 'purpose=review\n']);
  const projected = readRunResults(i.data).runs.find(run => run.key === id);
  expect(projected).toMatchObject({
    axes: { workflow: 'import', status: 'done', purpose: 'review' },
    results: { types: { pass: true }, safety: { pass: true } },
  });
  expect(projected?.axes).not.toHaveProperty('issue');
  const studio = await serveStudio(i.data);
  const opened = await studio.opened(id);
  expect(opened?.run).not.toHaveProperty('subject');
  expect(opened?.trace.filter(line => 'check' in line).map(line => 'check' in line && line.check.check)).toEqual([
    'types',
    'safety',
  ]);
  const results = await studio.results();
  const row = results.runs.find(run => run.key === id);
  expect(row).toEqual(projected);
  expect(row?.axes).not.toHaveProperty('issue');
});

it('keeps a commit or a patch as an ended run with no issue, once per import', async () => {
  const w = seeded('import', { 'README.md': 'hi\n' });
  dirs.push(w.root);
  const i = await ensureInstance(join(w.root, 'agentgraph'), 'test', w.seed);
  const base = git(w.seed, 'rev-parse', 'HEAD');
  writeFileSync(join(w.seed, 'hello.txt'), 'hello\n');
  git(w.seed, 'add', '-A');
  git(w.seed, 'commit', '-qm', 'add hello');
  const commit = git(w.seed, 'rev-parse', 'HEAD');
  const patch = join(w.root, 'hello.patch');
  writeFileSync(patch, git(w.seed, 'diff', base, commit) + '\n');
  const issue = join(w.root, 'issue.md');
  writeFileSync(issue, 'Add hello\n\nSay hello in a file.\n');
  const ids = [
    await writeImportedRun(i, commit, { issue }),
    await writeImportedRun(i, commit, { issue }),
    await writeImportedRun(i, patch, { from: base }),
  ];
  expect(new Set(ids).size).toBe(3);
  const origin = join(i.tracker, 'origin.git');
  for (const id of ids)
    expect(git(w.root, '--git-dir', origin, 'diff', '--name-only', base, `refs/agentgraph/runs/${id}`)).toBe(
      'hello.txt'
    );
  const [records, live] = await Effect.runPromise(
    Effect.flatMap(Store, s => Effect.all([s.listRecords(), s.list()])).pipe(Effect.provide(fileStore(i.data)))
  );
  expect(live).toEqual([]);
  const first = records.find(r => r.id === ids[0]);
  expect(first).toMatchObject({ status: 'done', startCommit: base, title: 'Add hello', body: 'Say hello in a file.' });
  expect(first).not.toHaveProperty('subject');
  expect(first).not.toHaveProperty('meta');
  await expect(writeImportedRun(i, patch, { from: commit })).rejects.toThrow();
}, 30_000);

it('serves an imported run in the studio run list and on its own page', async () => {
  const w = seeded('import-api', { 'README.md': 'hi\n' });
  dirs.push(w.root);
  const i = await ensureInstance(join(w.root, 'agentgraph'), 'test', w.seed);
  const id = await writeImportedRun(i, 'HEAD', { from: 'HEAD' });
  const { runs, opened } = await serveStudio(i.data);
  const list = await runs();
  expect(list).toMatchObject([{ run: { id, workflow: 'import' }, usd: 0, urls: [] }]);
  expect(list[0]).not.toHaveProperty('trace');
  expect(list[0]).not.toHaveProperty('checks');
  expect(list[0]!.run).not.toHaveProperty('startCommit');
  const one = await opened(id);
  expect(one).toMatchObject({
    run: { id, status: 'done', startCommit: expect.any(String) },
    usd: 0,
    urls: [],
    trace: [{ saved: { id } }],
  });
  expect(Object.keys(one!)).not.toEqual(expect.arrayContaining(['trail']));
  expect(Object.keys(one!)).not.toEqual(expect.arrayContaining(['checks']));
  mkdirSync(join(i.data, 'broken'));
  writeFileSync(join(i.data, 'broken', 'run.json'), '{');
  expect((await runs()).map(listed => listed.run.id)).toEqual([id]);
  expect(await opened('broken')).toBeNull();
}, 30_000);

const run = (id: string, workflow: string, started: string) => ({
  id,
  workflow,
  subject: { plugin: 'folder', id: '7' },
  title: 'Fix it',
  body: `body of ${id}`,
  step: 'implement',
  status: 'done' as const,
  tries: 0,
  rounds: {},
  sessions: { implement: { id: 's', home: '/h' } },
  started,
});
const check = (at: string, step: string, name: string, pass: boolean, extra: object = {}) => ({
  at,
  step,
  check: { check: name, pass, ms: 1, findings: `${name} at ${at}`, ...extra },
  version: 'v',
  usd: 0,
  used: { peak: 1, cpu: 1 },
});

it('serves verdicts of one check at one step lazily, and an issue body once on its newest run', async () => {
  const data = tmp('studio-api');
  dirs.push(data);
  await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* Store;
      yield* store.put(run('old', 'issue', '2026-11-01T00:00:00Z'));
      yield* store.put(run('new', 'issue', '2026-11-02T00:00:00Z'));
      yield* store.put(run('other', 'crosscheck', '2026-11-03T00:00:00Z'));
      yield* store.addChecks(
        'old',
        check('2026-11-01T01:00:00Z', 'implement', 'review', true, { empty: true }),
        check('2026-11-01T02:00:00Z', 'review', 'review', false),
        check('2026-11-01T03:00:00Z', 'implement', 'lint', false)
      );
      yield* store.addChecks(
        'new',
        check('2026-11-02T01:00:00Z', 'implement', 'review', false),
        { ...check('2026-11-02T01:00:00Z', 'implement', 'review', false), item: 'a.ts' },
        { ...check('2026-11-02T01:00:00Z', 'implement', 'review', true), item: 'b.ts' }
      );
      yield* store.addChecks('other', check('2026-11-03T01:00:00Z', 'implement', 'review', false));
    }).pipe(Effect.provide(fileStore(data)))
  );
  const { runs, opened } = await serveStudio(data);
  const verdicts = (step: string, check: string) =>
    Effect.runPromise(
      runLocalActions(makeInstanceHost({ data }), actions => actions.verdicts({ workflow: 'issue', step, check }))
    );
  expect(await verdicts('implement', 'review')).toEqual([
    {
      run: 'new',
      subject: { plugin: 'folder', id: '7' },
      at: '2026-11-02T01:00:00Z',
      pass: false,
      empty: false,
      findings: 'review at 2026-11-02T01:00:00Z',
      items: 2,
      failed: 1,
    },
    {
      run: 'old',
      subject: { plugin: 'folder', id: '7' },
      at: '2026-11-01T01:00:00Z',
      pass: true,
      empty: true,
      findings: 'review at 2026-11-01T01:00:00Z',
      items: 0,
      failed: 0,
    },
  ]);
  expect(await verdicts('review', 'lint')).toEqual([]);
  const list = await runs();
  expect(list.filter(r => r.run.body !== undefined).map(r => [r.run.id, r.run.body])).toEqual([
    ['other', 'body of other'],
  ]);
  expect(list.every(r => !('sessions' in r.run))).toBe(true);
  expect(await opened('old')).toMatchObject({
    run: { ...run('old', 'issue', '2026-11-01T00:00:00Z') },
  });
});
