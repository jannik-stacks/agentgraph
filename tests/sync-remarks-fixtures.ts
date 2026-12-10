import { join } from 'node:path';
import { Effect } from 'effect';
import { findSubjects, readSubject } from '../src/subjects.ts';
import { readFileSync } from 'node:fs';
import { begin as beginWorkflow } from '../src/workflow.ts';
import { Store } from '../src/store.ts';
import { type Event } from '../src/plugins/events.ts';
import { reply, start } from './fixtures.ts';
import { git, issuePath, writeIssueAt } from './kit.ts';
import { readPendingKeys as readPending, world, services, say, comment, syncWithStarts } from './world.ts';
import { merging, waiting } from './tick-fixtures.ts';

const begin: typeof beginWorkflow = (...args) => ({ ...beginWorkflow(...args), definition: merging.definition! });

const flow = merging.workflows.issue;

const { issue_comment: _heard, ...work } = flow.on;

const routed = {
  ...merging,
  workflows: {
    issue: { ...flow, on: { ...work, issues: { label: 'agent:ready' } } },
    router: { ...flow, name: 'router', on: { issue_comment: {} }, steps: [flow.steps[0]!] },
  },
  agents: {
    ...merging.agents,
    implementor: { ...merging.agents.implementor!, tools: [...merging.agents.implementor!.tools, 'workflow.tell'] },
  },
};

const asked = 'the 0x prefixing has to be consistent across helpers';

const followUp = {
  kind: 'issue',
  relation: 'follow-up',
  title: 'Make 0x prefixing consistent',
  body: `${asked}\n\n## Done when\nEvery helper takes the same form.`,
};

const answer = { kind: 'comment', body: 'Filed a follow-up.' };

const inline = (body: string, at: string): Event => {
  const m = comment(8, 'morgan', true, body, at);
  return { ...m, comment: { ...m.comment!, id: `r-${at}`, path: 'hello.txt', line: 1 } };
};

const land = (where: ReturnType<typeof world>, at: string) => {
  writeIssueAt(
    issuePath(where.tracker, 8),
    '---\ntitle: Add hello\nstate: merged\nauthor: agentgraph[bot]\n---\n\nCloses #7\n'
  );
  say(where, { issue: 8, kind: 'merged', actor: 'morgan', trusted: true, at });
};

const setup = (...turns: Parameters<typeof services>[1]) => {
  const where = world();
  git(join(where.root, 'seed'), 'push', '-q', where.origin, 'main:agentgraph/7');
  return { where, ...services(where, turns.length ? turns : [[start('f'), reply(followUp, answer)]]) };
};

const readOutcome = (run: ReturnType<typeof services>['run']) =>
  run(
    Effect.gen(function* () {
      const stored = yield* Effect.flatMap(Store, s => s.get('run-7'));
      const runs = yield* Effect.flatMap(Store, s => s.list());
      const pull = yield* readSubject(8);
      const filed = (yield* findSubjects({ state: 'open' })).filter(t => t.labels.includes('follow-up'));
      return {
        status: stored?.status,
        runs: runs.map(r => r.id),
        replies: pull.events.flatMap(m => (m.actor === 'agentgraph[bot]' && m.comment ? [m.comment.body] : [])),
        filed: filed.map(t => t.title),
      };
    })
  );

const filedReply = (n: number) => [`${answer.body}\n\n#${n}`];

const ended = async (...turns: Parameters<typeof services>[1]) => {
  const set = setup(...turns);
  await set.run(waiting(set.where));
  land(set.where, '2026-10-16T00:00:25.000Z');
  await syncWithStarts(set.where, set.run, merging, { issue: 7, marked: true });
  return set;
};

const readPendingKeys = (where: ReturnType<typeof world>) => readPending(where.data, 'run-7');

const readBodies = (where: ReturnType<typeof world>, n: number) =>
  readComments(where, n).map(m => m.comment!.body.split('\n\n⁂')[0]!);

const failed = [{ type: 'end', final: '', ended: 'error', exit: 1 } as const];

const readComments = (where: ReturnType<typeof world>, n: number) =>
  readFileSync(issuePath(where.tracker, n, 'events.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map(l => JSON.parse(l) as Event)
    .filter(m => m.comment && m.actor === 'agentgraph[bot]');

export {
  begin as beginRemarkWorkflow,
  flow,
  routed,
  asked,
  followUp,
  answer,
  inline as makeInlineRemark,
  land as writeMergedRemark,
  setup as makeRemarkSetup,
  readOutcome as readRemarkOutcome,
  filedReply as makeFiledRemarkReply,
  ended as makeEndedRemarks,
  readPendingKeys as readRemarkPendingKeys,
  readBodies as readRemarkBodies,
  failed,
  readComments as readRemarkComments,
};
