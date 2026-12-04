import { readFileSync } from 'node:fs';
import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { compileTriggers } from '../src/folder.ts';
import type { Event } from '../src/event.ts';
import { type HookContext, makePluginFiles, readPlugins, type WatchInstance } from '../src/plugin.ts';
import { startClosedRuns } from '../src/plugins/closed.ts';
import { github } from '../src/plugins/github.ts';
import schedule from '../src/plugins/schedule.ts';
import { runInstruction } from '../src/run/instruction.ts';
import { runSteps } from '../src/run/steps.ts';
import { readSubject } from '../src/subjects.ts';
import { Store } from '../src/store.ts';
import { isOnSubject, type Run } from '../src/types.ts';
import { begin, type Problem } from '../src/workflow.ts';
import { makeCliCall, makeTestGraph, reply, start } from './fixtures.ts';
import { fakeCall, findStatus, issuePath, makeIssueSubject, tmp, writeIssueAt } from './kit.ts';
import { bodies, closing, say, services, takeIntake, world } from './world.ts';

const small = makeTestGraph('graph');
const pass = (engine: HookContext['call'], i: WatchInstance, events: Event[], since = '2026-10-16T00:00:00.000Z') =>
  startClosedRuns(engine, i, { since, read: async () => events, self: async () => 'agentgraph[bot]' });
const { branch: _branch, ...unbranched } = small.workflows.issue!;
const retro = {
  ...unbranched,
  name: 'retro',
  on: { closed: {} },
  steps: unbranched.steps.map(s => ({ ...s, checks: [] })),
};
const graph = { ...small, workflows: { issue: small.workflows.issue!, retro } };

it('starts a closed workflow from the tracker intake, as loop --once and the foreground run it', async () => {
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
  await takeIntake(where, run, graph);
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
    listRuns: ({ subject }: { subject?: string }) =>
      run(Effect.flatMap(Store, s => s.list({ subject: makeIssueSubject(Number(subject)) }))),
    startRun: async ({ workflow, subject, text }: { workflow: string; subject: string; text?: string }) => {
      const call = makeCliCall('start', { workflow, issue: Number(subject), input: { text: text! } });
      const [made] = (await run(runInstruction(graph, call))).filter(isOnSubject);
      started.push(made!);
      return made!;
    },
  });
  const instance: WatchInstance = {
    name: 'a',
    repo: 'acme/app',
    every: 5,
    on: { issue: {}, retro: { closed: {} } },
    files: makePluginFiles(tmp('closed'), 'github'),
    readEvents: async () => [],
  };
  await pass(engine, instance, [shut]);
  expect(started).toEqual([]);
  await run(Effect.flatMap(Store, s => s.put({ ...work, status: 'done', ended: '2026-10-16T00:00:03.000Z' })));
  await pass(engine, instance, [shut]);
  await pass(engine, instance, [shut]);
  expect(started.map(r => [r.workflow, r.subject.id])).toEqual([['retro', '7']]);
  const before = bodies(await run(readSubject(7)));
  const ended = await run(runSteps(retro, started[0]!, graph));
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

const makeClosedEngine = (runs: Record<string, Run[]>, failures = 0, files?: WatchInstance['files']) => {
  const started: string[] = [];
  const saved: (string | undefined)[] = [];
  let fail = failures;
  const engine = fakeCall({
    listRuns: async ({ instance, subject }: { instance?: string; subject?: string }) =>
      Object.entries(runs).flatMap(([name, all]) =>
        (instance ?? name) === name ? all.filter(r => r.subject.id === subject) : []
      ),
    startRun: async ({ instance, workflow, subject }: { instance: string; workflow: string; subject: string }) => {
      if (files) saved.push(await files.read('closed.json'));
      if (fail-- > 0) throw new Error('busy');
      const id = `retro-${started.length}`;
      const made = begin(retro, {
        id,
        subject: makeIssueSubject(Number(subject)),
        started: '2026-10-16T00:00:03.500Z',
      });
      runs[instance]!.push({ ...made, status: 'done' });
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
const watched = (name = 'a'): WatchInstance => ({
  name,
  repo: 'acme/app',
  every: 5,
  on: { issue: {}, retro: { closed: {} } },
  files: makePluginFiles(tmp(`closed-${name}`), 'github'),
  readEvents: async () => [],
});

it('starts nothing on a close whose worked run belongs to another instance', async () => {
  const { engine, started } = makeClosedEngine({ a: [], b: [worked('2026-10-16T00:00:01.000Z')] });
  await pass(engine, watched(), [closing(7, '2026-10-16T00:00:03.000Z')]);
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
  const { engine, saved } = makeClosedEngine({ a: [worked('2026-10-16T00:00:01.000Z')] }, 0, i.files);
  await pass(engine, i, [closing(7, '2026-10-16T00:00:03.000Z')]);
  expect(saved[1]).toContain('retro');
});

it('forgets a finished close once the poller can no longer replay it', async () => {
  const { engine, started } = makeClosedEngine({ a: [worked('2026-10-16T00:00:01.000Z')] });
  const i = watched();
  const close = closing(7, '2026-10-16T00:00:03.000Z');
  await pass(engine, i, [close]);
  await pass(engine, i, [], '2026-10-16T00:00:02.000Z');
  const kept = await i.files.read('closed.json');
  await pass(engine, i, [], '2026-10-16T00:00:04.000Z');
  expect([started.length, kept?.includes(close.id), await i.files.read('closed.json')]).toEqual([1, true, '{}']);
});
