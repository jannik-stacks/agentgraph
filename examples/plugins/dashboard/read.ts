import {
  type Event,
  ListRunRecords,
  ReadEvents,
  ReadRunFacts,
  type PageData,
  type PageHost,
  sumHumanInteractions,
} from '@jannik-stacks/agi/plugins';
import { Result, Schema } from 'effect';
import { DashboardSettings, type ManifestSettings, sources, tones } from './data.ts';

const findDayStart = (today: number, daysBack: number) => today - daysBack * 86_400_000;

const formatDay = (time: number | string | Date) => new Date(time).toISOString().slice(0, 10);

const reads = new Map<string, { at: number; read: Promise<Event[]> }>();

const readCachedEvents = (call: PageHost['call'], dir: string, cursor: string) => {
  const key = `${dir}\n${cursor}`;
  const known = reads.get(key);
  if (known && Date.now() - known.at < 60_000) return known.read;
  const read = call(ReadEvents, { cursor });
  reads.set(key, { at: Date.now(), read });
  return read;
};

export const readDashboard = async (
  settings: typeof ManifestSettings.Type | undefined,
  { call, files }: PageHost & { files: { dir: string } },
  now = new Date()
): Promise<PageData> => {
  const decoded = Schema.decodeUnknownResult(DashboardSettings)(settings ?? {});
  if (Result.isFailure(decoded))
    return { views: [{ view: 'text', tone: 'warn', text: `plugins.dashboard: ${decoded.failure.message}` }] };
  const all = decoded.success.widgets;
  const today = Date.parse(formatDay(now));
  const stored = all.filter(widget => widget.source !== 'issues');
  const storeDays = Math.max(0, ...stored.map(widget => widget.days));
  const issueDays = Math.max(0, ...all.flatMap(widget => (widget.source === 'issues' ? [widget.days] : [])));
  const oldest = new Date(findDayStart(today, storeDays - 1)).toISOString();
  const isWanted = (run: { workflow: string; ended?: string }) =>
    (run.ended === undefined || run.ended >= oldest) &&
    stored.some(widget => widget.workflow === undefined || widget.workflow === run.workflow);
  const needsChecks = stored.some(widget => widget.source === 'checks');
  const needsTrace = stored.some(widget => ['humans', 'waiting', 'tokens', 'cost'].includes(widget.source));
  const [records, tracked] = await Promise.all([
    call(ListRunRecords, {}).then(runs =>
      Promise.all(
        runs.filter(isWanted).map(async run => {
          const { checks, trace } = needsChecks || needsTrace ? await call(ReadRunFacts, { id: run.id }) : { checks: [], trace: [] };
          return { run, checks, trace };
        })
      )
    ),
    issueDays
      ? readCachedEvents(call, files.dir, new Date(findDayStart(today, issueDays)).toISOString()).then(
          events => ({ events }),
          (e: Error) => ({ events: [], failure: e.message })
        )
      : { events: [] },
  ]);
  const widgets = all.map(widget => {
    const start = findDayStart(today, widget.days - 1);
    const days = Array.from({ length: widget.days }, (_, i) => formatDay(findDayStart(today, widget.days - i - 1)));
    const { series } = sources[widget.source];
    const values = new Map<string, number>(days.flatMap(day => series.map(name => [`${day}/${name}`, 0])));
    const { workflow, step } = widget;
    let skipped = 0;
    let why = '';
    const add = (at: string, name: string, value: number) => {
      const time = Date.parse(at);
      const key = `${formatDay(Number.isFinite(time) ? time : 0)}/${name}`;
      if (time >= start && time <= now.getTime() && values.has(key)) values.set(key, values.get(key)! + value);
    };
    if (widget.source === 'issues' && 'failure' in tracked) {
      skipped++;
      why = ['Tracker unread', tracked.failure].filter(Boolean).join(': ');
    }
    if (widget.source === 'issues') for (const event of tracked.events) add(event.at, event.kind, 1);
    if (widget.source === 'humans' || widget.source === 'waiting') {
      const runs = records.filter(r => workflow === undefined || workflow === r.run.workflow);
      for (const day of days) {
        const started = runs.filter(r => formatDay(r.run.started) === day);
        const covered = started.filter(r => sumHumanInteractions([r], now.toISOString()).coverage === 'complete');
        if (covered.length < started.length) {
          skipped += started.length - covered.length;
          why = 'Runs without a full record of what people did';
        }
        const sums = sumHumanInteractions(covered, now.toISOString());
        const at = `${day}T00:00:00.000Z`;
        if (widget.source === 'waiting') add(at, 'minutes', sums.waitSeconds / 60);
        else for (const name of sources.humans.series) add(at, name, sums[name]);
      }
    }
    for (const { run, checks, trace } of ['issues', 'humans', 'waiting'].includes(widget.source) ? [] : records) {
      if (workflow !== undefined && workflow !== run.workflow) continue;
      if (widget.source === 'runs') {
        if (step === undefined || step === run.step) add(run.started, run.status, 1);
      } else if (widget.source === 'checks') {
        for (const entry of checks)
          if (step === undefined || step === entry.step) add(entry.at, entry.check.pass ? 'pass' : 'fail', 1);
      } else {
        for (const line of trace) {
          if (!('sessionEvent' in line) || line.sessionEvent.type !== 'usage') continue;
          if (step !== undefined && step !== line.step) continue;
          if (widget.source === 'tokens') {
            add(line.at, 'input', line.sessionEvent.input);
            add(line.at, 'output', line.sessionEvent.output);
          } else if (line.sessionEvent.usd === undefined) {
            skipped++;
            why = 'Usage events without a reported USD cost';
          } else add(line.at, 'USD', line.sessionEvent.usd);
        }
      }
    }
    return {
      view: 'days' as const,
      title: widget.title,
      note: sources[widget.source].note,
      chart: widget.type,
      total: widget.source,
      ...(widget.source === 'cost' && { usd: true as const }),
      tones,
      rows: days.flatMap(day => series.map(name => ({ day, series: name, value: values.get(`${day}/${name}`)! }))),
      ...(skipped && { skipped: { count: skipped, why } }),
    };
  });
  return {
    at: now.toISOString(),
    views: widgets.length
      ? widgets
      : [{ view: 'text', text: 'No widgets configured in plugins.dashboard.widgets.', tone: 'muted' }],
  };
};
