import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { makeInstanceHost, runLocalActions } from '../src/engine.ts';

import { harnesses, loadShippedGraph } from './fixtures.ts';
import { writeTriggeringIssue } from '../examples/plugins/trackers/folder-cli.ts';
import { makeTrackerSetup, readConfiguredPlugins } from '../src/services.ts';
import { findSubjects } from '../src/subjects.ts';
import { writeClosedIssue } from '../src/plugins/pulls.ts';

it('starts, says and closes on a third tracker plugin that core does not know', async () => {
  const setup = await makeTrackerSetup(
    { repo: 'o/r', studio: '', data: '/unused', pluginEnv: {}, trackerDir: '' },
    await readConfiguredPlugins(join(import.meta.dirname, 'fixtures/memo-tracker/agentgraph.config.ts'))
  );
  const writer = setup.layer(undefined, 'morgan');
  const graph = await Effect.runPromise(
    loadShippedGraph(join(import.meta.dirname, '..', 'examples', 'sandbox'), harnesses)
  );
  const issue = await writeTriggeringIssue({ ...graph, trust: ['morgan'] }, writer, 'Fix it', 'morgan', 'issue');
  const data = mkdtempSync(join(tmpdir(), 'agentgraph-memo-'));
  const host = makeInstanceHost({ data }, { layer: writer }, { drive: async () => [] });
  await Effect.runPromise(runLocalActions(host, client => client.say({ issue, text: 'go on' })));
  const closed = await Effect.runPromise(Effect.provide(writeClosedIssue(data, issue), writer));
  const [note] = await Effect.runPromise(Effect.provide(findSubjects(), writer));
  expect([issue, closed, note]).toEqual([1, [1], expect.objectContaining({ author: 'morgan', state: 'closed' })]);
  expect((globalThis as { memoNotes?: { comments: string[] }[] }).memoNotes?.[0]?.comments).toEqual([
    expect.stringContaining('go on'),
  ]);
});
