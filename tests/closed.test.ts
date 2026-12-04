import { readFileSync } from 'node:fs';
import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { compileTriggers } from '../src/folder.ts';
import { type Engine, makePluginFiles, readPlugins, type WatchInstance } from '../src/plugin.ts';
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
import { findStatus, issuePath, makeIssueSubject, tmp, writeIssueAt } from './kit.ts';
import { bodies, closing, say, services, world } from './world.ts';

const small = makeTestGraph('graph');
const { branch: _branch, ...unbranched } = small.workflows.issue!;
const retro = {
  ...unbranched,
  name: 'retro',
  on: { closed: {} },
  steps: unbranched.steps.map(s => ({ ...s, checks: [] })),
};
const graph = { ...small, workflows: { issue: small.workflows.issue!, retro } };

it('starts a closed workflow once on the issue after its run ends, and shows nothing on the closed issue', async () => {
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
  const engine = {
    listRuns: ({ subject }: { subject?: string }) =>
      run(Effect.flatMap(Store, s => s.list({ subject: makeIssueSubject(Number(subject)) }))),
    startRun: async ({ workflow, subject, text }: { workflow: string; subject: string; text?: string }) => {
      const call = makeCliCall('start', { workflow, issue: Number(subject), input: { text: text! } });
      const [made] = (await run(runInstruction(graph, call))).filter(isOnSubject);
      started.push(made!);
      return made!;
    },
  } as unknown as Engine;
  const instance: WatchInstance = {
    name: 'a',
    repo: 'acme/app',
    every: 5,
    on: { issue: {}, retro: { closed: {} } },
    files: makePluginFiles(tmp('closed'), 'github'),
    readEvents: async () => [],
  };
  await startClosedRuns(engine, instance, async () => [shut]);
  expect(started).toEqual([]);
  await run(Effect.flatMap(Store, s => s.put({ ...work, status: 'done', ended: '2026-10-16T00:00:03.000Z' })));
  await startClosedRuns(engine, instance, async () => [shut]);
  await startClosedRuns(engine, instance, async () => [shut]);
  expect(started.map(r => [r.workflow, r.subject.id])).toEqual([['retro', '7']]);
  const before = bodies(await run(readSubject(7)));
  const ended = await run(runSteps(retro, started[0]!, graph));
  expect(ended.status).toBe('done');
  expect(specs[0]!.prompt).toContain('#7 closed. Run run-7 of issue ended done.');
  expect([bodies(await run(readSubject(7))), findStatus(where.tracker, 7)]).toEqual([before, '']);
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
