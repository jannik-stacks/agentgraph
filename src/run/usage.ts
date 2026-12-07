import { Effect, Stream } from 'effect';
import type { UsageCursor, UsageSample } from '../result.ts';
import { Store, StoreError } from '../store.ts';

export const readUsageSamples = (after: typeof UsageCursor.Type = {}) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const samples: (typeof UsageSample.Type)[] = [];
    const through: Record<string, { trace: number; checks: number }> = {};
    for (const run of yield* store.listRecords()) {
      const position = { trace: 0, checks: 0 };
      through[run.id] = position;
      const sessions = new Map<string | undefined, string>();
      const trace = yield* Stream.runCollect(store.read(run.id));
      if (!trace.length)
        return yield* new StoreError({ path: run.id, cause: new Error('saved usage trace is missing') });
      for (const [index, line] of trace.entries()) {
        if (!('sessionEvent' in line)) continue;
        if (line.sessionEvent.type === 'start') sessions.set(line.key, line.sessionEvent.session);
        if (line.sessionEvent.type !== 'usage') continue;
        position.trace = index + 1;
        if (position.trace <= (after[run.id]?.trace ?? 0)) continue;
        const event = line.sessionEvent;
        const session = sessions.get(line.key);
        samples.push({
          run: run.id,
          record: 'trace',
          offset: position.trace,
          at: line.at,
          ...(session && { session }),
          usd: event.usd ?? 0,
          ...(event.unpriced
            ? { unpriced: event.unpriced }
            : event.usd === undefined
              ? { unpriced: 'Usage price is unavailable' }
              : {}),
        });
      }
      for (const [index, entry] of (yield* store.readChecks(run.id)).entries()) {
        position.checks = index + 1;
        if (position.checks <= (after[run.id]?.checks ?? 0)) continue;
        samples.push({
          run: run.id,
          record: 'checks',
          offset: position.checks,
          at: entry.at,
          usd: entry.usd,
          ...(entry.unpriced && { unpriced: entry.unpriced }),
        });
      }
    }
    for (const [run, position] of Object.entries(after))
      if (position.trace > (through[run]?.trace ?? 0) || position.checks > (through[run]?.checks ?? 0))
        return yield* new StoreError({ path: run, cause: new Error('usage position is ahead of the saved records') });
    return { samples, through };
  });
