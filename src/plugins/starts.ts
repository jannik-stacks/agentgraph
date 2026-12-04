import { join } from 'node:path';
import { Schema } from 'effect';
import { engine, type Event, Refused, type RequestContext } from '../plugin.ts';
import type { Proposal } from '../proposal.ts';
import { isRunDone } from '../workflow.ts';
import { startOnClose } from './closed.ts';
import { IssueTrigger } from './defaults.ts';
import { takeEachOnce } from './poll.ts';

type Write = (issue: number, proposal: Proposal) => Promise<unknown>;

const formatKey = (m: Event) => `${m.issue}:${m.kind}:${m.id}`;

type Instance = { name: string; on: Record<string, Record<string, unknown>> };

const readIssues = (i: Pick<Instance, 'on'>, workflow: string) => {
  const t = i.on[workflow]?.issues;
  return Schema.is(IssueTrigger)(t) ? t : null;
};

const isStart = (t: typeof IssueTrigger.Type, m: Event) =>
  ((m.kind === 'label' || m.kind === 'reopened') && t?.label !== undefined && m.label === t.label) ||
  (m.kind === 'field' &&
    t?.column !== undefined &&
    m.field?.field === 'Status' &&
    m.field.value === t.column &&
    (t.project === undefined || t.project === m.field.project));

type Starts = Pick<RequestContext<unknown>, 'call' | 'log'> & {
  instance: Instance;
  write: Write;
  self: () => Promise<string>;
};

const takeEvent = async (
  { call, log, instance: i, write }: Starts,
  m: Event,
  events: readonly Event[],
  tried?: string
) => {
  const workflows = Object.keys(i.on);
  const runs = await call(engine.listRuns, { instance: i.name, subject: String(m.issue) });
  if (m.kind === 'unlabel') {
    const marked = new Set(workflows.filter(w => m.label !== undefined && readIssues(i, w)?.label === m.label));
    for (const r of runs.filter(r => marked.has(r.workflow) && !isRunDone(r) && m.at > (r.eventCursor ?? r.started)))
      await call(engine.stopRun, { id: r.id, instance: i.name, why: `the ${m.label} label was removed` });
    return true;
  }
  const workflow = workflows.find(w => isStart(readIssues(i, w), m));
  if (workflow === undefined) return true;
  const taken = tried && runs.find(r => r.workflow === workflow && Date.parse(r.started) >= Date.parse(tried));
  if (taken) return taken.id;
  const relabelled = events.some(
    n =>
      n.issue === m.issue &&
      n.label === m.label &&
      (n.at > m.at || (m.kind === 'reopened' && n.at === m.at)) &&
      (n.kind === 'label' || n.kind === 'unlabel')
  );
  const old = runs.some(
    r =>
      r.workflow === workflow && (m.at <= (r.eventCursor ?? r.started) || Date.parse(m.at) <= Date.parse(r.ended ?? ''))
  );
  if (relabelled || old) return true;
  if (runs.some(r => r.workflow === workflow && !isRunDone(r))) return false;
  const started = await call(engine.startRun, { instance: i.name, workflow, subject: String(m.issue) }).catch(
    (e: unknown) => {
      if (!(e instanceof Refused)) throw e;
      log(`${i.name} #${m.issue}: ${e.reason}`);
    }
  );
  const mark = readIssues(i, workflow)?.label;
  const writes: Proposal[] = [
    { kind: 'react' },
    ...(mark !== undefined && m.kind === 'field' ? [{ kind: 'label' as const, add: [mark] }] : []),
  ];
  if (started)
    for (const p of writes)
      await write(m.issue, p)
        .then(() => call(engine.writeTrace, { id: started.id, instance: i.name, data: p }))
        .catch((e: Error) => log(`${i.name} #${m.issue} ${p.kind}: ${e.message}`));
  return started?.id ?? true;
};

const isOffered = (m: Event) => m.trusted && ['label', 'unlabel', 'reopened', 'field'].includes(m.kind);

export const takeStartEvents = (
  starts: Starts,
  events: readonly Event[],
  { dir, since }: { dir: string; since: string }
) =>
  takeEachOnce(join(dir, 'starts'), events.filter(isOffered), {
    since,
    key: formatKey,
    take: (m, tried) => takeEvent(starts, m, events, tried),
  }).then(() => startOnClose(starts.call, starts.instance, events, { dir, since, self: starts.self }));
