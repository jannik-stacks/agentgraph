import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { waitForLock } from '../owner.ts';
import type { Event } from './events.ts';
import { readFileUnder, writeFileUnder } from '../read.ts';

const heldPath = 'held.json';
const fiveMinutes = 300_000;

type Held = { due?: number; events: Event[] };

const parseHeld = (text: string | undefined): Held => (text ? JSON.parse(text) : { events: [] });

const withLock = async <A>(name: string, dir: string, f: () => Promise<A>) => {
  const release = await waitForLock(name, dir);
  try {
    return await f();
  } finally {
    await release();
  }
};

type Loop = { controller: AbortController; ended: Promise<unknown>; unstarted?: Promise<number | undefined> };

const loops = new Map<string, Loop>();

/**
 * Aborts the loop under `key` and waits for its current pass to end. When `running`, starts a new loop: runs `pass`,
 * waits for it, then runs it again after the milliseconds it returned. A pass that throws ends the loop;
 * the first pass throws to the caller. A running call while the first pass of a running loop has not started waits
 * for that pass instead.
 */
export const repeatPass = async (key: string, running: boolean, pass: (signal: AbortSignal) => Promise<number>) => {
  const old = loops.get(key);
  if (running && old?.unstarted) return void (await old.unstarted);
  old?.controller.abort();
  const controller = new AbortController();
  const { signal } = controller;
  const loop: Loop = { controller, ended: Promise.resolve() };
  const first = (old?.ended ?? Promise.resolve()).then(() => {
    delete loop.unstarted;
    return running && !signal.aborted ? pass(signal) : undefined;
  });
  if (running) loop.unstarted = first;
  loop.ended = (async () => {
    let ms = await first;
    while (ms !== undefined && (await sleep(ms, true, { signal }).catch(() => false))) ms = await pass(signal);
  })().catch(() => undefined);
  loops.set(key, loop);
  await first;
};

/**
 * Returns the events that are ready and keeps the rest in `held.json` under `dir` until no trusted event came for
 * `debounceMs`. Events of one group, the issue unless `group` maps it, wait together.
 */
export const pickReadyEvents = (
  dir: string,
  found: readonly Event[],
  { debounceMs, group = issue => issue }: { debounceMs: number; group?: (issue: number) => number }
) =>
  withLock('held', dir, async () => {
    const now = Date.now();
    const at = (m: Event) => Date.parse(m.at);
    const kept = parseHeld(await readFileUnder(dir, heldPath)).events;
    const versions = new Map<string, Event>();
    for (const m of [...kept, ...found]) {
      const key = `${m.issue}:${m.kind}:${m.id}`;
      const previous = versions.get(key);
      if (!previous || at(m) >= at(previous)) versions.set(key, m);
    }
    const all = [...versions.values()];
    const ready: Event[] = [];
    const held: Held = { events: [] };
    for (const burst of Map.groupBy(
      all.toSorted((a, b) => at(a) - at(b)),
      m => group(m.issue)
    ).values()) {
      const trusted = burst.findLast(m => m.trusted);
      const quiet = trusted ? at(trusted) + debounceMs : -Infinity;
      let start = burst.length;
      if (quiet > now)
        do start--;
        while (start > 0 && at(burst[start]!) - at(burst[start - 1]!) < debounceMs);
      ready.push(...burst.slice(0, start));
      held.events.push(...burst.slice(start));
      if (start < burst.length) held.due = Math.min(held.due ?? Infinity, quiet);
    }
    await writeFileUnder(dir, heldPath, JSON.stringify(held));
    return ready.toSorted((a, b) => at(a) - at(b));
  });

export const readSince = async (
  dir: string,
  read: (since: string) => Promise<unknown>,
  lookbackMs = fiveMinutes,
  from?: () => Promise<string | undefined>
) => {
  const start = Date.now();
  const cursor =
    (await readFileUnder(dir, 'cursor'))?.trim() || (await from?.()) || new Date(start - lookbackMs).toISOString();
  await read(new Date(Date.parse(cursor) - lookbackMs).toISOString());
  await writeFileUnder(dir, 'cursor', new Date(start).toISOString());
};

/**
 * Calls `read(since)` every `everyMs`, with `since` at the `cursor` file under `dir` minus `lookbackMs`, then moves
 * the cursor to the start of that read. Without a cursor it reads from the time `from` gives, else twice
 * `lookbackMs` back. After a poke it reads again
 * once `gapMs` passed since the last read, and it reads when the events `pickReadyEvents` holds in `dir` are due.
 * `first` settles once the first read ended.
 */
export const pollEvery = (
  dir: string,
  read: (since: string) => Promise<unknown>,
  {
    everyMs,
    lookbackMs = fiveMinutes,
    gapMs = 1000,
    from,
  }: { everyMs: number; lookbackMs?: number; gapMs?: number; from?: () => Promise<string | undefined> }
) => {
  let last = -Infinity;
  const pass = async (signal: AbortSignal) => {
    const gap = last + gapMs - Date.now();
    if (gap > 0 && !(await sleep(gap, true, { signal }).catch(() => false))) return 0;
    const start = (last = Date.now());
    await readSince(dir, read, lookbackMs, from).catch((e: Error) => console.error(`poll ${dir}: ${e.message}`));
    const due = parseHeld(await readFileUnder(dir, heldPath).catch(() => undefined)).due ?? Infinity;
    return Math.max(gapMs, Math.min(start + everyMs, due) - Date.now());
  };
  const key = join(dir, 'cursor');
  return {
    first: repeatPass(key, true, pass),
    poke: () => void repeatPass(key, true, pass),
    stop: () => repeatPass(key, false, pass),
  };
};

type PollOpen = () => Parameters<typeof pollEvery>[2] & {
  read: (since: string) => Promise<unknown>;
  watch?: (poke: () => void) => () => void;
};

const polls = new Map<string, { poll: ReturnType<typeof pollEvery>; close: () => void }>();

/**
 * Keeps one `pollEvery` for each folder of `open` under `root`: starts the new ones and waits for their first read,
 * and stops the polls under `root` that `open` no longer lists. `watch` may poke its poll and returns how to stop
 * watching. Returns a function that pokes the poll of a folder, and when the earliest held events are due.
 */
export const pollEach = async (root: string, open: ReadonlyMap<string, PollOpen>) => {
  for (const [dir, { poll, close }] of polls)
    if (dir.startsWith(join(root, '/')) && !open.has(dir)) {
      polls.delete(dir);
      close();
      await poll.stop();
    }
  for (const [dir, start] of open) {
    if (polls.has(dir)) continue;
    const { read, watch, ...options } = start();
    const poll = pollEvery(dir, read, options);
    polls.set(dir, { poll, close: watch?.(poll.poke) ?? (() => {}) });
    await poll.first;
  }
  const held = await Promise.all(
    [...open.keys()].map(async dir => parseHeld(await readFileUnder(dir, heldPath).catch(() => undefined)).due)
  );
  const due = Math.min(...held.map(d => d ?? Infinity));
  return { poke: (dir: string) => polls.get(dir)?.poll.poke(), due: Number.isFinite(due) ? due : undefined };
};

/**
 * Offers each item to `take` in time order until one call takes it. `take` returns a run ID or `true` when it took
 * the item, or `false` to get it again, as first read, on a later call, even when a later read no longer returns it. Each offer is
 * written as tried first; after a crash `take` gets the time of that try, so it can find the run it started
 * instead of starting another. A taken key older than `since` is forgotten once no call offers it. A waiting item gives
 * way to a newer one with the same `slot`, which defaults to `key`.
 */
export const takeEachOnce = <T extends { at: string }>(
  dir: string,
  items: readonly T[],
  {
    since,
    key,
    slot = key,
    take,
    forget,
  }: {
    since: string;
    key: (item: T) => string;
    slot?: (item: T) => string;
    take: (item: T, tried?: string) => Promise<string | boolean>;
    forget?: (item: T) => Promise<boolean>;
  }
) =>
  withLock('taken', dir, async () => {
    const state: { taken: Record<string, { item: T; run?: string; tried?: string }>; waiting: T[] } = JSON.parse(
      (await readFileUnder(dir, 'taken.json')) ?? '{"taken":{},"waiting":[]}'
    );
    const save = () => writeFileUnder(dir, 'taken.json', JSON.stringify(state));
    const held = new Map(state.waiting.map(m => [slot(m), m]));
    const latest = new Map<string, T>();
    for (const { item } of Object.values(state.taken)) {
      const previous = latest.get(slot(item));
      if (!previous || Date.parse(item.at) > Date.parse(previous.at)) latest.set(slot(item), item);
    }
    for (const m of items) {
      const waiting = held.get(slot(m));
      const taken = latest.get(slot(m));
      const previous = waiting && taken && Date.parse(taken.at) > Date.parse(waiting.at) ? taken : (waiting ?? taken);
      if (!previous || Date.parse(m.at) >= Date.parse(previous.at)) held.set(slot(m), { ...previous, ...m });
    }
    const offered = [...held.values()].toSorted((a, b) => Date.parse(a.at) - Date.parse(b.at));
    const keys = new Set(offered.map(key));
    for (const [k, t] of Object.entries(state.taken))
      if (Date.parse(t.item.at) < Date.parse(since) && !keys.has(k) && (!forget || (await forget(t.item))))
        delete state.taken[k];
    const kept: T[] = [];
    for (const [n, m] of offered.entries()) {
      const k = key(m);
      const tried = state.taken[k]?.tried;
      if (state.taken[k] && tried === undefined) continue;
      state.taken[k] = { item: m, tried: tried ?? new Date().toISOString() };
      state.waiting = [...kept, ...offered.slice(n)];
      await save();
      const took = await take(m, tried);
      if (took === false) {
        delete state.taken[k];
        kept.push(m);
      } else state.taken[k] = { item: m, ...(typeof took === 'string' && { run: took }) };
    }
    state.waiting = kept;
    await save();
  });
