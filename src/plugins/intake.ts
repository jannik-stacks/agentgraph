import { Schema } from 'effect';
import { waitForLock } from '../owner.ts';
import { engine, type Event, type IntakeContext, type PluginIntake, Refused, type WatchInstance } from '../plugin.ts';
import type { Proposal } from '../proposal.ts';
import { isRunDone } from '../workflow.ts';
import { startClosedRuns } from './closed.ts';
import { IssueTrigger } from './defaults.ts';

const lookbackMs = 300_000;
const cursorPath = 'intake/cursor';
const handledPath = 'intake/handled.jsonl';

type Handled = { key: string; at: string };
type Write = (issue: number, proposal: Proposal) => Promise<unknown>;

const formatKey = (m: Event) => `${m.issue}:${m.kind}:${m.id}`;

export const runInstanceIntake = async (
  i: WatchInstance,
  take: (m: Event, events: readonly Event[]) => Promise<boolean>,
  finish?: (since: string, events: readonly Event[]) => Promise<unknown>
) => {
  const release = await waitForLock('intake', i.files.dir);
  try {
    const start = Date.now();
    const cursor = Date.parse((await i.files.read(cursorPath))?.trim() || new Date(start - lookbackMs).toISOString());
    const since = new Date(cursor - lookbackMs).toISOString();
    const handled: Handled[] = ((await i.files.read(handledPath)) ?? '')
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line));
    const keys = new Set(handled.map(h => h.key));
    const events = await i.readEvents(since);
    for (const m of events) {
      if (keys.has(formatKey(m)) || !(await take(m, events))) continue;
      keys.add(formatKey(m));
      handled.push({ key: formatKey(m), at: m.at });
      await i.files.write(handledPath, handled.map(h => `${JSON.stringify(h)}\n`).join(''));
    }
    const kept = handled.filter(h => h.at >= since);
    if (kept.length < handled.length)
      await i.files.write(handledPath, kept.map(h => `${JSON.stringify(h)}\n`).join(''));
    await finish?.(since, events);
    await i.files.write(cursorPath, new Date(start).toISOString());
  } finally {
    await release();
  }
};

const readIssues = (i: WatchInstance, workflow: string) => {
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

const takeEvent = async (
  { call, log }: Pick<IntakeContext, 'call' | 'log'>,
  i: WatchInstance,
  write: Write,
  m: Event,
  events: readonly Event[]
) => {
  if (!m.trusted) return false;
  const workflows = Object.keys(i.on);
  const runs = await call(engine.listRuns, { instance: i.name, subject: String(m.issue) });
  if (m.kind === 'unlabel') {
    const marked = workflows.filter(w => m.label !== undefined && readIssues(i, w)?.label === m.label);
    for (const r of runs.filter(
      r => marked.includes(r.workflow) && !isRunDone(r) && m.at > (r.eventCursor ?? r.started)
    ))
      await call(engine.stopRun, { id: r.id, instance: i.name, why: `the ${m.label} label was removed` });
    return marked.length > 0;
  }
  const workflow = workflows.find(w => isStart(readIssues(i, w), m));
  if (workflow === undefined) return false;
  const relabelled = events.some(
    n =>
      n.issue === m.issue &&
      n.label === m.label &&
      (n.at > m.at || (m.kind === 'reopened' && n.at === m.at)) &&
      (n.kind === 'label' || n.kind === 'unlabel')
  );
  const old = runs.some(
    r =>
      (r.started !== m.at && m.at <= (r.eventCursor ?? r.started)) ||
      (r.workflow === workflow && Date.parse(m.at) <= Date.parse(r.ended ?? ''))
  );
  if (relabelled || old) return true;
  if (runs.some(r => !isRunDone(r) && r.started !== m.at)) return false;
  const started = await call(engine.startRun, { instance: i.name, workflow, subject: String(m.issue), at: m.at }).catch(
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
  return true;
};

export const makeIntake =
  (
    makeWrite: (context: IntakeContext, i: WatchInstance) => Write,
    self: (context: IntakeContext, i: WatchInstance) => Promise<string>
  ): PluginIntake =>
  async context => {
    for (const i of context.instances)
      await runInstanceIntake(
        i,
        (m, events) => takeEvent(context, i, makeWrite(context, i), m, events),
        (since, events) =>
          startClosedRuns(context.call, i, { since, read: async () => events, self: () => self(context, i) })
      );
  };
