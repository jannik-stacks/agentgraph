import { Option, Schema } from 'effect';
import { type Event, type Issue, labelPrefix } from '../event.ts';
import { findMismatch, spendMeasures } from '../result.ts';
import { makePlugin } from '../plugin.ts';
import { formatSpend } from '../trace.ts';
import { findTrustedLabel } from '../workflow.ts';

const Positive = Schema.Finite.check(Schema.isGreaterThan(0));

const Key = Schema.Struct({ usdPerRun: Schema.optionalKey(Positive), minutes: Schema.optionalKey(Positive) }).pipe(
  Schema.encodeKeys({ usdPerRun: 'usd-per-run' })
);
type Key = typeof Key.Type;

const Limit = Schema.Struct({
  value: Positive,
  label: Schema.optionalKey(Schema.Struct({ name: Schema.String, actor: Schema.String, at: Schema.String })),
});
const Meta = Schema.Struct({ usdPerRun: Limit, minutes: Limit, timeout: Schema.optionalKey(Schema.Literal(true)) });
type Meta = typeof Meta.Type;

const keys = { 'usd-per-run': 'usdPerRun', minutes: 'minutes' } as const;
type Values = Record<(typeof keys)[keyof typeof keys], number>;

/** @internal */
export const readLimits = (
  base: Values,
  max: Values,
  issue: Pick<Issue, 'labels'> & { events: readonly Event[] }
): Meta | { why: string } => {
  const read = (key: keyof typeof keys): Meta['minutes'] | { why: string } => {
    const field = keys[key];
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
        why: `${label.name} is over the max ${key} of ${max[field]}. Use ${max[field]} or less, or raise the limits max in agentgraph.config.ts and answer the run.`,
      };
    return { value, label };
  };
  const usdPerRun = read('usd-per-run');
  if ('why' in usdPerRun) return usdPerRun;
  const minutes = read('minutes');
  return 'why' in minutes ? minutes : { usdPerRun, minutes };
};

/** @internal */
export const formatRaise = (max: Values, run: Meta, key: keyof typeof keys) => {
  const field = keys[key];
  const { value, label } = run[field];
  const from = label ? `from ${label.name}` : 'from the limits key';
  if (value >= max[field])
    return `${from}, the max. Raise the limits max ${key} in agentgraph.config.ts, then add a higher ${labelPrefix}${key} label to continue.`;
  const next = `${labelPrefix}${key}:${Math.min(max[field], Math.ceil(value * 1.5))}`;
  return `${from}. ${label ? `Replace ${label.name} with ${next}` : `Add ${next}`}, up to the max of ${max[field]}, to continue.`;
};

const wait = (why: string) => ({ verb: 'wait' as const, input: { why } });

const limits = ({ max = {} }: { max?: Key } = {}) =>
  makePlugin({
    name: 'limits',
    settingsSchema: Key,
    key: Key,
    on: {
      session: ({ issue, spend, minutes, stop }, { key, meta }) => {
        const before = Option.getOrUndefined(Schema.decodeUnknownOption(Meta)(meta.read()));
        const shown = (m?: Meta) => m && { minutes: m.minutes.value, costNote: `of $${m.usdPerRun.value}` };
        const base = { usdPerRun: key?.usdPerRun ?? 10, minutes: Math.min(key?.minutes ?? minutes, minutes) };
        const ceiling = { usdPerRun: max.usdPerRun ?? base.usdPerRun, minutes: max.minutes ?? minutes };
        if (ceiling.minutes < minutes)
          return { ...shown(before), call: wait(`The limits max minutes is below limits.minutes ${minutes}.`) };
        if (base.usdPerRun > ceiling.usdPerRun)
          return {
            ...shown(before),
            call: wait(`usd-per-run ${base.usdPerRun} is over the limits max of ${ceiling.usdPerRun}.`),
          };
        const read = issue
          ? readLimits(base, ceiling, issue)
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
        return { meta: next, ...shown(next), ...(call ? { call } : { watch }) };
      },
    },
  });

export default limits;
