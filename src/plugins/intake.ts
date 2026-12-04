import { join } from 'node:path';
import { Schema } from 'effect';
import {
  engine,
  type Event,
  type IntakeContext,
  type PluginIntake,
  Refused,
  type WatchContext,
  type WatchInstance,
} from '../plugin.ts';
import type { Proposal } from '../proposal.ts';
import { isRunDone } from '../workflow.ts';
import { startOnClose } from './closed.ts';
import { IssueTrigger } from './defaults.ts';
import { pollEvery, readSince, takeEachOnce } from './poll.ts';

type Write = (issue: number, proposal: Proposal) => Promise<unknown>;

const formatKey = (m: Event) => `${m.issue}:${m.kind}:${m.id}`;

const readIssues = (i: Pick<WatchInstance, 'on'>, workflow: string) => {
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

type Starts = Pick<IntakeContext, 'call' | 'log'> & {
  instance: Pick<WatchInstance, 'name' | 'on'>;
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
  if (runs.some(r => !isRunDone(r))) return false;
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
  takeEachOnce(join(dir, 'intake'), events.filter(isOffered), {
    since,
    key: formatKey,
    take: (m, tried) => takeEvent(starts, m, events, tried),
  }).then(() => startOnClose(starts.call, starts.instance, events, { dir, since, self: starts.self }));

export const makeIntake = (
  makeWrite: (context: IntakeContext, i: WatchInstance) => Write,
  self: (context: IntakeContext, i: WatchInstance) => Promise<string>
) => {
  const takeEvents = async (context: IntakeContext, i: WatchInstance, since: string) => {
    const events = await i.readEvents(since);
    const starts = { ...context, instance: i, write: makeWrite(context, i), self: () => self(context, i) };
    await takeStartEvents(starts, events, { dir: i.files.dir, since }).catch((e: Error) =>
      context.log(`intake ${i.name}: ${e.message}`)
    );
    return events;
  };
  const intake: PluginIntake = async context => {
    for (const i of context.instances)
      await readSince(join(i.files.dir, 'intake'), since => takeEvents(context, i, since));
  };
  return { intake, takeEvents };
};

export const pollServed = (
  context: Pick<WatchContext, 'readInstances' | 'deliver'>,
  read: (instance: WatchInstance, since: string) => Promise<readonly Event[]>,
  { gapMs = 60_000 } = {}
) => {
  const polls = new Map<string, ReturnType<typeof pollEvery>>();
  const update = async () => {
    const live = await context.readInstances();
    for (const [name, poll] of polls)
      if (!live.some(i => i.name === name)) {
        polls.delete(name);
        await poll.stop();
      }
    for (const i of live)
      if (!polls.has(i.name))
        polls.set(
          i.name,
          pollEvery(
            i.files.dir,
            async since => {
              const events = (await read(i, since)).toSorted((a, b) => Date.parse(a.at) - Date.parse(b.at));
              const delivered = events.length ? await context.deliver({ instance: i.name, events }) : undefined;
              if (delivered && 'why' in delivered) throw new Error(delivered.why);
            },
            { everyMs: i.every * 60_000, gapMs }
          )
        );
  };
  const first = update().catch(() => {});
  const timer = setInterval(() => void update().catch(() => {}), 1000);
  return {
    poke: (instance: string) => polls.get(instance)?.poke(),
    stop: async () => {
      clearInterval(timer);
      await first;
      await Promise.all([...polls.values()].map(poll => poll.stop()));
      polls.clear();
    },
  };
};
