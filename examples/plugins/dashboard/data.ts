import { Effect, Schema } from 'effect';

export const sources = {
  runs: { series: ['running', 'waiting', 'done', 'stopped'], note: 'Current state by start day' },
  checks: { series: ['pass', 'fail'], note: 'All check attempts by check day' },
  tokens: { series: ['input', 'output'], note: 'Reported usage by event day' },
  cost: { series: ['USD'], note: 'Reported usage by event day' },
  issues: { series: ['comment', 'closed', 'merged'], note: 'Tracker comments, closes and merges by event day' },
  humans: {
    series: ['comments', 'reviews', 'labels', 'requests'],
    note: 'What people did during runs, each action once, by run start day',
  },
  waiting: { series: ['minutes'], note: 'Time runs waited for a person, by run start day' },
} as const;

export const tones = {
  waiting: 'amber',
  done: 'emerald',
  stopped: 'zinc',
  pass: 'emerald',
  fail: 'rose',
  output: 'violet',
  closed: 'zinc',
  merged: 'violet',
} as const;

const DashboardWidget = Schema.Struct({
  title: Schema.String.check(Schema.isNonEmpty()),
  type: Schema.Literals(['counter', 'line', 'bar', 'table']),
  source: Schema.Literals(Object.keys(sources) as (keyof typeof sources)[]),
  days: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 90 })),
  workflow: Schema.optionalKey(Schema.String),
  step: Schema.optionalKey(Schema.String),
});

export const ManifestSettings = Schema.Struct({
  widgets: Schema.optionalKey(Schema.Array(DashboardWidget).check(Schema.isMaxLength(24))),
});

export const DashboardSettings = Schema.Struct({
  widgets: Schema.Array(
    DashboardWidget.check(
      Schema.makeFilter(widget => {
        const set = (['workflow', 'step'] as const).filter(field => widget.source === 'issues' && field in widget);
        return !set.length || `widget "${widget.title}" sets ${set.join(' and ')}, but issues widgets take no workflow or step`;
      })
    )
  )
    .check(Schema.isMaxLength(24))
    .pipe(Schema.withDecodingDefault(Effect.succeed([]))),
});
