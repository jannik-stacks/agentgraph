import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import {
  makePlugin,
  readPlugins,
  type Event,
  type WatchContext,
  type WatchInstance,
  type PluginWatch,
} from '../src/plugin.ts';
import { pickReadyEvents, pollEvery } from '../src/plugins/poll.ts';
import { findPathUnder, readFileUnder } from '../src/read.ts';
import { appendInboxEvents, readInbox, writeInboxAcks } from '../src/run/inbox.ts';
import { makeWatchHost } from '../src/run/watch.ts';
import { makeTestContext, unusedCall } from './kit.ts';
import { makeTestEvent } from './world.ts';

type WatchHostContext = Parameters<Parameters<ReturnType<typeof makeWatchHost>['serve']>[0]['watches'][string]>[0];
const graph = { workflows: {} };

const tmp = () => mkdtempSync(join(tmpdir(), 'agentgraph-watch-'));

const makePluginFiles = async (data: string) => {
  let context: WatchHostContext | undefined;
  await makeWatchHost().serve({
    name: 'a',
    repo: 'o/r',
    every: 5,
    data,
    graph,
    tracker: 'p',
    readEvents: async () => [],
    drive: async () => [],
    lap: () => {},
    sweep: () => {},
    watches: { p: async c => ((context = c), async () => {}) },
  });
  return (await context!.readInstances())[0]!.files;
};

const commit = (at: string, n: number): Event =>
  makeTestEvent({
    id: `c${n}`,
    issue: 7,
    kind: 'commit',
    actor: 'morgan',
    trusted: true,
    at,
    commit: { sha: `s${n}`, title: 't' },
  });

const watchOnce = async (events: Event[], cursor?: string) => {
  const files = await makePluginFiles(tmp());
  if (cursor) await files.write('cursor', cursor);
  const chunks: number[] = [];
  const writes: string[] = [];
  const reads: string[] = [];
  const instance: WatchInstance = {
    name: 'a',
    repo: 'o/r',
    every: 5,
    on: {},
    files: {
      dir: files.dir,
      read: files.read,
      write: async (path, text) => (writes.push(text), files.write(path, text)),
    },
    readEvents: async () => [],
  };
  const context: WatchContext = {
    ...makeTestContext(),
    call: unusedCall,
    readInstances: async () => [instance],
    deliver: async ({ events: chunk }) => (chunks.push(chunk.length), { added: chunk.length, dropped: 0 }),
  };
  const start = Date.now();
  const poll = pollEvery(context, async (_, since) => (reads.push(since), events));
  await vi.waitFor(() => expect(writes.length).toBeGreaterThan(Math.ceil(events.length / 500)));
  await poll.stop();
  return { chunks, writes, reads, start, cursor: await files.read('cursor') };
};

describe('pollEvery', () => {
  it('delivers a backfill in sorted chunks of 500 and leaves the cursor at the read start', async () => {
    const events = Array.from({ length: 1200 }, (_, n) =>
      commit(new Date(Date.parse('2026-10-16T00:00:00.000Z') + (1199 - n) * 1000).toISOString(), n)
    );
    const { chunks, writes, start, cursor } = await watchOnce(events, '2026-10-15T00:00:00.000Z');
    expect(chunks).toEqual([500, 500, 200]);
    expect(writes.slice(0, 3)).toEqual([
      '2026-10-16T00:08:19.000Z',
      '2026-10-16T00:16:39.000Z',
      '2026-10-16T00:19:59.000Z',
    ]);
    expect(Date.parse(cursor!)).toBeGreaterThanOrEqual(start);
    expect(Date.parse(cursor!)).toBeLessThan(start + 5000);
  });

  it('reads from the cursor minus five minutes and never moves the cursor past the read start', async () => {
    const { reads, writes, start, cursor } = await watchOnce(
      [commit('2099-01-01T00:00:00.000Z', 1)],
      '2026-10-16T00:10:00.000Z'
    );
    expect(reads).toEqual(['2026-10-16T00:05:00.000Z']);
    expect(writes.every(at => Date.parse(at) < start + 5000)).toBe(true);
    expect(cursor).toBe(writes.at(-1));
  });

  it('still reads once more after a poke, however often it was poked', async () => {
    const reads: string[] = [];
    const instance: WatchInstance = {
      name: 'a',
      repo: 'o/r',
      every: 5,
      on: {},
      files: await makePluginFiles(tmp()),
      readEvents: async () => [],
    };
    const context: WatchContext = {
      ...makeTestContext(),
      call: unusedCall,
      readInstances: async () => [instance],
      deliver: async () => ({ added: 0, dropped: 0 }),
    };
    const poll = pollEvery(context, async (_, since) => (reads.push(since), []), { gapMs: 20, tickMs: 5 });
    await vi.waitFor(() => expect(reads).toHaveLength(1));
    poll.poke('a');
    poll.poke('a');
    await vi.waitFor(() => expect(reads).toHaveLength(2));
    await new Promise(resolve => setTimeout(resolve, 100));
    await poll.stop();
    expect(reads).toHaveLength(2);
  });

  const said = (n: number, issue: number, ago: number): Event => {
    const at = new Date(Date.now() - ago).toISOString();
    const comment = { id: `m${n}`, author: 'morgan', body: `note ${n}`, at };
    return makeTestEvent({ issue, kind: 'comment', actor: 'morgan', trusted: true, at, comment });
  };

  const pollQuietly = (files: WatchInstance['files'], source: Event[]) => {
    const delivered: string[][] = [];
    const reads: string[] = [];
    const context: WatchContext = {
      ...makeTestContext(),
      call: unusedCall,
      readInstances: async () => [{ name: 'a', repo: 'o/r', every: 60, on: {}, files, readEvents: async () => [] }],
      deliver: async ({ events: chunk }) => (delivered.push(chunk.map(m => m.id)), { added: chunk.length, dropped: 0 }),
    };
    const read = (since: string) => (
      reads.push(since),
      pickReadyEvents(
        files.dir,
        source.filter(m => m.at >= since),
        300
      )
    );
    const poll = pollEvery(context, (_, since) => read(since), { tickMs: 5 });
    return { delivered, poll, read, readCount: () => reads.length };
  };

  it('holds a burst of three comments until the issue is quiet and delivers them once', async () => {
    const burst = [said(1, 7, 200), said(2, 7, 100), said(3, 7, 0)];
    const { delivered, poll } = pollQuietly(await makePluginFiles(tmp()), [said(0, 8, 10_000), ...burst]);
    await vi.waitFor(() => expect(delivered.flat()).toContain('m1'));
    await new Promise(resolve => setTimeout(resolve, 400));
    await poll.stop();
    expect([delivered[0], delivered.filter(ids => ids.length > 1)]).toEqual([['m0'], [['m0', 'm1', 'm2', 'm3']]]);
  });

  it('keeps held comments in its folder, so a restart in the quiet time loses nothing', async () => {
    const files = await makePluginFiles(tmp());
    const source = [said(1, 7, 100), said(2, 7, 50), said(3, 7, 0)];
    const first = pollQuietly(files, source);
    await vi.waitFor(() => expect(first.readCount()).toBe(1));
    await first.poll.stop();
    source.length = 0;
    const second = pollQuietly(files, source);
    await vi.waitFor(() => expect(second.delivered).toHaveLength(1));
    await second.poll.stop();
    expect([first.delivered, second.delivered, second.readCount() > 1]).toEqual([[], [['m1', 'm2', 'm3']], true]);
  });

  it('delivers held comments on the first read after a downtime longer than the quiet time', async () => {
    const files = await makePluginFiles(tmp());
    const source = [said(1, 7, 50), said(2, 7, 0)];
    const first = pollQuietly(files, source);
    await vi.waitFor(() => expect(first.readCount()).toBe(1));
    await first.poll.stop();
    await new Promise(resolve => setTimeout(resolve, 400));
    source.length = 0;
    const second = pollQuietly(files, source);
    await vi.waitFor(() => expect(second.delivered).toHaveLength(1));
    await second.poll.stop();
    expect([first.delivered, second.delivered, second.readCount()]).toEqual([[], [['m1', 'm2']], 1]);
  });

  it('delivers a comment deleted during the wait', async () => {
    const source = [said(1, 7, 50), said(2, 7, 0)];
    const { delivered, poll, readCount } = pollQuietly(await makePluginFiles(tmp()), source);
    await vi.waitFor(() => expect(readCount()).toBe(1));
    source.splice(1, 1);
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    await poll.stop();
    expect(delivered).toEqual([['m1', 'm2']]);
  });

  it('holds a burst from a full scan reading the tracker during the wait', async () => {
    const source = [said(1, 7, 50), said(2, 7, 0)];
    const { delivered, poll, read, readCount } = pollQuietly(await makePluginFiles(tmp()), source);
    await vi.waitFor(() => expect(readCount()).toBe(1));
    const scanned = await read('');
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    await poll.stop();
    expect([scanned, delivered]).toEqual([[], [['m1', 'm2']]]);
  });

  it('counts comments on a pull request and on its issue as one burst', async () => {
    const found = [said(1, 7, 350), said(2, 9, 100)];
    const linked = await pickReadyEvents(tmp(), found, 300, n => (n === 9 ? 7 : n));
    expect([linked, (await pickReadyEvents(tmp(), found, 300)).map(m => m.id)]).toEqual([[], ['m1']]);
  });
});

const ESCAPES = ['../secret', 'sub/../../secret', '/etc/passwd', './cursor', 'a//b', 'out/secret', 'sub/link'];

const makeEscapeRoot = () => {
  const root = tmp();
  const outside = tmp();
  writeFileSync(join(outside, 'secret'), 'secret');
  mkdirSync(join(root, 'sub'));
  symlinkSync(outside, join(root, 'out'));
  symlinkSync(join(outside, 'secret'), join(root, 'sub', 'link'));
  return root;
};

describe('plugin files', () => {
  it.each(ESCAPES)('refuses the path %s', async path => {
    await expect(findPathUnder(makeEscapeRoot(), path)).rejects.toThrow();
  });

  it('writes through no symlink, caps the size and reads a missing file as nothing', async () => {
    const data = tmp();
    const files = await makePluginFiles(data);
    const root = join(data, 'plugins', 'p');
    mkdirSync(root, { recursive: true });
    const outside = tmp();
    writeFileSync(join(outside, 'secret'), 'secret');
    mkdirSync(join(root, 'sub'));
    symlinkSync(outside, join(root, 'out'));
    symlinkSync(join(outside, 'secret'), join(root, 'sub', 'link'));
    await expect(files.write('out/x', 'x')).rejects.toThrow('symlink');
    await expect(readFileUnder(root, 'sub/link')).rejects.toThrow('symlink');
    await expect(files.write('big', 'x'.repeat(1_048_577))).rejects.toThrow('bytes');
    await files.write('sub/cursor', 'now');
    expect([readFileSync(join(root, 'sub', 'cursor'), 'utf8'), await readFileUnder(root, 'none')]).toEqual([
      'now',
      undefined,
    ]);
  });
});

const makeServed = (plugin: string, name: string, watch?: PluginWatch) => ({
  name,
  repo: 'o/r',
  every: 5,
  data: tmp(),
  graph,
  tracker: plugin,
  readEvents: async () => [],
  drive: async () => [],
  lap: () => {},
  sweep: () => {},
  watches: watch
    ? { [plugin]: (more: WatchHostContext) => watch({ ...makeTestContext(), call: unusedCall, ...more }) }
    : {},
});

const broken: PluginWatch = async () => {
  throw new Error('no port');
};

describe('watch', () => {
  const watcher = makePlugin({ name: 'watcher', watch: async () => async () => {} });

  it('fails a serve whose watch throws, starts each watch once and binds deliver to its plugin', async () => {
    expect(Object.keys((await readPlugins([watcher])).watches)).toEqual(['watcher']);
    await expect(makeWatchHost().serve(makeServed('broken', 'a', broken))).rejects.toThrow('no port');
    const contexts: WatchContext[] = [];
    const mine: PluginWatch = async c => (contexts.push(c), async () => {});
    const watching = makeWatchHost();
    await watching.serve(makeServed('mine', 'a', mine));
    await watching.serve(makeServed('mine', 'b', mine));
    const other = makeServed('other', 'c');
    await watching.serve(other);
    const m = commit(new Date().toISOString(), 1);
    expect([
      contexts.length,
      (await contexts[0]!.readInstances()).map(i => i.name),
      await contexts[0]!.deliver({ instance: 'c', events: [m] }),
      readInbox(other.data).pending,
    ]).toEqual([1, ['a', 'b'], { why: 'plugin mine does not serve c' }, []]);
    await watching.stop();
  });

  it('sends instances.changed in order on serve, unserve and stop, and logs a failed call', async () => {
    const told: string[][] = [];
    const tell = async ({ instances }: { instances: readonly { name: string }[] }) => {
      told.push(instances.map(i => i.name));
      if (instances.length === 1) throw new Error('busy');
    };
    const served = (name: string) => ({ ...makeServed('folder', name), instancesChanged: { teller: tell } });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const watching = makeWatchHost();
    await watching.serve(served('a'));
    const unserve = await watching.serve(served('b'));
    await unserve();
    await watching.stop();
    expect([told, errors.mock.calls[0]]).toEqual([
      [['a'], ['a', 'b'], ['a'], []],
      ['teller: instances.changed failed: busy'],
    ]);
    errors.mockRestore();
  });

  it('stamps each delivered event with its plugin and takes events only from the tracker', async () => {
    const contexts: Record<string, WatchContext> = {};
    const served = makeServed('github', 'a');
    served.watches = Object.fromEntries(
      ['github', 'schedule'].map(name => [
        name,
        async (more: WatchHostContext) => (
          (contexts[name] = { ...makeTestContext(), call: unusedCall, ...more }),
          async () => {}
        ),
      ])
    );
    const watching = makeWatchHost();
    await watching.serve(served);
    const at = new Date().toISOString();
    expect([
      await contexts.schedule!.deliver({ instance: 'a', events: [commit(at, 1)] }),
      await contexts.github!.deliver({ instance: 'a', events: [commit(at, 2)] }),
      readInbox(served.data).pending.map(p => [p.event.id, p.event.plugin]),
    ]).toEqual([
      { why: 'plugin schedule: events come only from the tracker github' },
      { added: 1, dropped: 0 },
      [['c2', 'github']],
    ]);
    await watching.stop();
  });

  it('reads stale pending rows again with a fresh verdict and replays young ones when an instance is served', async () => {
    const data = tmp();
    const old = commit('2026-10-16T00:00:00.000Z', 1);
    const young = commit(new Date().toISOString(), 2);
    await Effect.runPromise(appendInboxEvents(data, [old, young]));
    const watching = makeWatchHost();
    const since: string[] = [];
    const laps: number[] = [];
    const served = {
      name: 'a',
      repo: 'o/r',
      watches: {},
      graph,
      tracker: 'github',
      every: 5,
      data,
      readEvents: async (at: string) => (since.push(at), [{ ...old, trusted: false }]),
      drive: async () => [],
      lap: () => laps.push(1),
      sweep: () => {},
    };
    await watching.serve(served);
    expect([since, readInbox(data).pending.map(p => p.event), laps.length > 0]).toEqual([
      ['2026-10-15T23:55:00.000Z'],
      [young, { ...old, trusted: false }],
      true,
    ]);
  });

  it('forgets acked rows older than a day when an instance is served, and keeps pending rows and recent keys', async () => {
    const data = tmp();
    const day = 86_400_000;
    const gone = commit(new Date(Date.now() - 2 * day).toISOString(), 1);
    const waiting = commit(new Date(Date.now() - 2 * day).toISOString(), 2);
    const recent = commit(new Date(Date.now() - 3_600_000).toISOString(), 3);
    await Effect.runPromise(appendInboxEvents(data, [gone, waiting, recent]));
    const acked = readInbox(data).pending.filter(p => p.event !== waiting && p.event.id !== waiting.id);
    await Effect.runPromise(
      writeInboxAcks(
        data,
        acked.map(p => p.key)
      )
    );
    await makeWatchHost().serve({ ...makeServed('github', 'a'), data, readEvents: async () => [waiting] });
    const text = readFileSync(join(data, 'inbox', 'events.jsonl'), 'utf8');
    expect([
      text.includes(`"sha":"${gone.commit!.sha}"`),
      readInbox(data).pending.map(p => p.event),
      (await Effect.runPromise(appendInboxEvents(data, [recent]))).added,
    ]).toEqual([false, [waiting], 0]);
  });

  it('laps again while pending rows wait, and stops once they are taken', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const data = tmp();
      await Effect.runPromise(appendInboxEvents(data, [commit(new Date().toISOString(), 1)]));
      let laps = 0;
      const watching = makeWatchHost();
      await watching.serve({ ...makeServed('github', 'a'), data, lap: () => void laps++ });
      await vi.advanceTimersByTimeAsync(90_000);
      expect(laps).toBeGreaterThan(2);
      await Effect.runPromise(
        writeInboxAcks(
          data,
          readInbox(data).pending.map(p => p.key)
        )
      );
      await vi.advanceTimersByTimeAsync(30_000);
      const settled = laps;
      await vi.advanceTimersByTimeAsync(60_000);
      await watching.stop();
      expect(laps).toBe(settled);
    } finally {
      vi.useRealTimers();
    }
  });
});
