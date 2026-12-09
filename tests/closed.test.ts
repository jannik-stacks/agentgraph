import type { Subject } from '../src/event.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { compileTriggers } from '../src/folder.ts';
import type { Event } from '../src/plugins/events.ts';
import { type RequestHost, readPlugins, Refused } from '../src/plugin.ts';
import { startOnClose } from '../src/plugins/closed.ts';
import { github } from '../src/plugins/github.ts';
import schedule from '../src/plugins/schedule.ts';
import { runInstruction } from '../src/run/instruction.ts';
import { readSubject } from '../src/subjects.ts';
import { Store } from '../src/store.ts';
import { isOnSubject, type Run } from '../src/record.ts';
import { begin, type Problem } from '../src/workflow.ts';
import { makeCliCall, makeTestGraph, reply, start } from './fixtures.ts';
import { fakeCall, findStatus, issuePath, makeIssueSubject, tmp, writeIssueAt } from './kit.ts';
import { bodies, closing, say, services, takeStarts, world, driveStored } from './world.ts';

const small = makeTestGraph('graph');
type Watched = { name: string; on: Record<string, Record<string, unknown>>; dir: string; tracker?: { plugin: string } };
const pass = (engine: RequestHost['call'], i: Watched, events: Event[], since = '2026-10-16T00:00:00.000Z') =>
  startOnClose(engine, i, events, { dir: i.dir, since, self: async () => 'agentgraph[bot]' });
const readTaken = (i: Watched) => JSON.parse(readFileSync(join(i.dir, 'closed', 'taken.json'), 'utf8'));
const { branch: _branch, ...unbranched } = small.workflows.issue!;
const retro = {
  ...unbranched,
  name: 'retro',
  on: { closed: {} },
  steps: unbranched.steps.map(s => ({ ...s, checks: [] })),
};
const graph = { ...small, workflows: { issue: small.workflows.issue!, retro } };

it('starts a closed workflow from the tracker start pass, as loop --once and the foreground run it', async () => {
  const where = world();
  writeIssueAt(
    issuePath(where.tracker, 7),
    '---\ntitle: Add a greeting\nstate: closed\nauthor: morgan\nlabels: []\n---\n\nAdd hello.txt.\n'
  );
  say(where, closing(7, '2026-10-16T00:00:03.000Z'));
  const { run } = services(where, []);
  const work = begin(small.workflows.issue!, {
    id: 'run-7',
    subject: makeIssueSubject(7),
    started: '2026-10-16T00:00:01.000Z',
  });
  await run(Effect.flatMap(Store, s => s.put({ ...work, status: 'done', ended: '2026-10-16T00:00:02.000Z' })));
  await takeStarts(where, run, graph);
  const runs = await run(Effect.flatMap(Store, s => s.list({ subject: makeIssueSubject(7) })));
  expect(runs.map(r => r.workflow).toSorted()).toEqual(['issue', 'retro']);
});

it('starts a closed workflow once on the issue after its run ends', async () => {
  const where = world();
  writeIssueAt(
    issuePath(where.tracker, 7),
    '---\ntitle: Add a greeting\nstate: closed\nauthor: morgan\nlabels: []\n---\n\nAdd hello.txt.\n'
  );
  const shut = closing(7, '2026-10-16T00:00:03.000Z');
  say(where, shut);
  const { run, specs } = services(where, [[start('r'), reply()]]);
  const work: Run = {
    ...begin(small.workflows.issue!, {
      id: 'run-7',
      subject: makeIssueSubject(7),
      started: '2026-10-16T00:00:01.000Z',
    }),
    status: 'waiting',
  };
  await run(Effect.flatMap(Store, s => s.put(work)));
  const started: Run[] = [];
  const engine = fakeCall({
    listRuns: ({ subject }: { subject?: Subject }) =>
      run(Effect.flatMap(Store, s => s.list({ subject: makeIssueSubject(Number(subject?.id)) }))),
    startRun: async ({ workflow, subject, text }: { workflow: string; subject: string; text?: string }) => {
      const call = makeCliCall('start', { workflow, issue: Number(subject), input: { text: text! } });
      const [made] = (await run(runInstruction(graph, call))).filter(isOnSubject);
      started.push(made!);
      return made!;
    },
  });
  const instance: Watched = {
    name: 'a',
    on: { issue: {}, retro: { closed: {} } },
    dir: tmp('closed'),
    tracker: { plugin: 'folder' },
  };
  await pass(engine, instance, [shut]);
  expect(started).toEqual([]);
  await run(Effect.flatMap(Store, s => s.put({ ...work, status: 'done', ended: '2026-10-16T00:00:03.000Z' })));
  await pass(engine, instance, [shut]);
  await pass(engine, instance, [shut]);
  expect(started.map(r => [r.workflow, r.subject.id])).toEqual([['retro', '7']]);
  const before = bodies(await run(readSubject(7)));
  const ended = await run(driveStored(retro, started[0]!, graph));
  expect(ended.status).toBe('done');
  expect(specs[0]!.prompt).toContain('#7 closed. Run run-7 of issue ended done.');
  expect([bodies(await run(readSubject(7))), findStatus(where.tracker, 7)]).toEqual([before, 'done']);
  expect(readFileSync(issuePath(where.tracker, 7), 'utf8')).toContain('labels: []');
});

it('loads a workflow that starts on a closed issue and on a schedule, and refuses on: feedback', async () => {
  const registry = await readPlugins([github(), schedule]);
  const problems: Problem[] = [];
  const workflows = {
    retro: { ...retro, on: { closed: null, schedule: { every: '48h', issue: 7 } } },
    old: { ...retro, name: 'old', path: 'workflows/old.md', on: { feedback: null } },
  };
  compileTriggers(workflows, registry.triggers, problems);
  expect([workflows.retro.on, problems.map(p => p.message)]).toEqual([
    { closed: {}, schedule: { every: '48h', issue: 7 } },
    ['on.feedback: no listed plugin claims feedback'],
  ]);
});

const makeClosedEngine = (runs: Record<string, Run[]>, failures = 0, dir?: string) => {
  const started: string[] = [];
  const saved: unknown[] = [];
  let fail = failures;
  const engine = fakeCall({
    listRuns: async ({ instance, subject }: { instance?: string; subject?: Subject }) =>
      Object.entries(runs).flatMap(([name, all]) =>
        (instance ?? name) === name
          ? all.filter(r => r.subject.id === subject?.id && r.subject.plugin === subject?.plugin)
          : []
      ),
    startRun: async ({ instance, workflow, subject }: { instance: string; workflow: string; subject: string }) => {
      if (dir) saved.push(JSON.parse(readFileSync(join(dir, 'closed', 'taken.json'), 'utf8')));
      if (fail-- > 0) throw new Refused({ reason: 'busy' });
      const id = `retro-${started.length}`;
      const made = begin(retro, { id, subject: makeIssueSubject(Number(subject)), started: new Date().toISOString() });
      runs[instance]!.push({ ...made, workflow, status: 'done' });
      started.push(`${instance} ${workflow} #${subject}`);
      return made;
    },
  });
  return { engine, started, saved };
};
const worked = (started: string): Run => ({
  ...begin(small.workflows.issue!, { id: `work-${started}`, subject: makeIssueSubject(7), started }),
  status: 'done',
});
const watched = (name = 'a'): Watched => ({
  name,
  on: { issue: {}, retro: { closed: {} } },
  dir: tmp(`closed-${name}`),
  tracker: { plugin: 'folder' },
});

it('starts nothing on a close whose worked run belongs to another instance', async () => {
  const { engine, started } = makeClosedEngine({ a: [], b: [worked('2026-10-16T00:00:01.000Z')] });
  await pass(engine, watched(), [closing(7, '2026-10-16T00:00:03.000Z')]);
  expect(started).toEqual([]);
});

it('does not start a close workflow from another source owner', async () => {
  const foreign = { ...worked('2026-10-16T00:00:01.000Z'), subject: { plugin: 'other', id: '7' } };
  const { engine, started } = makeClosedEngine({ a: [foreign] });
  await pass(engine, watched(), [closing(7, '2026-10-16T00:00:03.000Z')]);
  expect(started).toEqual([]);
});

it('does not let another source owner block a close workflow', async () => {
  const foreign = {
    ...worked('2026-10-16T00:00:01.000Z'),
    id: 'foreign',
    subject: { plugin: 'other', id: '7' },
    status: 'running' as const,
  };
  const { engine, started } = makeClosedEngine({ a: [worked('2026-10-16T00:00:01.000Z'), foreign] });
  await pass(engine, watched(), [closing(7, '2026-10-16T00:00:03.000Z')]);
  expect(started).toEqual(['a retro #7']);
});

it('does not inspect or start a close workflow without a configured source owner', async () => {
  const { engine, started } = makeClosedEngine({ a: [worked('2026-10-16T00:00:01.000Z')] });
  const { tracker: _tracker, ...unknown } = watched();
  await pass(engine, unknown, [closing(7, '2026-10-16T00:00:03.000Z')]);
  expect(started).toEqual([]);
});

it('starts on a close by its own identity and on no other untrusted close', async () => {
  const { engine, started } = makeClosedEngine({ a: [worked('2026-10-16T00:00:01.000Z')] });
  const close = (actor: string) => ({
    ...closing(7, '2026-10-16T00:00:03.000Z'),
    id: actor,
    actor,
    bot: true,
    trusted: false,
  });
  await pass(engine, watched(), [close('other[bot]'), close('agentgraph[bot]')]);
  expect(started).toEqual(['a retro #7']);
});

it('starts once per close and workflow, whatever runs started after it', async () => {
  const { engine, started } = makeClosedEngine({
    a: [
      worked('2026-10-16T00:00:01.000Z'),
      { ...worked('2026-10-16T00:00:04.000Z'), workflow: 'retro', id: 'scheduled' },
    ],
  });
  const i = watched();
  const first = closing(7, '2026-10-16T00:00:03Z');
  const second = closing(7, '2026-10-16T00:00:05.000Z');
  const counts = [];
  for (const events of [[first], [first], [first, second]]) {
    await pass(engine, i, events);
    counts.push(started.length);
  }
  expect(counts).toEqual([1, 1, 2]);
});

it('starts a workflow on the close of an issue it worked on, and a close-only workflow never on its own run', async () => {
  const both = { ...watched(), on: { issue: {}, retro: { closed: {} }, fix: { issues: {}, closed: {} } } };
  const own = makeClosedEngine({ a: [{ ...worked('2026-10-16T00:00:01.000Z'), workflow: 'fix' }] });
  await pass(own.engine, both, [closing(7, '2026-10-16T00:00:03.000Z')]);
  const alone = makeClosedEngine({ a: [{ ...worked('2026-10-16T00:00:01.000Z'), workflow: 'retro' }] });
  await pass(alone.engine, watched('c'), [closing(7, '2026-10-16T00:00:03.000Z')]);
  expect([own.started, alone.started]).toEqual([['a retro #7', 'a fix #7'], []]);
});

it('keeps a close whose start failed and starts it on the next pass', async () => {
  const { engine, started } = makeClosedEngine({ a: [worked('2026-10-16T00:00:01.000Z')] }, 1);
  const i = watched();
  await pass(engine, i, [closing(7, '2026-10-16T00:00:03.000Z')]);
  await pass(engine, i, []);
  expect(started).toEqual(['a retro #7']);
});

it('records each start before the next one, so a crash in between starts nothing twice', async () => {
  const i = { ...watched(), on: { issue: {}, retro: { closed: {} }, notes: { closed: {} } } };
  const { engine, saved } = makeClosedEngine({ a: [worked('2026-10-16T00:00:01.000Z')] }, 0, i.dir);
  await pass(engine, i, [closing(7, '2026-10-16T00:00:03.000Z')]);
  expect(Object.values((saved[1] as { taken: Record<string, { run?: string }> }).taken)[0]!.run).toBe('retro-0');
});

it('starts nothing again when a start went through but its answer was lost', async () => {
  const runs = { a: [worked('2026-10-16T00:00:01.000Z')] };
  const { engine, started } = makeClosedEngine(runs);
  const lost: RequestHost['call'] = (async (request: never, input: never) => {
    const made = await engine(request, input);
    if ((request as { _tag: string })._tag === 'run.start') throw new Error('the connection closed');
    return made;
  }) as never;
  const i = watched();
  const close = closing(7, '2026-10-16T00:00:03.000Z');
  await expect(pass(lost, i, [close])).rejects.toThrow('the connection closed');
  await pass(engine, i, [close]);
  await pass(engine, i, []);
  expect([started, Object.values(readTaken(i).taken).map(t => (t as { run?: string }).run)]).toEqual([
    ['a retro #7'],
    ['retro-0'],
  ]);
});

it('forgets a finished close once the poller can no longer replay it', async () => {
  const { engine, started } = makeClosedEngine({ a: [worked('2026-10-16T00:00:01.000Z')] });
  const i = watched();
  const close = closing(7, '2026-10-16T00:00:03.000Z');
  await pass(engine, i, [close]);
  await pass(engine, i, [], '2026-10-16T00:00:02.000Z');
  const kept = Object.keys(readTaken(i).taken);
  await pass(engine, i, [], '2026-10-16T00:00:04.000Z');
  expect([started.length, kept, readTaken(i).taken]).toEqual([1, [`${close.id}/retro`], {}]);
});
