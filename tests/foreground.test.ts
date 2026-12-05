import { basename, dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { folder } from '../examples/plugins/trackers/folder.ts';
import { runServed, startServed } from '../bin/foreground.ts';
import { makePluginFiles, readPlugins } from '../src/plugin.ts';
import { engine } from '../src/requests.ts';
import { runInstruction } from '../src/run/instruction.ts';
import { syncIssue } from '../src/run/sync.ts';
import type { ServedInstance } from '../src/run/served.ts';
import { makeWatchHost } from '../src/run/watch.ts';
import { Store } from '../src/store.ts';
import { begin } from '../src/workflow.ts';
import { reply, start, wrote } from './fixtures.ts';
import { callAs, git, makeIssueSubject } from './kit.ts';
import { merging, waiting } from './tick-fixtures.ts';
import { closing, pullRequest, push, say, services, world, driveStored } from './world.ts';

const flow = merging.workflows.issue;

const serveWorld = (where: ReturnType<typeof world>, more: Partial<ServedInstance>): ServedInstance => ({
  name: basename(dirname(where.data)),
  repo: 'acme/app',
  every: Infinity,
  dir: where.tracker,
  data: where.data,
  graph: merging,
  tracker: 'folder',
  drive: async () => [],
  ...more,
});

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
  const told: boolean[] = [];
  let driving = false;
  const served = serveWorld(where, {
    instancesChanged: { folder: more => instancesChanged.folder!({ data: where.data, env: {}, ...more }) },
    drive: instruction => (told.push(driving), run(runInstruction(merging, instruction, undefined, true))),
  });
  let first = true;
  await runServed(makeWatchHost(), served, async () => {
    if (!first) return run(syncIssue(merging, { issue: 7, marked: true }));
    first = false;
    driving = true;
    const worked = await run(driveStored(flow, begun, merging));
    await vi.waitFor(() => expect(told).toContain(true), { timeout: 10_000 });
    driving = false;
    return [worked];
  });
  return run(Effect.flatMap(Store, s => s.get('run-7')));
};

const pass = () => callAs('fake')(engine.moveRun, { id: 'run-7', move: 'pass' });

const driveWaiting = async (tell: (pass: number, started: Promise<void>) => Promise<unknown>, slow = 0) => {
  const where = world();
  const { run } = services(where, []);
  await run(waiting(where));
  let passes = 0;
  let markStarted = () => {};
  const started = new Promise<void>(done => (markStarted = done));
  const served = serveWorld(where, {
    instancesChanged: { fake: async more => (more.instances.length ? tell(passes++, started) : undefined) },
    drive: async instruction => {
      markStarted();
      await sleep(slow);
      return run(runInstruction(merging, instruction, undefined, true));
    },
  });
  const runs = await runServed(makeWatchHost(), served, () => run(syncIssue(merging, { issue: 7, marked: true })));
  return { runs, stored: await run(Effect.flatMap(Store, s => s.get('run-7'))) };
};

describe('a foreground drive with its tracker served', () => {
  it('passes the run on an approval said while it worked, taken while it worked', async () => {
    const approval = { issue: 8, kind: 'approved', actor: 'morgan', trusted: true, at: '2026-10-16T00:00:06.000Z' };
    expect(await driveSaying(approval as never)).toMatchObject({ step: 'merge', status: 'done' });
  }, 30_000);

  it('stops the run on a close said while it worked, taken while it worked', async () => {
    expect(await driveSaying(closing(7, '2026-10-16T00:00:06.000Z'))).toMatchObject({ status: 'stopped' });
  }, 30_000);

  it('waits for the events its tracker holds before it exits', async () => {
    const { stored } = await driveWaiting(async n =>
      n === 1 ? { due: Date.now() + 200 } : n === 2 ? pass() : undefined
    );
    expect(stored).toMatchObject({ step: 'merge', status: 'done' });
  });

  it('drives again for a command still in flight when a pass ends', async () => {
    const { stored } = await driveWaiting(async (n, started) => {
      if (n !== 1) return;
      void pass();
      await started;
    }, 300);
    expect(stored).toMatchObject({ step: 'merge', status: 'done' });
  });

  it('keeps the runs of every drive when a later drive changes nothing', async () => {
    const { runs } = await driveWaiting(async n => (n < 2 ? pass().catch(() => undefined) : undefined));
    expect(runs?.map(r => [r.id, r.status])).toEqual([['run-7', 'done']]);
  });

  it('applies its own start before a start its tracker polls while it serves', async () => {
    const where = world();
    const order: string[] = [];
    const served = serveWorld(where, {
      tracker: 'fake',
      instancesChanged: {
        fake: async more =>
          more.instances.length
            ? callAs('fake')(engine.startRun, { instance: served.name, workflow: 'issue', subject: '7' }).catch(
                () => undefined
              )
            : undefined,
      },
      drive: async () => (order.push('polled'), []),
    });
    await startServed(makeWatchHost(), served, async () => (order.push('own'), []));
    expect(order).toEqual(['own', 'polled']);
  });
});
