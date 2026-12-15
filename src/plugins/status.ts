import { join } from 'node:path';
import { Effect, Schema } from 'effect';
import { Rpc, type Rpc as RpcType } from 'effect/rpc';
import type { RequestContext } from '../define.ts';
import { type Applied, makeStudioRunUrl, type RunLink } from '../event.ts';
import { type Event, findBranchPull, type Issue } from './events.ts';
import { getSha } from '../hash.ts';
import type { Proposal } from './proposal.ts';
import { readFileUnder, writeFileUnder } from '../read.ts';
import { engine, RunView, type RunRecordView } from '../requests.ts';
import { getEvents, type IssueWithPull, type SubjectFilter, TrackerError } from '../subjects.ts';
import { formatSpend } from '../trace.ts';
import { Checkpoint, formatReason, isOnSubject } from '../record.ts';
import { loginRejected } from '../schemas.ts';
import { makeCallEvent } from '../verbs.ts';
import { formatParagraphs, formatTemplate } from '../workflow.ts';
import { runLocked } from './drafts.ts';
import { readReplyTarget } from './replies.ts';
import {
  readThreadLedger,
  readThreadLedgers,
  takeThreadDelivery,
  writeThreadDone,
  writeThreadTargets,
} from './thread-ledger.ts';

export const issueStatuses = ['working', 'needs-review', 'needs-answer', 'done', 'stopped'] as const;
export const Status = Schema.Literals(issueStatuses);
export type IssueStatus = typeof Status.Type;
const Names = Schema.Record(Status, Schema.optionalKey(Schema.String));

export const SetStatus = Rpc.make('subject.setStatus', {
  payload: { to: Status, names: Schema.optionalKey(Names) },
  error: TrackerError,
});

export const SetHeader = Rpc.make('subject.setHeader', {
  payload: { header: Schema.String, runs: Schema.optionalKey(Schema.Array(Checkpoint)) },
  error: TrackerError,
});

export const StatusSettings = Schema.Struct({
  status: Schema.optionalKey(Schema.Union([Schema.Literal(false), Names])),
});

type View = typeof RunView.Type;
type Instance = RpcType.Success<typeof engine.readInstances>[number];
type Sent<A = void> = Effect.Effect<A, TrackerError>;
export type StatusTracker = {
  read: (n: number, history?: boolean) => Sent<IssueWithPull['issue']>;
  find: (filter: SubjectFilter) => Sent<Issue[]>;
  setStatus: (n: number, payload: RpcType.Payload<typeof SetStatus>) => Sent;
  setHeader: (n: number, payload: RpcType.Payload<typeof SetHeader>) => Sent;
  write: (n: number, proposal: Proposal, link: RunLink & { operation: string }) => Sent<Applied | undefined>;
  findWrite?: (n: number, proposal: Proposal, operation: string) => Sent<Applied | undefined>;
  studio?: string;
};

const findRunStatus = (run: View, runs: View[], pulled: boolean): IssueStatus =>
  run.status === 'running' ||
  (run.waiting && 'why' in run.waiting) ||
  runs.some(r => r.parent === run.id && run.waiting && 'id' in run.waiting && run.waiting.id === r.id)
    ? 'working'
    : run.status === 'waiting'
      ? run.reason || run.waiting || !pulled
        ? 'needs-answer'
        : 'needs-review'
      : run.status;

const sortWorkLast = (runs: View[], router?: string) =>
  runs.toSorted((a, b) => +(a.workflow !== router) - +(b.workflow !== router) || a.started.localeCompare(b.started));

export const findIssueStatus = (runs: View[], pulled: boolean, router?: string): IssueStatus | undefined => {
  const all = sortWorkLast(runs, router).map(r => findRunStatus(r, runs, pulled));
  return (['needs-answer', 'needs-review', 'working'] as const).find(s => all.includes(s)) ?? all.at(-1);
};

const formatUpdate = (text: string, run: View, pull?: string, studio?: string) =>
  formatParagraphs([
    text,
    [pull && `Pull request: ${pull}`, studio && `Run: ${makeStudioRunUrl(studio, run.id)}`].filter(Boolean).join('\n'),
  ]);

export function proposeQuestion(before: View | undefined, run: View, t: IssueWithPull, runs: View[], studio?: string) {
  const reason = formatReason(run);
  const rejected = run.status === 'stopped' && reason === loginRejected;
  if (
    (!rejected && run.status !== 'waiting') ||
    reason === undefined ||
    (!rejected && findRunStatus(run, runs, true) !== 'needs-answer' && !(run.waiting && 'why' in run.waiting)) ||
    (before?.status === run.status && formatReason(before) === reason)
  )
    return [];
  const events = getEvents(t).filter(m => m.trusted && !m.bot);
  const pull = (t.pull ?? (t.issue.pull ? t.issue : undefined))?.url;
  const who = events.toSorted((a, b) => a.at.localeCompare(b.at)).at(-1)?.actor ?? t.issue.author;
  const act = (verb: string, tail = '') => `run \`agi ${verb} ${verb === 'resume' ? run.id : run.subject.id}\`${tail}`;
  const hint = rejected
    ? reason
    : run.waiting && 'why' in run.waiting
      ? `${reason}\n\nTo end the run, ${act('stop')}.`
      : run.waiting
        ? `Paused on an agentgraph problem, not this change. To retry, ${act('resume')}.`
        : `${reason}\n\nTo answer, ${act('answer', ' and your answer')}. To end the run, ${act('stop')}.`;
  return [{ kind: 'comment' as const, body: formatUpdate(`@${who} ${hint}`, run, pull, studio) }];
}

const statusWords: Record<IssueStatus, string> = {
  working: 'Working on',
  'needs-review': 'Waiting for review at',
  'needs-answer': 'Waiting for an answer at',
  done: 'Done',
  stopped: 'Stopped at',
};

export const formatStatusHeader = (
  runs: View[],
  pulled: boolean,
  steps: (run: View) => readonly string[],
  spend: (run: View) => Parameters<typeof formatSpend>[0],
  links: { pull?: string; studio?: string } = {},
  router?: string
) => {
  const status = findIssueStatus(runs, pulled, router);
  if (!status) return '';
  const shown = sortWorkLast(runs, router).findLast(r => findRunStatus(r, runs, pulled) === status)!;
  const names = steps(shown);
  const at = names.indexOf(shown.step) + 1;
  const line =
    status === 'done'
      ? names.length > 1
        ? `${names.length} of ${names.length} steps done`
        : 'Done'
      : `${shown.waiting && 'why' in shown.waiting ? 'Waiting at' : statusWords[status]} ${shown.step}${names.length > 1 && at > 0 ? `, step ${at} of ${names.length}` : ''}`;
  const rows = sortWorkLast(runs).map(r =>
    [
      r.workflow,
      r.step,
      r.waiting && 'why' in r.waiting
        ? `waiting: ${r.waiting.why}`
        : r.status === 'stopped' && r.reason === loginRejected
          ? `stopped: ${loginRejected}`
          : r.status,
      `${formatSpend(spend(r))}${r.costNote ? ` ${r.costNote}` : ''}`,
      (r.checkout && links.pull) ?? '',
      links.studio ? `[${r.id}](${makeStudioRunUrl(links.studio, r.id)})` : r.id,
    ].join(' | ')
  );
  return [
    `> ${links.studio ? `[※](${makeStudioRunUrl(links.studio, shown.id)})` : '※'} ${line}`,
    '<details><summary>Runs</summary>',
    [
      '| Workflow | Step | State | Cost | Pull request | Studio |',
      '| --- | --- | --- | --- | --- | --- |',
      ...rows.map(r => `| ${r} |`),
    ].join('\n'),
    '</details>',
  ].join('\n\n');
};

const isDone = (r: Pick<View, 'status'>) => r.status === 'done' || r.status === 'stopped';

const readIssueWithPull = (tracker: StatusTracker, run: View, template: string | undefined, typed: Event[]) =>
  Effect.gen(function* () {
    const n = Number(run.subject.id);
    const history = isDone(run) || !!run.reason || !!run.waiting;
    const issue = yield* tracker.read(n, history);
    const branch = run.checkout?.branch ?? (template === undefined ? undefined : formatTemplate(template, issue));
    const pull = issue.pull
      ? undefined
      : branch === undefined
        ? run.replyTo?.find(s => s.issue !== n)?.issue
        : findBranchPull(yield* tracker.find({ branch, ...(isDone(run) ? {} : { state: 'open' as const }) }), branch)
            ?.number;
    const review = pull === undefined ? undefined : yield* tracker.read(pull, history);
    const add = (t: IssueWithPull['issue']) => ({
      ...t,
      events: [...t.events, ...typed.filter(m => ((m.on ?? m.issue) === review?.number) === (t === review))],
    });
    return { issue: add(issue), ...(review && { pull: add(review) }) };
  });

const Labels = Schema.Record(
  Schema.String,
  Schema.Struct({ shown: Schema.optionalKey(Status), wanted: SetStatus.payloadSchema })
);
const labelsPath = 'labels.json';
const readLabels = async (dir: string) =>
  Schema.decodeUnknownSync(Labels)(JSON.parse((await readFileUnder(dir, labelsPath).catch(() => undefined)) ?? '{}'));

const writeLabel = (dir: string, tracker: StatusTracker, n: number, given?: RpcType.Payload<typeof SetStatus>) =>
  runLocked(dir, async () => {
    const labels = await readLabels(dir);
    const held = labels[n];
    const wanted = given ?? held?.wanted;
    if (!wanted || (held?.shown === wanted.to && held.wanted.to === wanted.to)) return;
    const shown = await Effect.runPromise(
      tracker.setStatus(n, wanted).pipe(
        Effect.as(true),
        Effect.catch(() => Effect.succeed(false))
      )
    );
    const entry = { ...(shown ? { shown: wanted.to } : held?.shown && { shown: held.shown }), wanted };
    await writeFileUnder(dir, labelsPath, JSON.stringify({ ...labels, [n]: entry }));
  });

export const writeWantedLabels = async (dir: string, tracker: StatusTracker) => {
  for (const [n, { shown, wanted }] of Object.entries(await readLabels(dir)))
    if (shown !== wanted.to) await writeLabel(dir, tracker, Number(n));
};

export type Open = {
  plugin: string;
  call: RequestContext<unknown>['call'];
  open: (instance: Instance) => StatusTracker | undefined;
};

export const findTracker = async (run: View, { plugin, call, open }: Open) => {
  const instance = (await call(engine.readInstances, undefined)).find(i => i.name === run.instance);
  const tracker = instance && run.subject.plugin === plugin ? open(instance) : undefined;
  return instance && tracker && { instance, tracker };
};

const readIssueState = async (given: View, open: Open) => {
  const opened = await findTracker(given, open);
  const isQuiet = (r: View) => !r.steps || opened?.instance.on[r.workflow]?.conflict !== undefined;
  if (!opened || isQuiet(given)) return undefined;
  const { instance, tracker } = opened;
  const { call } = open;
  const listed = (await call(engine.listRuns, { instance: instance.name, subject: given.subject }))
    .filter(isOnSubject)
    .filter(run => run.subject.plugin === given.subject.plugin);
  const run = listed.find(r => r.id === given.id) ?? given;
  const runs = [...listed.filter(r => r.id !== run.id && !isQuiet(r)), run];
  const calls = await call(engine.listCalls, { id: run.id, instance: instance.name }).catch(() => []);
  const typed = calls.flatMap(c => (c.source.origin === 'run' ? [] : [makeCallEvent(c)]));
  const t = await Effect.runPromise(readIssueWithPull(tracker, run, instance.branches?.[run.workflow], typed));
  const pulled = (t.pull ?? t.issue.pull) !== undefined;
  return { run, instance, tracker, runs, t, pulled, to: findIssueStatus(runs, pulled, instance.router)! };
};

export const readIssueStatus = async (run: View, open: Open) => (await readIssueState(run, open))?.to;

export const writeIssueStatus = async (
  { run: given, from }: { run: typeof RunRecordView.Type; from?: Pick<View, 'status'> },
  context: Open & { files: { dir: string }; log: (line: string) => void; settings: typeof StatusSettings.Type }
) => {
  if (!isOnSubject(given)) return;
  const replies = [...(given.replyTo ?? []), ...(given.pendingReplies ?? [])].filter(reply => reply.id);
  if (given.subject.plugin === context.plugin && (replies.length || (isDone(given) && given.ended))) {
    const targets = await Promise.all(
      replies.map(async reply => ({
        ...reply,
        ...(await readReplyTarget(context.files.dir, reply.issue, reply.id)),
      }))
    );
    await writeThreadTargets(context.files.dir, given.id, targets, isDone(given) ? given.ended : undefined);
  }
  const n = Number(given.subject.id);
  await runLocked(`${join(context.files.dir, given.instance ?? '')}#${n}`, async () => {
    const state = await readIssueState(given, context);
    if (!state) return;
    const { run, instance, tracker, runs, t, pulled, to } = state;
    if (isDone(run) && !(from && isDone(from)))
      await context
        .call(engine.writeTrace, { id: run.id, instance: instance.name, events: getEvents(t) })
        .catch((e: unknown) => context.log(`events of run ${run.id}: ${String(e)}`));
    const dir = join(context.files.dir, instance.name);
    await Effect.runPromise(
      Effect.gen(function* () {
        const { status } = context.settings;
        if (status !== false)
          yield* Effect.promise(() => writeLabel(dir, tracker, n, { to, ...(status && { names: status }) }));
        const thread = (t.pull ?? t.issue).number;
        const session = run.sessions[run.step]?.id;
        const answered = run.answers?.filter(a => !a.retried).length ?? 0;
        const operation = getSha(
          JSON.stringify([run.id, run.step, 'question', formatReason(run), answered, run.rounds])
        );
        for (const { body } of proposeQuestion(undefined, run, t, runs, tracker.studio)) {
          const link = { run: run.id, step: run.step, ...(session && { session }), operation };
          const applied = yield* tracker.write(thread, { kind: 'comment', body }, link);
          const line = applied && {
            id: run.id,
            instance: instance.name,
            applied: { ...applied, operation, issue: thread },
          };
          if (line)
            yield* Effect.tryPromise(() => context.call(engine.writeTrace, line)).pipe(
              Effect.catch(e => Effect.logWarning(`question trace of run ${run.id}`, e))
            );
        }
        const pull = t.pull ?? (t.issue.pull ? t.issue : undefined);
        const header = formatStatusHeader(
          runs,
          pulled,
          r => r.steps ?? [],
          r => r.spend ?? { usd: 0 },
          { ...(pull && { pull: pull.url }), ...(tracker.studio && { studio: tracker.studio }) },
          instance.router
        );
        const on = pull?.number ?? n;
        const last = runs
          .filter(isDone)
          .map(r => r.ended)
          .filter(e => e !== undefined)
          .toSorted()
          .at(-1);
        const kept = runs
          .filter(r => !isDone(r) || r.pendingChecks || r.ended === last)
          .map(r =>
            Schema.decodeUnknownSync(Checkpoint)(
              r.waiting && 'why' in r.waiting ? { ...r, waiting: { ...r.waiting, why: '' } } : r
            )
          );
        for (const k of on === n ? [on] : [on, n])
          yield* tracker.setHeader(k, {
            header: k === on || (run.status === 'stopped' && run.reason === loginRejected) ? header : '',
            ...(k === n && { runs: kept }),
          });
      })
    );
  });
};

const threadKey = (issue: number, under: string | null | undefined) => JSON.stringify([issue, under]);

export const runThreadNotices = async (dir: string, instance: string, tracker: StatusTracker, call: Open['call']) => {
  const failures: unknown[] = [];
  for (const listed of await readThreadLedgers(dir)) {
    try {
      const release = await takeThreadDelivery(dir, listed.run);
      try {
        const ledger = await readThreadLedger(dir, listed.run);
        if (ledger.done || !ledger.targets.length) continue;
        const { run } = await call(engine.readRun, { id: ledger.run, instance });
        if (
          !isDone(run) ||
          run.pendingCalls ||
          ((run.pendingStatus || run.pendingReplies?.length) && (!run.ended || ledger.terminal !== run.ended)) ||
          !isOnSubject(run)
        )
          continue;
        const calls = ledger.targets.some(target => target.trigger)
          ? await call(engine.listCalls, { id: run.id, instance })
          : [];
        const targets = ledger.targets.filter(
          target =>
            !target.trigger || calls.some(c => c.id === target.trigger && c.source.origin === run.subject.plugin)
        );
        const unresolved = ledger.targets.some(
          target => target.trigger && !target.rejected && !targets.includes(target)
        );
        if (ledger.attempts.length && !tracker.findWrite) throw new Error('source cannot find earlier thread replies');
        const found = await Promise.all(
          ledger.attempts.map(attempt =>
            Effect.runPromise(
              tracker.findWrite!(
                attempt.issue,
                { kind: 'comment', body: '', ...(attempt.under && { under: attempt.under }) },
                attempt.operation
              )
            )
          )
        );
        const answered = new Set(targets.filter(t => t.answered).map(t => threadKey(t.issue, t.under)));
        ledger.attempts.forEach((attempt, i) => {
          if (found[i]?.ok) answered.add(threadKey(attempt.issue, attempt.under));
        });
        const sent = new Set<string>();
        for (const target of targets.filter(t => !t.at || !run.ended || t.at <= run.ended)) {
          const destination = threadKey(target.issue, target.under);
          if (answered.has(destination) || sent.has(destination)) continue;
          if (target.under === null) throw new Error(`cannot deliver pending reply ${target.id}: target is missing`);
          const operation = getSha(JSON.stringify([run.id, 'skipped-reply', target.issue, target.under]));
          const body =
            run.status === 'done'
              ? 'This run ended without answering this thread.'
              : 'This run stopped without answering this thread.';
          const proposal = {
            kind: 'comment' as const,
            body,
            ...(target.under !== undefined && { under: target.under }),
          };
          const applied = await Effect.runPromise(
            tracker.write(target.issue, proposal, { run: run.id, step: run.step, operation })
          );
          if (applied && !applied.ok) throw new Error(applied.reason ?? `could not deliver pending reply ${target.id}`);
          sent.add(destination);
        }
        if (!unresolved) await writeThreadDone(dir, run.id, ledger);
      } finally {
        await release();
      }
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length) throw new AggregateError(failures, 'thread notices failed');
};

export const ReadStatus = Rpc.make('subject.status', {
  payload: { run: RunView },
  success: Schema.UndefinedOr(Status),
  error: TrackerError,
});

const shownPath = 'shown.json';

const readShown = async (dir: string) =>
  Schema.decodeUnknownSync(Schema.Record(Schema.String, Status))(
    JSON.parse((await readFileUnder(dir, shownPath)) ?? '{}')
  );

export const writeChangedStatus = async (
  run: typeof RunRecordView.Type,
  { call, files }: Pick<RequestContext<unknown>, 'call' | 'files'>,
  send: (to: IssueStatus) => Promise<unknown>
) => {
  if (!isOnSubject(run)) return;
  const to = await call(ReadStatus, { run });
  const key = `${run.instance}#${run.subject.id}`;
  if (to === undefined || (await readShown(files.dir))[key] === to) return;
  await send(to);
  await writeFileUnder(files.dir, shownPath, JSON.stringify({ ...(await readShown(files.dir)), [key]: to }));
};
