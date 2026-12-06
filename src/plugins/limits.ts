import { Option, Schema } from 'effect';
import { type Event, labelPrefix } from '../event.ts';
import { findMismatch, spendMeasures } from '../result.ts';
import { definePlugin, engine } from '../plugin.ts';
import { readFileUnder, writeFileUnder } from '../read.ts';
import { formatSpend } from '../trace.ts';
import { findTrustedLabel } from './start/label.ts';

const Positive = Schema.Finite.check(Schema.isGreaterThan(0));

const Values = Schema.Struct({ usdPerRun: Schema.optionalKey(Positive), minutes: Schema.optionalKey(Positive) }).pipe(
  Schema.encodeKeys({ usdPerRun: 'usd-per-run' })
);

const Limit = Schema.Struct({
  value: Positive,
  label: Schema.optionalKey(Schema.Struct({ name: Schema.String, actor: Schema.String, at: Schema.String })),
});
const Meta = Schema.Struct({ usdPerRun: Limit, minutes: Limit, timeout: Schema.optionalKey(Schema.Literal(true)) });
type Meta = typeof Meta.Type;

const fields = { 'usd-per-run': 'usdPerRun', minutes: 'minutes' } as const;
type Ceiling = Record<(typeof fields)[keyof typeof fields], number>;

/** @internal */
export const readLimits = (
  base: Ceiling,
  max: Ceiling,
  issue: { labels: readonly string[]; events: readonly Event[] }
): Meta | { why: string } => {
  const read = (key: keyof typeof fields): Meta['minutes'] | { why: string } => {
    const field = fields[key];
    const prefix = `${labelPrefix}${key}:`;
    const set = issue.labels.flatMap(name => {
      const event = name.startsWith(prefix) ? findTrustedLabel(issue.events, name) : undefined;
      return event ? [{ name, actor: event.actor, at: event.at }] : [];
    });
    const label = set[0];
    if (set.length > 1) return { why: `${set.map(l => l.name).join(' and ')} both set ${key}. Remove all but one.` };
    if (!label) return { value: base[field] };
    const text = label.name.slice(prefix.length);
    const value = /^\d+(\.\d+)?$/.test(text) ? Number(text) : 0;
    if (value <= 0) return { why: `${label.name} is not a number above 0.` };
    if (value > max[field])
      return {
        why: `${label.name} is over the max ${key} of ${max[field]}. Use ${max[field]} or less, or raise limits-max in settings.yaml and answer the run.`,
      };
    return { value, label };
  };
  const usdPerRun = read('usd-per-run');
  if ('why' in usdPerRun) return usdPerRun;
  const minutes = read('minutes');
  return 'why' in minutes ? minutes : { usdPerRun, minutes };
};

/** @internal */
export const formatRaise = (max: Ceiling, run: Meta, key: keyof typeof fields) => {
  const field = fields[key];
  const { value, label } = run[field];
  const from = label ? `from ${label.name}` : 'from the limits key';
  if (value >= max[field])
    return `${from}, the max. Raise limits-max ${key} in settings.yaml, then add a higher ${labelPrefix}${key} label to continue.`;
  const next = `${labelPrefix}${key}:${Math.min(max[field], Math.ceil(value * 1.5))}`;
  const upTo = max[field] === Infinity ? '' : `, up to the max of ${max[field]},`;
  return `${from}. ${label ? `Replace ${label.name} with ${next}` : `Add ${next}`}${upTo} to continue.`;
};

const wait = (why: string) => ({ verb: 'wait' as const, input: { why }, reason: 'budget' as const });

export default definePlugin({
  name: 'limits',
  keys: {
    limits: { at: ['settings', 'workflow', 'step'], schema: Values },
    'limits-max': { at: ['settings'], schema: Values },
  },
  hooks: {
    'session.checked': async ({ run, labels, events, spend, minutes, stop }, { keys, files, call: send, log }) => {
      const { limits: key, 'limits-max': max } = keys;
      const file = `${run.id}.json`;
      const before = Option.getOrUndefined(
        Schema.decodeUnknownOption(Schema.fromJsonString(Meta))(await readFileUnder(files.dir, file))
      );
      const shown = (m?: Meta) => m && { minutes: m.minutes.value, costNote: `of $${m.usdPerRun.value}` };
      const base = { usdPerRun: key.usdPerRun ?? 10, minutes: Math.min(key.minutes ?? minutes, minutes) };
      const ceiling = { usdPerRun: max.usdPerRun ?? Infinity, minutes: max.minutes ?? minutes };
      if (ceiling.minutes < minutes)
        return { ...shown(before), call: wait(`limits-max minutes is below limits.minutes ${minutes}.`) };
      if (base.usdPerRun > ceiling.usdPerRun)
        return {
          ...shown(before),
          call: wait(`usd-per-run ${base.usdPerRun} is over limits-max ${ceiling.usdPerRun}.`),
        };
      const read =
        labels && events
          ? readLimits(base, ceiling, { labels, events })
          : (before ?? readLimits(base, ceiling, { labels: [], events: [] }));
      if ('why' in read) return { ...shown(before), call: wait(read.why) };
      const timeout = stop === 'timeout' || (before?.timeout && read.minutes.value <= before.minutes.value);
      const next: Meta = timeout ? { ...read, timeout: true } : read;
      const watch = { measures: spendMeasures, pass: { properties: { usd: { maximum: next.usdPerRun.value } } } };
      const call = timeout
        ? wait(`A command ran past the ${next.minutes.value}-minute limit, ${formatRaise(ceiling, next, 'minutes')}`)
        : findMismatch(watch.pass, spend)
          ? wait(
              `Spent ${formatSpend(spend)} of the $${next.usdPerRun.value} usd-per-run limit, ${formatRaise(ceiling, next, 'usd-per-run')}`
            )
          : undefined;
      await writeFileUnder(files.dir, file, JSON.stringify(next));
      const traced = JSON.stringify(next.usdPerRun);
      if (traced !== (await readFileUnder(files.dir, `${run.id}.traced`)))
        await send(engine.writeTrace, { ...run, data: { usdPerRun: next.usdPerRun } }).then(
          () => writeFileUnder(files.dir, `${run.id}.traced`, traced),
          e => log(`limit trace of run ${run.id}: ${e}`)
        );
      return { ...shown(next), ...(call ? { call } : { watch }) };
    },
  },
});
