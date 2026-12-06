import { Cache, Effect, Layer } from 'effect';
import { expect, it } from 'vitest';
import type { RequestHost } from '../src/define.ts';
import { makeSubjectHandlers } from '../src/plugins/subjects.ts';
import { readBaseGain } from '../src/run/pull/follow.ts';
import { Sandbox } from '../src/sandbox.ts';
import { readNeededSubjects, Subjects, TrackerError } from '../src/subjects.ts';
import type { Checkout } from '../src/types.ts';

const issue = (number: number, body: string, pull = false) => ({
  number,
  title: `Subject ${number}`,
  body,
  state: 'closed' as const,
  labels: [],
  author: 'morgan',
  url: `https://example.com/${number}`,
  events: [],
  ...(pull && { pull: { branch: 'b', base: 'main', head: 'h' } }),
});
const handlers = makeSubjectHandlers({});
const work = { dir: '/w', base: 'b1', git: { GIT_DIR: '/w', GIT_WORK_TREE: '/w' }, input: '/in' } as Checkout;
const makeSandbox = (log: string) =>
  Layer.succeed(Sandbox, { readLog: () => Effect.succeed(log), readDiff: () => Effect.succeed('') } as never);
const sandbox = makeSandbox('fix (#21)\nfeat (#22)');
const sendToHandlers = ((request: { _tag: string }, payload: unknown, subject: unknown) =>
  Effect.promise(() => handlers[request._tag]!.hook(payload, { subject } as RequestHost))) as never;

it('reads each referenced subject once through the engine read cache over two renders, leaving out a failed read', async () => {
  const raw: number[] = [];
  const rendered = await Effect.runPromise(
    Effect.gen(function* () {
      const cache = yield* Cache.make({
        lookup: (n: number) => {
          raw.push(n);
          return n === 22
            ? Effect.fail(new TrackerError({ message: 'gone' }))
            : Effect.succeed(n === 21 ? issue(21, 'Closes #20', true) : issue(n, 'Kept.'));
        },
        capacity: 100,
      });
      const subjects = Subjects.of({
        tracker: { plugin: 'memo' },
        handles: () => true,
        send: sendToHandlers,
        read: subject => Cache.get(cache, Number(subject.id)),
        find: () => Effect.die('unused'),
      });
      const render = readBaseGain({ plugin: 'memo', id: '7' }, work, 'main', 'a'.repeat(40), 'b'.repeat(40)).pipe(
        Effect.provideService(Subjects, subjects)
      );
      return [yield* render, yield* render];
    }).pipe(Effect.provide(sandbox))
  );
  expect(raw).toEqual([21, 22, 20]);
  expect(rendered[0]).toBe(rendered[1]);
  expect(rendered[0]).toContain('### #21 Subject 21 (pull request)');
  expect(rendered[0]).toContain('### #20 Subject 20 (issue)');
  expect(rendered[0]).not.toContain('#22 Subject');
});

it.each([
  ['#0', '0'],
  ['an unsafe integer', '9007199254740992'],
  ['a number past infinity', '9'.repeat(310)],
])('leaves out %s in the log and in a closing line instead of asking for it', async (_, n) => {
  const raw: number[] = [];
  const gain = await Effect.runPromise(
    readBaseGain({ plugin: 'memo', id: '7' }, work, 'main', 'a'.repeat(40), 'b'.repeat(40)).pipe(
      Effect.provideService(
        Subjects,
        Subjects.of({
          tracker: { plugin: 'memo' },
          handles: () => true,
          send: sendToHandlers,
          read: subject => {
            raw.push(Number(subject.id));
            return Effect.succeed(issue(21, `Closes #${n}`, true));
          },
          find: () => Effect.die('unused'),
        })
      ),
      Effect.provide(makeSandbox(`fix (#${n})\nfeat (#21)`))
    )
  );
  expect(raw).toEqual([21]);
  expect(gain).toContain('### #21 Subject 21 (pull request)');
});

it.each([
  ['finishes on an empty need list', [[], []], { held: 'done' }],
  ['asks once for a repeated number', [[3, 3], [3], []], 'the plugin asked again for #3, which it was given'],
])('%s', async (_, needs, expected) => {
  const raw: number[] = [];
  let asked = 0;
  const answer = await Effect.runPromise(
    readNeededSubjects(() => {
      const need = needs[asked++];
      if (asked > 5) return Effect.die('looped');
      return Effect.succeed(need?.length ? { held: 'more', need } : { held: 'done', need: need ?? [] });
    }).pipe(
      Effect.map(a => ({ held: a.held })),
      Effect.catchTag('TrackerError', e => Effect.succeed(e.message)),
      Effect.provideService(
        Subjects,
        Subjects.of({
          tracker: { plugin: 'memo' },
          handles: () => true,
          send: sendToHandlers,
          read: subject => {
            raw.push(Number(subject.id));
            return Effect.succeed(issue(Number(subject.id), ''));
          },
          find: () => Effect.die('unused'),
        })
      )
    )
  );
  expect([answer, raw]).toEqual([expected, needs.length > 2 ? [3] : []]);
});
