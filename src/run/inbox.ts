import { join } from 'node:path';
import { Effect, Schema, Semaphore } from 'effect';
import { Event } from '../event.ts';
import { readJsonlRows } from '../read.ts';
import { getEventKey } from './events.ts';
import { appendJsonlRows } from '../store.ts';

const InboxRow = Schema.Union([
  Schema.Struct({ key: Schema.String, event: Event }),
  Schema.Struct({ ack: Schema.String, drop: Schema.optionalKey(Schema.Literal(true)) }),
]);

const kindFields: Partial<Record<Event['kind'], keyof Event>> = {
  comment: 'comment',
  label: 'label',
  unlabel: 'label',
  column: 'column',
  commit: 'commit',
  check: 'check',
};

const getInboxPath = (data: string) => join(data, 'inbox', 'events.jsonl');

const getInboxKey = (m: Event) => `${getEventKey(m)}.${m.trusted}`;

const isEvent = Schema.is(Event);

const whyDropped = (m: unknown, now: number) => {
  if (!isEvent(m)) return 'not an event';
  if (m.source !== undefined) return `its source is ${m.source}`;
  if (m.call !== undefined) return 'it carries a call';
  const field = kindFields[m.kind];
  if (field && m[field] === undefined) return `a ${m.kind} event without ${field}`;
  const at = Date.parse(m.at);
  if (!/^\d{4}-\d\d-\d\dT/.test(m.at) || Number.isNaN(at)) return `bad date ${m.at}`;
  return at > now + 300_000 ? `dated ${m.at}, after now` : undefined;
};

export const readInbox = (data: string) => {
  const keys = new Set<string>();
  const pending = new Map<string, Event>();
  for (const row of readJsonlRows(getInboxPath(data), InboxRow)) {
    if ('key' in row) {
      keys.add(row.key);
      pending.set(row.key, row.event);
    } else {
      pending.delete(row.ack);
      if (row.drop) keys.delete(row.ack);
    }
  }
  return { keys, pending: [...pending].map(([key, event]) => ({ key, event })) };
};

const writers = new Map<string, Semaphore.Semaphore>();

const writeInbox = <A, E>(data: string, effect: Effect.Effect<A, E>) => {
  const writer = writers.get(data) ?? Semaphore.makeUnsafe(1);
  writers.set(data, writer);
  return writer.withPermits(1)(effect);
};

export const appendInboxEvents = (data: string, events: readonly unknown[], now = Date.now()) =>
  writeInbox(
    data,
    Effect.gen(function* () {
      const { keys } = readInbox(data);
      const rows: { key: string; event: Event }[] = [];
      let dropped = 0;
      for (const m of events) {
        const why = whyDropped(m, now);
        if (why) {
          dropped++;
          yield* Effect.logWarning(`inbox: 1 dropped event: ${why}`);
          continue;
        }
        const key = getInboxKey(m as Event);
        if (keys.has(key)) continue;
        keys.add(key);
        rows.push({ key, event: m as Event });
      }
      if (rows.length) yield* appendJsonlRows(getInboxPath(data), rows);
      return { added: rows.length, dropped };
    })
  );

export const writeInboxAcks = (data: string, keys: readonly string[], drop = false) =>
  keys.length
    ? writeInbox(
        data,
        appendJsonlRows(
          getInboxPath(data),
          keys.map(ack => ({ ack, ...(drop && { drop }) }))
        )
      )
    : Effect.void;

export const removeStaleInboxEvents = (data: string, maxAgeMs: number, now = Date.now()) =>
  Effect.gen(function* () {
    const stale = readInbox(data).pending.filter(p => now - Date.parse(p.event.at) > maxAgeMs);
    yield* writeInboxAcks(
      data,
      stale.map(p => p.key),
      true
    );
    return stale.map(p => p.event.at).toSorted()[0];
  });
