import { Effect } from 'effect';
import { Store } from '../src/store.ts';
import { runInstruction } from '../src/run/instruction.ts';
import { syncIssue } from '../src/run/sync.ts';
import { readApplied, writeOnce } from '../src/run/settle.ts';
import { currentRunLinkRef, writeSubject } from '../src/subjects.ts';
import type { Run } from '../src/record.ts';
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

export const replayLostReceipt = async (
  run: Run,
  number: number,
  first: ReturnType<typeof services>,
  restart: () => ReturnType<typeof services>
) => {
  const operation = 'receipt-replay';
  const proposal = { kind: 'comment', body: 'Recovered reply.' } as const;
  const link = { run: run.id, step: run.step, operation };
  const posted = await first.run(writeSubject(number, proposal).pipe(Effect.provideService(currentRunLinkRef, link)));
  const before = await first.run(readApplied(run));
  const restarted = restart();
  const replayed = await restarted.run(
    writeOnce(run, number, operation, writeSubject(number, proposal)).pipe(
      Effect.provideService(currentRunLinkRef, link)
    )
  );
  return { posted, before, replayed, receipts: await restarted.run(readApplied(run)), operation };
};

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
