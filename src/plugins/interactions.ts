import type { Event } from './events.ts';
import { isWaitingOnPeople, type Run, type RunRecord, type Trace } from '../record.ts';
import type { ReadRunFacts } from './requests.ts';

const findInputCoverage = (
  run: Pick<RunRecord, 'started'>,
  trace: readonly (Trace | (typeof ReadRunFacts.successSchema.Type.trace)[number])[]
) => {
  const since = trace.flatMap(t => ('inputs' in t ? [t.inputs.since] : []))[0];
  return since === undefined ? 'missing' : since > run.started ? 'partial' : 'complete';
};

const sumWaitMs = (
  run: Pick<RunRecord, 'ended'>,
  trace: readonly (Trace | (typeof ReadRunFacts.successSchema.Type.trace)[number])[],
  now: string
) => {
  const state: Partial<Pick<Run, 'status' | 'waiting'>> = {};
  let from: string | undefined;
  let waited = 0;
  for (const t of trace) {
    if (!('saved' in t)) continue;
    if ('status' in t.saved) state.status = t.saved.status;
    if ('waiting' in t.saved) {
      if (t.saved.waiting !== undefined && t.saved.waiting !== false) state.waiting = { on: 'engine' };
      else delete state.waiting;
    }
    for (const key of t.cleared ?? []) if (key === 'status' || key === 'waiting') delete state[key];
    if (isWaitingOnPeople(state)) from ??= t.at;
    else if (from !== undefined) {
      waited += Date.parse(t.at) - Date.parse(from);
      from = undefined;
    }
  }
  const tail = from === undefined ? 0 : Math.max(0, Date.parse(run.ended ?? now) - Date.parse(from));
  return { waited: waited + tail, open: run.ended === undefined ? tail : 0 };
};

export const sumHumanInteractions = (
  runs: readonly {
    run: Pick<RunRecord, 'started' | 'ended'>;
    trace: readonly (Trace | (typeof ReadRunFacts.successSchema.Type.trace)[number])[];
  }[],
  now: string
) => {
  const people = new Map<string, Pick<Event, 'kind' | 'review'>>();
  for (const { run, trace } of runs)
    for (const t of trace)
      if (
        'event' in t &&
        !t.event.bot &&
        t.event.source !== 'run' &&
        t.event.at >= run.started &&
        t.event.at <= (run.ended ?? now)
      )
        people.set(`${t.event.issue}#${t.event.id}`, t.event);
  const count = (is: (m: Pick<Event, 'kind' | 'review'>) => boolean) => [...people.values()].filter(is).length;
  const waits = runs.map(({ run, trace }) => sumWaitMs(run, trace, now));
  const coverages = new Set(runs.map(({ run, trace }) => findInputCoverage(run, trace)));
  return {
    coverage: (['missing', 'partial'] as const).find(c => coverages.has(c)) ?? 'complete',
    comments: count(m => m.kind === 'comment' && !m.review),
    reviews: count(m => m.kind === 'approved' || m.kind === 'changes_requested' || !!m.review),
    labels: count(m => m.kind === 'label' || m.kind === 'unlabel'),
    requests: count(m => m.kind === 'review_requested'),
    waitSeconds: Math.round(waits.reduce((a, w) => a + w.waited, 0) / 1000),
    openWaitSeconds: Math.round(waits.reduce((a, w) => a + w.open, 0) / 1000),
  };
};
