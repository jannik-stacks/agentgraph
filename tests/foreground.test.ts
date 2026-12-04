import { basename, dirname, join } from 'node:path';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { folder } from '../examples/plugins/trackers/folder.ts';
import { runServed } from '../bin/foreground.ts';
import { makePluginFiles, readPlugins } from '../src/plugin.ts';
import { runInstruction } from '../src/run/instruction.ts';
import { runSteps } from '../src/run/steps.ts';
import { syncIssue } from '../src/run/sync.ts';
import { makeWatchHost } from '../src/run/watch.ts';
import { Store } from '../src/store.ts';
import { begin } from '../src/workflow.ts';
import { reply, start, wrote } from './fixtures.ts';
import { git, makeIssueSubject } from './kit.ts';
import { merging } from './tick-fixtures.ts';
import { closing, pullRequest, push, say, services, world } from './world.ts';

const flow = merging.workflows.issue;

const driveSaying = async (event: Parameters<typeof say>[1]) => {
  const where = world();
  git(join(where.root, 'seed'), 'push', '-q', where.origin, 'main:agentgraph/7');
  pullRequest(where);
  const { run } = services(where, [[start('f'), wrote('hello.txt', 'hello\n'), reply(push)]], () =>
    say(where, { ...event, at: new Date().toISOString() })
  );
  const { instancesChanged } = await readPlugins([folder()]);
  const name = basename(dirname(where.data));
  await makePluginFiles(where.data, 'folder').write(`${name}/cursor`, '2000-01-01T00:00:00.000Z');
  const begun = begin(flow, { id: 'run-7', subject: makeIssueSubject(7), started: '2026-10-16T00:00:01.000Z' });
  await run(Effect.flatMap(Store, s => s.put(begun)));
  let first = true;
  await runServed(
    makeWatchHost(),
    commanded => ({
      name,
      repo: 'acme/app',
      every: Infinity,
      dir: where.tracker,
      data: where.data,
      graph: merging,
      tracker: 'folder',
      instancesChanged: { folder: more => instancesChanged.folder!({ data: where.data, env: {}, ...more }) },
      readEvents: async () => [],
      drive: instruction => run(runInstruction(merging, instruction, undefined, true)).then(r => (commanded(), r)),
      lap: () => {},
      sweep: () => {},
    }),
    async () =>
      first
        ? ((first = false), run(runSteps(flow, begun, merging)).then(r => [r]))
        : run(syncIssue(merging, { issue: 7, marked: true }))
  );
  return run(Effect.flatMap(Store, s => s.get('run-7')));
};

describe('a foreground drive with its tracker served', () => {
  it('passes the run on an approval said while it worked', async () => {
    const approval = { issue: 8, kind: 'approved', actor: 'morgan', trusted: true, at: '2026-10-16T00:00:06.000Z' };
    expect(await driveSaying(approval as never)).toMatchObject({ step: 'merge', status: 'done' });
  });

  it('stops the run on a close said while it worked', async () => {
    expect(await driveSaying(closing(7, '2026-10-16T00:00:06.000Z'))).toMatchObject({ status: 'stopped' });
  });
});
