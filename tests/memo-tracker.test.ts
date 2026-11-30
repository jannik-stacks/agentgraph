import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { makeInstanceHost, runLocalActions } from '../src/engine.ts';

import { harnesses, loadShippedGraph } from './fixtures.ts';
import { writeTriggeringIssue } from '../src/main.ts';
import { pickTracker } from '../src/services.ts';
import type { Instance } from '../src/settings.ts';
import { Tracker } from '../src/tracker.ts';

it('starts, says and closes on a third tracker plugin that core does not know', async () => {
  const picked = await pickTracker('memo', {
    dir: join(import.meta.dirname, 'fixtures', 'memo-tracker'),
    fromRepo: false,
  });
  if ('problem' in picked) throw new Error(picked.problem);
  const setup = picked.tracker({ repo: 'o/r', studio: '', data: '/unused', env: {} });
  const writer = setup.writeAs!('morgan');
  const graph = await Effect.runPromise(
    loadShippedGraph(join(import.meta.dirname, '..', 'examples', 'sandbox'), harnesses)
  );
  const issue = await writeTriggeringIssue({ ...graph, trust: ['morgan'] }, writer, 'Fix it', 'morgan', 'issue');
  const data = mkdtempSync(join(tmpdir(), 'agentgraph-memo-'));
  const host = makeInstanceHost(
    { data },
    { ...setup, layer: writer },
    { instance: { data, owner: 'morgan' } as Instance, drive: async () => [] }
  );
  const closed = await Effect.runPromise(
    runLocalActions(host, client => Effect.andThen(client.say({ issue, text: 'go on' }), client.close({ issue })))
  );
  const [note] = await Effect.runPromise(
    Effect.provide(
      Tracker.use(t => t.issues()),
      writer
    )
  );
  expect([issue, closed, note]).toEqual([1, [1], expect.objectContaining({ author: 'morgan', state: 'closed' })]);
  expect((globalThis as { memoNotes?: { comments: string[] }[] }).memoNotes?.[0]?.comments).toEqual([
    expect.stringContaining('go on'),
  ]);
});
