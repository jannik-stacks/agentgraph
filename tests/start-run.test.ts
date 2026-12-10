import { Effect, Layer } from 'effect';
import { expect, it } from 'vitest';
import { Store, fileStore, startRun, StoreError } from '../src/store.ts';
import type { Graph } from '../src/folder.ts';
import { begin, type Workflow } from '../src/workflow.ts';
import { startWorkflowRun } from '../src/run/start.ts';
import { tmp, makeIssueSubject } from './kit.ts';
import { Subjects } from '../src/subjects.ts';
import { readPlugins } from '../src/plugin.ts';
import { makeGraphDefinition } from '../src/folder.ts';

const w = {
  name: 'issue',
  steps: [{ name: 'code', does: { agent: 'coder' }, checks: [], tries: 1 }],
} as unknown as Workflow;
const run = begin(w, { id: 'issue-1-1', subject: makeIssueSubject(1), started: '2026-11-04T00:00:00.000Z' });

it('saves a new run once and finishes only the one it saves', async () => {
  const readied: string[] = [];
  const ready = (r: typeof run) => Effect.sync(() => (readied.push(r.id), { ...r, reason: 'ready' }));
  const [first, again, saved] = await Effect.runPromise(
    Effect.all([startRun(run, ready), startRun(run, ready), Effect.flatMap(Store, s => s.get(run.id))]).pipe(
      Effect.provide(fileStore(tmp('start-run')))
    )
  );
  expect({ first, again, saved, readied }).toEqual({
    first: { ...run, reason: 'ready' },
    again: undefined,
    saved: { ...run, reason: 'ready' },
    readied: [run.id],
  });
});

const graph = {
  workflows: { issue: w },
  registry: await readPlugins([]),
  harnesses: [],
  definition: makeGraphDefinition({ files: { 'settings.yaml': { text: '{}', executable: false } } }),
} as unknown as Graph;
const proposal = { kind: 'run', workflow: 'issue', issue: 1 } as const;
const failing = (dir: string) =>
  Layer.effect(
    Store,
    Effect.map(Store, s => ({
      ...s,
      lock: (id: string) => Effect.fail(new StoreError({ path: id, cause: new Error('disk full') })),
    }))
  ).pipe(Layer.provide(fileStore(dir)));
const taken = (dir: string, times: number) =>
  Layer.effect(
    Store,
    Effect.map(Store, s => {
      const seen: string[] = [];
      return {
        ...s,
        getRecord: (id: string) =>
          seen.push(id) <= times ? Effect.succeed({ ...run, id, parent: 'other' }) : s.getRecord(id),
      };
    })
  ).pipe(Layer.provide(fileStore(dir)));

it('starts nothing while another pass holds the id, and fails on a lock it cannot write', async () => {
  const [held, saved] = await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* Store;
      yield* store.lock(run.id);
      return [yield* startRun(run), yield* store.getRecord(run.id)] as const;
    }).pipe(Effect.scoped, Effect.provide(fileStore(tmp('start-run'))))
  );
  const broken = await Effect.runPromise(Effect.flip(startRun(run)).pipe(Effect.provide(failing(tmp('start-run')))));
  expect({ held, saved, broken: broken.message }).toEqual({
    held: undefined,
    saved: undefined,
    broken: 'issue-1-1: disk full',
  });
});

it.each([
  ['a fresh id', 1, 'parent'],
  ['nothing', 9, undefined],
])('starts a proposed run whose id another parent took under %s', async (_, times, by) => {
  const dir = tmp('start-run');
  const started = await Effect.runPromise(
    startWorkflowRun(graph, proposal, { parent: 'parent' }).pipe(
      Effect.provide(taken(dir, times)),
      Effect.provideService(Subjects, { tracker: { plugin: 'folder' } } as Subjects['Service'])
    )
  );
  const saved = await Effect.runPromise(Effect.flatMap(Store, s => s.list()).pipe(Effect.provide(fileStore(dir))));
  expect({ by: started?.parent, saved: saved.map(r => r.parent) }).toEqual({ by, saved: by ? [by] : [] });
});

it('records the listed tracker plugin as the subject of a proposed run', async () => {
  const started = await Effect.runPromise(
    startWorkflowRun(graph, proposal, { parent: 'parent' }).pipe(
      Effect.provide(fileStore(tmp('start-run'))),
      Effect.provideService(Subjects, { tracker: { plugin: 'my-folder' } } as Subjects['Service'])
    )
  );
  expect(started?.subject).toEqual({ plugin: 'my-folder', id: '1' });
});

it('leaves no accepted run when saving its input fails', async () => {
  const dir = tmp('start-before-save');
  const failure = new StoreError({ path: run.id, cause: new Error('input save failed') });
  const result = await Effect.runPromise(
    Effect.result(startRun(run, Effect.succeed, false, Effect.fail(failure))).pipe(Effect.provide(fileStore(dir)))
  );
  expect(result).toMatchObject({ failure: { message: expect.stringContaining('input save failed') } });
  expect(
    await Effect.runPromise(
      Effect.flatMap(Store, store => store.getRecord(run.id)).pipe(Effect.provide(fileStore(dir)))
    )
  ).toBeUndefined();
});
