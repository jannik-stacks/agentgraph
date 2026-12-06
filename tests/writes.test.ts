import { Effect, Layer, Schema } from 'effect';
import { expect, test } from 'vitest';
import { makeFolderLayer } from '../examples/plugins/trackers/folder.ts';
import type { Rpc } from 'effect/rpc';
import type { Applied } from '../src/event.ts';
import type { Proposal } from '../src/plugins/proposal.ts';
import { readSubject, SettleSubject, Subjects, TrackerError, writeSubject } from '../src/subjects.ts';
import { getOperationKey, readApplied, useRunLink, writeOnce, writeProposals, writeRun } from '../src/run/settle.ts';
import { Frozen, type Run } from '../src/record.ts';
import { type Checkout } from '../src/types.ts';
import { transition } from '../src/workflow.ts';
import { fileStore, Store } from '../src/store.ts';
import { bodies, fresh, graph, w, world } from './world.ts';
import { findStatus } from './kit.ts';

test('a retry after a crash between the post and its receipt posts once', async () => {
  const where = world();
  const run = fresh();
  const question = { kind: 'comment', body: 'Which greeting?' } as const;
  const key = getOperationKey(run, 7, question, 'question');
  const ask = writeOnce(run, 7, key, writeSubject(7, question)).pipe(useRunLink(run));
  const store = fileStore(where.data);
  const crashing = Layer.effect(
    Store,
    Effect.map(Store, s => ({ ...s, trace: () => Effect.die(new Error('crash before the receipt')) }))
  ).pipe(Layer.provide(store));
  const tracker = makeFolderLayer(where.tracker);
  const exit = await Effect.runPromiseExit(ask.pipe(Effect.provide(Layer.merge(tracker, crashing))));
  expect(exit._tag).toBe('Failure');
  const applied = await Effect.runPromise(
    Effect.andThen(
      Effect.flatMap(Store, s => s.put(run)),
      ask
    ).pipe(Effect.provide(Layer.merge(tracker, store)))
  );
  expect(applied).toMatchObject({ ok: true, operation: key, issue: 7 });
  const issue = await Effect.runPromise(readSubject(7).pipe(Effect.provide(tracker)));
  expect(bodies(issue).filter(body => body.includes('Which greeting?'))).toHaveLength(1);
});

test('a replayed status of a waiting run posts its question once before the run is saved', async () => {
  const where = world();
  const running = fresh();
  const asked = transition(w, running, { kind: 'ask', question: 'Which greeting?' });
  expect(asked.status).toBe('waiting');
  const layer = Layer.merge(makeFolderLayer(where.tracker), fileStore(where.data));
  const issue = await Effect.runPromise(
    Effect.gen(function* () {
      yield* Effect.flatMap(Store, s => s.put(running));
      yield* writeRun(graph, asked);
      yield* writeRun(graph, asked);
      return yield* readSubject(7);
    }).pipe(Effect.provide(layer))
  );
  expect(bodies(issue).filter(body => body.includes('Which greeting?'))).toHaveLength(1);
});

test('a status goes to the tracker that holds the run subject, not the one selected now', async () => {
  const where = world();
  const switched = Layer.effect(
    Subjects,
    Effect.map(Subjects, s => ({ ...s, tracker: { ...s.tracker, plugin: 'other' } }))
  ).pipe(Layer.provide(makeFolderLayer(where.tracker)));
  await Effect.runPromise(writeRun(graph, fresh()).pipe(Effect.provide(Layer.merge(switched, fileStore(where.data)))));
  expect(findStatus(where.tracker, 7)).toBe('working');
});

const recordSettles = (published?: string) => {
  const settles: Rpc.Payload<typeof SettleSubject>[] = [];
  const send = (request: { _tag: string }, payload: never) => {
    if (request._tag !== SettleSubject._tag) {
      const { proposal } = payload as { proposal: Proposal };
      return Effect.succeed({ proposal, ok: true, ...(published && { checkout: { published } }) });
    }
    const settle = payload as Rpc.Payload<typeof SettleSubject>;
    settles.push(settle);
    return Effect.succeed({
      applied: settle.writes.map(
        (w): Applied =>
          settle.traced.find(a => a.operation === w.operation) ?? {
            proposal: w.proposal,
            ok: true,
            operation: w.operation,
          }
      ),
      start: [],
    });
  };
  const layer = Layer.succeed(Subjects, {
    tracker: { plugin: 'memo' },
    handles: () => true,
    send,
    read: () => Effect.die('unused'),
    find: () => Effect.die('unused'),
  } as never as Subjects['Service']);
  return { settles, layer };
};
const branched = (): Run => ({ ...fresh(), checkout: { branch: 'agentgraph/7', base: 'main' } });
const work = (): Checkout => ({ dir: '/w', base: 'b1', git: { GIT_DIR: '/w', GIT_WORK_TREE: '/w' }, input: '/in' });
const push: Proposal = { kind: 'push', branch: 'agentgraph/7', message: 'fix' };
const reply: Proposal = { kind: 'comment', body: 'Fixed.', under: 'r2' };
const done: Proposal = { kind: 'comment', body: 'Done.' };
const split = (proposals: readonly Proposal[]) =>
  [
    proposals.filter(p => p.kind === 'push'),
    proposals.flatMap(p => (p.kind === 'push' ? [] : [{ proposal: p }])),
  ] as const;
const land = (run: Run, proposals: Proposal[], published?: string) => {
  const where = world();
  const { settles, layer } = recordSettles(published);
  const ran = Effect.runPromise(
    Effect.andThen(
      Effect.flatMap(Store, s => s.put(run)),
      writeProposals(run, ...split(proposals), { work: work(), tree: 't1' })
    ).pipe(
      Effect.map(r => r.applied),
      Effect.provide(Layer.merge(layer, fileStore(where.data)))
    )
  );
  return { settles, ran, where };
};

test('a retried batch sends every write for placement and marks the ones that landed', async () => {
  const run = {
    ...branched(),
    replyTo: [
      { issue: 8, under: 'r1' },
      { issue: 8, under: 'r2' },
    ],
  };
  const first = land(run, [reply]);
  await first.ran;
  const traced = getOperationKey(run, 7, reply, 'land:0');
  const { settles, layer } = recordSettles();
  await Effect.runPromise(
    writeProposals(run, ...split([reply, done]), { work: work(), tree: 't1' }).pipe(
      Effect.provide(Layer.merge(layer, fileStore(first.where.data)))
    )
  );
  expect(
    settles[0]!.writes.map(w => [w.proposal, w.operation, settles[0]!.traced.some(a => a.operation === w.operation)])
  ).toEqual([
    [reply, traced, true],
    [done, getOperationKey(run, 7, done, 'land:1'), false],
  ]);
});

test('a write keeps the operation it had when pushes came first in the batch', async () => {
  const run = branched();
  const { settles, ran } = land(run, [push, done], 'p1');
  const applied = await ran;
  expect(applied[0]).toMatchObject({ operation: getOperationKey(run, 7, push, 'land:0', 't1') });
  expect(settles[0]!.writes[0]!.operation).toBe(getOperationKey(run, 7, done, 'land:1'));
});

test('the push receipt carries the head the push published, also when the push replays', async () => {
  const run = branched();
  const first = land(run, [push, done], 'p1');
  await first.ran;
  expect(first.settles[0]!.pushed).toEqual({ branch: 'agentgraph/7', base: 'main', published: 'p1', ok: true });
  const { settles, layer } = recordSettles();
  await Effect.runPromise(
    writeProposals(run, ...split([push, done]), { work: work(), tree: 't1' }).pipe(
      Effect.provide(Layer.merge(layer, fileStore(first.where.data)))
    )
  );
  expect(settles[0]!.pushed).toEqual({ branch: 'agentgraph/7', base: 'main', published: 'p1', ok: true });
});

test('a batch without a push publishes nothing to open a pull request from', async () => {
  const { settles, ran } = land(branched(), [done]);
  await ran;
  expect(settles[0]!.pushed).toEqual({ branch: 'agentgraph/7', base: 'main', ok: true });
});

test('a batch carries only the recorded outcomes of its own operations', async () => {
  const run = branched();
  const first = land(run, [done]);
  await first.ran;
  const { settles, layer } = recordSettles();
  await Effect.runPromise(
    writeProposals(run, ...split([reply]), { work: work(), tree: 't1' }).pipe(
      Effect.provide(Layer.merge(layer, fileStore(first.where.data)))
    )
  );
  expect(settles[0]!.traced).toEqual([]);
});

test('a settle that fails after a write landed traces that write before the error surfaces', async () => {
  const where = world();
  const run = branched();
  const send = (request: { _tag: string }, payload: never) => {
    const { writes } = payload as Rpc.Payload<typeof SettleSubject>;
    if (request._tag !== SettleSubject._tag) return Effect.die('unused');
    const { proposal, operation } = writes[0]!;
    return Effect.succeed({
      applied: [{ proposal, ok: true, issue: 7, operation }],
      start: [],
      error: new TrackerError({ message: 'tracker down' }),
    });
  };
  const layer = Layer.succeed(Subjects, { tracker: { plugin: 'memo' }, handles: () => true, send } as never);
  const issue = { kind: 'issue', relation: 'follow-up', title: 'Tidy', body: '## Done when\nTidy' } as const;
  const failed = await Effect.runPromise(
    Effect.andThen(
      Effect.flatMap(Store, s => s.put(run)),
      Effect.flip(writeProposals(run, [], [{ proposal: done }, { proposal: issue }], { work: work(), tree: 't1' }))
    ).pipe(Effect.provide(Layer.merge(layer, fileStore(where.data))))
  );
  const traced = await Effect.runPromise(readApplied(run).pipe(Effect.provide(fileStore(where.data))));
  expect(failed.message).toBe('tracker down');
  expect(traced).toEqual([{ proposal: done, ok: true, issue: 7, operation: getOperationKey(run, 7, done, 'land:0') }]);
});

test('a recorded frozen world lands its comment, pull request and label under the keys they had before', async () => {
  const run = branched();
  const pull: Proposal = { kind: 'pull_request', branch: 'agentgraph/7', base: 'main', title: 't', body: 'b' };
  const label: Proposal = { kind: 'label', add: ['x'] };
  const issue = { kind: 'issue', relation: 'follow-up', title: 'Tidy', body: '## Done when\nTidy' } as const;
  const recorded = Schema.decodeUnknownSync(Frozen)({
    drafts: [],
    world: {
      controls: [],
      pushes: [push],
      plan: [{ proposal: done, on: { issue: 8 } }, { proposal: pull }, { proposal: label }, { proposal: issue }],
    },
  });
  const { settles, layer } = recordSettles('p1');
  await Effect.runPromise(
    writeProposals(run, recorded.world.pushes, recorded.world.plan, { work: work(), tree: 't1' }).pipe(
      Effect.provide(Layer.merge(layer, fileStore(world().data)))
    )
  );
  const keys = settles[0]!.writes.map(w => w.operation);
  expect(keys.slice(0, 3)).toEqual([done, pull, label].map((p, i) => getOperationKey(run, 7, p, `land:${i + 1}`)));
  expect(keys[3]).toBe(getOperationKey(run, 7, issue, 'land:4'));
  expect(keys).toMatchInlineSnapshot(`
    [
      "dbead3e09570ff724f24a43022db3f03e673f6d2d55a6a6c85db3dd053b199d3",
      "daf7e831053af186ff32151f07bb3d2b65329d7c4d50278aa7acf3996669979a",
      "87e7dfe6232d706d048dbc1f3025f1e86fd85b65fe9e568e17e6d351c003457f",
      "225c0d4fdce0918430af39b5bec1f3bb959cbd8b7ff32a5b0a1f37b3cf41b9ff",
    ]
  `);
});

const asideIssueKeys = [
  'b3a4a57f750dec28489a1c576f040058cc959f6fc0af518bc10b96ec392bb904',
  'eff27ad45e5df1fcb8aa681de720845ca8956657fe3adaefcc5129d16fb4aeba',
  '9bcbf643f7af0fd59280896cfd10ec8ea49115026628a53ee62558032170af70',
] as const;

test('an aside lands its follow-up issues and replies under the keys they had before', async () => {
  const run = fresh();
  const on = { issue: 8, under: 'r2' };
  const yes: Proposal = { kind: 'comment', body: 'Yes.', under: '8:e2' };
  const issue = { kind: 'issue', relation: 'follow-up', title: 'Tidy', body: '## Done when\nTidy' } as const;
  const plan = [
    { proposal: yes, on, answers: '8:e2' },
    { proposal: issue, on, answers: '8:e2', operation: asideIssueKeys[0] },
    { proposal: { ...issue, title: 'More' }, on, answers: '8:e2', operation: asideIssueKeys[1] },
    { proposal: issue, answers: '7:c1', operation: asideIssueKeys[2] },
  ];
  const { settles, layer } = recordSettles();
  await Effect.runPromise(
    writeProposals(run, [], plan).pipe(Effect.provide(Layer.merge(layer, fileStore(world().data))))
  );
  const { writes, replies } = settles[0]!;
  expect([writes.map(w => w.operation), replies?.map(r => r.operation)]).toMatchInlineSnapshot(`
    [
      [
        "2d4b1231a4bd1b3f2455d85733a57fc103a768fd6e227aafdeabaed62160286c",
        "b3a4a57f750dec28489a1c576f040058cc959f6fc0af518bc10b96ec392bb904",
        "eff27ad45e5df1fcb8aa681de720845ca8956657fe3adaefcc5129d16fb4aeba",
        "9bcbf643f7af0fd59280896cfd10ec8ea49115026628a53ee62558032170af70",
      ],
      [
        "2d4b1231a4bd1b3f2455d85733a57fc103a768fd6e227aafdeabaed62160286c",
        "6de7c2617b29e67760771ac970db5780f9298f6be7ce2860f863866fac67279b",
      ],
    ]
  `);
});
