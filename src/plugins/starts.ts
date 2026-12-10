import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { Effect, Schema } from 'effect';
import type { Rpc } from 'effect/rpc';
import { fileStore, Store, readRunSync, readTraceSync } from '../store.ts';
import { findUntakenCalls } from '../verbs.ts';
import { parseJson, readFileUnder } from '../read.ts';
import { engine, type Event, type Issue, type Move, Refused, type RequestContext } from '../plugin.ts';
import type { Proposal } from './proposal.ts';
import { TrackerError } from '../subjects.ts';
import { Frozen, isOnSubject, type Checkpoint, type Run } from '../record.ts';
import { isRunDone } from '../workflow.ts';
import { startOnClose } from './closed.ts';
import { unmarkedNote } from './context.ts';
import { IssueTrigger } from './defaults.ts';
import { takeEachOnce } from './poll.ts';
import { readReplyTarget, removeReplyTarget, writeReplyTarget } from './replies.ts';
import { readThreadLedger, writeThreadRejected, writeThreadTargets } from './thread-ledger.ts';

export const settledLookbackMs = 86_400_000;

type Write = (issue: number, proposal: Proposal) => Promise<unknown>;

const formatKey = (m: Event) => `${m.issue}:${m.kind}:${m.id}`;

const formatVersionKey = (m: Event) =>
  m.comment
    ? `${formatKey(m)}:${createHash('sha256')
        .update(JSON.stringify([m.comment.body, m.comment.edited, m.trusted]))
        .digest('hex')
        .slice(0, 16)}`
    : formatKey(m);

type Instance = Pick<Rpc.Success<typeof engine.readInstances>[number], 'name' | 'data' | 'on' | 'tracker'>;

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
  read: (issue: number) => Promise<Issue>;
  self: () => Promise<string>;
  command?: (m: Event) => Promise<boolean | undefined>;
  targetDir?: string;
};

const usualMoves: Partial<Record<Event['kind'], Move>> = {
  approved: 'pass',
  changes_requested: 'back',
  merged: 'pass',
};

const isMove = (m: Event) =>
  m.kind === 'closed' || m.kind in usualMoves || (m.kind === 'label' && m.label === 'approved');

const formatPlace = (c: NonNullable<Event['comment']>) => `${c.path}${c.line ? `:${c.line}` : ''}`;

const formatLineNote = ({ comment: c }: Event) => `${formatPlace(c!)}, id ${c!.under ?? c!.id}: ${c!.body}`;

const isLineNote = (l: Event, m: Event, since: string) =>
  l.issue === m.issue && l.trusted && !!l.comment?.path && l.at > since && l.at <= m.at;

type Offered = Event & { notes?: readonly Event[] };

const takeMove = async (
  { call, log, instance: i, write, read, targetDir }: Starts,
  m: Offered,
  events: readonly Event[]
) => {
  const all = (await call(engine.listRuns, { instance: i.name }))
    .filter(isOnSubject)
    .filter(run => run.subject.plugin === i.tracker?.plugin);
  if (!all.length) return false;
  const own = all.filter(r => r.subject.id === String(m.issue));
  const issue = await read(m.issue);
  if (m.kind === 'closed' && issue.state === 'merged') return [];
  const pull = issue.pull?.branch;
  const runs = pull ? all.filter(r => r.branch === pull) : own;
  const merges = m.kind === 'closed' ? events.filter(n => n.kind === 'merged' && n.trusted) : [];
  const merged = await Promise.all(merges.map(async n => (await read(n.issue)).pull?.branch));
  let taken = true;
  for (const r of runs) {
    const since = r.started;
    if (isRunDone(r)) {
      if (targetDir && (await readThreadLedger(targetDir, r.id)).targets.some(t => t.trigger === formatKey(m)))
        await writeThreadRejected(targetDir, r.id, formatKey(m));
      continue;
    }
    if (m.at < since || merged.includes(r.branch)) continue;
    const set = m.bot ? undefined : (i.on[r.workflow]?.[m.kind] as Move | undefined);
    const move = m.kind === 'closed' ? 'stop' : m.kind === 'label' ? 'pass' : (set ?? usualMoves[m.kind]!);
    const notes = (m.notes ?? []).filter(l => l.at > since);
    const why = [m.comment?.body.trim() || m.kind.replace('_', ' '), ...notes.map(formatLineNote)].join('\n');
    const id = { id: r.id, instance: i.name, reply: m.issue, at: m.at, actor: m.actor, key: formatKey(m) };
    if (notes.length && targetDir && move !== 'none') {
      for (const note of notes) await writeReplyTarget(targetDir, note);
      await writeThreadTargets(
        targetDir,
        r.id,
        notes.flatMap(note =>
          note.comment
            ? [
                {
                  issue: note.issue,
                  id: note.comment.id,
                  under: note.comment.under ?? note.comment.id,
                  at: note.at,
                  trigger: id.key,
                },
              ]
            : []
        )
      );
    }
    const moved = await (
      move === 'none'
        ? Promise.resolve(undefined)
        : move === 'stop'
          ? call(engine.stopRun, { ...id, why })
          : move === 'answer'
            ? call(engine.tellRun, { ...id, text: why })
            : call(engine.moveRun, { ...id, move, ...(move === 'back' && { why }) })
    ).catch(async (e: unknown) => {
      if (!(e instanceof Refused)) throw e;
      taken = false;
      if (targetDir && notes.length) await writeThreadRejected(targetDir, r.id, id.key);
    });
    if (moved && m.kind === 'label')
      await write(m.issue, { kind: 'react' })
        .then(() => call(engine.writeTrace, { ...id, data: { kind: 'react' } }))
        .catch((e: Error) => log(`${i.name} #${m.issue} react: ${e.message}`));
  }
  return taken && runs;
};

const isRemark = (m: Event) =>
  m.trusted &&
  !m.bot &&
  !m.call &&
  ['comment', 'approved', 'changes_requested'].includes(m.kind) &&
  !!m.comment?.body.trim();

const tellOwner = async ({ call, log, instance: i, write, read }: Starts, m: Event) => {
  const c = m.comment!;
  const at = c.at ?? m.at;
  const branch = (await read(m.issue)).pull?.branch;
  const pulled = branch
    ? (await call(engine.listRuns, { instance: i.name }))
        .filter(isOnSubject)
        .filter(r => r.subject.plugin === i.tracker?.plugin && r.branch === branch)
    : [];
  const runs = pulled.length
    ? pulled
    : (i.tracker
        ? await call(engine.listRuns, { instance: i.name, subject: { plugin: i.tracker.plugin, id: String(m.issue) } })
        : []
      )
        .filter(isOnSubject)
        .filter(run => run.subject.plugin === i.tracker?.plugin);
  const owners = runs
    .filter(r => r.started < at && r.workflow in i.on)
    .toSorted((a, b) => b.started.localeCompare(a.started) || b.id.localeCompare(a.id));
  for (const r of owners) {
    if (r.status === 'running' && i.on[r.workflow]?.conflict !== undefined) return false;
    if (isRunDone(r) && Date.parse(m.at) < Date.now() - settledLookbackMs) continue;
    const id = {
      id: r.id,
      instance: i.name,
      reply: m.issue,
      at,
      actor: m.actor,
      key: `${m.issue}:${c.id}${c.edited ? `:${c.edited}` : ''}`,
    };
    const text = `${c.path === undefined ? c.body : `${formatPlace(c)}: ${c.body}`}\n\n${unmarkedNote}`;
    const sent = await call(engine.tellRun, { ...id, text, comment: c.id }).catch((e: unknown) => {
      if (!(e instanceof Refused)) throw e;
      if (!e.busy) log(`${i.name} #${m.issue}: ${e.reason}`);
      return e.busy && 'busy';
    });
    if (sent === 'busy') return false;
    if (!sent) continue;
    const react = { kind: 'react', comment: c.id, ...(c.path !== undefined && { review: true }) } as const;
    await write(m.issue, react)
      .then(() => call(engine.writeTrace, { ...id, data: react }))
      .catch((e: Error) => log(`${i.name} #${m.issue} react: ${e.message}`));
    return r.id;
  }
  return true;
};

const takeEvent = async (starts: Starts, m: Offered, events: readonly Event[]) => {
  const { call, instance: i } = starts;
  const workflows = Object.keys(i.on);
  const triggered = workflows.filter(w => isStart(readIssues(i, w), m));
  const starting = triggered.length && (await starts.read(m.issue)).pull ? [] : triggered;
  const moved = isMove(m) ? await takeMove(starts, m, events) : [];
  if (moved === false && !starting.length) return false;
  if (moved && isRemark(m) && (m.kind !== 'changes_requested' || moved.every(isRunDone)))
    return (
      events.some(n => n.kind === 'changes_requested' && isLineNote(m, n, '')) ||
      ((await starts.command?.(m)) ?? tellOwner(starts, m))
    );
  const runs = (
    i.tracker
      ? await call(engine.listRuns, { instance: i.name, subject: { plugin: i.tracker.plugin, id: String(m.issue) } })
      : []
  )
    .filter(isOnSubject)
    .filter(run => run.subject.plugin === i.tracker?.plugin);
  if (m.kind === 'unlabel') {
    const marked = new Set(workflows.filter(w => m.label !== undefined && readIssues(i, w)?.label === m.label));
    for (const r of runs.filter(r => marked.has(r.workflow) && !isRunDone(r) && m.at > r.started))
      await call(engine.stopRun, {
        id: r.id,
        instance: i.name,
        actor: m.actor,
        why: `the ${m.label} label was removed`,
      });
    return true;
  }
  const relabelled = events.some(
    n =>
      n.issue === m.issue &&
      n.label === m.label &&
      (n.at > m.at || (m.kind === 'reopened' && n.at === m.at)) &&
      (n.kind === 'label' || n.kind === 'unlabel')
  );
  if (relabelled) return moved !== false;
  const took = [];
  for (const workflow of starting) took.push(await startWorkflow(starts, m, runs, workflow));
  return moved === false || took.includes(false) ? false : (took.find(t => typeof t === 'string') ?? true);
};

const startWorkflow = async (
  { call, log, instance: i, write }: Starts,
  m: Event,
  runs: readonly Run[],
  workflow: string
) => {
  const at = Date.parse(m.at);
  const taken = runs.find(r => r.workflow === workflow && Date.parse(r.started) === at);
  if (taken) return taken.id;
  const old = runs.some(
    r => r.workflow === workflow && (at <= Date.parse(r.started) || at <= Date.parse(r.ended ?? ''))
  );
  if (old) return true;
  if (runs.some(r => r.workflow === workflow && !isRunDone(r))) return false;
  const start = { instance: i.name, workflow, subject: String(m.issue), at: m.at, key: formatKey(m) };
  const started = await call(engine.startRun, start).catch((e: unknown) => {
    if (!(e instanceof Refused)) throw e;
    log(`${i.name} #${m.issue}: ${e.reason}`);
    return e.busy && 'busy';
  });
  if (started === 'busy') return false;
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

const isOffered = (m: Event) =>
  isRemark(m) || (m.trusted && (isMove(m) || ['label', 'unlabel', 'reopened', 'field'].includes(m.kind)));

export const takeStartEvents = (
  starts: Starts,
  events: readonly Event[],
  { dir, since, targetDir = dirname(dir) }: { dir: string; since: string; targetDir?: string }
) =>
  takeEachOnce(
    join(dir, 'starts'),
    events.filter(isOffered).map(m => {
      const notes = m.kind === 'changes_requested' ? events.filter(l => isLineNote(l, m, '')) : [];
      return notes.length ? { ...m, notes } : m;
    }),
    {
      since,
      key: formatVersionKey,
      slot: formatKey,
      forget: async ({ issue, comment: c }) => {
        if (!c) return true;
        const { data } = starts.instance;
        const target = await readReplyTarget(dirname(dir), issue, c.id);
        const runs = await Effect.runPromise(
          Effect.flatMap(Store, s => s.list()).pipe(Effect.provide(fileStore(data)))
        );
        for (const listed of runs) {
          if (starts.instance.tracker && listed.subject.plugin !== starts.instance.tracker.plugin) continue;
          const pending = findUntakenCalls(readTraceSync(data, listed.id));
          const run = readRunSync(data, listed.id);
          if (
            pending.some(call => call.input.comment === c.id && (call.on ?? call.issue) === issue) ||
            run?.replyTo?.some(s => s.issue === issue && s.id === c.id) ||
            run?.pendingReplies?.some(s => s.issue === issue && s.id === c.id)
          )
            return false;
          const text =
            run?.passed && run.attempt && (await readFileUnder(data, `${run.id}/frozen/${run.attempt}.json`));
          if (
            text &&
            parseJson(Frozen, text, 'frozen writes').world.plan.some(
              w => w.on?.issue === issue && w.on.under === target.under
            )
          )
            return false;
        }
        await removeReplyTarget(dirname(dir), issue, c.id);
        return true;
      },
      take: async m => {
        await writeReplyTarget(dirname(dir), m);
        if (targetDir !== dirname(dir)) await writeReplyTarget(targetDir, m);
        const taken = await takeEvent({ ...starts, targetDir }, m, events);
        if (typeof taken === 'string' && m.comment) {
          const target = await readReplyTarget(targetDir, m.issue, m.comment.id);
          await writeThreadTargets(targetDir, taken, [
            { issue: m.issue, id: m.comment.id, at: m.comment.at ?? m.at, ...target },
          ]);
        }
        return taken;
      },
    }
  ).then(() => startOnClose(starts.call, starts.instance, events, { dir, since, self: starts.self }));

export const makeRestorer =
  ({ call, instance }: Pick<Starts, 'call' | 'instance'>, read: () => Promise<readonly (typeof Checkpoint.Type)[]>) =>
  async () => {
    try {
      if ((await call(engine.restoreRuns, { instance: instance.name })).needed)
        await call(engine.restoreRuns, { instance: instance.name, runs: await read() });
    } catch (e) {
      throw new Refused({
        reason: `the tracker could not give back its runs: ${e instanceof Error ? e.message : String(e)}`,
        ...(e instanceof TrackerError &&
          (e.busy || e.status === 429 || (e.status !== undefined && e.status >= 500)) && { busy: true }),
      });
    }
  };
