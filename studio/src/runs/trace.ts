import { Option, Schema, Struct } from 'effect';
import { listedRunFields, type RunLineCount, type ServedRun } from '../../../src/actions.ts';
import type { Located } from '../../../src/plugins/github/locate.ts';
import { getRunSpend } from '../../../src/trace.ts';
import { makeRunTrail } from '../graph/visits.ts';
import { formatOutcomeDetail } from '../../../src/workflow.ts';
import type { Draft } from '../../../src/proposal.ts';
import { Proposal } from '../../../src/plugins/proposal.ts';
import { type CheckResult } from '../../../src/result.ts';
import { type Outcome, type RunRecord, type TimelineLine, type Trace, isOnSubject } from '../../../src/record.ts';

export const formatNumber = (n: number) =>
  Math.abs(n) >= 1e6
    ? `${(n / 1e6).toFixed(2)}M`
    : Math.abs(n) >= 1e4
      ? `${(n / 1e3).toFixed(1)}k`
      : String(Number.isInteger(n) ? n : Number(n.toPrecision(3)));

export const mergeLines = (...lists: TimelineLine[][]): TimelineLine[] =>
  lists.flat().toSorted((a, b) => a.at.localeCompare(b.at));

export const getRunLineCount = (lines: TimelineLine[]): typeof RunLineCount.Type => {
  const checks = lines.filter(line => 'check' in line).length;
  return { trace: lines.length - checks, checks };
};

export const formatCheckValue = ({ value, share }: Pick<CheckResult, 'value' | 'share'>) =>
  [
    ...Object.entries(value ?? {}).map(
      ([k, v]) => `${k} ${typeof v === 'number' ? formatNumber(v) : JSON.stringify(v)}`
    ),
    ...(share === undefined ? [] : [`${Math.round(share * 100)}% of items passed`]),
  ].join(', ');

export const formatOutcome = (o: Outcome) =>
  o.kind === 'failed'
    ? [
        ...o.checks.map(c => `${c.check} failed`),
        ...o.proposals.map(a => `${a.proposal.kind} failed`),
        ...o.problems,
      ].join('; ')
    : formatOutcomeDetail(o);

export const pickProposal = (draft: typeof Draft.Type): Proposal | undefined =>
  Schema.is(Proposal)(draft) ? draft : undefined;

export const findTraceLinks = (trace: Trace[]): { pull?: string; branch?: string } => {
  let pull: string | undefined;
  let branch: string | undefined;
  for (const line of trace) {
    if (!('applied' in line) || !line.applied.ok) continue;
    const { url } = line.applied;
    const p = pickProposal(line.applied.proposal);
    if (!p) continue;
    if ('branch' in p) branch = p.branch;
    if (p.kind === 'pull_request') pull = url ?? pull;
    else if (p.kind === 'comment') pull = /^Pull request: (\S+)$/m.exec(p.body)?.[1] ?? pull;
  }
  return { ...(pull && { pull }), ...(branch && { branch }) };
};

const LimitLine = Schema.Struct({
  plugin: Schema.Literal('limits'),
  data: Schema.Struct({
    usdPerRun: Schema.Struct({
      label: Schema.optionalKey(Schema.Struct({ name: Schema.String, actor: Schema.String })),
    }),
  }),
});

export const findLimitSource = (lines: TimelineLine[]) => {
  const line = lines.flatMap(l => Option.toArray(Schema.decodeUnknownOption(LimitLine)(l))).at(-1);
  const label = line?.data.usdPerRun.label;
  return line && (label ? `usd-per-run from ${label.name}, added by ${label.actor}` : 'usd-per-run from settings.yaml');
};

export const makeRunSummary = (run: RunRecord, lines: TimelineLine[]) => ({
  ...getRunSpend(lines),
  ...(findLimitSource(lines) && { limit: findLimitSource(lines)! }),
  ...(lines.length > 0 && { lastAt: lines.at(-1)!.at }),
  trail: isOnSubject(run) ? makeRunTrail(lines) : [],
  urls: lines.flatMap(line =>
    'applied' in line && line.applied.url && ['issue', 'merge'].includes(line.applied.proposal.kind)
      ? [line.applied.url]
      : []
  ),
});

export const pickListedRun = (run: RunRecord, body: boolean) =>
  Struct.pick(
    run,
    listedRunFields.filter(k => body || k !== 'body')
  );

export type TraceLineWithKey<K extends string> = Extract<TimelineLine, Record<K, unknown>>;

export type SessionTraceLines = {
  prompt?: TraceLineWithKey<'prompt'>;
  events: TraceLineWithKey<'sessionEvent'>[];
  end?: TraceLineWithKey<'session'>;
};

export const splitTraceIntoVisitedSteps = (trace: TimelineLine[]) => {
  const visits: { step: string; parts: (SessionTraceLines | TimelineLine)[]; lines: TimelineLine[] }[] = [];
  const keyed = new Map<string, SessionTraceLines>();
  let open: SessionTraceLines | undefined;
  for (const line of trace) {
    if (visits.at(-1)?.step !== line.step) {
      visits.push({ step: line.step, parts: [], lines: [] });
      open = undefined;
    }
    visits.at(-1)!.lines.push(line);
    const parts = visits.at(-1)!.parts;
    const fresh = (): SessionTraceLines => {
      const made: SessionTraceLines = { events: [] };
      parts.push(made);
      return made;
    };
    if (!('prompt' in line || 'sessionEvent' in line || 'session' in line)) {
      parts.push(line);
      continue;
    }
    if (line.key !== undefined) {
      const session = keyed.get(line.key) ?? fresh();
      keyed.set(line.key, session);
      if ('prompt' in line) session.prompt = line;
      else if ('sessionEvent' in line) session.events.push(line);
      else session.end = line;
      continue;
    }
    if ('prompt' in line) (open = fresh()).prompt = line;
    else if ('sessionEvent' in line) {
      const started = open?.events.some(e => e.sessionEvent.type === 'start');
      if (!open || (line.sessionEvent.type === 'start' && started)) open = fresh();
      open.events.push(line);
    } else {
      const id = line.session.id;
      const same = parts.findLast(
        (p): p is SessionTraceLines =>
          'events' in p &&
          !p.end &&
          p.events.some(e => e.sessionEvent.type === 'start' && e.sessionEvent.session === id)
      );
      (same ?? open ?? fresh()).end = line;
      if (!same || same === open) open = undefined;
    }
  }
  return visits;
};

export const findLineAt = (trace: TimelineLine[], at: string | null) =>
  at === null
    ? undefined
    : (trace.find(l => 'applied' in l && l.applied.at === at) ??
      trace.find(l => l.at === at) ??
      trace.find(l => 'applied' in l && l.at >= at) ??
      trace.find(l => l.at >= at));

export const appendQueryParam = (href: string, key: string, value: string | null | undefined) =>
  value ? `${href}${href.includes('?') ? '&' : '?'}${key}=${encodeURIComponent(value)}` : href;

export const makeRunKey = (instance: string | undefined, id: string) => JSON.stringify([instance ?? '', id]);

export const makeRunLink = (run: string, at?: string, data?: string | null) =>
  appendQueryParam(`/runs/${encodeURIComponent(run)}${at ? `?at=${at}` : ''}`, 'data', data);

export const makeGraphLink = (r: ServedRun, step: string) =>
  `/graph?run=${encodeURIComponent(`${r.fixture}:${r.run.id}`)}&step=${encodeURIComponent(`${r.run.workflow}/${step}`)}`;

export const makeLocatedLink = (found: Located) =>
  'run' in found ? makeRunLink(found.run, found.at) : `/runs?issue=${found.issue}`;

export const isGitHubRef = (text: string) =>
  /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/(?:issues|pull)\/\d+\S*$/.test(text) || /^\d{7,}$/.test(text);
