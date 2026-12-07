import { open, readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { Effect, Schema, Semaphore } from 'effect';
import { getSha } from '../hash.ts';
import { parseJson, readOrUndefined, readRecordSync } from '../read.ts';
import { makeNextValue, Measure, type Result } from '../result.ts';
import { getRecordPath, writeFileAtomic, StoreError } from '../store.ts';

export const Total = Schema.Struct({
  scope: Schema.Struct({ run: Schema.String }),
  read: Schema.Struct({ trace: Schema.Finite, checks: Schema.Finite }),
  measures: Schema.Record(Schema.String, Measure),
  value: Schema.Record(Schema.String, Schema.Unknown),
});
export type Total = typeof Total.Type;

const readFileTail = async (path: string, from: number) => {
  const at = Math.max(0, from - 1);
  const file = await open(path, 'r').catch(readOrUndefined);
  const bytes = file
    ? await file
        .stat()
        .then(async ({ size }) => {
          const tail = Buffer.alloc(Math.max(0, size - at));
          await file.read(tail, 0, tail.length, at);
          return tail;
        })
        .finally(() => file.close())
    : Buffer.from(readRecordSync(path)).subarray(at);
  if (from === 0) return bytes;
  return bytes[0] === 10 ? bytes.subarray(1) : undefined;
};

const getTotalPath = (runDir: string, measures: Total['measures']) =>
  join(runDir, 'totals', `${getSha(JSON.stringify(measures)).slice(0, 16)}.json`);

const startTotal = (runDir: string, measures: Total['measures']): Total => ({
  scope: { run: basename(runDir) },
  read: { trace: 0, checks: 0 },
  measures,
  value: {},
});

const addTail = async (runDir: string, total: Total, observe?: (value: Result) => void): Promise<Total> => {
  let value: Result = total.value;
  const observed: Result[] = [];
  const read = { ...total.read };
  for (const record of ['trace', 'checks'] as const) {
    const file = getRecordPath(dirname(runDir), total.scope.run, record);
    const tail = await readFileTail(file, read[record]);
    if (!tail) return addTail(runDir, startTotal(runDir, total.measures), observe);
    const whole = tail.subarray(0, tail.lastIndexOf(10) + 1);
    for (const line of whole.toString('utf8').split('\n'))
      if (line) {
        value = makeNextValue(
          value,
          parseJson(Schema.Unknown, line, `${file} after byte ${read[record]}`),
          total.measures
        );
        observed.push(value);
      }
    read[record] += whole.length;
  }
  for (const sample of observed) observe?.(sample);
  return { ...total, read, value };
};

export const readTotalTail = (runDir: string, total: Total, observe?: (value: Result) => void) =>
  Effect.tryPromise({
    try: () => addTail(runDir, total, observe),
    catch: cause => new StoreError({ path: runDir, cause }),
  });

export const writeTotal = (runDir: string, total: Total) => {
  const path = getTotalPath(runDir, total.measures);
  return Effect.try({ try: () => writeFileAtomic(path, total), catch: cause => new StoreError({ path, cause }) });
};

const readers = new Map<string, Semaphore.Semaphore>();

export const readTotal = (runDir: string, measures: Total['measures']) => {
  const path = getTotalPath(runDir, measures);
  const reader = readers.get(path) ?? Semaphore.makeUnsafe(1);
  readers.set(path, reader);
  return reader.withPermits(1)(
    Effect.gen(function* () {
      const text = yield* Effect.tryPromise({
        try: () => readFile(path, 'utf8').catch(readOrUndefined),
        catch: cause => new StoreError({ path, cause }),
      });
      const saved = text === undefined ? undefined : Schema.decodeUnknownOption(Schema.fromJsonString(Total))(text);
      const total = saved?._tag === 'Some' ? saved.value : startTotal(runDir, measures);
      const next = yield* readTotalTail(runDir, total);
      if (next.read.trace !== total.read.trace || next.read.checks !== total.read.checks)
        yield* writeTotal(runDir, next);
      return next;
    })
  );
};
