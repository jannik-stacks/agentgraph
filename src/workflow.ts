import { Schema } from 'effect';
import { parse } from 'yaml';
import { formatEventKey, PositiveInt, readIssueNumber } from './event.ts';
import { findBranchPull, type Issue } from './plugins/events.ts';
import { isRecord } from './meta.ts';
import { type Agent, Strings } from './schemas.ts';
import { formatReason, type Outcome, type Run, type RunRecord } from './record.ts';
import { CommandLimits } from './exec.ts';

export type Doc<T> = T & { name: string; path: string; body: string };

export type Problem = { path: string; message: string };

export type Workflow = Doc<{
  on: Record<string, unknown> & { issues?: Record<string, unknown> & { label?: string } };
  steps: Step[];
  checks: string[];
}> &
  Pick<typeof WorkflowFrontmatter.Type, 'branch' | 'base'>;

export type Step = Pick<typeof StepFile.Type, 'limits' | 'follow' | 'conflict' | 'each'> & {
  name: string;
  does: { agent: string; skill?: string } | { run: string; tools: readonly string[] } | { wait: 'human' };
  checks: string[];
  tries: number;
  reads?: string[];
  beside?: string[];
  back?: { to: string; until?: string; rounds?: number };
};

export const getStepsTogether = (steps: readonly Step[], name: string): Step[] => {
  const step = steps.find(s => s.name === name);
  return steps.filter(s => s === step || step?.beside?.includes(s.name));
};

export const getStepTools = (step: Step, agents: Record<string, Pick<Agent, 'tools'>>, w?: Pick<Workflow, 'steps'>) =>
  (w ? getStepsTogether(w.steps, step.name) : [step]).flatMap(({ does }) =>
    'agent' in does ? (agents[does.agent]?.tools ?? []) : 'run' in does ? does.tools : []
  );

export const formatSettled = (run: Run) =>
  `${run.workflow} on #${run.subject.id} ${
    run.status === 'done'
      ? 'is done'
      : run.status === 'stopped'
        ? `stopped: ${run.reason}`
        : run.reason
          ? `asks: ${run.reason}`
          : 'waits for a person'
  }`;

export const isRunDone = (run: RunRecord) => run.status === 'done' || run.status === 'stopped';

export const StepFile = Schema.Struct({
  agent: Schema.optionalKey(Schema.String),
  run: Schema.optionalKey(Schema.String),
  tools: Schema.optionalKey(Strings),
  wait: Schema.optionalKey(Schema.Literal('human')),
  follow: Schema.optionalKey(Schema.Literals(['merge', 'rebase', 'none'])),
  conflict: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty())),
  skill: Schema.optionalKey(Schema.String),
  checks: Schema.optionalKey(Strings),
  tries: Schema.optionalKey(PositiveInt),
  needs: Schema.optionalKey(Strings),
  back: Schema.optionalKey(Schema.String),
  until: Schema.optionalKey(Schema.String),
  rounds: Schema.optionalKey(PositiveInt),
  each: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty())),
  limits: Schema.optionalKey(CommandLimits),
});

export const WorkflowFrontmatter = Schema.Struct({
  on: Schema.Union([Schema.String, Schema.Record(Schema.String, Schema.Unknown)]),
  branch: Schema.optionalKey(Schema.String),
  base: Schema.optionalKey(Schema.String),
  steps: Schema.optionalKey(Schema.Record(Schema.String, StepFile)),
  checks: Schema.optionalKey(Strings),
});

export const splitFrontmatter = (text: string): { data: unknown; body: string } => {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(text);
  return m ? { data: parse(m[1] ?? '') ?? {}, body: (m[2] ?? '').trim() } : { data: {}, body: text.trim() };
};

const isSameNeeds = (a?: string[], b?: string[]) =>
  a !== undefined && b !== undefined && a.length === b.length && a.every(n => b.includes(n));

export function compileWorkflow(
  front: typeof WorkflowFrontmatter.Type,
  name: string,
  names: Record<'agents' | 'skills' | 'checks', string[]> & { judged?: string[]; warned?: string[] },
  report: (message: string) => void
): Omit<Workflow, 'name' | 'path' | 'body'> | undefined {
  let failed = false;
  const say = (key: string, message: string) => {
    failed = true;
    report(`${key}: ${message}`);
  };
  if (!front.steps && names.agents.length !== 1) say('steps', 'name steps when the graph has more than one agent');
  const files = front.steps ?? { [name]: { agent: names.agents[0] ?? '' } };
  const order = Object.keys(files);
  if (order.length === 0) say('steps', 'name at least one step');
  for (const check of front.checks ?? []) {
    if (!names.checks.includes(check)) say('checks', `unknown check ${check}`);
    else if (names.warned && !names.warned.includes(check))
      say('checks', `${check} runs at the end, so its mode is info or warn`);
  }

  const steps = order.map((stepName, i): Step => {
    const s = files[stepName]!;
    const key = `steps.${stepName}`;
    const doers = [s.agent, s.run, s.wait].filter(d => d !== undefined);
    if (doers.length !== 1) say(key, 'name exactly one of agent, run and wait');
    if (s.agent !== undefined && !names.agents.includes(s.agent)) say(`${key}.agent`, `unknown agent ${s.agent}`);
    if (s.skill !== undefined && !names.skills.includes(s.skill)) say(`${key}.skill`, `unknown skill ${s.skill}`);
    for (const check of s.checks ?? []) {
      if (!names.checks.includes(check)) say(`${key}.checks`, `unknown check ${check}`);
    }
    if (s.back !== undefined) {
      const to = order.indexOf(s.back);
      if (to < 0) say(`${key}.back`, `unknown step ${s.back}`);
      else if (to > i) say(`${key}.back`, `${s.back} comes later; a way back goes to this step or an earlier one`);
    }
    if (s.agent !== undefined && s.back !== undefined && s.until === undefined) {
      say(`${key}.until`, 'an agent step with a way back says until when');
    }
    if (s.back === undefined && s.until !== undefined) say(`${key}.until`, 'until needs back');
    if (s.back === undefined && s.rounds !== undefined) say(`${key}.rounds`, 'rounds needs back');
    if (s.follow !== undefined && s.wait === undefined) say(`${key}.follow`, 'only a wait step follows its base');
    if (s.conflict !== undefined && s.wait === undefined) say(`${key}.conflict`, 'only a wait step follows its base');
    if (s.conflict === 'back' && s.back === undefined) say(`${key}.conflict`, 'back needs back');
    if (s.each === 'merged') say(`${key}.each`, 'only a check fans out over what the base gained');
    if (s.tools !== undefined && s.run === undefined)
      say(`${key}.tools`, "only a run step lists tools; an agent's tools are in its file");
    const before = order[i - 1];
    for (const need of s.needs ?? []) {
      const at = order.indexOf(need);
      if (at < 0) say(`${key}.needs`, `unknown step ${need}`);
      else if (at >= i) say(`${key}.needs`, `${need} does not come before ${stepName}; a step needs earlier steps`);
    }
    if (s.needs && !(before && (s.needs.includes(before) || isSameNeeds(s.needs, files[before]!.needs))))
      say(`${key}.needs`, `name ${before ?? 'an earlier step'}, or the same steps as it to run beside it`);
    const beside = order.filter(n => n !== stepName && isSameNeeds(s.needs, files[n]!.needs));
    const extra = Object.keys(s).filter(k => !['agent', 'skill', 'needs'].includes(k));
    if (beside.length > 0 && extra.length > 0)
      say(key, `a step that runs beside others holds only agent, skill and needs, not ${extra.join(', ')}`);

    const scripts = (files[s.back ?? '']?.checks ?? []).filter(c => !names.judged?.includes(c));
    const checks = s.checks ?? (s.wait !== undefined ? scripts : []);
    const skill = s.skill ?? (names.skills.includes(stepName) ? stepName : undefined);
    const does: Step['does'] =
      s.run !== undefined
        ? { run: s.run, tools: s.tools ?? [] }
        : s.wait !== undefined
          ? { wait: 'human' }
          : { agent: s.agent ?? '', ...(skill !== undefined && { skill }) };
    const rounds = s.rounds ?? (s.wait ? undefined : 3);
    return {
      name: stepName,
      ...(s.limits !== undefined && { limits: s.limits }),
      does,
      checks,
      tries: s.tries ?? (checks.length > 0 && s.wait === undefined ? 3 : 1),
      ...(s.back !== undefined && {
        back: {
          to: s.back,
          ...(s.until !== undefined && { until: s.until }),
          ...(rounds !== undefined && { rounds }),
        },
      }),
      ...(s.needs !== undefined && { reads: s.needs }),
      ...(beside.length > 0 && { beside }),
      ...(s.each !== undefined && { each: s.each }),
      ...(s.wait !== undefined && { follow: s.follow ?? 'merge' }),
      ...(s.conflict !== undefined && { conflict: s.conflict }),
    };
  });
  if (failed) return undefined;

  const on = typeof front.on === 'string' ? { [front.on]: null } : front.on;
  return {
    on,
    ...(front.branch !== undefined && { branch: front.branch }),
    ...(front.base !== undefined && { base: front.base }),
    steps,
    checks: front.checks ?? [],
  };
}

export const isHumanWaitStep = (step: Step) => 'wait' in step.does;
export const isQuiet = (w: Workflow) => w.on.conflict !== undefined;
const entered = (step: Step): Run['status'] => (isHumanWaitStep(step) ? 'waiting' : 'running');

const clearReplyTargets = <R extends RunRecord>(run: R): R =>
  run.replyTo ? { ...run, replyTo: run.replyTo.slice(0, 1).map(s => ({ issue: s.issue })) } : run;

export const makePendingReplies = <R extends RunRecord>(run: R, answered: readonly string[]): R => {
  const pending = [...(run.pendingReplies ?? []), ...(run.replyTo ?? [])]
    .filter((s, i, all) => s.id !== undefined && all.findIndex(t => t.issue === s.issue && t.id === s.id) === i)
    .map(s => ({ ...s, ...(s.id && answered.includes(formatEventKey(s.issue, s.id)) && { answered: true as const }) }));
  return pending.length ? { ...clearReplyTargets(run), pendingReplies: pending } : clearReplyTargets(run);
};

export const removeReplyTargets = <R extends RunRecord>(run: R): R => makePendingReplies(run, []);

const fresh = ({
  feedback: _feedback,
  reason: _reason,
  waiting: _waiting,
  retried: _retried,
  ...run
}: RunRecord): RunRecord => run;

const unapplied =
  'Nothing from this reply was applied: fix what failed, then send every proposal again, not only the fixed ones. Only you see these findings, so answer them by changing the code.';

export const formatFailedTryFeedback = (o: Extract<Outcome, { kind: 'failed' }>) =>
  [
    ...o.checks.map(c => `${c.check}: ${c.findings ?? 'failed'}`),
    ...o.proposals.map(a => `${a.proposal.kind} failed: ${a.reason ?? 'not allowed'}`),
    ...o.problems,
  ].join('\n');

const readable = (findings: string) =>
  findings
    .split('\n')
    .map(line => {
      try {
        const finding: unknown = JSON.parse(line);
        if (isRecord(finding) && typeof finding.why === 'string')
          return typeof finding.at === 'string' ? `${finding.at}: ${finding.why}` : finding.why;
      } catch {}
      return line;
    })
    .join('\n');

const formatReports = (step: Step, reported: Run['reported']) =>
  formatParagraphs((step.reads ?? []).map(n => reported?.[n] && `## What the ${n} step reported\n\n${reported[n]}`));

export function begin<R extends Pick<RunRecord, 'id' | 'subject' | 'started' | 'reported'>>(
  w: Workflow,
  run: R,
  first = w.steps[0]!
): RunRecord & R {
  const report = formatReports(first, run.reported);
  return {
    ...run,
    workflow: w.name,
    step: first.name,
    status: entered(first),
    tries: 0,
    rounds: {},
    sessions: {},
    ...(report && { feedback: report }),
  };
}

export function transition(w: Workflow, run: Run, o: Outcome): Run;
export function transition(w: Workflow, run: RunRecord, o: Outcome): RunRecord;
export function transition(w: Workflow, run: RunRecord, o: Outcome): RunRecord {
  const step = w.steps.find(s => s.name === run.step);
  if (!step) return run;
  const pendingChecks = w.checks.length > 0 && { pendingChecks: w.checks };
  const stop = (why: string): RunRecord => ({
    ...fresh(run),
    status: 'stopped',
    reason: why,
    ...pendingChecks,
    ...(o.kind === 'stop' && o.restarted && { restarted: o.restarted }),
    ...(run.retried && run.waiting && 'on' in run.waiting && run.waiting.on === 'engine' && { retried: true }),
  });
  const ask = (question: string, waiting?: RunRecord['waiting']): RunRecord =>
    isQuiet(w)
      ? stop(question)
      : { ...fresh(run), status: 'waiting', ...(waiting ? { waiting } : { reason: question }) };

  const forward = (): RunRecord => {
    const next = w.steps[w.steps.indexOf(getStepsTogether(w.steps, step.name).at(-1)!) + 1];
    const given = o.kind === 'pass' ? Object.entries(o.reported ?? {}).filter(([, text]) => text) : [];
    const reported = { ...run.reported, ...Object.fromEntries(given) };
    const kept = given.length > 0 && { reported };
    if (!next) return { ...fresh(run), status: 'done', ...pendingChecks, ...kept };
    const { [next.name]: dropped, ...rest } = run.sessions;
    const sessions = dropped?.same ? run.sessions : rest;
    const report = formatReports(next, reported);
    return {
      ...fresh(run),
      step: next.name,
      status: entered(next),
      tries: 0,
      sessions,
      ...kept,
      ...(report && { feedback: report }),
    };
  };

  const back = (why: string): RunRecord => {
    if (!step.back) return run;
    const taken = run.rounds[step.name] ?? 0;
    if (step.back.rounds !== undefined && taken >= step.back.rounds) return ask(why);
    const to = w.steps.find(s => s.name === step.back!.to)!;
    return {
      ...fresh(run),
      step: to.name,
      status: entered(to),
      tries: 0,
      rounds: { ...run.rounds, [step.name]: taken + 1 },
      feedback: `the ${step.name} step sent this back: ${why}`,
    };
  };

  if (o.kind === 'stop' && (run.status === 'running' || run.status === 'waiting')) return stop(o.why);
  const blocked = run.status === 'waiting' && run.waiting && 'why' in run.waiting;
  if (o.kind === 'answer' && (run.status === 'running' || blocked))
    return {
      ...run,
      feedback: formatParagraphs([run.feedback, o.text]),
      answers: [...(run.answers ?? []), { question: '', answer: o.text }],
    };
  if (blocked) return run;
  if (run.status === 'running') {
    switch (o.kind) {
      case 'pass':
        return o.answered ? { ...fresh(run), status: 'done', ...pendingChecks } : forward();
      case 'failed': {
        const tries = run.tries + 1;
        const text = formatFailedTryFeedback(o);
        const question =
          o.checks.length > 0
            ? [
                `${step.name} failed after ${tries} tries (checks: ${o.checks.map(c => c.check).join(', ')}).`,
                formatFailedTryFeedback({
                  ...o,
                  checks: o.checks.map(c => ({
                    ...c,
                    ...(c.findings !== undefined && { findings: readable(c.findings) }),
                  })),
                }),
                'How should I proceed?',
              ].join('\n\n')
            : text;
        const feedback = [...(run.answers ?? []).map(a => a.answer), text, o.proposals.length === 0 && unapplied]
          .filter(Boolean)
          .join('\n\n');
        return tries < step.tries ? { ...fresh(run), tries, feedback } : { ...ask(question), tries, feedback };
      }
      case 'back':
        if (step.back) return back(o.why);
        return transition(w, run, {
          kind: 'failed',
          checks: [],
          proposals: [{ proposal: { kind: 'back', why: o.why }, ok: false, reason: `${step.name} has no way back` }],
          problems: [],
        });
      case 'ask':
        return ask(o.question, o.waiting);
    }
  }
  if (run.status === 'waiting' && isHumanWaitStep(step)) {
    if (o.kind === 'pass') return forward();
    if (o.kind === 'back') return back(o.why);
    return run;
  }
  if (run.status === 'waiting') {
    if (o.kind !== 'answer') return run;
    const taken = run.rounds[step.name] ?? 0;
    const tries = run.tries >= step.tries ? step.tries - 1 : run.tries;
    const noRoundsLeft = run.tries < step.tries && step.back?.rounds !== undefined && taken >= step.back.rounds;
    const rounds = noRoundsLeft ? { ...run.rounds, [step.name]: taken - 1 } : run.rounds;
    const answers = [
      ...(run.answers ?? []),
      { question: formatReason(run) ?? '', answer: o.text, ...(o.retried && { retried: o.retried }) },
    ];
    const feedback = run.retried ? formatParagraphs([run.feedback, o.text]) : o.text;
    return { ...fresh(run), status: entered(step), tries, rounds, feedback, answers };
  }
  return run;
}

export function makeRunWithFreshRound(w: Workflow, run: Run): Run {
  const step = w.steps.find(s => s.name === run.step);
  const cap = step?.back?.rounds;
  const taken = run.rounds[run.step] ?? 0;
  if (run.status !== 'waiting' || !step || !isHumanWaitStep(step) || cap === undefined || taken < cap) return run;
  return { ...run, rounds: { ...run.rounds, [run.step]: taken - 1 } };
}

export const readBranchTemplates = (workflows: Record<string, Pick<Workflow, 'branch'>>) =>
  Object.fromEntries(Object.entries(workflows).flatMap(([name, w]) => (w.branch ? [[name, w.branch]] : [])));

export const formatTemplate = (template: string, t: Pick<Issue, 'number' | 'parent'>) =>
  template.replaceAll('{issue}', String(t.number)).replaceAll('{parent}', String(t.parent ?? ''));

export const formatRunBranch = (
  w: Pick<Workflow, 'branch'> | undefined,
  run: Pick<RunRecord, 'subject' | 'checkout'>,
  issues: Issue[] = [],
  n = run.subject && readIssueNumber(run.subject)
) =>
  run.checkout?.branch ??
  (w?.branch === undefined || n === undefined
    ? undefined
    : formatTemplate(w.branch, issues.find(t => t.number === n) ?? { number: n }));

export const findRunPull = (
  w: Pick<Workflow, 'branch'> | undefined,
  run: Pick<RunRecord, 'subject' | 'checkout'>,
  issues: Issue[],
  n?: number
) => w && findBranchPull(issues, formatRunBranch(w, run, issues, n));

export const isTemplateBranch = (template: string, branch: string, issue?: number) =>
  new RegExp(
    `^${template
      .split(/(\{[^}]*\})/)
      .map(p => (p === '{issue}' && issue !== undefined ? issue : /^\{.*\}$/.test(p) ? '.+' : RegExp.escape(p)))
      .join('')}(-\\d+)?$`
  ).test(branch);

export const formatParagraphs = (parts: unknown[]) => parts.filter(Boolean).join('\n\n');

export const formatOutcomeDetail = (o: Exclude<Outcome, { kind: 'failed' }>) => {
  if ('why' in o) return o.why;
  if ('question' in o) return o.question;
  if ('text' in o) return o.text;
  const texts = Object.entries(o.reported ?? {});
  return texts.length === 1 ? texts[0]![1] : texts.map(([step, text]) => `${step}: ${text}`).join('\n');
};
