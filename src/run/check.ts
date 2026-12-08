import { readRunGraph } from './definition.ts';
import { runStatusHooks } from './live.ts';
import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { Effect, Schema, Stream, Result } from 'effect';
import {
  type Result as ResultValue,
  defaultReturns,
  findMismatch,
  defaultPass,
  readScriptResult,
  type CheckResult,
} from '../result.ts';
import { sandboxPaths, Sandbox } from '../sandbox.ts';
import { makeRunGraph, type Graph } from '../folder.ts';
import { Store, StoreError } from '../store.ts';
import { transcript, formatSqueezed } from '../context.ts';
import { type Step, formatParagraphs } from '../workflow.ts';
import { pickUsed } from '../trace.ts';
import { sumSpend } from '../stats.ts';
import { getSha } from '../hash.ts';
import type { Subject } from '../event.ts';
import { readRunSpend } from './events.ts';
import { EachFailed, findFanOutItems, readCheckoutDiff, defaultEachMax, runSetup } from './checkout.ts';
import { formatFailure, makeAgentSessionSpec, runShell, runJudge, runSessionEffect } from './execute.ts';
import { type Check, SessionStop } from '../schemas.ts';
import { type CheckEntry, Frozen, type Outcome, type Run, type RunRecord, type Trace } from '../record.ts';
import { type Checkout, type Workspace } from '../types.ts';
import { Subjects, runSubjectEffect, type TrackerError } from '../subjects.ts';
import { type CommandExit, type SandboxError, makeInfraError } from '../exec.ts';

const getTraceFiles = (dir: string) => ({
  AGENTGRAPH_TRACES: join(dir, 'traces.md'),
  AGENTGRAPH_RUN_TRACE: join(dir, 'trace.jsonl'),
});

export const getFrozenPath = (runDir: string, attempt: string) => join(runDir, 'frozen', `${attempt}.json`);

export const readFrozen = (runDir: string, attempt = '') => {
  const path = getFrozenPath(runDir, attempt);
  return Effect.tryPromise({
    try: async () => {
      const kept = existsSync(dirname(path)) ? await readdir(dirname(path)) : [];
      if (kept.includes(basename(path)))
        return Schema.decodeUnknownSync(Frozen)(JSON.parse(await readFile(path, 'utf8')));
      if (kept.length) return { findings: 'the checked attempt froze no proposals or drafts, an earlier attempt did' };
      return { drafts: [], world: { controls: [], pushes: [], plan: [] } };
    },
    catch: cause => new StoreError({ path, cause }),
  });
};

const getCheckFiles = (dir: string) => ({
  AGENTGRAPH_DRAFTS: join(dir, 'drafts.json'),
  AGENTGRAPH_CONTEXT: join(dir, 'context.md'),
  AGENTGRAPH_REPLY: join(dir, 'reply.md'),
  ...getTraceFiles(dir),
});

export const makeScriptEnv = (
  work: Partial<Pick<Checkout, 'base'>> & Pick<AttemptOutput, 'moved'>,
  subject: Subject | undefined
) => ({
  ...(work.base !== undefined && { AGENTGRAPH_BASE: work.base }),
  ...(work.moved && { AGENTGRAPH_FROM: work.moved.from }),
  ...(subject && { AGENTGRAPH_ISSUE: subject.id }),
});

export const writeTraces = (subject: Subject, run: string, work: Pick<Workspace, 'input'>) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const runs = (yield* store.list({ subject })).toSorted((a, b) => a.started.localeCompare(b.started));
    const read = yield* Effect.forEach(runs, run =>
      Effect.all({
        run: Effect.succeed(run),
        lines: Stream.runCollect(store.read(run.id)),
        checks: store.readChecks(run.id),
        spend: readRunSpend(run.id),
      })
    );
    const own = yield* Stream.runCollect(store.read(run));
    const files = getTraceFiles(work.input);
    yield* Effect.promise(() =>
      Promise.all([
        writeFile(files.AGENTGRAPH_TRACES, transcript(subject, read)),
        writeFile(files.AGENTGRAPH_RUN_TRACE, own.map(line => JSON.stringify(line) + '\n').join('')),
      ])
    );
  });

export const tracesPrompt = `The traces of the runs on this issue are in \`${getTraceFiles(sandboxPaths.input).AGENTGRAPH_TRACES}\`, an absolute path outside the checkout: open it exactly as written. Per session they hold the prompt, thinking, tool calls and replies, then checks, proposals and moves. Read it in pages and grep it; cite entries by run and line.`;

type AttemptOutput = (Workspace | Checkout) & {
  readonly?: true;
  run: string;
  subject?: Subject;
  context: string;
  reply: string;
  drafts?: readonly unknown[];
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

type CheckItemResult = Partial<Pick<CommandExit, 'used' | 'output'>> &
  Pick<CheckEntry, 'usd' | 'unpriced' | 'exit'> &
  Pick<CheckResult, 'pass' | 'value'> & {
    item: string | undefined;
    findings: string;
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

const writeCheckFiles = (left: AttemptOutput, traces: boolean) =>
  Effect.gen(function* () {
    const files = getCheckFiles(left.input);
    yield* Effect.promise(() =>
      Promise.all([
        writeFile(files.AGENTGRAPH_DRAFTS, JSON.stringify(left.drafts ?? [])),
        writeFile(files.AGENTGRAPH_CONTEXT, formatParagraphs([left.context, formatAnswers(left.answers)])),
        writeFile(files.AGENTGRAPH_REPLY, left.reply),
      ])
    );
    if (traces && left.subject) yield* writeTraces(left.subject, left.run, left);
  });

const again = 'The change may have moved since you last judged it. Judge it as it is now.';

const runOneCheck = (step: string, check: Graph['checks'][string], work: AttemptOutput, graph: Graph, later?: true) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const passed = passes.get(store) ?? new Set<string>();
    passes.set(store, passed);
    const run = work.run;
    const returns = check.returns ?? defaultReturns;
    const info = check.mode === 'info';
    const started = Date.now();
    if (!('git' in work) && (check.each || check.reads || (check.agent && graph.agents[check.agent]?.reads)))
      return yield* makeInfraError('plain workspace checks do not yet support fan-out or trace reads');
    const base = { ...makeScriptEnv('base' in work ? work : {}, work.subject), ...getCheckFiles(sandboxPaths.input) };
    const listed = check.each
      ? 'git' in work
        ? yield* findFanOutItems(check.each, graph, work, base).pipe(Effect.catchTag('EachFailed', Effect.succeed))
        : new EachFailed({ detail: 'check fan-out requires a Git checkout' })
      : [undefined];
    const items = listed instanceof EachFailed ? [] : listed;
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
    const diff = check.agent && !check.reads && 'git' in work ? yield* readCheckoutDiff(work) : '';
    const same = check.agent !== undefined && graph.agents[check.agent]?.session === 'same';
    const earlier = same ? work.judges?.[check.name] : undefined;
    let judge = earlier;
    const settle = (
      item: string | undefined,
      value: ResultValue | string | undefined,
      exit?: number,
      output?: string,
      spend = sumSpend([])
    ): CheckItemResult => {
      const exited = exit !== undefined && { exit };
      const unread =
        value === undefined
          ? 'its last line is no JSON object'
          : typeof value === 'string'
            ? value
            : findMismatch(returns, value);
      if (unread || typeof value !== 'object')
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
        const env = { ...base, ...(item !== undefined && { AGENTGRAPH_ITEM: item }) };
        const out = check.run
          ? yield* runShell(
              check.run,
              graph,
              work.dir,
              env,
              undefined,
              undefined,
              work.readonly ? { readonly: true } : {}
            )
          : undefined;
        if (out?.code === 127) {
          const command = check.run?.match(/^[\t ]*([A-Za-z0-9_./][A-Za-z0-9_./-]*)(?:\s|$)/)?.[1];
          if (
            command &&
            (yield* runShell(`command -v '${command}'`, graph, work.dir, env, undefined, undefined, {
              ...(work.readonly && { readonly: true }),
            })).code !== 0
          )
            return yield* makeInfraError(`${check.name}: command not found: ${formatSqueezed(out.output, 400)}`);
        }
        if (!check.agent) {
          const output = out?.output ?? '';
          const value = check.returns ? readScriptResult(output) : { pass: (out?.code ?? 0) === 0, why: output };
          return { ...settle(item, value, out?.code, output), ...pickUsed(out) };
        }
        const agent = graph.agents[check.agent]!;
        const reads = agent.reads ?? check.reads;
        const prompt = formatParagraphs([
          check.body,
          work.moved?.text,
          out?.output ?? item ?? formatSqueezed(diff, 200_000),
          work.moved && (out || item !== undefined) && diff && `## This change\n\n${formatSqueezed(diff, 100_000)}`,
          formatAnswers(work.answers),
          reads && tracesPrompt,
          'Call the result tool once you have decided.',
        ]);
        const key = getSha(
          [run, check.name, check.agent, agent.model, agent.harness, agent.body, agent.tools, prompt, diff].join('\0')
        );
        const reusable = 'git' in work && !reads && !check.returns;
        if (reusable && passed.has(key)) return settle(item, { pass: true });
        const lines: Trace[] = [];
        const transcript = () => lines.map(line => JSON.stringify(line) + '\n').join('');
        const cost = () => sumSpend(lines.flatMap(line => ('session' in line ? [line.session] : [])));
        const judged = yield* runSessionEffect(
          runJudge(
            graph,
            { run, lines },
            step,
            {
              ...makeAgentSessionSpec(graph, check.agent, 'base' in work ? work : { dir: work.dir }),
              check: check.name,
              ...(work.readonly && { readonly: true }),
              returns,
              prompt: judge && judge === earlier ? `${again}\n\n${prompt}` : prompt,
              ...(judge && { resume: judge }),
              ...(reads && { read: [sandboxPaths.input] }),
            },
            { item, from: work.input },
            prompt
          )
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
        if (reusable && settled.pass) passed.add(key);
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
    const logged = yield* Effect.forEach(results, r =>
      r.output === undefined
        ? Effect.succeed(r)
        : Effect.map(store.log(r.output, r.pass), log => ({ ...r, ...(log && { log }) }))
    );
    yield* store.addChecks(
      run,
      ...logged
        .filter(r => r.item !== undefined)
        .map(r =>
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
            r
          )
        ),
      makeCheckEntry(where, result, check.each ? {} : logged[0])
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
  Sandbox | Store
> =>
  Effect.gen(function* () {
    const graph = step.limits ? { ...given, limits: { ...given.limits, ...step.limits } } : given;
    const checks = step.checks.map(name => ({ ...graph.checks[name]!, name }));
    yield* writeCheckFiles(left, checks.length > 0);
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
    const blocking = failed('block');
    const outcome: Outcome =
      blocking.length > 0 ? { kind: 'failed', checks: blocking, proposals: [], problems: [] } : { kind: 'pass' };
    return { outcome, ...judges };
  });

const caught = <A, R>(e: Effect.Effect<A, SandboxError | SessionStop | TrackerError | StoreError, R>) =>
  Effect.catch(e, err =>
    err._tag === 'StoreError' ? Effect.fail(err) : Effect.succeed({ findings: formatFailure(err) })
  );

const reopen = (graph: Graph, run: RunRecord, traces: boolean, reply: string, drafts: readonly unknown[]) =>
  Effect.gen(function* () {
    const sandbox = yield* Sandbox;
    const work = run.workspace
      ? yield* sandbox.open({ run: run.id }, graph)
      : yield* Effect.map(sandbox.checkout(traces ? {} : { run: run.id }, graph), made => ({
          ...made,
          base: run.startCommit ?? made.base,
        }));
    if (!traces && 'git' in work) yield* runSetup(graph, work, run);
    const ready = !traces && 'git' in work ? yield* sandbox.readSnapshot({ work }) : undefined;
    const left: AttemptOutput = {
      ...work,
      ...(!('git' in work) && { readonly: true as const }),
      run: run.id,
      ...(run.subject && { subject: run.subject }),
      context: formatParagraphs([run.title, run.body]),
      reply,
      drafts,
      ...(run.answers && { answers: run.answers }),
    };
    yield* writeCheckFiles(left, true);
    const restore = ready !== undefined && 'git' in work ? sandbox.restoreWorkspace({ work, to: ready }) : Effect.void;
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
    const frozen = yield* readFrozen(store.getRunDir(run.id), run.attempt);
    const snapshot = 'findings' in frozen ? [] : frozen.drafts;
    const opened = {
      traces: yield* Effect.cached(caught(reopen(graph, run, true, reply, snapshot))),
      files: yield* Effect.cached(caught(reopen(graph, run, false, reply, snapshot))),
    };
    const traced = lines.some(t => 'session' in t);
    const runEnded = (check: Graph['checks'][string] | undefined, name: string) =>
      Effect.gen(function* () {
        if (!check) return { findings: `the graph has no check ${name}` };
        if ('findings' in frozen) return frozen;
        if (check.reads === 'traces' && !traced) return { na: true as const, findings: 'the run has no trace' };
        if (check.reads !== 'traces' && run.startCommit === undefined && !run.workspace)
          return { na: true as const, findings: 'the run kept no change' };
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
            { check: name, pass: false, empty: true, ...got, ms: 0 }
          )
        );
      if (o.settled) yield* o.settled(name);
    }
  });

export const runPendingChecks = (graph: Graph, accepted: RunRecord) =>
  Effect.gen(function* () {
    const store = yield* Store;
    if (
      accepted.subject &&
      accepted.subject.plugin !== (yield* runSubjectEffect(Effect.map(Subjects, source => source.tracker.plugin)))
    )
      return yield* new StoreError({
        path: accepted.id,
        cause: new Error('check recovery belongs to another source plugin'),
      });
    const request = accepted.checkRequest;
    const definition = request?.definition ?? accepted.definition;
    const saved = yield* readRunGraph(graph, { id: accepted.id, ...(definition && { definition }) });
    const completed = new Set(
      request
        ? (yield* store.readChecks(accepted.id))
            .slice(request.after)
            .filter(
              entry =>
                entry.item === undefined &&
                entry.later &&
                entry.version === (saved.checks[entry.check.check]?.version ?? '')
            )
            .map(entry => entry.check.check)
        : []
    );
    let run = accepted;
    const settled = (name: string) => {
      const { pendingChecks = [], checkRequest, ...rest } = run;
      const left = pendingChecks.filter(check => check !== name);
      run = { ...rest, ...(left.length && { pendingChecks: left }), ...(checkRequest && { checkRequest }) };
      return store.put(run);
    };
    for (const name of accepted.pendingChecks ?? []) if (completed.has(name)) yield* settled(name);
    if (run.pendingChecks?.length)
      yield* runChecksOnEndedRun(request ? saved : makeRunGraph(saved, run), run, run.pendingChecks, {
        ...(request && { later: true as const }),
        settled,
      });
    if (request && run.checkRequest && !run.pendingChecks?.length) {
      if (!(yield* runStatusHooks(saved, run))) return { run, graph: saved };
      const { checkRequest: _request, ...completed } = run;
      run = completed;
      yield* store.put(run);
    }
    return { run, graph: saved };
  });

export const runLaterChecks = (graph: Graph, id: string, names: string[]) =>
  Effect.gen(function* () {
    const store = yield* Store;
    if (!(yield* Effect.isSuccess(store.lock(id)))) return;
    let run = yield* store.getRecord(id);
    if (!run?.ended || run.archived) return;
    if (
      run.subject &&
      run.subject.plugin !== (yield* runSubjectEffect(Effect.map(Subjects, source => source.tracker.plugin)))
    )
      return yield* new StoreError({ path: id, cause: new Error('checks belong to another source plugin') });
    const ended = run.ended;
    if (run.pendingChecks?.length || run.checkRequest) run = (yield* runPendingChecks(graph, run)).run;
    if (run.checkRequest)
      return yield* new StoreError({
        path: id,
        cause: new Error('check completion is waiting for status publication'),
      });
    const saved = run.workflow === 'import' ? graph : yield* readRunGraph(graph, run);
    const history = yield* store.readChecks(id);
    const after = history.filter(entry => entry.at >= ended && !entry.item);
    const due = names.filter(
      name => !after.some(entry => entry.check.check === name && entry.version === saved.checks[name]?.version)
    );
    if (due.length === 0) return;
    if (!saved.definition)
      return yield* new StoreError({ path: id, cause: new Error('loaded check definition is missing') });
    run = {
      ...run,
      pendingChecks: due,
      checkRequest: { after: history.length, ...(run.workflow === 'import' && { definition: saved.definition }) },
    };
    yield* store.put(run);
    return (yield* runPendingChecks(saved, run)).run;
  }).pipe(Effect.scoped);
