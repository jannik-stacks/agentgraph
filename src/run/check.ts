import { join, dirname } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { Effect, Stream, Result } from 'effect';
import { type Result as ResultValue, defaultReturns, findMismatch, defaultPass, readScriptResult } from '../result.ts';
import { sandboxPaths, Sandbox, SandboxError } from '../sandbox.ts';
import { writeCheckoutTree, readGit } from '../git.ts';
import type { Graph } from '../folder.ts';
import { Store } from '../store.ts';
import { transcript, formatSqueezed } from '../context.ts';
import type { Proposal } from '../proposal.ts';
import type { Step } from '../workflow.ts';
import { pickUsed } from '../trace.ts';
import { sumSpend } from '../stats.ts';
import { getSha } from '../hash.ts';
import type { Session } from '../session.ts';
import { getStepReturns } from '../graph.ts';
import { type Applied, labelPrefix } from '../event.ts';
import { isRetro } from './events.ts';
import { EachFailed, findFanOutItems, readCheckoutDiff, defaultEachMax, runSetup } from './checkout.ts';
import { formatFailure, makeAgentSessionSpec, runShell, runJudge } from './execute.ts';
import {
  type Check,
  type CheckEntry,
  type CheckResult,
  type Checkout,
  type CommandExit,
  type Outcome,
  type Run,
  type RunRecord,
  SessionStop,
  type StoreError,
  type TrackerError,
  type Trace,
} from '../types.ts';

export const getTraceFiles = (dir: string) => ({
  AGENTGRAPH_TRACES: join(dir, 'traces.md'),
  AGENTGRAPH_RUN_TRACE: join(dir, 'trace.jsonl'),
});

const getCheckFiles = (dir: string) => ({
  AGENTGRAPH_PROPOSALS: join(dir, 'proposals.json'),
  AGENTGRAPH_CONTEXT: join(dir, 'context.md'),
  AGENTGRAPH_REPLY: join(dir, 'reply.md'),
  ...getTraceFiles(dir),
});

export const makeScriptEnv = (work: Pick<AttemptOutput, 'base' | 'moved'>, issue: number | undefined) => ({
  AGENTGRAPH_BASE: work.base,
  ...(work.moved && { AGENTGRAPH_FROM: work.moved.from }),
  ...(issue !== undefined && { AGENTGRAPH_ISSUE: String(issue) }),
});

export const writeTraces = (graph: Graph, issue: number, run: string, work: Checkout) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const runs = (yield* store.list({ issue }))
      .filter(r => !isRetro(graph, r))
      .toSorted((a, b) => a.started.localeCompare(b.started));
    const read = yield* Effect.forEach(runs, run =>
      Effect.zipWith(Stream.runCollect(store.read(run.id)), store.readChecks(run.id), (lines, checks) => ({
        run,
        lines,
        checks,
      }))
    );
    const own = yield* Stream.runCollect(store.read(run));
    const files = getTraceFiles(dirname(work.news));
    yield* Effect.promise(() =>
      Promise.all([
        writeFile(files.AGENTGRAPH_TRACES, transcript(issue, read)),
        writeFile(files.AGENTGRAPH_RUN_TRACE, own.map(line => JSON.stringify(line) + '\n').join('')),
      ])
    );
  });

export const tracesPrompt = `The traces of the runs on this issue are in \`${getTraceFiles(sandboxPaths.news).AGENTGRAPH_TRACES}\`, an absolute path outside the checkout: open it exactly as written. Per session they hold the prompt, thinking, tool calls and replies, then checks, proposals and moves. Read it in pages and grep it; cite entries by run and line.`;

type AttemptOutput = Checkout & {
  run: string;
  issue?: number;
  context: string;
  reply: string;
  proposals: Proposal[];
  answers?: Run['answers'];
  moved?: { from: string; text: string };
  judges?: Run['judges'];
};

const formatAnswers = (answers: Run['answers'] = []) =>
  answers.length === 0
    ? ''
    : [
        '## What a human answered during this run',
        'A point an answer settles is not a finding.',
        ...answers.map(a =>
          a.question ? `Asked: ${formatSqueezed(a.question, 600)}\n\nAnswered: ${a.answer}` : `Said: ${a.answer}`
        ),
      ].join('\n\n');

type CheckItemResult = Pick<CommandExit, 'used'> &
  Pick<CheckEntry, 'usd' | 'unpriced'> & {
    item: string | undefined;
    pass: boolean;
    value?: ResultValue;
    findings: string;
    exit?: number;
    output?: string;
    unread?: true;
  };

const passes = new WeakMap<object, Set<string>>();

const makeCheckEntry = (
  where: Pick<CheckEntry, 'step' | 'version' | 'later'>,
  check: CheckResult,
  r: Partial<Pick<CheckItemResult, 'usd' | 'unpriced' | 'item' | 'exit' | 'used'>> & Pick<CheckEntry, 'log'> = {}
): CheckEntry => ({
  at: new Date().toISOString(),
  ...where,
  check,
  ...sumSpend([r]),
  ...(r.item !== undefined && { item: r.item }),
  ...(r.exit !== undefined && { exit: r.exit }),
  ...pickUsed(r),
  ...(r.log && { log: r.log }),
});

const writeCheckFiles = (graph: Graph, left: AttemptOutput, traces: boolean) =>
  Effect.gen(function* () {
    const files = getCheckFiles(dirname(left.news));
    yield* Effect.promise(() =>
      Promise.all([
        writeFile(files.AGENTGRAPH_PROPOSALS, JSON.stringify(left.proposals)),
        writeFile(files.AGENTGRAPH_CONTEXT, [left.context, formatAnswers(left.answers)].filter(Boolean).join('\n\n')),
        writeFile(files.AGENTGRAPH_REPLY, left.reply),
      ])
    );
    if (traces && left.issue !== undefined) yield* writeTraces(graph, left.issue, left.run, left);
  });

const runOneCheck = (step: string, check: Graph['checks'][string], work: AttemptOutput, graph: Graph, later?: true) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const passed = passes.get(store) ?? new Set<string>();
    passes.set(store, passed);
    const run = work.run;
    const returns = check.returns ?? defaultReturns;
    const info = check.mode === 'info';
    const started = Date.now();
    const minutes = graph.limits.minutes;
    const base = { ...makeScriptEnv(work, work.issue), ...getCheckFiles(sandboxPaths.news) };
    const all: Effect.Effect<(string | undefined)[], EachFailed | SandboxError, Sandbox> = check.each
      ? findFanOutItems(check.each, graph, work, minutes, base)
      : Effect.succeed([undefined]);
    const listed = yield* all.pipe(Effect.catchTag('EachFailed', e => Effect.succeed(e)));
    const items: (string | undefined)[] = listed instanceof EachFailed ? [] : listed;
    const max = check.max ?? defaultEachMax;
    const refused =
      listed instanceof EachFailed
        ? formatSqueezed(`each failed: ${listed.detail}`)
        : items.length > max
          ? [
              `${items.length} items, more than ${max}:`,
              ...items.map(i => formatSqueezed((i ?? '').split('\n')[0]!)),
            ].join('\n')
          : undefined;
    const where = { step, version: check.version, ...(later && { later }) };
    const diff = check.agent && !check.reads ? yield* readCheckoutDiff(work) : '';
    const same = check.agent !== undefined && graph.agents[check.agent]?.session === 'same';
    const earlier = same ? work.judges?.[check.name] : undefined;
    let judge = earlier;
    const settle = (
      item: string | undefined,
      value: ResultValue | undefined,
      exit?: number,
      output?: string,
      spend = sumSpend([])
    ): CheckItemResult => {
      const exited = exit !== undefined && { exit };
      const unread = value === undefined ? 'its last line is no JSON object' : findMismatch(returns, value);
      if (unread || !value)
        return {
          item,
          pass: info,
          findings: `unreadable: ${unread}`,
          ...exited,
          unread: true,
          ...(output && { output }),
          ...spend,
        };
      const why = typeof value.why === 'string' ? value.why : '';
      const failed = info ? undefined : exit ? `exit ${exit}` : findMismatch(check.pass ?? defaultPass, value);
      const { why: _why, ...rest } = value;
      return {
        item,
        pass: !failed,
        ...(check.returns && { value: rest }),
        findings: check.pass && failed ? [failed, why].filter(Boolean).join('\n') : why || failed || '',
        ...exited,
        output: output ?? why,
        ...spend,
      };
    };
    const one = (item: string | undefined) =>
      Effect.gen(function* () {
        const env = {
          ...base,
          ...(item !== undefined && { AGENTGRAPH_ITEM: item }),
        };
        const out = check.run ? yield* runShell(check.run, graph, work.dir, env, minutes) : undefined;
        if (out?.code === 127) {
          const command = check.run?.match(/^[\t ]*([A-Za-z0-9_./][A-Za-z0-9_./-]*)(?:\s|$)/)?.[1];
          if (command && (yield* runShell(`command -v '${command}'`, graph, work.dir, env, minutes)).code !== 0)
            return yield* new SandboxError({
              reason: 'infra',
              detail: `${check.name}: command not found: ${formatSqueezed(out.output, 400)}`,
            });
        }
        if (!check.agent) {
          const output = out?.output ?? '';
          const value = check.returns ? readScriptResult(output) : { pass: (out?.code ?? 0) === 0, why: output };
          return { ...settle(item, value, out?.code, output), ...pickUsed(out) };
        }
        const agent = graph.agents[check.agent]!;
        const reads = agent.reads ?? check.reads;
        const prompt = [
          check.body,
          work.moved?.text,
          out?.output ?? item ?? formatSqueezed(diff, 200_000),
          work.moved && (out || item !== undefined) && diff && `## This change\n\n${formatSqueezed(diff, 100_000)}`,
          formatAnswers(work.answers),
          reads && tracesPrompt,
          'Call the result tool once you have decided.',
        ]
          .filter(Boolean)
          .join('\n\n');
        const key = getSha(
          [run, check.name, check.agent, agent.model, agent.harness, agent.body, agent.tools, prompt, diff].join('\0')
        );
        if (!reads && !check.returns && passed.has(key)) return settle(item, { pass: true });
        const lines: Trace[] = [];
        const transcript = () => lines.map(line => JSON.stringify(line) + '\n').join('');
        const cost = () => sumSpend(lines.flatMap(line => ('session' in line ? [line.session] : [])));
        const judged = yield* runJudge(
          graph,
          lines,
          step,
          {
            ...makeAgentSessionSpec(graph, check.agent, work),
            check: check.name,
            returns,
            prompt:
              judge && judge === earlier
                ? `The change may have moved since you last judged it. Judge it as it is now.\n\n${prompt}`
                : prompt,
            ...(judge && { resume: judge }),
            ...(reads && { read: [sandboxPaths.news] }),
          },
          item,
          prompt
        ).pipe(
          Effect.catchTag('SessionStop', e =>
            (check.mode === 'warn' || info) && e.reason !== 'human' ? Effect.succeed(e) : Effect.fail(e)
          ),
          Effect.tapError(e =>
            Effect.flatMap(store.log(transcript(), false), log =>
              store.addChecks(
                run,
                makeCheckEntry(
                  where,
                  {
                    check: check.name,
                    pass: false,
                    empty: true,
                    findings: formatSqueezed(e instanceof SessionStop ? (e.detail ?? e.reason) : String(e)),
                    ms: 0,
                  },
                  { ...cost(), item, ...(log && { log }) }
                )
              )
            )
          )
        );
        if (judged instanceof SessionStop)
          return {
            item,
            pass: info,
            findings: judged.detail ?? judged.reason,
            unread: true as const,
            output: transcript(),
            ...cost(),
          };
        if (same && judged.id) judge = { id: judged.id, home: judged.home, harness: agent.harness };
        const settled = settle(item, judged.value, undefined, transcript(), cost());
        if (settled.pass && !check.returns) passed.add(key);
        return settled;
      });
    const results: CheckItemResult[] = refused
      ? [{ item: undefined, pass: info, findings: refused, unread: true, usd: 0 }]
      : yield* Effect.forEach(items, one, { concurrency: same ? 1 : 'unbounded' });
    const noted = results.filter(r => !r.pass || r.unread);
    const none = check.each !== undefined && items.length === 0 && !refused;
    const unread = results.some(r => r.unread);
    const share =
      check.each !== undefined && !info && !unread && items.length > 0
        ? results.filter(r => r.pass).length / results.length
        : undefined;
    const value = check.each === undefined ? results[0]?.value : undefined;
    const result: CheckResult = {
      check: check.name,
      pass: results.every(r => r.pass),
      ...(value && { value }),
      ...(share !== undefined && { share }),
      ...((none || unread) && { empty: true as const }),
      ...(none && { findings: 'Judged nothing: each found no items.' }),
      ...(noted.length > 0 && {
        findings:
          refused ??
          noted.map(r => formatSqueezed(r.item ? `${r.item.split('\n')[0]}\n${r.findings}` : r.findings)).join('\n'),
      }),
      ms: Date.now() - started,
    };
    const logs = yield* Effect.forEach(results, r =>
      r.output === undefined ? Effect.succeed(undefined) : store.log(r.output, r.pass)
    );
    yield* store.addChecks(
      run,
      ...results.flatMap((r, i) =>
        r.item === undefined
          ? []
          : [
              makeCheckEntry(
                where,
                {
                  check: check.name,
                  pass: r.pass,
                  ...(r.value && { value: r.value }),
                  ...(r.unread && { empty: true as const }),
                  ...((!r.pass || r.unread) && { findings: formatSqueezed(r.findings) }),
                  ms: 0,
                },
                { ...r, ...(logs[i] && { log: logs[i] }) }
              ),
            ]
      ),
      makeCheckEntry(where, result, check.each ? {} : { ...results[0], ...(logs[0] && { log: logs[0] }) })
    );
    return { result, ...(judge && { judge }) };
  });

export const runStepChecks = (
  step: Step,
  left: AttemptOutput,
  given: Graph
): Effect.Effect<
  { outcome: Outcome; judges?: NonNullable<Run['judges']> },
  SandboxError | SessionStop | StoreError,
  Sandbox | Session | Store
> =>
  Effect.gen(function* () {
    const graph = step.limits ? { ...given, limits: { ...given.limits, ...step.limits } } : given;
    const checks = step.checks.map(name => ({ ...graph.checks[name]!, name }));
    yield* writeCheckFiles(graph, left, checks.length > 0);
    const settled = yield* Effect.forEach(checks, c => Effect.result(runOneCheck(step.name, c, left, graph)), {
      concurrency: 'unbounded',
    });
    const done = settled.flatMap(r => (Result.isSuccess(r) ? [r.success] : []));
    const all = done.map(r => r.result);
    const kept = done.flatMap(r => (r.judge ? [[r.result.check, r.judge] as const] : []));
    const judges = kept.length > 0 ? { judges: Object.fromEntries(kept) } : {};
    const failed = (mode: Check['mode']) =>
      all.filter(v => !v.pass && checks.find(c => c.name === v.check)?.mode === mode);

    const stops = failed('stop');
    if (stops.length > 0)
      return {
        outcome: {
          kind: 'stop',
          why: stops.map(v => `${v.check}: ${v.findings ?? 'failed'}`).join('\n'),
        },
        ...judges,
      };
    const error = settled.find(Result.isFailure);
    if (error) return yield* error.failure;
    const returns = getStepReturns(step, graph.agents);
    const marks = new Set(Object.values(graph.workflows).flatMap(w => w.on.issues?.label ?? []));
    const isHumanLabel = (l: string) => marks.has(l) || l.startsWith(labelPrefix);
    const refusal = (p: Proposal) => {
      if (!returns.some(k => k === p.kind)) return `${step.name} may not propose ${p.kind}`;
      const human = p.kind === 'label' ? [...(p.add ?? []), ...(p.remove ?? [])].filter(isHumanLabel) : [];
      return human.length > 0 ? `only a human adds or removes ${human.join(', ')}` : undefined;
    };
    const proposals: Applied[] = left.proposals.flatMap(p => {
      const reason = refusal(p);
      return reason === undefined ? [] : [{ proposal: p, ok: false, reason }];
    });
    const blocking = failed('block');
    const outcome: Outcome =
      blocking.length > 0 || proposals.length > 0
        ? { kind: 'failed', checks: blocking, proposals, problems: [] }
        : { kind: 'pass' };
    return { outcome, ...judges };
  });

const caught = <A, R>(e: Effect.Effect<A, SandboxError | SessionStop | TrackerError | StoreError, R>) =>
  Effect.catch(e, err =>
    err._tag === 'StoreError' ? Effect.fail(err) : Effect.succeed({ findings: formatFailure(err) })
  );

const reopen = (graph: Graph, run: RunRecord, traces: boolean, reply: string) =>
  Effect.gen(function* () {
    const made = yield* Effect.flatMap(Sandbox, s =>
      s.checkout(traces ? undefined : `refs/agentgraph/runs/${run.id}`, undefined, undefined, graph)
    );
    const work = { ...made, base: run.startCommit ?? made.base };
    if (!traces) yield* runSetup(graph, work, run);
    const ready = traces ? '' : yield* writeCheckoutTree(work);
    const left: AttemptOutput = {
      ...work,
      run: run.id,
      ...(run.issue !== undefined && { issue: run.issue }),
      context: [run.title, run.body].filter(Boolean).join('\n\n'),
      reply,
      proposals: [],
      ...(run.answers && { answers: run.answers }),
    };
    yield* writeCheckFiles(graph, left, true);
    const restore = traces
      ? Effect.void
      : Effect.andThen(readGit(work.git, ['read-tree', '-u', '--reset', ready]), readGit(work.git, ['clean', '-fdq']));
    return { left, restore };
  });

export const runChecksOnEndedRun = (
  graph: Graph,
  run: RunRecord,
  names: string[],
  o: { later?: true; settled?: (name: string) => Effect.Effect<unknown, StoreError, Store> } = {}
) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const lines = yield* Stream.runCollect(store.read(run.id));
    const reply =
      lines.flatMap(t => ('sessionEvent' in t && t.sessionEvent.type === 'end' ? [t.sessionEvent.final] : [])).at(-1) ??
      '';
    const opened = {
      traces: yield* Effect.cached(caught(reopen(graph, run, true, reply))),
      files: yield* Effect.cached(caught(reopen(graph, run, false, reply))),
    };
    const traced = lines.some(t => 'session' in t);
    const runEnded = (check: Graph['checks'][string] | undefined, name: string) =>
      Effect.gen(function* () {
        if (!check) return { findings: `the graph has no check ${name}` };
        if (check.reads === 'traces' && !traced) return { findings: 'the run has no trace', na: true as const };
        if (check.reads !== 'traces' && run.startCommit === undefined)
          return { findings: 'the run kept no change', na: true as const };
        const open = yield* opened[check.reads === 'traces' ? 'traces' : 'files'];
        if ('findings' in open) return open;
        const mode = check.mode === 'info' ? 'info' : 'warn';
        return yield* caught(
          Effect.andThen(open.restore, runOneCheck(run.step, { ...check, mode }, open.left, graph, o.later))
        );
      });
    for (const name of names) {
      const check = graph.checks[name];
      const got = yield* runEnded(check, name);
      if ('findings' in got)
        yield* store.addChecks(
          run.id,
          makeCheckEntry(
            { step: run.step, version: check?.version ?? '', ...(o.later && { later: o.later }) },
            {
              check: name,
              pass: false,
              empty: true,
              ...('na' in got && { na: true as const }),
              findings: got.findings,
              ms: 0,
            }
          )
        );
      if (o.settled) yield* o.settled(name);
    }
  });

export const runLaterChecks = (graph: Graph, id: string, names: string[]) =>
  Effect.gen(function* () {
    const store = yield* Store;
    if (!(yield* Effect.isSuccess(store.lock(id)))) return;
    const run = yield* store.getRecord(id);
    if (!run?.ended) return;
    const after = (yield* store.readChecks(id)).filter(e => e.at >= run.ended! && !e.item);
    const due = names.filter(
      name => !after.some(e => e.check.check === name && e.version === graph.checks[name]?.version)
    );
    if (due.length === 0) return;
    yield* runChecksOnEndedRun(graph, run, due, { later: true });
    return run;
  }).pipe(Effect.scoped);
