import { expect, it } from 'vitest';
import { makeFolderLayer } from '../examples/plugins/trackers/folder.ts';
import { writeTriggeringIssue } from '../examples/plugins/trackers/folder-cli.ts';
import { readSubject } from '../src/subjects.ts';
import {
  answerAfterRestart,
  questionGraph as graph,
  questionTurns,
  replayLostReceipt,
  resultTurns,
} from './tracker-restart-fixtures.ts';
import { bodies, services, syncWithStarts, world } from './world.ts';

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
  const replay = await replayLostReceipt(settled[0]!, number, first, () => services(where, []));
  expect(replay.before.some(a => a.operation === replay.operation)).toBe(false);
  expect(replay.replayed).toMatchObject({ ok: true, id: replay.posted.id, issue: number, operation: replay.operation });
  expect(replay.receipts.filter(a => a.operation === replay.operation)).toEqual([replay.replayed]);
  expect(bodies(await first.run(readSubject(number))).filter(body => body.includes('Recovered reply.'))).toEqual([
    'Recovered reply.',
  ]);
});
