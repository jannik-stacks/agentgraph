import { isDeepStrictEqual } from 'node:util';
import { Result, Schema } from 'effect';
import type { Event, Move, VerbCall } from './event.ts';
import type { Syntax, Trigger } from './plugin.ts';
import { CommentId, OptionalText } from './proposal.ts';
import type { Outcome, Run } from './types.ts';
import { type CommandSettings, isHumanWaitStep, isRunDone, type Workflow } from './workflow.ts';

const Step = Schema.optionalKey(Schema.NonEmptyString);
export const isParked = (run: Pick<Run, 'status' | 'waiting' | 'retried'>) =>
  run.status === 'waiting' && run.retried === true && run.waiting?.on === 'engine';

export const verbTable = {
  start: { input: Schema.Struct({ text: OptionalText, step: Step }) },
  answer: {
    input: Schema.Struct({
      text: Schema.String,
      under: Schema.optionalKey(CommentId),
    }),
  },
  stop: {
    input: Schema.Struct({ why: OptionalText }),
    apply: (run: Run, { why }: { why?: string }): Outcome | undefined =>
      isRunDone(run) ? undefined : { kind: 'stop', why: why || 'a human said stop' },
  },
  cancel: {
    input: Schema.Struct({}),
    apply: (run: Run): Outcome | undefined =>
      run.status === 'running'
        ? { kind: 'ask', question: 'Cancelled. Answer with how to go on from here, or stop the run.' }
        : undefined,
  },
  restart: {
    input: Schema.Struct({ step: Step }),
    apply: (run: Run): Outcome | undefined =>
      isRunDone(run) ? undefined : { kind: 'stop', why: 'a human restarted it', restarted: true },
  },
  resume: {
    input: Schema.Struct({}),
    apply: (run: Run): Outcome | undefined => (isParked(run) ? { kind: 'answer', text: '' } : undefined),
  },
  wait: {
    input: Schema.Struct({ why: Schema.NonEmptyString }),
    apply: (run: Run, { why }: { why: string }, { origin }: { origin: string }): Outcome | undefined =>
      run.status === 'running' ? { kind: 'ask', question: why, waiting: { on: origin, why } } : undefined,
  },
};

type Verb = keyof typeof verbTable;

export const isVerb = (verb: string): verb is Verb => Object.hasOwn(verbTable, verb);

export const isCommand = (m: Pick<Event, 'call'>) =>
  m.call !== undefined && (m.call.verb !== 'answer' || m.call.workflow !== undefined);

const findSyntax = (
  graph: { workflows: Record<string, Workflow>; registry: { syntaxes: readonly Pick<Syntax, 'match' | 'refuse'>[] } },
  m: Event
) => {
  const workflows = Object.values(graph.workflows)
    .filter(w => w.on.issue_comment)
    .map(w => w.name);
  for (const syntax of graph.registry.syntaxes) {
    const call = syntax.match(m, { workflows });
    if (call) return { syntax, call };
  }
  return undefined;
};

export const makeEventWithCall = (graph: Parameters<typeof findSyntax>[0], m: Event): Event => {
  if (!m.trusted || m.call) return m;
  const found = findSyntax(graph, m);
  return found ? { ...m, call: found.call } : m;
};

export const formatRefusal = (graph: Parameters<typeof findSyntax>[0], m: Event, why: string) => {
  const refuse = findSyntax(graph, m)?.syntax.refuse;
  return refuse ? refuse(why) : why;
};

type Triggers = { registry: { triggers: Record<string, Pick<Trigger, 'match' | 'move'> & { plugin: string }> } };

export const findTriggerCalls = (graph: Triggers, w: Pick<Workflow, 'on' | 'name'>, m: Event) =>
  Object.entries(w.on).flatMap(([key, settings]) => {
    const trigger = graph.registry.triggers[key];
    try {
      const named =
        m.trigger && m.plugin === trigger?.plugin && isDeepStrictEqual(m.trigger, { workflow: w.name, key });
      const call = named ? { verb: 'start', input: {} } : m.trigger ? undefined : trigger?.match?.(m, settings);
      return trigger && call
        ? [
            {
              verb: call.verb,
              ...(call.workflow !== undefined && { workflow: call.workflow }),
              input: call.input,
              source: { origin: trigger.plugin, actor: m.actor, trusted: m.trusted },
            },
          ]
        : [];
    } catch (e) {
      console.error(`trigger ${key} skipped event ${m.id}: ${String(e)}`);
      return [];
    }
  });

export const makeCallEvent = (call: VerbCall, issue = call.issue ?? 0): Event => ({
  id: call.id,
  issue,
  kind: 'comment',
  actor: call.source.actor,
  bot: false,
  trusted: call.source.trusted,
  at: call.at,
  source: call.source.origin,
  comment: {
    id: '',
    author: call.source.actor,
    body: call.input.text ?? call.input.why ?? '',
    at: call.at,
    ...(call.input.under && { under: call.input.under }),
  },
  call: { verb: call.verb, ...(call.workflow && { workflow: call.workflow }), input: call.input },
});

export function pickVerbTarget(
  graph: { workflows: Record<string, Workflow>; commands?: typeof CommandSettings.Type },
  runs: Run[],
  m: Event,
  router: string | undefined,
  to?: Run
) {
  const call = m.call;
  if (call === undefined) return undefined;
  const picks = Object.values(graph.workflows).filter(w => w.on.issue_comment);
  const picked = picks.find(w => w.name === call.workflow);
  if (call.workflow !== undefined && !picked)
    return { why: `${call.workflow} is not a comment workflow. Use one of ${picks.map(w => w.name).join(', ')}.` };
  if (!isVerb(call.verb) || call.verb === 'wait')
    return {
      why: `${call.verb} is not a verb. Use ${Object.keys(verbTable)
        .filter(v => v !== 'wait')
        .join(', ')} or a workflow name.`,
    };
  const verb = call.verb;
  const decoded = Schema.decodeUnknownResult(verbTable[verb].input, { onExcessProperty: 'error' })(call.input);
  if (Result.isFailure(decoded))
    return { why: `${verb} takes ${Object.keys(verbTable[verb].input.fields).join(' and ') || 'no input'}.` };
  const input: { text?: string; why?: string; step?: string } = decoded.success;
  if (!isCommand(m)) return { verb, input, run: undefined, workflow: undefined };
  if (to && picked && to.workflow !== picked.name)
    return { why: `the call names ${picked.name}, but the run it goes to is ${to.workflow}.` };
  const worked = runs
    .filter(
      r =>
        r.issue === m.issue &&
        r.started < m.at &&
        graph.workflows[r.workflow] &&
        !graph.workflows[r.workflow]!.on.feedback
    )
    .toSorted((a, b) => a.started.localeCompare(b.started));
  const work = worked.filter(r => r.workflow !== router || r.workflow === picked?.name);
  const pool = work.length ? work : worked;
  const run =
    to ?? pool.findLast(r => (!isRunDone(r) || (r.ended ?? '') >= m.at) && (!picked || r.workflow === picked.name));
  const workflow = picked ?? graph.workflows[(run ?? pool.at(-1))?.workflow ?? ''] ?? picks[0];
  if (input.step !== undefined && !workflow?.steps.some(s => s.name === input.step))
    return {
      why: `${workflow?.name ?? 'the issue'} has no step ${input.step}. Its steps are ${
        workflow?.steps.map(s => s.name).join(', ') ?? 'none'
      }.`,
    };
  const whyNot = (name: string) => {
    const allowed = graph.commands?.[name] ?? true;
    if (allowed === false) return `${name} is turned off here.`;
    if (allowed !== true && !allowed.includes(m.actor)) return `Only ${allowed.join(', ')} may use ${name}.`;
    return undefined;
  };
  const why = [picked?.name, verb === 'answer' ? undefined : verb].map(name => name && whyNot(name)).find(Boolean);
  return why ? { why } : { verb, input, run, workflow };
}

export const unmarkedNote =
  'This comment is not addressed to the agent, so it may be meant for someone else. When it is a note to another person, an FYI or thanks, propose nothing and change nothing.';

export function pickEventMove(graph: Triggers, w: Workflow, run: Run, m: Event, hooked?: Move): Move | undefined {
  const step = w.steps.find(s => s.name === run.step);
  const human = run.status === 'waiting' && step !== undefined && isHumanWaitStep(step);
  const usable = (move?: Move) => ((move === 'pass' || move === 'back') && !human ? undefined : move);
  const claimed =
    !m.bot && Object.hasOwn(w.on, m.kind) ? graph.registry.triggers[m.kind]?.move?.(m, w.on[m.kind]) : undefined;
  const usual =
    m.kind === 'merged' || m.kind === 'approved' || (m.kind === 'label' && m.label === 'approved')
      ? 'pass'
      : m.kind === 'changes_requested'
        ? 'back'
        : m.call && 'answer';
  return usable(hooked) ?? usable(claimed) ?? usable(usual);
}

export function getEventOutcome(
  graph: Triggers,
  w: Workflow,
  run: Run,
  m: Event,
  lined: Event[] = [],
  target?: ReturnType<typeof pickVerbTarget>,
  hooked?: Move
): Outcome | undefined {
  if (!m.trusted || m.issue !== run.issue) return undefined;
  const implicit =
    findTriggerCalls(graph, w, m).find(c => c.verb !== 'start') ??
    (m.kind === 'closed' ? { verb: 'stop', input: { why: 'closed' }, source: { origin: 'engine' } } : undefined);
  if (implicit?.verb === 'answer') return run.status === 'waiting' ? { kind: 'answer', text: '' } : undefined;
  const call = target && !('why' in target) && target.run?.id === run.id ? target : undefined;
  if (isCommand(m) && !call) return undefined;
  const verb = implicit?.verb ?? call?.verb;
  const handler = verb && isVerb(verb) ? verbTable[verb] : undefined;
  if (handler && 'apply' in handler)
    return handler.apply(run, (implicit ?? call)!.input as never, implicit?.source ?? { origin: 'engine' });
  const move = pickEventMove(graph, w, run, m, hooked);
  if (move === undefined || move === 'none' || isRunDone(run)) return undefined;
  if (move === 'pass') return { kind: 'pass' };
  const notes = lined.flatMap(l =>
    m.kind === 'changes_requested' && l.trusted && l.kind === 'comment' && l.comment?.path && l.at <= m.at
      ? `${l.comment.path}${l.comment.line ? `:${l.comment.line}` : ''}, id ${l.comment.under ?? l.comment.id}: ${l.call?.input.text ?? l.comment.body}`
      : []
  );
  const why = m.call
    ? ((call ?? m.call).input.text ?? '')
    : [m.comment?.body.trim() || m.kind.replace('_', ' '), ...notes].join('\n');
  if (move !== 'answer') return { kind: move, why };
  return { kind: 'answer', text: m.kind === 'comment' && !m.call ? `${why}\n\n${unmarkedNote}` : why };
}

export const mergeOutcomes = (outcomes: Outcome[]): Outcome | undefined => {
  const answers = outcomes.flatMap(o => (o.kind === 'answer' ? [o.text] : []));
  return (
    outcomes.find(o => o.kind !== 'answer') ??
    (answers.length > 0 ? { kind: 'answer', text: answers.join('\n\n') } : undefined)
  );
};
