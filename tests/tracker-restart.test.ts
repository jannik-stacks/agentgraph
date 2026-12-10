import { expect, it } from 'vitest';
import { Effect } from 'effect';
import { makeFolderLayer } from '../examples/plugins/trackers/folder.ts';
import { writeTriggeringIssue } from '../examples/plugins/trackers/folder-cli.ts';
import { readSubject } from '../src/subjects.ts';
import { Store } from '../src/store.ts';
import { begin } from '../src/workflow.ts';
import {
  answerAfterRestart,
  questionGraph as graph,
  questionTurns,
  replayLostReceipt,
  resultTurns,
} from './tracker-restart-fixtures.ts';
import { bodies, services, syncWithStarts, world } from './world.ts';
import { makeIssueSubject } from './kit.ts';

it('delivers one folder result after the engine restarts at a human question', async () => {
  const where = world();
  const number = await writeTriggeringIssue(
    graph,
    makeFolderLayer(where.tracker, 'morgan'),
    'Choose a color',
    'morgan'
  );
  const first = services(where, questionTurns());
  await syncWithStarts(where, first.run, graph, { issue: number, marked: true });
  const { waiting, prompts, settled } = await answerAfterRestart(graph, number, first, () =>
    services(where, resultTurns())
  );
  expect(waiting).toMatchObject([{ status: 'waiting', reason: 'Which color?' }]);
  expect(prompts).toEqual([expect.stringContaining('Use blue.')]);
  expect(settled).toMatchObject([{ status: 'done' }]);
  expect(bodies(await first.run(readSubject(number))).filter(body => body.includes('Selected blue.'))).toEqual([
    'Selected blue.',
  ]);
});

it('recovers one folder post after the engine restarts without its receipt', async () => {
  const where = world();
  const number = await writeTriggeringIssue(
    graph,
    makeFolderLayer(where.tracker, 'morgan'),
    'Choose a color',
    'morgan'
  );
  const first = services(where, []);
  const started = '2026-10-16T00:00:01.000Z';
  const ended = {
    ...begin(graph.workflows.issue, { id: 'run-receipt', subject: makeIssueSubject(number), started }),
    status: 'done' as const,
    ended: started,
  };
  await first.run(Effect.flatMap(Store, store => store.put(ended)));
  const saved = await first.run(Effect.flatMap(Store, store => store.get(ended.id)));
  const replay = await replayLostReceipt(saved!, number, first, () => services(where, []));
  expect(replay.before.some(a => a.operation === replay.operation)).toBe(false);
  expect(replay.replayed).toMatchObject({ ok: true, id: replay.posted.id, issue: number, operation: replay.operation });
  expect(replay.receipts.filter(a => a.operation === replay.operation)).toEqual([replay.replayed]);
  expect(bodies(await first.run(readSubject(number))).filter(body => body.includes('Recovered reply.'))).toEqual([
    'Recovered reply.',
  ]);
});
