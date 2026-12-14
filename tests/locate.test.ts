import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { fileStore, Store } from '../src/store.ts';
import { findLinkedRun } from '../src/plugins/github/locate.ts';
import { makeRun, tmp } from './kit.ts';
import { type Trace } from '../src/record.ts';

const pr = 'https://github.com/o/r/pull/23';
const run = (id: string, issue: number) =>
  makeRun({
    id,
    subject: { plugin: 'github', id: String(issue) },
    workflow: 'issue',
    step: 'review',
    status: 'done',
    started: '2026-10-16T00:00:00.000Z',
  });
const trace: Trace[] = [
  {
    at: '2026-10-19T15:40:00.000Z',
    step: 'implement',
    applied: {
      proposal: { kind: 'pull_request', branch: 'b', base: 'main', title: 't', body: 'b' },
      ok: true,
      url: pr,
    },
  },
  {
    at: '2026-10-19T15:43:05.403Z',
    step: 'review',
    applied: {
      proposal: { kind: 'comment', body: 'Looks right.', under: '1' },
      ok: true,
      url: `${pr}#discussion_r4315833405`,
      id: '4315833405',
    },
  },
  {
    at: '2026-10-19T15:50:00.000Z',
    step: 'review',
    applied: {
      proposal: { kind: 'comment', body: 'Status.' },
      ok: true,
      url: 'https://github.com/o/r/issues/2#issuecomment-62',
      id: '62',
      at: '2026-10-19T15:49:59.000Z',
    },
  },
  { at: '2026-10-19T15:51:00.000Z', step: 'review', applied: { proposal: { kind: 'react' }, ok: true, id: '99' } },
];

const find = (gh: string) => {
  const dir = tmp('locate');
  return Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* Store;
      yield* store.put(run('issue-2-1', 2));
      yield* store.trace('issue-2-1', ...trace);
      return yield* Effect.result(findLinkedRun({ gh }, store));
    }).pipe(Effect.provide(fileStore(dir)))
  );
};

describe('locate', () => {
  it('does not resolve a GitHub comment to a different source with the same comment id', async () => {
    const dir = tmp('locate-owners');
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* Store;
        yield* store.put({ ...run('foreign', 2), subject: { plugin: 'folder', id: '2' } });
        yield* store.trace('foreign', ...trace);
        return yield* findLinkedRun({ gh: `${pr}#discussion_r4315833405` }, store);
      }).pipe(Effect.provide(fileStore(dir)))
    );
    expect(result).toEqual({ issue: '23' });
  });
  it('finds the run write a comment link or id names, at the time its body was stamped when it was', async () => {
    const review = { run: 'issue-2-1', step: 'review', at: '2026-10-19T15:43:05.403Z' };
    expect(await find(`${pr}#discussion_r4315833405`)).toMatchObject({ success: review });
    expect(await find(`${pr}/files#r4315833405`)).toMatchObject({ success: review });
    expect(await find(' 4315833405 ')).toMatchObject({ success: review });
    expect(await find('https://github.com/o/r/issues/2#issuecomment-62')).toMatchObject({
      success: { run: 'issue-2-1', step: 'review', at: '2026-10-19T15:49:59.000Z' },
    });
  });

  it('names the issue for a pull request or issue link, or a comment no run wrote', async () => {
    expect(await find(pr)).toMatchObject({ success: { issue: '2' } });
    expect(await find('https://github.com/o/r/issues/5')).toMatchObject({ success: { issue: '5' } });
    expect(await find('https://github.com/o/r/issues/5#issuecomment-1')).toMatchObject({ success: { issue: '5' } });
  });

  it('finds nothing for an id no comment has, and refuses an empty query', async () => {
    expect(await find('99')).toMatchObject({ success: undefined });
    expect(await find('  ')).toMatchObject({ _tag: 'Failure', failure: { _tag: 'SchemaError' } });
  });
});
