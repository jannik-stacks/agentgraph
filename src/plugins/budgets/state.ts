import { Schema } from 'effect';
import { getSha } from '../../hash.ts';
import { readFileUnder, writeFileUnder } from '../../read.ts';
import { runLocked } from '../drafts.ts';

const Offset = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Amount = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const Cursor = Schema.Struct({ trace: Offset, checks: Offset });
const Cursors = Schema.Record(Schema.String, Cursor);
const Sample = Schema.Struct({
  run: Schema.NonEmptyString,
  record: Schema.Literals(['trace', 'checks']),
  offset: Offset,
  at: Schema.String.check(Schema.isPattern(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/)),
  usd: Amount,
  unpriced: Schema.optionalKey(Schema.String),
});

const BudgetState = Schema.Struct({
  through: Cursors,
  days: Schema.Record(Schema.String, Amount),
});

const makeBudgetState = (
  before: typeof BudgetState.Type,
  samples: readonly (typeof Sample.Type)[],
  through: typeof Cursors.Type
) => {
  const cursors = Schema.decodeUnknownSync(Cursors)(through);
  const days = { ...before.days };
  const lastOffsets = new Map(
    Object.entries(before.through).flatMap(([run, offsets]) =>
      Object.entries(offsets).map(([record, offset]) => [JSON.stringify([run, record]), offset] as const)
    )
  );
  const ordered = [...samples]
    .map(sample => Schema.decodeUnknownSync(Sample)(sample))
    .toSorted((a, b) => a.offset - b.offset);
  for (const sample of ordered) {
    const key = JSON.stringify([sample.run, sample.record]);
    const cursor = Object.hasOwn(cursors, sample.run) ? cursors[sample.run] : undefined;
    if (sample.offset > (cursor?.[sample.record] ?? -1)) throw new Error('usage exceeds its cursor');
    if (sample.offset <= (lastOffsets.get(key) ?? -1)) continue;
    if (sample.unpriced !== undefined) throw new Error('usage has no price');
    const at = Date.parse(sample.at);
    if (!Number.isFinite(at)) throw new Error('usage has an invalid timestamp');
    const day = new Date(at).toISOString().slice(0, 10);
    const total = (days[day] ?? 0) + sample.usd;
    if (!Number.isFinite(total)) throw new Error('usage total is not finite');
    days[day] = total;
    lastOffsets.set(key, sample.offset);
  }
  for (const [run, offsets] of Object.entries(before.through))
    for (const [record, offset] of Object.entries(offsets))
      if (((Object.hasOwn(cursors, run) ? cursors[run]?.[record as keyof typeof offsets] : undefined) ?? -1) < offset)
        throw new Error('usage cursor moved backwards');
  return { through: cursors, days };
};

const readBudgetWindows = (state: typeof BudgetState.Type, now: Date, timezone = 'UTC') => {
  if (timezone !== 'UTC') throw new Error(`unsupported budget timezone ${timezone}`);
  const today = now.toISOString().slice(0, 10);
  const midnight = new Date(`${today}T00:00:00.000Z`);
  midnight.setUTCDate(midnight.getUTCDate() - ((midnight.getUTCDay() + 6) % 7));
  const week = midnight.toISOString().slice(0, 10);
  return {
    daily: state.days[today] ?? 0,
    weekly: Object.entries(state.days)
      .filter(([day]) => day >= week && day <= today)
      .reduce((sum, [, usd]) => sum + usd, 0),
  };
};

export const syncBudget = (
  dir: string,
  instance: string,
  now: Date,
  readUsage: (
    after: typeof Cursors.Type
  ) => Promise<{ samples: readonly (typeof Sample.Type)[]; through: typeof Cursors.Type }>,
  setMeasure: (key: 'dailyUsd' | 'weeklyUsd', value: number, through: typeof Cursors.Type) => Promise<unknown>,
  timezone = 'UTC'
) =>
  runLocked(`${dir}#${instance}`, async () => {
    const file = `${getSha(instance)}.json`;
    const text = await readFileUnder(dir, file);
    const before = text
      ? Schema.decodeUnknownSync(Schema.fromJsonString(BudgetState))(text)
      : { through: {}, days: {} };
    const { samples, through } = await readUsage(before.through);
    const state = makeBudgetState(before, samples, through);
    const saved = JSON.stringify(state);
    if (saved !== text) await writeFileUnder(dir, file, saved);
    const { daily, weekly } = readBudgetWindows(state, now, timezone);
    await setMeasure('dailyUsd', daily, state.through);
    await setMeasure('weeklyUsd', weekly, state.through);
    return state;
  });
