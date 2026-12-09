import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { makePluginFiles, type Event } from '../src/plugin.ts';
import { pickReadyEvents, pollEach, pollEvery } from '../src/plugins/poll.ts';
import { findPathUnder, readFileUnder } from '../src/read.ts';
import { getServed } from '../src/run/served.ts';
import { makeWatchHost } from '../src/run/watch.ts';
import { makeTestEvent } from './world.ts';

const graph = { workflows: {}, agents: {} };

const tmp = () => mkdtempSync(join(tmpdir(), 'agentgraph-watch-'));

describe('pollEach', () => {
  it('polls each listed folder once, stops the ones no longer listed and pokes by folder', async () => {
    const root = tmp();
    const reads: string[] = [];
    const open = (name: string) =>
      [join(root, name), () => ({ read: async () => void reads.push(name), everyMs: 3_600_000, gapMs: 5 })] as const;
    await pollEach(root, new Map([open('a'), open('b')]));
    const { poke } = await pollEach(root, new Map([open('a')]));
    poke(join(root, 'b'));
    poke(join(root, 'a'));
    await vi.waitFor(() => expect(reads.filter(r => r === 'a')).toHaveLength(2));
    await pollEach(root, new Map());
    expect(reads.toSorted()).toEqual(['a', 'a', 'b']);
  });
});

describe('pollEvery', () => {
  it('reads again once after a poke, however often it was poked', async () => {
    const reads: string[] = [];
    const poll = pollEvery(tmp(), async since => reads.push(since), { everyMs: 3_600_000, gapMs: 20 });
    await vi.waitFor(() => expect(reads).toHaveLength(1));
    poll.poke();
    poll.poke();
    await vi.waitFor(() => expect(reads).toHaveLength(2));
    await new Promise(resolve => setTimeout(resolve, 100));
    await poll.stop();
    expect(reads).toHaveLength(2);
  });

  it.each([
    ['before its first pass started', 0],
    ['as its first pass starts', 1],
  ])('settles its first read only after a read, also when poked %s', async (_, ticks) => {
    const reads: string[] = [];
    const poll = pollEvery(tmp(), async since => void reads.push(since), { everyMs: 3_600_000, gapMs: 5 });
    for (let i = 0; i < ticks; i++) await Promise.resolve();
    poll.poke();
    await poll.first;
    expect(reads).toHaveLength(1);
    await poll.stop();
  });

  it('reads back to the time a poll gives when it has no cursor, and from its cursor after that', async () => {
    const reads: string[] = [];
    const oldest = '2026-10-01T00:00:00.000Z';
    const poll = pollEvery(tmp(), async since => reads.push(since), {
      everyMs: 3_600_000,
      gapMs: 5,
      lookbackMs: 1000,
      from: async () => oldest,
    });
    await vi.waitFor(() => expect(reads).toHaveLength(1));
    poll.poke();
    await vi.waitFor(() => expect(reads).toHaveLength(2));
    await poll.stop();
    expect([reads[0], Date.parse(reads[1]!) > Date.now() - 60_000]).toEqual(['2026-09-30T23:59:59.000Z', true]);
  });

  const said = (n: number, issue: number, ago: number): Event => {
    const at = new Date(Date.now() - ago).toISOString();
    const comment = { id: `m${n}`, author: 'morgan', body: `note ${n}`, at };
    return makeTestEvent({ issue, kind: 'comment', actor: 'morgan', trusted: true, at, comment });
  };

  const pollQuietly = (dir: string, source: Event[], lookbackMs = 300_000) => {
    const delivered: string[][] = [];
    const reads: string[] = [];
    const read = (since: string) => (
      reads.push(since),
      pickReadyEvents(
        dir,
        source.filter(m => m.at >= since),
        { debounceMs: 300 }
      )
    );
    const poll = pollEvery(
      dir,
      async since => {
        const ready = await read(since);
        if (ready.length) delivered.push(ready.map(m => m.id));
      },
      { everyMs: 3_600_000, gapMs: 5, lookbackMs }
    );
    return { delivered, poll, read, readCount: () => reads.length };
  };

  it('holds a burst of three comments until the issue is quiet and delivers them once', async () => {
    const burst = [said(1, 7, 200), said(2, 7, 100), said(3, 7, 0)];
    const { delivered, poll } = pollQuietly(tmp(), [said(0, 8, 10_000), ...burst]);
    await vi.waitFor(() => expect(delivered.flat()).toContain('m1'));
    await new Promise(resolve => setTimeout(resolve, 400));
    await poll.stop();
    expect([delivered[0], delivered.filter(ids => ids.length > 1)]).toEqual([['m0'], [['m0', 'm1', 'm2', 'm3']]]);
  });

  it('releases a held burst that the lookback no longer reads', async () => {
    const source = [said(1, 7, 60), said(2, 7, 0)];
    const { delivered, poll } = pollQuietly(tmp(), source, 50);
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    await poll.stop();
    expect(delivered).toEqual([['m1', 'm2']]);
  });

  it('keeps held comments in its folder, so a restart in the quiet time loses nothing', async () => {
    const dir = tmp();
    const source = [said(1, 7, 100), said(2, 7, 50), said(3, 7, 0)];
    const first = pollQuietly(dir, source);
    await vi.waitFor(() => expect(first.readCount()).toBe(1));
    await first.poll.stop();
    source.length = 0;
    const second = pollQuietly(dir, source);
    await vi.waitFor(() => expect(second.delivered).toHaveLength(1));
    await second.poll.stop();
    expect([first.delivered, second.delivered, second.readCount() > 1]).toEqual([[], [['m1', 'm2', 'm3']], true]);
  });

  it('delivers held comments on the first read after a downtime longer than the quiet time', async () => {
    const dir = tmp();
    const source = [said(1, 7, 50), said(2, 7, 0)];
    const first = pollQuietly(dir, source);
    await vi.waitFor(() => expect(first.readCount()).toBe(1));
    await first.poll.stop();
    await new Promise(resolve => setTimeout(resolve, 400));
    source.length = 0;
    const second = pollQuietly(dir, source);
    await vi.waitFor(() => expect(second.delivered).toHaveLength(1));
    await second.poll.stop();
    expect([first.delivered, second.delivered, second.readCount()]).toEqual([[], [['m1', 'm2']], 1]);
  });

  it('delivers a comment deleted during the wait', async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const dir = tmp();
    const source = [said(1, 7, 50), said(2, 7, 0)];
    const { delivered, poll } = pollQuietly(dir, source);
    try {
      await poll.first;
      expect(JSON.parse(readFileSync(join(dir, 'held.json'), 'utf8'))).toMatchObject({
        due: now + 300,
        events: [{ id: 'm1' }, { id: 'm2' }],
      });
      source.splice(1, 1);
      expect(delivered).toEqual([]);
      clock.mockReturnValue(now + 300);
      await vi.waitFor(() => expect(delivered).toHaveLength(1));
      expect(delivered).toEqual([['m1', 'm2']]);
    } finally {
      await poll.stop();
      clock.mockRestore();
    }
  });

  it('holds a burst from a full scan reading the tracker during the wait', async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const dir = tmp();
    const source = [said(1, 7, 50), said(2, 7, 0)];
    const { delivered, poll, read } = pollQuietly(dir, source);
    try {
      await poll.first;
      const cursor = readFileSync(join(dir, 'cursor'), 'utf8');
      const scanned = await read('');
      expect(readFileSync(join(dir, 'cursor'), 'utf8')).toBe(cursor);
      expect(delivered).toEqual([]);
      clock.mockReturnValue(now + 300);
      await vi.waitFor(() => expect(delivered).toHaveLength(1));
      expect([scanned, delivered]).toEqual([[], [['m1', 'm2']]]);
    } finally {
      await poll.stop();
      clock.mockRestore();
    }
  });

  it('counts comments on a pull request and on its issue as one burst', async () => {
    const found = [said(1, 7, 350), said(2, 9, 100)];
    const linked = await pickReadyEvents(tmp(), found, { debounceMs: 300, group: n => (n === 9 ? 7 : n) });
    expect([linked, (await pickReadyEvents(tmp(), found, { debounceMs: 300 })).map(m => m.id)]).toEqual([[], ['m1']]);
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
    const files = makePluginFiles(data, 'p');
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

const makeServed = (plugin: string, name: string) => ({
  name,
  repo: 'o/r',
  every: 5,
  data: tmp(),
  graph,
  tracker: plugin,
  drive: async () => [],
});

describe('watch', () => {
  it('keeps an instance available while its plugin stops polling', async () => {
    const seen: boolean[] = [];
    const watching = makeWatchHost();
    const tell = async ({ instances }: { instances: readonly { name: string }[] }) => {
      if (!instances.length) seen.push(getServed().some(served => served.name === 'draining'));
    };
    await watching.serve({ ...makeServed('folder', 'draining'), instancesChanged: { teller: tell } });
    await watching.stop();
    expect([seen, getServed().some(served => served.name === 'draining')]).toEqual([[true], false]);
  });

  it('sends instances.changed in order, refuses a serve the call fails and logs a failed stop', async () => {
    const told: string[][] = [];
    const tell = async ({ instances }: { instances: readonly { name: string }[] }) => {
      told.push(instances.map(i => i.name));
      if (instances.length !== 1) throw new Error('busy');
    };
    const served = (name: string) => ({ ...makeServed('folder', name), instancesChanged: { teller: tell } });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const watching = makeWatchHost();
    await watching.serve(served('a'));
    const refused = await watching.serve(served('b')).catch((e: Error) => e.message);
    await watching.stop();
    expect([told, refused, errors.mock.calls]).toEqual([
      [['a'], ['a', 'b'], ['a'], []],
      'teller: instances.changed failed: busy',
      [['teller: instances.changed failed: busy']],
    ]);
    errors.mockRestore();
  });

  it.each(['unserve', 'stop'])('keeps instances available until notifications drain during %s', async mode => {
    const reading = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const watching = makeWatchHost();
    const seen: string[] = [];
    const tell = async ({ instances }: { instances: readonly { name: string }[] }) => {
      if (instances.length !== 2) return;
      reading.resolve();
      await resume.promise;
      seen.push(...instances.filter(i => getServed().some(served => served.name === i.name)).map(i => i.name));
    };
    const serve = (name: string) =>
      watching.serve({ ...makeServed('folder', name), instancesChanged: { teller: tell } });
    try {
      const first = await serve('first');
      const second = serve('second');
      await reading.promise;
      const leaving = mode === 'stop' ? watching.stop() : first();
      resume.resolve();
      await Promise.all([leaving, second]);
      expect(seen).toEqual(['first', 'second']);
      expect(getServed().some(i => i.name === 'first')).toBe(false);
    } finally {
      resume.resolve();
      await watching.stop();
    }
  });

  it('lists every served instance with its data folder', async () => {
    let told: string[] = [];
    const tell = async ({ instances }: { instances: readonly { data: string }[] }) =>
      void (told = instances.map(i => i.data));
    const [a, b] = ['a', 'b'].map(name => ({ ...makeServed('folder', name), instancesChanged: { teller: tell } }));
    const watching = makeWatchHost();
    await watching.serve(a!);
    await watching.serve(b!);
    expect(told).toEqual([a!.data, b!.data]);
    await watching.stop();
  });
});
