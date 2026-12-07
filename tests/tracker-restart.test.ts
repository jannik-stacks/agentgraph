import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { makeFolderLayer } from '../examples/plugins/trackers/folder.ts';
import { writeTriggeringIssue } from '../examples/plugins/trackers/folder-cli.ts';
import { runInstruction } from '../src/run/instruction.ts';
import { syncIssue } from '../src/run/sync.ts';
import { Store } from '../src/store.ts';
import { readSubject } from '../src/subjects.ts';
import { makeCliCall, reply, start } from './fixtures.ts';
import { issue, small } from './tick-fixtures.ts';
import { bodies, services, syncWithStarts, world } from './world.ts';

const graph = {
  ...small,
  workflows: {
    issue: {
      ...issue,
      on: { issues: { label: 'ready' } },
      steps: [{ ...issue.steps[0]!, does: { agent: 'reviewer' }, checks: [] }],
    },
  },
};

it('delivers one folder result after the engine restarts at a human question', async () => {
  const where = world();
  const number = await writeTriggeringIssue(
    graph,
    makeFolderLayer(where.tracker, 'morgan'),
    'Choose a color',
    'morgan'
  );
  const first = services(where, [[start('ask'), reply({ kind: 'ask', question: 'Which color?' })]]);
  await syncWithStarts(where, first.run, graph, { issue: number, marked: true });
  const runs = Effect.flatMap(Store, store => store.list());
  expect(await first.run(runs)).toMatchObject([{ status: 'waiting', reason: 'Which color?' }]);

  const restarted = services(where, [[start('deliver'), reply({ kind: 'comment', body: 'Selected blue.' })]]);
  const answer = makeCliCall('answer', { issue: number, input: { text: 'Use blue.' } });
  await restarted.run(runInstruction(graph, answer));
  await restarted.run(runInstruction(graph, answer));
  await restarted.run(syncIssue(graph, { issue: number, marked: true }));
  expect(restarted.specs.map(spec => spec.prompt.includes('Use blue.'))).toEqual([true]);
  expect(await restarted.run(runs)).toMatchObject([{ status: 'done' }]);
  expect(bodies(await restarted.run(readSubject(number))).filter(body => body.includes('Selected blue.'))).toEqual([
    'Selected blue.',
  ]);
});
