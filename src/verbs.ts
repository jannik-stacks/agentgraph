import { Result, Schema } from 'effect';
import { type Move, type VerbCall, isRunOn } from './event.ts';
import { type Event } from './plugins/events.ts';
import { CommentId, OptionalText } from './proposal.ts';
import type { CommandSettings } from './schemas.ts';
import { isOnSubject, type Outcome, type Run, type RunRecord, type Trace } from './record.ts';
import { isHumanWaitStep, isRunDone, type Workflow } from './workflow.ts';

const Step = Schema.optionalKey(Schema.NonEmptyString);
export const isParked = (run: Pick<Run, 'status' | 'waiting' | 'retried'>) =>
  run.status === 'waiting' &&
  run.retried === true &&
  run.waiting !== undefined &&
  'on' in run.waiting &&
  run.waiting.on === 'engine';

export const verbTable = {
  start: {
    input: Schema.Struct({
      text: OptionalText,
      step: Step,
      comment: Schema.optionalKey(CommentId),
    }),
  },
  answer: {
    input: Schema.Struct({
      text: Schema.String,
      comment: Schema.optionalKey(CommentId),
    }),
  },
  stop: {
    input: Schema.Struct({ why: OptionalText }),
    apply: (run: RunRecord, { why }: { why?: string }): Outcome | undefined =>
      isRunDone(run) ? undefined : { kind: 'stop', why: why || 'a human said stop' },
  },
  cancel: {
    input: Schema.Struct({ why: OptionalText }),
    apply: (run: RunRecord, { why }: { why?: string }): Outcome | undefined =>
      run.status === 'running'
        ? {
            kind: 'ask',
            question: `${why ? `Cancelled: ${why}.` : 'Cancelled.'} Answer with how to go on from here, or stop the run.`,
          }
        : undefined,
  },
  restart: {
    input: Schema.Struct({ step: Step }),
    apply: (run: RunRecord): Outcome | undefined =>
      isRunDone(run) ? undefined : { kind: 'stop', why: 'a human restarted it', restarted: true },
  },
  resume: {
    input: Schema.Struct({}),
    apply: (run: RunRecord): Outcome | undefined => (isParked(run) ? { kind: 'answer', text: '' } : undefined),
  },
  move: {
    input: Schema.Struct({ move: Schema.Literals(['pass', 'back']), why: OptionalText }),
    apply: (run: RunRecord, { move, why }: { move: 'pass' | 'back'; why?: string }, _: unknown, w: Workflow) =>
      run.status === 'waiting' && w.steps.some(s => s.name === run.step && isHumanWaitStep(s))
        ? move === 'pass'
          ? ({ kind: 'pass' } as const)
          : ({ kind: 'back', why: why || 'a human sent it back' } as const)
        : undefined,
  },
};

type Verb = keyof typeof verbTable;

export const isVerb = (verb: string): verb is Verb => Object.hasOwn(verbTable, verb);

export const isCommand = (call: Pick<VerbCall, 'verb' | 'workflow'>) =>
  call.verb !== 'answer' || call.workflow !== undefined;

export const makeCallEvent = (call: VerbCall): Event => ({
  id: call.id,
  issue: call.issue ?? 0,
  ...(call.on !== undefined && { on: call.on }),
  kind: 'comment',
  actor: call.source.actor,
  bot: false,
  trusted: call.source.trusted,
  at: call.at,
  source: call.source.origin,
  comment: {
    id: call.input.comment ?? '',
    author: call.source.actor,
    body: call.input.text ?? call.input.why ?? '',
    at: call.at,
  },
  call: {
    verb: call.verb,
    ...(call.workflow && { workflow: call.workflow }),
    ...(call.run && { run: call.run }),
    input: call.input,
  },
});

export const archiveVerbs = ['archive', 'unarchive'];

export const findCommandRefusal = (graph: { commands?: typeof CommandSettings.Type }, actor: string, name: string) => {
  const allowed = graph.commands?.[name] ?? true;
  if (allowed === false) return `${name} is turned off here.`;
  if (allowed !== true && !allowed.includes(actor)) return `Only ${allowed.join(', ')} may use ${name}.`;
  return undefined;
};

export function pickVerbTarget(
  graph: { workflows: Record<string, Workflow>; commands?: typeof CommandSettings.Type },
  runs: Run[],
  call: VerbCall,
  router: string | undefined,
  to?: Run
) {
  const picks = Object.values(graph.workflows).filter(w => w.on.issue_comment);
  const picked = picks.find(w => w.name === call.workflow);
  if (call.workflow !== undefined && !picked)
    return { why: `${call.workflow} is not a comment workflow. Use one of ${picks.map(w => w.name).join(', ')}.` };
  const offered = Object.keys(verbTable).filter(v => v !== 'move' || call.source.origin !== 'run');
  if (!isVerb(call.verb) || !offered.includes(call.verb))
    return { why: `${call.verb} is not a verb. Use ${offered.join(', ')} or a workflow name.` };
  const verb = call.verb;
  const decoded = Schema.decodeUnknownResult(verbTable[verb].input, { onExcessProperty: 'error' })(call.input);
  if (Result.isFailure(decoded))
    return { why: `${verb} takes ${Object.keys(verbTable[verb].input.fields).join(' and ') || 'no input'}.` };
  const input: { text?: string; why?: string; step?: string } = decoded.success;
  if (!isCommand(call)) return { verb, input, run: undefined, workflow: undefined };
  if (to && picked && to.workflow !== picked.name)
    return { why: `the call names ${picked.name}, but the run it goes to is ${to.workflow}.` };
  const worked = runs
    .filter(r => isRunOn(r, call.issue ?? 0) && r.started < call.at && graph.workflows[r.workflow])
    .toSorted((a, b) => a.started.localeCompare(b.started));
  const work = worked.filter(r => r.workflow !== router || r.workflow === picked?.name);
  const pool = work.length ? work : worked;
  const run =
    to ?? pool.findLast(r => (!isRunDone(r) || (r.ended ?? '') >= call.at) && (!picked || r.workflow === picked.name));
  const workflow = picked ?? graph.workflows[(run ?? pool.at(-1))?.workflow ?? ''] ?? picks[0];
  if (input.step !== undefined && !workflow?.steps.some(s => s.name === input.step))
    return {
      why: `${workflow?.name ?? 'the issue'} has no step ${input.step}. Its steps are ${
        workflow?.steps.map(s => s.name).join(', ') ?? 'none'
      }.`,
    };
  const why = [picked?.name, verb === 'answer' ? undefined : verb]
    .map(name => name && findCommandRefusal(graph, call.source.actor, name))
    .find(Boolean);
  return why ? { why } : { verb, input, run, workflow };
}

export function getCallOutcome(w: Workflow, run: RunRecord, call: VerbCall): Outcome | undefined {
  if (!call.source.trusted) return undefined;
  if (call.verb === 'input') {
    const human = w.steps.some(s => s.name === run.step && isHumanWaitStep(s));
    const question =
      (!isOnSubject(run) || run.workspace !== undefined) && run.reason !== undefined && run.waiting === undefined;
    const received =
      (!isOnSubject(run) || run.workspace !== undefined) && run.answers?.some(answer => answer.call === call.id);
    return received || (run.status === 'waiting' && (human || question))
      ? { kind: 'answer', text: call.input.text ?? '' }
      : undefined;
  }
  const handler = isVerb(call.verb) ? verbTable[call.verb] : undefined;
  if (handler && 'apply' in handler) return handler.apply(run, call.input as never, { origin: 'engine' }, w);
  if (!isOnSubject(run)) return undefined;
  const step = w.steps.find(s => s.name === run.step);
  const human = run.status === 'waiting' && step !== undefined && isHumanWaitStep(step);
  const policy = w.on.comment as Move | undefined;
  const move = (policy === 'pass' || policy === 'back') && !human ? 'answer' : (policy ?? 'answer');
  if (move === 'none' || isRunDone(run)) return undefined;
  if (move === 'pass') return { kind: 'pass' };
  const why = call.input.text ?? '';
  return move === 'answer' ? { kind: 'answer', text: why } : { kind: move, why };
}

export const mergeOutcomes = (outcomes: Outcome[]): Outcome | undefined => {
  const answers = outcomes.flatMap(o => (o.kind === 'answer' ? [o.text] : []));
  return (
    outcomes.find(o => o.kind !== 'answer') ??
    (answers.length > 0 ? { kind: 'answer', text: answers.join('\n\n') } : undefined)
  );
};

export const findCalls = (trace: readonly Trace[], run?: boolean) =>
  trace
    .flatMap(t => ('call' in t && (run === undefined || run === (t.call.source.origin === 'run')) ? [t.call] : []))
    .toSorted((a, b) => Number(a.source.origin === 'run') - Number(b.source.origin === 'run'));

export const findUntakenCalls = (trace: readonly Trace[]) => {
  const handled = new Set(trace.flatMap(t => ('handled' in t ? t.handled.events : [])));
  return findCalls(trace).filter(m => !handled.has(m.id));
};
