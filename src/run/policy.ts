import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Effect, Schema } from 'effect';
import { makeNextValue, PolicyWatch } from '../result.ts';
import { parseJson, readRecordSync } from '../read.ts';
import { Store, StoreError, writeFileAtomic } from '../store.ts';
import { SessionStop } from '../schemas.ts';
import { readTotal } from './totals.ts';

const Registration = PolicyWatch.mapFields(fields => ({
  ...fields,
  key: Schema.NonEmptyString,
  owner: Schema.NonEmptyString,
  revision: Schema.NonEmptyString,
}));
const Registrations = Schema.Array(Registration);
const changes = new Map<string, { version: number; wake: Set<() => void> }>();
const getSignal = (dir: string) => {
  const signal = changes.get(dir) ?? { version: 0, wake: new Set<() => void>() };
  changes.set(dir, signal);
  return signal;
};
const getWatchPath = (dir: string) => join(dir, 'watches.json');
const readWatches = (dir: string) =>
  parseJson(Registrations, readRecordSync(getWatchPath(dir)) || '[]', getWatchPath(dir));

export const writeWatch = (
  dir: string,
  owner: string,
  key: string,
  input: typeof PolicyWatch.Type | { revision: string }
) => {
  const saved = readWatches(dir);
  const before = saved.find(watch => watch.owner === owner && watch.key === key);
  if (!('when' in input) && before?.revision !== input.revision) return false;
  if (
    'when' in input &&
    before &&
    JSON.stringify({ when: before.when, action: before.action }) === JSON.stringify(input)
  )
    return before.revision;
  const revision = randomUUID();
  const next = saved.filter(watch => watch !== before);
  if ('when' in input) next.push({ owner, key, revision, ...input });
  writeFileAtomic(getWatchPath(dir), next);
  const signal = getSignal(dir);
  signal.version++;
  for (const wake of signal.wake) wake();
  return 'when' in input ? revision : true;
};

const comparisons = {
  above: (value: number, threshold: number) => value > threshold,
  atLeast: (value: number, threshold: number) => value >= threshold,
  below: (value: number, threshold: number) => value < threshold,
  atMost: (value: number, threshold: number) => value <= threshold,
  equal: (value: number, threshold: number) => value === threshold,
  notEqual: (value: number, threshold: number) => value !== threshold,
};

export const readPolicyWait = (id: string, pending: readonly unknown[] = []) =>
  Effect.gen(function* () {
    const dir = (yield* Store).getRunDir(id);
    for (;;) {
      const saved = yield* Effect.try({
        try: () => readWatches(dir),
        catch: cause => new StoreError({ path: dir, cause }),
      });
      const waits: string[] = [];
      for (const watch of saved) {
        const { when } = watch;
        const total = yield* readTotal(dir, { value: when.measure });
        const value =
          pending.reduce<Record<string, unknown>>(
            (value, line) => makeNextValue(value, line, { value: when.measure }),
            total.value
          ).value ?? (['sum', 'count'].includes(when.measure.op) ? 0 : undefined);
        if (typeof value !== 'number' || !Number.isFinite(value))
          waits.push(`${watch.owner}/${watch.key}: measurement unavailable`);
        else if (comparisons[when.comparison](value, when.value)) waits.push(watch.action.why);
      }
      const current = yield* Effect.try({
        try: () => readWatches(dir),
        catch: cause => new StoreError({ path: dir, cause }),
      });
      if (JSON.stringify(saved) === JSON.stringify(current)) return waits.length ? waits.join('; ') : undefined;
    }
  });

export const startPolicyWatch = (id: string, pending: readonly unknown[] = []) =>
  Effect.gen(function* () {
    const signal = getSignal((yield* Store).getRunDir(id));
    let checked = -1;
    const check = Effect.gen(function* () {
      for (;;) {
        const version = signal.version;
        const why = yield* readPolicyWait(id, pending);
        if (version !== signal.version) continue;
        if (why !== undefined) return yield* new SessionStop({ reason: 'budget', detail: why });
        checked = version;
        return;
      }
    });
    const until = Effect.gen(function* () {
      for (;;) {
        const version = signal.version;
        yield* check;
        yield* Effect.callback<void>(resume => {
          const wake = () => resume(Effect.void);
          if (version !== signal.version) wake();
          else signal.wake.add(wake);
          return Effect.sync(() => {
            signal.wake.delete(wake);
          });
        });
      }
    });
    yield* check;
    return { check, until, isCurrent: () => checked === signal.version };
  });
