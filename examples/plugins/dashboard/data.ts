import { Schema } from 'effect';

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

const widget = {
  title: Schema.String.check(Schema.isNonEmpty()),
  type: Schema.Literals(['counter', 'line', 'bar', 'table']),
  days: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 90 })),
};

const stored = Object.keys(sources).filter(source => source !== 'issues') as Exclude<keyof typeof sources, 'issues'>[];

export const DashboardSettings = Schema.Struct({
  widgets: Schema.optionalKey(
    Schema.Array(
      Schema.Union([
        Schema.Struct({ ...widget, source: Schema.Literal('issues') }),
        Schema.Struct({
          ...widget,
          source: Schema.Literals(stored),
          workflow: Schema.optionalKey(Schema.String),
          step: Schema.optionalKey(Schema.String),
        }),
      ])
    ).check(Schema.isMaxLength(24))
  ),
});
