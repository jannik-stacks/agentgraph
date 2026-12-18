import { rmSync } from 'node:fs';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { scanIssuesAndRunningRuns } from '../src/run/scan.ts';
import { Store } from '../src/store.ts';
import { begin } from '../src/workflow.ts';
import { issuePath, makeIssueSubject, writeIssueAt } from './kit.ts';
import { merging } from './tick-fixtures.ts';
import { services, world } from './world.ts';

const issues = 20;
const runsPerIssue = 3;

describe('an idle scan over many ended runs', () => {
  it('lists the store twice per looked issue and locks no ended run', async () => {
    const where = world();
    rmSync(issuePath(where.tracker, 7, 'events.jsonl'));
    const { run } = services(where, []);
    const flow = merging.workflows.issue;
    await run(
      Effect.flatMap(Store, store =>
        Effect.forEach(Array.from({ length: issues * runsPerIssue }), (_, k) => {
          const n = 7 + Math.floor(k / runsPerIssue);
          writeIssueAt(
            issuePath(where.tracker, n),
            `---\ntitle: Issue ${n}\nstate: open\nauthor: morgan\nlabels: []\n---\nBody.\n`
          );
          return store.put({
            ...begin(flow, {
              id: `run-${k}`,
              subject: makeIssueSubject(n),
              started: `2026-10-15T00:00:${String(k).padStart(2, '0')}.000Z`,
            }),
            step: 'merge',
            status: 'done',
            ended: '2026-10-15T01:00:00.000Z',
          });
        })
      )
    );
    const counts = { lists: 0, gets: 0, locks: 0 };
    const count =
      (key: keyof typeof counts) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.andThen(
          Effect.sync(() => counts[key]++),
          effect
        );
    const counting = (s: typeof Store.Service): typeof Store.Service => ({
      ...s,
      list: filter => count('lists')(s.list(filter)),
      listRecords: filter => count('lists')(s.listRecords(filter)),
      get: id => count('gets')(s.get(id)),
      lock: name => count('locks')(s.lock(name)),
    });
    await run(scanIssuesAndRunningRuns(merging));
    await run(scanIssuesAndRunningRuns(merging).pipe(Effect.updateService(Store, counting)));
    expect(counts).toEqual({ lists: 2 * issues + 2, gets: 0, locks: 0 });
  }, 120_000);
});
