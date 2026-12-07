import { Effect } from 'effect';
import { Store } from '../src/store.ts';
import { runInstruction } from '../src/run/instruction.ts';
import { syncIssue } from '../src/run/sync.ts';
import { makeCliCall, reply, start } from './fixtures.ts';
import { issue, small } from './tick-fixtures.ts';
import type { services } from './world.ts';

export const questionGraph = {
  ...small,
  workflows: {
    issue: {
      ...issue,
      on: { issues: { label: 'ready' } },
      steps: [{ ...issue.steps[0]!, does: { agent: 'reviewer' }, checks: [] }],
    },
  },
};

export const questionTurns = () => [[start('ask'), reply({ kind: 'ask', question: 'Which color?' })]];
export const resultTurns = () => [[start('deliver'), reply({ kind: 'comment', body: 'Selected blue.' })]];

export const answerAfterRestart = async (
  graph: typeof questionGraph,
  number: number,
  first: ReturnType<typeof services>,
  restart: () => ReturnType<typeof services>
) => {
  const runs = Effect.flatMap(Store, store => store.list());
  const waiting = await first.run(runs);

  const restarted = restart();
  const answer = makeCliCall('answer', { issue: number, input: { text: 'Use blue.' } });
  await restarted.run(runInstruction(graph, answer));
  await restarted.run(runInstruction(graph, answer));
  await restarted.run(syncIssue(graph, { issue: number, marked: true }));
  return { waiting, prompts: restarted.specs.map(spec => spec.prompt), settled: await restarted.run(runs) };
};
