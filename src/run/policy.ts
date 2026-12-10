import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { Effect, Schema } from 'effect';
import { makeNextValue, PolicyMatch, PolicyWatch, UsageCursor } from '../result.ts';
import { parseJson, readRecordSync } from '../read.ts';
import { Store, StoreError, startTraceWatch, writeFileAtomic } from '../store.ts';
import { SessionStop } from '../schemas.ts';
import type { RequestHost } from '../requests.ts';
import { readUsageSamples } from './usage.ts';
import { readTotal, readTotalTail, Total } from './totals.ts';

const Registration = PolicyWatch.mapFields(fields => ({
  ...fields,
  key: Schema.NonEmptyString,
  owner: Schema.NonEmptyString,
  revision: Schema.NonEmptyString,
  scope: Schema.optionalKey(Schema.Struct({ instance: Schema.NonEmptyString, run: Schema.NonEmptyString })),
  observed: Schema.optionalKey(
    Schema.Struct({ total: Total, matched: Schema.Boolean, value: Schema.optionalKey(Schema.Finite) })
  ),
  notice: Schema.optionalKey(PolicyMatch),
}));
const Registrations = Schema.Array(Registration);
const deliveries = new Map<
  string,
  { send: NonNullable<RequestHost['send']>; timer?: ReturnType<typeof setTimeout>; active: boolean }
>();
const getDeliveryKey = (dir: string, revision: string) => JSON.stringify([dir, revision]);
const Published = Schema.Struct({
  owner: Schema.String,
  key: Schema.String,
  value: Schema.Finite,
  through: UsageCursor,
  revision: Schema.String,
});
const published = new Map<
  string,
  { revision: string; generation: string; expires: number; timer: ReturnType<typeof setTimeout> }
>();
const getMeasurePath = (data: string) => join(data, 'measures.json');
const readMeasures = (data: string) => [
  ...parseJson(Schema.Array(Published), readRecordSync(getMeasurePath(data)) || '[]', getMeasurePath(data)),
];
const wakePolicies = (dir: string) => {
  for (const [path, signal] of changes)
    if (path === dir || dirname(path) === dir) {
      signal.version++;
      for (const wake of signal.wake) wake();
    }
};
export const writeMeasure = (
  data: string,
  owner: string,
  input: Pick<typeof Published.Type, 'key' | 'value' | 'through'> & { validForMs: number }
) => {
  const current = readMeasures(data);
  const before = current.find(value => value.owner === owner && value.key === input.key);
  for (const [run, at] of Object.entries(before?.through ?? {}))
    if (at.trace > (input.through[run]?.trace ?? 0) || at.checks > (input.through[run]?.checks ?? 0))
      throw new Error('published usage position cannot move backwards');
  const identical = before && before.value === input.value && isDeepStrictEqual(before.through, input.through);
  const revision = identical ? before.revision : randomUUID();
  const key = JSON.stringify([data, owner, input.key]);
  const previous = published.get(key);
  const changed = !identical || previous?.revision !== revision || previous.expires <= performance.now();
  if (!identical)
    writeFileAtomic(getMeasurePath(data), [
      ...current.filter(value => value !== before),
      { owner, key: input.key, value: input.value, through: input.through, revision },
    ]);
  clearTimeout(previous?.timer);
  const generation = randomUUID();
  const timer = setTimeout(() => {
    if (published.get(key)?.generation !== generation) return;
    published.delete(key);
    wakePolicies(data);
  }, input.validForMs);
  timer.unref();
  published.set(key, { revision, generation, expires: performance.now() + input.validForMs, timer });
  if (changed) wakePolicies(data);
  return { revision, changed };
};

const changes = new Map<string, { version: number; wake: Set<() => void> }>();
const getSignal = (dir: string) => {
  const signal = changes.get(dir) ?? { version: 0, wake: new Set<() => void>() };
  changes.set(dir, signal);
  return signal;
};
const getWatchPath = (dir: string) => join(dir, 'watches.json');
const readWatches = (dir: string) => [
  ...parseJson(Registrations, readRecordSync(getWatchPath(dir)) || '[]', getWatchPath(dir)),
];

export const readOwnedWatches = (dir: string, owner: string) =>
  readWatches(dir)
    .filter(watch => watch.owner === owner)
    .map(({ key, revision }) => ({ key, revision }));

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
  if (before) {
    const delivery = deliveries.get(getDeliveryKey(dir, before.revision));
    clearTimeout(delivery?.timer);
    deliveries.delete(getDeliveryKey(dir, before.revision));
  }
  const revision = randomUUID();
  const next = saved.filter(watch => watch !== before);
  if ('when' in input) next.push({ owner, key, revision, ...input });
  writeFileAtomic(getWatchPath(dir), next);
  getSignal(dir);
  wakePolicies(dir);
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

export const readPolicyWait = (id: string, pending: readonly unknown[] = [], fresh = true) =>
  Effect.gen(function* () {
    const dir = (yield* Store).getRunDir(id);
    retry: for (;;) {
      const data = dirname(dir);
      const saved = yield* Effect.try({
        try: () => [...readWatches(dir), ...readWatches(data)],
        catch: cause => new StoreError({ path: dir, cause }),
      });
      const waits: string[] = [];
      const boundary =
        fresh && saved.some(watch => watch.when.measure.op === 'published')
          ? (yield* readUsageSamples()).through
          : undefined;
      for (const watch of saved) {
        const { when } = watch;
        let raw: unknown;
        let total: Total | undefined;
        if (when.measure.op === 'published') {
          const { plugin, key } = when.measure;
          const record = readMeasures(data).find(value => value.owner === plugin && value.key === key);
          const ready = published.get(JSON.stringify([data, plugin, key]));
          const caught =
            !boundary ||
            Object.entries(boundary).every(
              ([run, at]) =>
                at.trace <= (record?.through[run]?.trace ?? 0) && at.checks <= (record?.through[run]?.checks ?? 0)
            );
          if (record && ready?.revision === record.revision && ready.expires > performance.now() && caught)
            raw = record.value;
        } else {
          const measure = when.measure;
          total = yield* readTotal(dir, { value: measure });
          raw =
            pending.reduce<Record<string, unknown>>(
              (value, line) => makeNextValue(value, line, { value: measure }),
              total.value
            ).value ?? (['sum', 'count'].includes(measure.op) ? 0 : undefined);
        }
        const value = typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
        const known = value !== undefined;
        const matched = known && comparisons[when.comparison](value, when.value);
        if ('command' in watch.action) {
          if (!known) waits.push(`${watch.owner}/${watch.key}: measurement unavailable`);
          else if (matched) waits.push(watch.action.why);
        } else if (watch.scope && when.measure.op !== 'published' && total) {
          const samples: Record<string, unknown>[] = [];
          const next = watch.observed
            ? yield* readTotalTail(dir, watch.observed.total, sample => samples.push(sample))
            : total;
          if (!watch.observed) samples.push(total.value);
          const current = readWatches(dir);
          const at = current.findIndex(item => item.revision === watch.revision);
          if (at >= 0) {
            let record = current[at]!;
            if (JSON.stringify(record.observed) !== JSON.stringify(watch.observed)) continue retry;
            for (const sample of samples) {
              const observed = sample.value ?? (['sum', 'count'].includes(when.measure.op) ? 0 : undefined);
              if (typeof observed !== 'number' || !Number.isFinite(observed) || observed === record.observed?.value)
                continue;
              const matches = comparisons[when.comparison](observed, when.value);
              const crossing = matches && !record.observed?.matched;
              const now = new Date().toISOString();
              const notice =
                record.notice ??
                (crossing
                  ? {
                      ...watch.scope,
                      id: randomUUID(),
                      sequence: 0,
                      key: watch.key,
                      revision: watch.revision,
                      first: { at: now, value: observed },
                      latest: { at: now, value: observed, matched: matches },
                      crossings: 0,
                    }
                  : undefined);
              Object.assign(record, {
                observed: { total: next, matched: matches, value: observed },
                ...(notice && {
                  notice: {
                    ...notice,
                    sequence: notice.sequence + 1,
                    latest: { at: now, value: observed, matched: matches },
                    crossings: notice.crossings + Number(crossing),
                  },
                }),
              });
            }
            record = { ...record, observed: { matched: false, ...record.observed, total: next } };
            current[at] = record;
            writeFileAtomic(getWatchPath(dir), current);
          }
          scheduleNotice(dir, watch.revision);
        }
      }
      const current = yield* Effect.try({
        try: () => [...readWatches(dir), ...readWatches(data)],
        catch: cause => new StoreError({ path: dir, cause }),
      });
      if (saved.map(w => w.revision).join() === current.map(w => w.revision).join())
        return waits.length ? waits.join('; ') : undefined;
    }
  });

export const startPolicyWatch = (id: string, pending: readonly unknown[] = []) =>
  Effect.gen(function* () {
    const signal = getSignal((yield* Store).getRunDir(id));
    let checked = -1;
    const check = (fresh = false) =>
      Effect.gen(function* () {
        for (;;) {
          const version = signal.version;
          const why = yield* readPolicyWait(id, pending, fresh);
          if (version !== signal.version) continue;
          if (why !== undefined) return yield* new SessionStop({ reason: 'budget', detail: why });
          checked = version;
          return;
        }
      });
    const until = Effect.gen(function* () {
      for (;;) {
        const version = signal.version;
        yield* check();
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
    yield* check(true);
    return { check: check(), admit: check(true), until, isCurrent: () => checked === signal.version };
  });

const scheduleNotice = (dir: string, revision: string, retryMs?: number) => {
  const delivery = deliveries.get(getDeliveryKey(dir, revision));
  const watch = readWatches(dir).find(watch => watch.revision === revision);
  if (!delivery || delivery.active || !watch?.notice || !('request' in watch.action)) return;
  clearTimeout(delivery.timer);
  const debounce = watch.action.debounce ?? { waitMs: 0, maxWaitMs: 0 };
  const due = Math.min(
    Date.parse(watch.notice.latest.at) + debounce.waitMs,
    Date.parse(watch.notice.first.at) + debounce.maxWaitMs
  );
  delivery.timer = setTimeout(
    async () => {
      delivery.active = true;
      try {
        const current = readWatches(dir).find(watch => watch.revision === revision);
        if (!current?.notice || !('request' in current.action)) {
          delivery.active = false;
          return;
        }
        const notice = current.notice;
        await delivery.send(
          current.action.request,
          current.action.digest,
          { input: current.action.input, match: notice },
          new AbortController().signal
        );
        const saved = readWatches(dir);
        const at = saved.findIndex(watch => watch.revision === revision);
        if (at >= 0 && saved[at]!.notice?.sequence === notice.sequence) {
          const { notice: _, ...record } = saved[at]!;
          saved[at] = record;
          writeFileAtomic(getWatchPath(dir), saved);
        }
        delivery.active = false;
        scheduleNotice(dir, revision);
      } catch (error) {
        delivery.active = false;
        console.error(`policy notification ${revision}: ${String(error)}`);
        scheduleNotice(dir, revision, 1000);
      }
    },
    retryMs ?? Math.max(0, due - Date.now())
  );
  delivery.timer.unref();
};

export const startPolicyNotices = (id: string, dir: string, revision: string, host: RequestHost, instance: string) =>
  Effect.gen(function* () {
    if (!host.send) return;
    const saved = readWatches(dir);
    const at = saved.findIndex(watch => watch.revision === revision);
    if (at >= 0) {
      saved[at] = { ...saved[at]!, scope: { instance, run: id } };
      writeFileAtomic(getWatchPath(dir), saved);
    }
    const key = getDeliveryKey(dir, revision);
    const delivery = deliveries.get(key) ?? { send: host.send, active: false };
    delivery.send = host.send;
    deliveries.set(key, delivery);
    const store = yield* Store;
    startTraceWatch(
      dir,
      () =>
        readPolicyWait(id).pipe(
          Effect.provideService(Store, store),
          Effect.asVoid,
          Effect.catch(error => Effect.logWarning('policy observation failed', error))
        ),
      'policy'
    );
    yield* readPolicyWait(id);
    scheduleNotice(dir, revision);
  });
