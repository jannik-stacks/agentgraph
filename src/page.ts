import { Schema } from 'effect';
import type { Event } from './plugins/events.ts';
import type { CheckEntry, RunRecord, Trace } from './record.ts';

const Tone = Schema.Literals(['amber', 'emerald', 'rose', 'violet', 'zinc']);

export const PageView = Schema.Union([
  Schema.Struct({
    view: Schema.Literal('text'),
    text: Schema.String,
    tone: Schema.optionalKey(Schema.Literals(['muted', 'warn'])),
  }),
  Schema.Struct({
    view: Schema.Literal('days'),
    title: Schema.String,
    note: Schema.String,
    chart: Schema.Literals(['counter', 'bar', 'line', 'table']),
    total: Schema.String,
    usd: Schema.optionalKey(Schema.Literal(true)),
    tones: Schema.optionalKey(Schema.Record(Schema.String, Tone)),
    rows: Schema.Array(Schema.Struct({ day: Schema.String, series: Schema.String, value: Schema.Finite })),
    skipped: Schema.optionalKey(Schema.Struct({ count: Schema.Int, why: Schema.String })),
  }),
  Schema.Struct({
    view: Schema.Literal('action'),
    text: Schema.String,
    action: Schema.Literals(['say', 'label']),
    input: Schema.Unknown,
  }),
]);
export type PageView = typeof PageView.Type;

export const PageData = Schema.Struct({ at: Schema.optionalKey(Schema.String), views: Schema.Array(PageView) });
export type PageData = typeof PageData.Type;

export type PageHost = {
  readRuns: () => Promise<RunRecord[]>;
  readRun: (run: string) => Promise<{ checks: CheckEntry[]; trace: Trace[] }>;
  readEvents: (since: string) => Promise<Event[]>;
};
