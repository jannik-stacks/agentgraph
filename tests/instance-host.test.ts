import { makeIssueSubject, makeTestContext } from './kit.ts';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Stream } from 'effect';
import { afterEach, expect, it } from 'vitest';
import { runActions } from '../src/actions.ts';
import { makeActionWebHandler, makeInstanceHost, runLocalActions } from '../src/engine.ts';
import { writeIssueFile, makeFolderLayer } from '../examples/plugins/trackers/folder.ts';

import { runInstruction } from '../src/run/instruction.ts';
import { Store } from '../src/store.ts';
import { begin } from '../src/workflow.ts';
import { findSubjects, makeSubjectsLayer, ReadSubject } from '../src/subjects.ts';
import { makeHandler } from '../src/define.ts';
import { makeDispatch, makeHandlers } from '../src/dispatch.ts';
import { makeSubjectHandlers } from '../src/plugins/subjects.ts';
import { makeTestGraph, reply, start, makeCliCall } from './fixtures.ts';
import { services, world } from './world.ts';

const folders: string[] = [];
afterEach(() => folders.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })));

const makeInstance = async () => {
  const root = mkdtempSync(join(tmpdir(), 'agentgraph-instance-host-'));
  folders.push(root);
  const data = join(root, 'data');
  const tracker = join(root, 'tracker');
  mkdirSync(join(data, 'r1'), { recursive: true });
  mkdirSync(tracker);
  writeFileSync(
    join(data, 'r1', 'run.json'),
    JSON.stringify({
      id: 'r1',
      workflow: 'issue',
      step: 'build',
      status: 'done',
      tries: 1,
      rounds: {},
      sessions: {},
      started: '2026-11-01T00:00:00Z',
    })
  );
  const issue = await writeIssueFile(tracker, { title: 'Trend', author: 'morgan', labels: [] }, 'body');
  return { data, tracker, issue };
};

const callLocal = <A, E>(host: ReturnType<typeof makeInstanceHost>, call: Parameters<typeof runActions<A, E>>[2]) =>
  Effect.runPromise(runLocalActions(host, call));
type LocalClient = Parameters<Parameters<typeof runActions>[2]>[0];

it('reads runs, labels and tracker issues of its one instance and acts through the action client', async () => {
  const { data, tracker, issue } = await makeInstance();
  const host = makeInstanceHost({ data }, { layer: makeFolderLayer(tracker, 'morgan', ['morgan']) });
  const read = await callLocal(host, client =>
    Effect.all({
      records: host.store.listRecords(),
      issues: findSubjects({ state: 'open' }).pipe(Effect.provide(makeFolderLayer(tracker, 'morgan', ['morgan']))),
      labels: client.label({ id: 'r1', patch: { arm: 'base' } }),
      said: client.say({ issue, text: 'go on' }),
      shown: client.show({ issue }),
    })
  );
  const events = await Effect.runPromise(host.tracker.readEvents(''));
  expect({
    records: read.records.map(run => run.id),
    issues: read.issues.map(i => i.title),
    labels: read.labels,
    shown: read.shown.issues.map(i => i.events?.map(e => e.comment?.body)),
    comments: events.flatMap(event => (event.comment ? [event.comment.body] : [])),
  }).toEqual({
    records: ['r1'],
    issues: ['Trend'],
    labels: { arm: 'base' },
    shown: [['go on']],
    comments: ['go on'],
  });
});

const writeRun = (data: string, id: string, issue: number, started: string, branch?: string) => {
  mkdirSync(join(data, id), { recursive: true });
  writeFileSync(
    join(data, id, 'run.json'),
    JSON.stringify({
      id,
      workflow: 'issue',
      step: 'build',
      status: 'done',
      tries: 1,
      rounds: {},
      sessions: {},
      started,
      subject: { plugin: 'folder', id: String(issue) },
      ...(branch && { checkout: { branch, base: 'main' } }),
    })
  );
};

const writePull = async (tracker: string, branch: string, diff: string) => {
  const n = await writeIssueFile(tracker, { title: `Pull ${branch}`, author: 'bot', labels: [] }, 'body');
  writeFileSync(join(tracker, String(n), 'pull.json'), JSON.stringify({ branch, base: 'main', head: 'abc' }));
  writeFileSync(join(tracker, String(n), 'diff.patch'), diff);
  return n;
};

it('shows a subject with the pull request its own pull or its newest run branch names, and its diff', async () => {
  const { data, tracker, issue: plain } = await makeInstance();
  const own = await writePull(tracker, 'agentgraph/own', 'own diff');
  const related = await writePull(tracker, 'agentgraph/new', 'new diff');
  await writePull(tracker, 'agentgraph/old', 'old diff');
  const lone = await writeIssueFile(tracker, { title: 'Lone', author: 'morgan', labels: [] }, 'body');
  writeRun(data, 'r2', plain, '2026-11-02T00:00:00Z', 'agentgraph/old');
  writeRun(data, 'r3', plain, '2026-11-03T00:00:00Z', 'agentgraph/new');
  writeRun(data, 'r4', plain, '2026-11-04T00:00:00Z');
  writeRun(data, 'r5', own, '2026-11-05T00:00:00Z', 'agentgraph/new');
  const host = makeInstanceHost({ data }, { layer: makeFolderLayer(tracker, 'morgan', ['morgan']) });
  const show = (issue: number) =>
    callLocal(host, client => client.show({ issue })).then(s => s.issues.map(i => [i.number, i.diff]));
  expect([await show(own), await show(plain), await show(lone)]).toEqual([
    [[own, 'own diff']],
    [
      [plain, ''],
      [related, 'new diff'],
    ],
    [[lone, '']],
  ]);
});

const readOpenSubject = (subject: { id: string }) => ({
  number: Number(subject.id),
  title: 'Read',
  body: '',
  state: 'open' as const,
  labels: [],
  author: 'morgan',
  url: '',
  events: [],
});

it.each([
  [
    'reads no pull request',
    makeSubjectHandlers({ read: (_, { subject }) => Effect.succeed(readOpenSubject(subject)) }),
  ],
  [
    'registers its subject.read handler directly',
    makeHandler(ReadSubject, async (_, { subject }) => readOpenSubject(subject!)),
  ],
])('shows the subject alone on a tracker that %s', async (_name, handles) => {
  const { data, issue } = await makeInstance();
  writeRun(data, 'r2', issue, '2026-11-02T00:00:00Z', 'agentgraph/new');
  const table = makeHandlers([{ name: 'hosted', handles }]);
  const tracker = { plugin: 'hosted' };
  const layer = makeSubjectsLayer(
    tracker,
    (subject, operation) =>
      makeDispatch(table, () => ({ ...makeTestContext(), repo: data, tracker, signal: new AbortController().signal }))(
        'engine',
        { caller: 'engine', subject, operation }
      ),
    request => Object.hasOwn(handles, request._tag)
  );
  const shown = await callLocal(makeInstanceHost({ data }, { layer }), client => client.show({ issue }));
  expect(shown.issues.map(i => [i.number, i.title])).toEqual([[issue, 'Read']]);
});

it.each([
  ['labels a missing run', (client: LocalClient) => client.label({ id: 'r9', patch: { arm: 'x' } }), 'no run r9'],
  ['reads without a tracker', (client: LocalClient) => client.show({}), 'serves no tracker'],
  ['says without a tracker', (client: LocalClient) => client.say({ issue: 1, text: 'hi' }), 'serves no tracker'],
  ['instructs without a drive', (client: LocalClient) => client.instruct(makeCliCall('resume')), 'serves no instance'],
])('refuses when it %s', async (_name, act, error) => {
  const { data } = await makeInstance();
  await expect(
    callLocal(makeInstanceHost({ data }), act as (c: LocalClient) => Effect.Effect<unknown, unknown>)
  ).rejects.toThrow(error);
});

it('refuses say on a tracker that is not local, as agi say', async () => {
  const { data, issue } = await makeInstance();
  const posted: unknown[] = [];
  const handles = makeSubjectHandlers({
    read: (_, { subject }) => Effect.succeed(readOpenSubject(subject)),
    tracker: () => Effect.succeed({ origin: 'https://example.com/acme/mono.git', links: true as const }),
    write: ({ proposal }) => Effect.sync(() => (posted.push(proposal), { proposal, ok: true })),
  });
  const table = makeHandlers([{ name: 'hosted', handles }]);
  const tracker = { plugin: 'hosted' };
  const layer = makeSubjectsLayer(
    tracker,
    (subject, operation) =>
      makeDispatch(table, () => ({ ...makeTestContext(), repo: data, tracker, signal: new AbortController().signal }))(
        'engine',
        { caller: 'engine', subject, operation }
      ),
    request => Object.hasOwn(handles, request._tag)
  );
  const host = makeInstanceHost({ data }, { layer });
  await expect(callLocal(host, client => client.say({ issue, text: 'hi' }))).rejects.toThrow(
    'this host does not post there'
  );
  expect(posted).toEqual([]);
});

it('resumes a parked run through the engine services the host was given', async () => {
  const where = world();
  const { run } = services(where, [[start('r'), reply()]]);
  const small = makeTestGraph('graph');
  const { branch: _branch, ...unbranched } = small.workflows.issue!;
  const flow = {
    ...unbranched,
    name: 'retro',
    on: { closed: {} },
    steps: unbranched.steps.map(s => ({ ...s, checks: [] })),
  };
  const graph = { ...small, workflows: { retro: flow } };
  await run(
    Effect.flatMap(Store, store =>
      store.put({
        ...begin(flow, { id: 'retro-7', subject: makeIssueSubject(7), started: '2026-10-16T00:00:01.000Z' }),
        definition: graph.definition!,
        status: 'waiting',
        waiting: { on: 'engine' },
        retried: true,
      })
    )
  );
  const host = makeInstanceHost({ data: where.data }, undefined, {
    drive: instruction => run(runInstruction(graph, instruction)),
  });
  const resumed = await callLocal(host, client => client.instruct(makeCliCall('resume')));
  expect(resumed.map(r => [r.id, r.status, r.retried])).toEqual([['retro-7', 'running', undefined]]);
});

it('refuses a call without a user, even through the same codec or with a forged user header', async () => {
  const { data } = await makeInstance();
  const handle = makeActionWebHandler(makeInstanceHost({ data }));
  const label = { id: 'r1', patch: { arm: 'x' } };
  const viaCodec = Effect.runPromise(
    runActions(
      'http://local/',
      (input, init) => handle(new Request(input, init), undefined),
      client => client.label(label)
    )
  );
  const forged = (headers: string[][]) =>
    handle(
      new Request('http://local/', {
        method: 'POST',
        headers: { 'content-type': 'application/ndjson', 'x-agentgraph-user': 'local' },
        body: `${JSON.stringify({ _tag: 'Request', id: '1', tag: 'label', payload: label, headers })}\n`,
      }),
      undefined
    ).then(response => response.text());
  expect([
    await viaCodec.catch((e: Error) => e.message),
    await forged([]),
    await forged([['x-agentgraph-user', 'local']]),
  ]).toEqual([
    expect.stringContaining('log in first'),
    expect.stringContaining('log in first'),
    expect.stringContaining('log in first'),
  ]);
});

it('keeps engine writes to the local CLI and lets a studio user say and label', async () => {
  const { data } = await makeInstance();
  const handle = makeActionWebHandler(makeInstanceHost({ data }));
  const asStudio = <A>(use: Parameters<typeof runActions<A, unknown>>[2]) =>
    Effect.runPromise(
      runActions('http://local/', (input, init) => handle(new Request(input, init), 'morgan'), use)
    ).catch((e: Error) => e.message);
  expect([
    await asStudio(client => client.instruct(makeCliCall('resume'))),
    await asStudio(client => client.prune({ apply: true })),
    await asStudio(client => client.label({ id: 'r1', patch: { arm: 'x' } })),
  ]).toEqual(['instruct runs only from the agi CLI', 'prune runs only from the agi CLI', { arm: 'x' }]);
});

it('watches runs, sending a list only when it changed', async () => {
  const { data } = await makeInstance();
  const record = join(data, 'r1', 'run.json');
  writeFileSync(
    record,
    readFileSync(record, 'utf8').replace('"id":"r1"', '"id":"r1","subject":{"plugin":"folder","id":"1"}')
  );
  const seen = await callLocal(makeInstanceHost({ data }), client =>
    client.watch({}).pipe(
      Stream.tap(() =>
        Effect.sync(() =>
          writeFileSync(record, readFileSync(record, 'utf8').replace('"status":"done"', '"status":"running"'))
        )
      ),
      Stream.take(2),
      Stream.runCollect
    )
  );
  expect(seen.map(runs => runs.map(run => run.status))).toEqual([['done'], ['running']]);
});
