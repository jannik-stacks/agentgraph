import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, rm, rmdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Context, Deferred, Effect, Exit, Stream, Option, Redacted, Result } from 'effect';
import { Subjects, type TrackerError } from '../subjects.ts';
import { Store, StoreError } from '../store.ts';
import { Session } from '../session.ts';
import { Sandbox, sandboxPaths } from '../sandbox.ts';
import type { ReadOutput } from '../actions.ts';
import type { Graph } from '../folder.ts';
import { pickUsed } from '../trace.ts';
import { sumSpend } from '../stats.ts';
import { getRecordedResult } from '../result.ts';
import { startTools } from '../tools.ts';
import { startPolicyWatch } from './policy.ts';
import { findRunInstance } from './served.ts';
import { startSessionWatch } from './live.ts';
import { makeRunContext, readCallOutcome, waitForCall } from './events.ts';
import { readPluginHost } from '../plugin.ts';
import { isRecord } from '../meta.ts';
import { readKey } from '../keys.ts';
import { removeNonFilesUnder, readFileUnder, formatCause } from '../read.ts';
import { formatRedactedText, formatSqueezed } from '../context.ts';
import { type RunRecord, type Trace } from '../record.ts';
import { type Checkout, type Workspace } from '../types.ts';
import { type SessionSpec, type SessionEvent, SessionStop } from '../schemas.ts';
import { type Step, formatParagraphs } from '../workflow.ts';
import { type SandboxError, type SandboxCommand } from '../exec.ts';

export type Services = Subjects | Store | Session | Sandbox;

export const runSessionEffect = <A, E, R>(effect: Effect.Effect<A, E, R | Session>) =>
  Effect.flatMap(Effect.serviceOption(Session), (session): Effect.Effect<A, E | StoreError, Exclude<R, Session>> =>
    Option.isSome(session)
      ? Effect.provideService(effect, Session, session.value)
      : Effect.fail(new StoreError({ path: 'session', cause: new Error('this workflow requires a harness') }))
  );

export const makeAgentSessionSpec = (
  graph: Graph,
  name: string,
  work: Pick<Checkout, 'dir'> & Partial<Pick<Checkout, 'base'>>
) => {
  const agent = graph.agents[name]!;
  return {
    harness: agent.harness,
    agent: name,
    minutes: graph.limits.minutes,
    limits: graph.limits,
    ...(agent.model !== undefined && { model: agent.model }),
    system: agent.body,
    dir: work.dir,
    ...(work.base !== undefined && { base: work.base }),
    tools: agent.tools,
  };
};

export const runShell = (
  script: string,
  graph: Graph,
  work: Workspace,
  env: Record<string, string>,
  network: 'none' | 'proxy' = 'none',
  mcp?: { url: string; secret: string; host: string },
  options: Pick<SandboxCommand, 'readonly'> = {},
  command?: Omit<typeof ReadOutput.payloadSchema.Type, 'after'>
) =>
  Effect.flatMap(Sandbox, s =>
    Effect.scoped(
      s.exec(
        {
          ...options,
          limits: graph.limits,
          cmd: 'sh',
          args: ['-c', script],
          dir: work.dir,
          graph: graph.dir,
          env: { ...env, ...(mcp && { AGENTGRAPH_TOOL_URL: mcp.url }) },
          ...(mcp && {
            secrets: { AGENTGRAPH_TOOL_SECRET: Redacted.make(mcp.secret) },
            tools: { url: mcp.url, host: mcp.host },
          }),
          network,
          minutes: graph.limits.minutes,
        },
        work,
        command?.session,
        command?.id
      )
    ).pipe(waitForSlot(graph, 'parallel'))
  );

export const startRunTools = (
  graph: Graph,
  custom: readonly string[],
  at: {
    id: string;
    step: string;
    key: string;
    dir: string;
    attempt?: string;
    write: (line: Trace) => Effect.Effect<void, unknown>;
  }
) =>
  Effect.gen(function* () {
    if (!custom.length) return undefined;
    const store = yield* Store;
    const subjects = yield* Effect.serviceOption(Subjects);
    const box = yield* Effect.serviceOption(Sandbox);
    const host = yield* Effect.orDie(readPluginHost(graph.registry.env));
    const bound = yield* store.getRecord(at.id);
    const attempt = at.attempt ?? bound?.attempt;
    const served = yield* findRunInstance(graph, at.id);
    return yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: async () => {
          const tools = Object.fromEntries(custom.map(name => [name, graph.registry.tools[name]!]));
          const route =
            Option.isSome(box) && box.value.tools ? await Effect.runPromise(box.value.tools(at.dir)) : undefined;
          return startTools(
            tools,
            {
              ...(bound && {
                run: { id: bound.id, instance: served.name, ...(attempt && { attempt }) },
              }),
              open: (plugin, operation, signal) => ({
                ...graph.registry.openRequests(
                  plugin,
                  { ...host, repo: graph.repo, ...(Option.isSome(subjects) && { tracker: subjects.value.tracker }) },
                  signal,
                  bound?.subject,
                  operation
                ),
                ...(bound && makeRunContext(graph, plugin)),
                key: readKey(graph.keys, plugin, { workflow: bound?.workflow, step: at.step }),
              }),
            },
            event =>
              Effect.runPromise(
                at.write({ at: new Date().toISOString(), step: at.step, sessionEvent: event, key: at.key })
              ),
            { session: at.key },
            route,
            Object.values(host.env).flatMap(value => (value ? [value] : []))
          );
        },
        catch: error =>
          new SessionStop({ reason: 'sandbox', detail: formatRedactedText(String(error)).slice(0, 2048) }),
      }),
      server => Effect.promise(() => server.close())
    );
  });

export const findReplay = (dir: string) =>
  Effect.flatMap(Effect.serviceOption(Sandbox), box =>
    Option.isSome(box) && box.value.replay ? stopOnSandbox(box.value.replay(dir)) : Effect.succeed(undefined)
  );

const stopOnSandbox = <A, R>(effect: Effect.Effect<A, SandboxError, R>) =>
  Effect.mapError(effect, e => new SessionStop({ reason: 'sandbox', detail: e.message }));

type Ended = Pick<Extract<Trace, { session: unknown }>['session'], 'ended' | 'exit' | 'used'>;

type SlotRank = { stage: number; started: string };

type SlotCap = { size: number; held: number };

export const makeSlots = (first = 1) => {
  const waiting: { rank: SlotRank; caps: SlotCap[]; entered: Deferred.Deferred<void> }[] = [];
  const admit = () => {
    for (const next of waiting.slice()) {
      if (next.caps.some(c => c.held >= c.size)) continue;
      for (const c of next.caps) c.held++;
      waiting.splice(waiting.indexOf(next), 1);
      Deferred.doneUnsafe(next.entered, Exit.void);
    }
  };
  const open =
    (caps: [SlotCap, ...SlotCap[]]) =>
    (rank: SlotRank, resized = caps[0].size) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.uninterruptibleMask(restore => {
        const mine = { rank, caps, entered: Deferred.makeUnsafe<void>() };
        caps[0].size = resized;
        waiting.push(mine);
        waiting.sort((a, b) => b.rank.stage - a.rank.stage || a.rank.started.localeCompare(b.rank.started));
        admit();
        const leave = Effect.sync(() => {
          for (const c of caps) c.held--;
          admit();
        });
        return restore(Deferred.await(mine.entered)).pipe(
          Effect.onInterrupt(() =>
            waiting.includes(mine) ? Effect.sync(() => void waiting.splice(waiting.indexOf(mine), 1)) : leave
          ),
          Effect.andThen(Effect.ensuring(restore(effect), leave))
        );
      });
  const own = { size: first, held: 0 };
  return Object.assign(open([own]), { narrow: (inner = 1) => open([{ size: inner, held: 0 }, own]) });
};

type Slots = ReturnType<ReturnType<typeof makeSlots>['narrow']>;

export const slotsRef = Context.Reference<{ sessions: Slots; parallel: Slots }>('agentgraph/slots', {
  defaultValue: () => ({ sessions: makeSlots(), parallel: makeSlots() }),
});

export const slotRankRef = Context.Reference<() => SlotRank | undefined>('agentgraph/slotRank', {
  defaultValue: () => () => ({ stage: Infinity, started: '' }),
});

export const waitForSlot =
  (graph: Graph, kind: 'sessions' | 'parallel') =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const slots = yield* slotsRef;
      const rank = (yield* slotRankRef)();
      return yield* rank ? slots[kind](rank, graph.limits[kind])(effect) : effect;
    });

export const runSession = <A = never, R = never>(
  graph: Graph,
  into: string | { run: string; lines: Trace[] },
  step: string,
  spec: SessionSpec,
  o: Parameters<typeof openSession<A, R>>[4] & { fresh?: string }
) => {
  const { fresh, ...rest } = o;
  if (fresh === undefined || !spec.resume) return openSession(graph, into, step, spec, rest);
  const { resume, fork: _, ...unresumed } = spec;
  const anew = (dropped: string) =>
    openSession(graph, into, step, { ...unresumed, prompt: fresh }, { ...rest, dropped });
  if (resume.harness !== undefined && resume.harness !== spec.harness)
    return anew(`the session ran on ${resume.harness}`);
  return Effect.flatMap(openSession(graph, into, step, spec, rest, true), r =>
    r.lost === undefined ? Effect.succeed(r) : anew(r.lost)
  );
};

export const runAgentStep = (
  step: Step & { does: { agent: string; skill?: string } },
  run: RunRecord,
  graph: Graph,
  work: Workspace
) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const agent = graph.agents[step.does.agent]!;
    const workflow = graph.workflows[run.workflow]!;
    const skill = graph.skills[step.does.skill ?? ''];
    const given = step.limits ? { ...graph, limits: { ...graph.limits, ...step.limits } } : graph;
    const request = (yield* Stream.runCollect(store.read(run.id))).find(
      line => 'call' in line && line.call.verb === 'start'
    );
    const prompt = formatParagraphs([
      request && 'call' in request && `Run input:\n${JSON.stringify(request.call.input, null, 2)}`,
      run.title,
      run.body,
      `Files supplied with the start are under ${sandboxPaths.input}/files.`,
      workflow.body,
      step.back?.until && `Call workflow.back with a reason while this does not hold: ${step.back.until}`,
      skill?.body,
      ...(skill?.uses ?? []).map(name => graph.skills[name]?.body),
      run.feedback,
      ...(run.answers ?? []).map(answer => (answer.question ? `${answer.question}\n${answer.answer}` : answer.answer)),
    ]);
    const interrupt = Effect.gen(function* () {
      for (;;) {
        const queued = yield* readCallOutcome(workflow, run);
        if (queued && queued.outcome.kind !== 'answer') return queued;
        yield* Effect.raceFirst(waitForCall(store.getRunDir(run.id)), Effect.sleep('1 minute'));
      }
    }).pipe(
      Effect.catch(cause => Effect.andThen(Effect.logWarning(`interrupt for run ${run.id}`, cause), Effect.never))
    );
    let current = run;
    const save = (id: string, home: string) => {
      current = {
        ...current,
        sessions: {
          ...current.sessions,
          [step.name]: { id, home, harness: agent.harness, ...(agent.session === 'same' && { same: true as const }) },
        },
      };
      return store.put(current);
    };
    const resume = current.sessions[step.name];
    const result = yield* runSessionEffect(
      runSession(
        given,
        run.id,
        step.name,
        {
          ...makeAgentSessionSpec(given, step.does.agent, work),
          tools: [...new Set([...agent.tools, 'workflow.ask', ...(step.back ? ['workflow.back'] : [])])],
          prompt,
          read: [sandboxPaths.input],
          ...(resume && { resume }),
        },
        {
          work,
          from: work.input,
          fresh: prompt,
          until: () => interrupt,
          started: event => save(event.session, event.home ?? work.dir),
        }
      ).pipe(Effect.catchTag('SessionStop', failure => Effect.succeed({ failure })))
    );
    if ('failure' in result) return { run: current, checks: [], failure: result.failure, reply: '', refused: [] };
    if (result.id !== undefined) yield* save(result.id, result.home);
    const failure =
      !result.cut && result.ended !== 'stop'
        ? new SessionStop({
            reason: result.ended === 'login' ? 'login' : 'provider',
            detail: `session ended ${result.ended} (exit ${result.exit ?? 0}), final: ${formatSqueezed(result.final, 200)}`,
          })
        : undefined;
    return {
      run: current,
      checks: [],
      failure,
      reply: result.final,
      refused: result.refused,
      ...(result.cut && { cut: result.cut }),
    };
  });

const openSession = <A, R>(
  graph: Graph,
  into: string | { run: string; lines: Trace[] },
  step: string,
  given: SessionSpec,
  {
    item,
    until,
    first,
    aside,
    dropped,
    from,
    started: onStart,
    work,
  }: { work: Workspace } & Partial<{
    item: string | undefined;
    until: ((input: string) => Effect.Effect<A, never, R>) | undefined;
    first: (input: string) => Effect.Effect<A | undefined, never, R>;
    aside: Extract<Trace, { prompt: unknown }>['aside'];
    dropped: string;
    from: string;
    started: (event: Extract<SessionEvent, { type: 'start' }>) => Effect.Effect<unknown, StoreError, Store>;
  }>,
  droppable = false
) =>
  Effect.gen(function* () {
    const session = yield* Session;
    const store = yield* Store;
    const latest = {
      id: given.resume?.id,
      home: given.resume?.home,
      final: '',
      text: '',
      spend: sumSpend([]),
      result: undefined as ReturnType<typeof getRecordedResult>,
    };
    let end: Ended = { ended: 'error' };
    let started = false;
    const key = randomUUID().slice(0, 8);
    const box = yield* Effect.serviceOption(Sandbox);
    if (typeof into !== 'string' && Option.isSome(box) && box.value.readOutput)
      yield* store.trace(into.run, { at: new Date().toISOString(), step, command: key });
    const write = (line: Trace) =>
      typeof into === 'string' ? store.trace(into, line) : Effect.sync(() => void into.lines.push(line));
    const run = store.getRunDir(typeof into === 'string' ? into : into.run);
    const dirs = { input: join(run, key, 'input'), output: join(run, key, 'output') };
    yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: async () => {
          await Promise.all(Object.values(dirs).map(dir => mkdir(dir, { recursive: true })));
          for (const [source, target] of [
            [from, dirs.input],
            [join(run, 'files'), join(dirs.input, 'files')],
          ] as const)
            if (source && existsSync(source)) await cp(source, target, { recursive: true });
        },
        catch: e => new SessionStop({ reason: 'sandbox', detail: `session input: ${formatCause(e)}` }),
      }),
      () =>
        Effect.promise(() =>
          rm(dirs.input, { recursive: true, force: true })
            .then(() => isOutputKept(dirs.output))
            .then(() => rmdir(dirs.output))
            .then(() => rmdir(dirname(dirs.output)))
            .catch(() => undefined)
        )
    );
    const spec = { ...given, ...dirs, read: [...(given.read ?? []), sandboxPaths.output] };
    const ended = (how: Ended) =>
      write({
        at: new Date().toISOString(),
        step,
        key,
        session: {
          ...(latest.id !== undefined && { id: latest.id }),
          resumed: !!spec.resume,
          ...(dropped !== undefined && { dropped }),
          ...(aside && { aside: true as const }),
          ...how,
          ...latest.spend,
        },
      });
    yield* write({
      at: new Date().toISOString(),
      step,
      prompt: spec,
      key,
      ...(item !== undefined && { item }),
      ...(aside && { aside }),
    });
    const custom = spec.tools.filter(name => Object.hasOwn(graph.registry.tools, name));
    const server = yield* startRunTools(graph, custom, {
      id: typeof into === 'string' ? into : into.run,
      step,
      key,
      dir: spec.dir,
      ...(aside && { attempt: key }),
      write,
    });
    const replay = server ? yield* findReplay(spec.dir) : undefined;
    const brief = replay && server ? yield* stopOnSandbox(replay.brief(server)) : '';
    const watching = typeof into === 'string' ? startSessionWatch(graph, into) : startPolicyWatch(into.run, into.lines);
    const opened = Effect.flatMap(watching, watch =>
      Stream.suspend(() =>
        !watch.isCurrent()
          ? Stream.fail(new SessionStop({ reason: 'budget', detail: 'Policy changed before session admission' }))
          : session.open(
              server
                ? {
                    ...spec,
                    tools: spec.tools.filter(name => !custom.includes(name)),
                    ...(replay ? { prompt: `${spec.prompt}\n\n${brief}` } : { mcp: server }),
                  }
                : spec,
              work,
              key,
              typeof into === 'string' ? into : into.run
            )
      ).pipe(
        Stream.runForEach(event => {
          if (event.type === 'start') {
            started = true;
            Object.assign(latest, { id: event.session, home: event.home });
          }
          if (event.type === 'text') latest.text = event.text;
          if (event.type === 'usage') latest.spend = sumSpend([latest.spend, event]);
          if (event.type === 'tool' && spec.returns)
            latest.result = getRecordedResult(spec.returns, event) ?? latest.result;
          if (event.type === 'end') {
            latest.final = event.final;
            end = {
              ended: event.exit === 0 ? event.ended : 'error',
              exit: event.exit,
              ...pickUsed(event),
            };
          }
          return Effect.andThen(
            Effect.andThen(
              write({ at: new Date().toISOString(), step, sessionEvent: event, key }),
              event.type === 'start' && onStart ? onStart(event) : Effect.void
            ),
            watch.check
          );
        }),
        Effect.scoped,
        Effect.raceFirst(watch.until),
        Effect.as(undefined)
      )
    );
    const talked = (
      first ? Effect.flatMap(first(dirs.input), a => (a === undefined ? opened : Effect.succeed({ a }))) : opened
    ).pipe(
      waitForSlot(graph, 'sessions'),
      Effect.catchTag('SessionStop', e =>
        droppable && !started && e.reason !== 'human' && e.reason !== 'login'
          ? Effect.sync(() => {
              latest.final = e.detail ?? e.reason;
              end = { ended: e.reason };
              return undefined;
            })
          : Effect.fail(e)
      ),
      Effect.tapError(e => (e._tag === 'SessionStop' ? ended({ ended: e.reason }) : Effect.void))
    );
    const cut = until
      ? yield* Effect.raceFirst(
          talked,
          Effect.map(until(dirs.input), a => ({ a }))
        )
      : yield* talked;
    if (cut) end = { ended: 'human' };
    const final = latest.final || latest.text;
    if (!cut && end.ended !== 'stop' && /Failed to authenticate|Invalid API key|\b401\b/.test(final))
      end = { ...end, ended: 'login' };
    yield* ended(end);
    const { refused, reply } =
      replay && server && !cut ? yield* stopOnSandbox(replay.take(final, server)) : { refused: [], reply: final };
    const output = yield* Effect.promise(() => readOutput(dirs.output));
    const unstarted = droppable && !started && !cut && end.ended !== 'stop' && end.ended !== 'login';
    return {
      key,
      id: latest.id,
      home: latest.home ?? spec.dir,
      final: reply,
      refused: output && Result.isFailure(output) ? [...refused, output.failure] : refused,
      result: latest.result,
      ...(output && { output }),
      ...end,
      ...(cut && { cut: cut.a }),
      ...(unstarted && { lost: formatSqueezed(final || end.ended, 200) }),
    };
  }).pipe(Effect.scoped);

const maxOutputMiB = 64;

const isOutputKept = async (dir: string) => {
  if ((await removeNonFilesUnder(dir)) <= maxOutputMiB * 1_048_576) return true;
  await rm(dir, { recursive: true, force: true });
  return false;
};

const readOutput = async (dir: string) => {
  const read = await readFileUnder(dir, 'result.json').then(
    text => (text === undefined ? undefined : Result.succeed(text)),
    (e: unknown) => Result.fail(formatCause(e))
  );
  if (await isOutputKept(dir)) return read;
  await mkdir(dir);
  return Result.fail(
    `/output held over ${maxOutputMiB} MiB, so the engine dropped it; keep session output under ${maxOutputMiB} MiB`
  );
};

const parseResultFile = (output: Result.Result<string, string>) => {
  if (Result.isFailure(output)) return output.failure;
  try {
    const value: unknown = JSON.parse(output.success);
    return isRecord(value) ? value : 'result.json: not a JSON object';
  } catch (e) {
    return `result.json: ${formatCause(e)}`;
  }
};

export const runJudge = (
  graph: Graph,
  into: { run: string; lines: Trace[] },
  step: string,
  spec: SessionSpec,
  o: { item: string | undefined; from: string; work: Workspace },
  fresh = spec.prompt
) => {
  const { resume: _, ...unresumed } = spec;
  const once = (s: SessionSpec) =>
    runSession(graph, into, step, s, { ...o, fresh }).pipe(
      Effect.flatMap(j =>
        j.ended === 'stop'
          ? Effect.succeed(j)
          : new SessionStop({
              reason: j.ended === 'human' ? 'human' : 'provider',
              detail: `session ${j.ended} (exit ${j.exit ?? 0}), final: ${formatSqueezed(j.final, 200)}`,
            })
      )
    );
  const judge = (s: SessionSpec, again = s) =>
    once(s).pipe(
      Effect.catchIf(
        e => e._tag === 'SessionStop' && e.reason !== 'human',
        () => once(again)
      )
    );
  return judge(spec, { ...unresumed, prompt: fresh }).pipe(
    Effect.flatMap(j =>
      j.result || j.output || !j.id
        ? Effect.succeed(j)
        : judge({ ...spec, prompt: nudge, resume: { id: j.id, home: j.home } })
    ),
    Effect.flatMap(({ result, output, final, id, home }) => {
      const value = output ? parseResultFile(output) : result;
      return value
        ? Effect.succeed({ value, ...(id !== undefined && { id }), home })
        : new SessionStop({
            reason: 'provider',
            detail: `session gave no result, final: ${formatSqueezed(final, 200)}`,
          });
    }),
    Effect.mapError(e =>
      e._tag === 'SessionStop'
        ? new SessionStop({
            reason: e.reason,
            detail: `check ${spec.agent} could not be judged: ${e.detail ?? e.reason}`,
          })
        : e
    )
  );
};

const nudge = 'You ended without calling the result tool. Call it now with your value, and why with your findings.';

export const formatFailure = (e: SandboxError | SessionStop | TrackerError) =>
  `${e._tag}: ${'detail' in e ? (e.detail ?? e.reason) : e.message}`;
