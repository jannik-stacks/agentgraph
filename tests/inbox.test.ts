import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { appendInboxEvents, readInbox, removeStaleInboxEvents, writeInboxAcks } from '../src/run/inbox.ts';
import { makeTestEvent } from './world.ts';

const now = Date.parse('2026-10-16T00:10:00.000Z');
const data = () => mkdtempSync(join(tmpdir(), 'agentgraph-inbox-'));
const said = (at: string, body = 'hi') =>
  makeTestEvent({
    issue: 7,
    kind: 'comment',
    actor: 'morgan',
    trusted: true,
    at,
    comment: { id: at, author: 'morgan', body, at },
  });
const deliver = async (dir: string, events: unknown[]) => {
  const { pending: _, ...result } = await Effect.runPromise(appendInboxEvents(dir, events, now));
  return result;
};

describe('inbox', () => {
  it('adds a delivered event once, however often it comes', async () => {
    const dir = data();
    const m = said('2026-10-16T00:09:00.000Z');
    expect(await deliver(dir, [m, m])).toEqual({ added: 1, dropped: 0 });
    expect(await deliver(dir, [m])).toEqual({ added: 0, dropped: 0 });
    await Effect.runPromise(
      writeInboxAcks(
        dir,
        readInbox(dir).pending.map(p => p.key)
      )
    );
    expect([await deliver(dir, [m]), readInbox(dir).pending]).toEqual([{ added: 0, dropped: 0 }, []]);
  });

  it('keeps a changed trust verdict as a new row', async () => {
    const dir = data();
    const m = said('2026-10-16T00:09:00.000Z');
    expect(await deliver(dir, [m, { ...m, trusted: false }])).toEqual({ added: 2, dropped: 0 });
  });

  it('refuses events dated after now, from the CLI or a run, carrying a call, or malformed, and keeps the rest', async () => {
    const dir = data();
    const kept = said('2026-10-16T00:14:00.000Z');
    expect(
      await deliver(dir, [
        said('2026-10-16T00:15:01.000Z'),
        said('2099-01-01T00:00:00.000Z'),
        { ...said('2026-10-16T00:09:00.000Z', 'cli'), source: 'cli' },
        { ...said('2026-10-16T00:09:00.000Z', 'call'), call: { verb: 'start', input: {} } },
        { ...said('2026-10-16T00:09:00.000Z', 'bare'), comment: undefined },
        { ...said('2026-10-16T00:09:00.000Z', 'date'), at: 'yesterday' },
        { issue: 7 },
        kept,
      ])
    ).toEqual({ added: 1, dropped: 7 });
    expect(readInbox(dir).pending.map(p => p.event)).toEqual([kept]);
  });

  it('drops pending rows older than one interval so a fresh read can deliver them again', async () => {
    const dir = data();
    const old = said('2026-10-16T00:01:00.000Z');
    const young = said('2026-10-16T00:08:00.000Z');
    await deliver(dir, [old, young]);
    expect(await Effect.runPromise(removeStaleInboxEvents(dir, 5 * 60_000, now))).toBe(old.at);
    expect(readInbox(dir).pending.map(p => p.event)).toEqual([young]);
    expect(await deliver(dir, [old, young])).toEqual({ added: 1, dropped: 0 });
  });
});
