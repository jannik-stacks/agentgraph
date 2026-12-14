import { randomUUID } from 'node:crypto';
import { getSha } from './hash.ts';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Effect, Layer, Schedule, Semaphore, Stream, Struct } from 'effect';
import { readOwnedWatches, startPolicyNotices, writeMeasure, writeWatch } from './run/policy.ts';
import { readUsageSamples } from './run/usage.ts';
import { makeHandler } from './define.ts';
import { engine, type PluginRequest, Refused } from './requests.ts';
import { formatRunBranch, isRunDone, readBranchTemplates } from './workflow.ts';
import { findRouter, queueVerbCall, readRunSpend, runCallWaiters, writeReceivedEvents } from './run/events.ts';
import { getServed, type ServedInstance } from './run/served.ts';
import { type Instruction, isRunOn, isSameSubject, makeSubject, type VerbCall } from './event.ts';
import { HttpRouter } from 'effect/http';
import { type Rpc, type RpcGroup, RpcSerialization, RpcServer } from 'effect/rpc';
import { ActionError, Actions, ActionUser, runActions } from './actions.ts';
import { writeStoredRunLabels } from './labels.ts';
import { fileStore, getRecordPath, pruneLogs, startRun, Store, type InstanceHost } from './store.ts';
import { findSubjects, readSubject, runSubjectRequest, SaySubject, Subjects, TrackerError } from './subjects.ts';
import { ReadEvents } from './plugins/requests.ts';
import { ReadSubjectView } from './plugins/subjects/requests.ts';
import { findCheckVerdicts } from './trace.ts';
import { isOnSubject, type Run, type RunRecord } from './record.ts';
import { readRunOutput } from './output.ts';

export const readEngineErrors = (data: string, runs: readonly Run[]) =>
  runs.flatMap(run =>
    run.status === 'waiting' && run.retried
      ? [`cause    ${run.reason ?? 'not traced'}`, `trace    ${getRecordPath(data, run.id, 'trace')}`]
      : []
  );

export const makeInstanceHost = (
  config: Pick<InstanceHost, 'data'> & { checks?: InstanceHost['checks'] },
  tracker?: { layer: Layer.Layer<Subjects> },
  local?: { drive: (instruction: Instruction) => Promise<RunRecord[]> }
) => {
  const { data } = config;
  const store: InstanceHost['store'] = Effect.runSync(Store.pipe(Effect.provide(fileStore(data))));
  const services = tracker && Effect.runSync(Effect.cached(Effect.provide(Effect.context<Subjects>(), tracker.layer)));
  const missing = new TrackerError({ message: 'this studio serves no tracker' });
  const provided = <A>(effect: Effect.Effect<A, TrackerError, Subjects>) =>
    services ? Effect.flatMap(services, context => Effect.provide(effect, context)) : Effect.fail(missing);
  const fail = (e: unknown) => ActionError.make({ message: e instanceof Error ? e.message : String(e) });
  const attempt = <A>(act: () => Promise<A>) => Effect.tryPromise({ try: act, catch: fail });
  const refuse = Effect.fail(ActionError.make({ message: 'this host serves no instance' }));
  const listOn = (issue?: number) =>
    Effect.zipWith(
      store.list(),
      issue === undefined ? Effect.undefined : provided(Effect.map(Subjects, s => makeSubject(s.tracker, issue))),
      (runs, subject) => runs.filter(r => isRunOn(r, subject))
    );
  const actions = Actions.of({
    output: input => readRunOutput(data, input),
    runs: () => refuse,
    run: () => refuse,
    results: () => refuse,
    watch: ({ issue }) =>
      Stream.fromEffectSchedule(listOn(issue), Schedule.spaced('1 second')).pipe(
        Stream.changes,
        Stream.buffer({ capacity: 1, strategy: 'sliding' }),
        Stream.mapError(fail)
      ),
    show: ({ issue }) =>
      Effect.gen(function* () {
        const runs = yield* listOn(issue);
        const issues =
          issue === undefined
            ? yield* provided(findSubjects())
            : yield* provided(
                Effect.flatMap(Subjects, s =>
                  s.handles(ReadSubjectView)
                    ? runSubjectRequest(ReadSubjectView, issue, { runs })
                    : Effect.map(readSubject(issue), (t): Rpc.Success<typeof ReadSubjectView> => [t])
                )
              );
        return { issues, runs, notes: readEngineErrors(data, runs) };
      }).pipe(Effect.mapError(fail)),
    say: ({ issue, text }) => provided(runSubjectRequest(SaySubject, issue, { text })).pipe(Effect.mapError(fail)),
    log: ({ hash }) =>
      store.readLog(hash).pipe(
        Effect.map(text => text ?? null),
        Effect.mapError(fail)
      ),
    verdicts: ({ workflow, step, check }) =>
      Effect.gen(function* () {
        const runs = yield* Effect.forEach(yield* store.listRecords({ workflow }), run =>
          Effect.map(store.readChecks(run.id), checks => ({ run, checks }))
        );
        return findCheckVerdicts(runs, step, check);
      }).pipe(Effect.mapError(fail)),
    label: ({ id, patch }) => writeStoredRunLabels(data, id, patch).pipe(Effect.mapError(fail)),
    instruct: instruction => (local ? attempt(() => local.drive(instruction)) : refuse),
    prune: ({ apply }) => attempt(() => pruneLogs(data, apply)),
  });
  return {
    data,
    ...(config.checks && { checks: config.checks }),
    store,
    tracker: {
      readEvents: (cursor: string) => provided(Effect.flatMap(Subjects, s => s.send(ReadEvents, { cursor }))),
    },
    actions,
  };
};

const userHeader = 'x-agentgraph-user';
const localActions = new Set(['instruct', 'prune']);
const writeActions = new Set([...localActions, 'say', 'label']);

export const makeActionWebHandler = (
  host: Pick<ReturnType<typeof makeInstanceHost>, 'actions'>,
  own: {
    readonly [K in 'runs' | 'run' | 'results']?: Rpc.ToHandlerFn<
      Rpc.ExtractTag<RpcGroup.Rpcs<typeof Actions>, K>,
      never
    >;
  } = {},
  readOnly = false
) => {
  const key = randomUUID();
  const { handler } = HttpRouter.toWebHandler(
    RpcServer.layerHttp({ group: Actions, path: '/', protocol: 'http' }).pipe(
      Layer.provide([
        Actions.toLayer({ ...host.actions, ...own }),
        Layer.succeed(ActionUser)((effect, { rpc, headers }) => {
          const given = headers[userHeader] ?? '';
          const user = given.startsWith(`${key}:`) ? given.slice(key.length + 1) : '';
          const why = !user
            ? 'log in first'
            : readOnly && rpc._tag === 'output'
              ? 'live output requires a served instance'
              : readOnly && writeActions.has(rpc._tag)
                ? `${rpc._tag} refused: a store read through ?data= is read-only`
                : user !== 'local' && localActions.has(rpc._tag)
                  ? `${rpc._tag} runs only from the agi CLI`
                  : undefined;
          return why ? Effect.fail(ActionError.make({ message: why })) : effect;
        }),
        RpcSerialization.layerNdjson,
      ])
    ),
    { disableLogger: true }
  );
  return (request: Request, user: string | undefined) => {
    request.headers.set(userHeader, user ? `${key}:${user}` : '');
    return handler(request);
  };
};

export const runLocalActions = <A, E>(
  host: Pick<ReturnType<typeof makeInstanceHost>, 'actions'>,
  use: Parameters<typeof runActions<A, E>>[2]
) => {
  const handle = makeActionWebHandler(host);
  return runActions('http://local/', (input, init) => handle(new Request(input, init), 'local'), use);
};

export const readOn = ({ graph, tracker, dir, ...i }: ServedInstance) => ({
  ...Struct.pick(i, ['name', 'repo', 'every', 'data']),
  on: Object.fromEntries(Object.values(graph.workflows).map(w => [w.name, w.on])),
  ...(graph.commands && { commands: graph.commands }),
  ...(findRouter(graph) && { router: findRouter(graph)!.name }),
  branches: readBranchTemplates(graph.workflows),
  ...(graph.stacks && { stacks: true as const }),
  ...(tracker !== undefined && {
    tracker: { plugin: tracker, ...(dir !== undefined && { dir }), ...(graph.trust && { trust: graph.trust }) },
  }),
});

const readStore = (i: ServedInstance) => Effect.runSync(Store.pipe(Effect.provide(fileStore(i.data))));

const restoring = new Map<string, Semaphore.Semaphore>();

export const makeRunView = <R extends RunRecord>(i: Pick<ServedInstance, 'name' | 'graph' | 'data'>, run: R) =>
  Effect.gen(function* () {
    const w = i.graph.workflows[run.workflow];
    const branch = formatRunBranch(w, run);
    const spend = isOnSubject(run) ? yield* readRunSpend(run.id) : undefined;
    return {
      ...run,
      instance: i.name,
      ...(branch !== undefined && { branch }),
      ...(w && { steps: w.steps.map(s => s.name) }),
      ...(spend && { spend }),
    };
  }).pipe(Effect.provide(fileStore(i.data)));

const view = <R extends RunRecord>(i: ServedInstance, run: R) => Effect.runPromise(makeRunView(i, run));
const findInstance = (name: string) => {
  const i = getServed().find(s => s.name === name);
  if (!i) throw new Refused({ reason: `the engine does not serve ${name}` });
  return i;
};
const listNamed = (instance?: string) => getServed().filter(i => (instance ?? i.name) === i.name);
const findRunRecord = async ({ id, instance }: { id: string; instance?: string | undefined }) => {
  const found = (
    await Promise.all(
      listNamed(instance).map(async i => ({ i, run: await Effect.runPromise(readStore(i).getRecord(id)) }))
    )
  ).flatMap(({ i, run }) => (run ? [{ i, run }] : []));
  if (found.length > 1)
    throw new Refused({ reason: `run ${id} is in ${found.map(f => f.i.name).join(' and ')}; name the instance` });
  if (!found[0]) throw new Refused({ reason: `no run ${id}` });
  return found[0];
};
const findRun = async (given: Parameters<typeof findRunRecord>[0]) => {
  const { i, run } = await findRunRecord(given);
  if (!isOnSubject(run)) throw new Refused({ reason: `no subject-bound run ${given.id}` });
  return { i, run };
};
const drive = async (i: ServedInstance, instruction: Instruction) => {
  if (i.unready !== undefined && !('source' in instruction && instruction.source.origin === i.tracker))
    throw new Refused({ reason: `instance ${i.name} is not ready yet: ${i.unready}`, busy: true });
  const [run] = await i.drive(instruction).catch((e: Error & { busy?: true }) => {
    throw new Refused({ reason: e.message, ...(e.busy && { busy: e.busy }) });
  });
  if (run) {
    if ('verb' in instruction && instruction.verb === 'restart') i.poke?.();
    return await view(i, run);
  }
  throw new Refused({ reason: `${'verb' in instruction ? instruction.verb : instruction.kind} changed no run` });
};
const call = (
  i: ServedInstance,
  caller: string,
  c: Omit<VerbCall, 'id' | 'source' | 'at'> & Partial<VerbCall>,
  actor = caller
) =>
  drive(i, {
    id: randomUUID(),
    at: new Date().toISOString(),
    ...c,
    source: { origin: caller, actor, trusted: true },
  });
const readCallTime = (at?: string, key?: string) => {
  const time = at && new Date(Date.parse(at) || 0).toISOString();
  if (time && time.slice(0, 19) !== at.slice(0, 19)) throw new Refused({ reason: `${at} is not a real time` });
  return { ...(time && { at: time }), ...(key && { id: key }) };
};
const change = (request: PluginRequest, verb: string) =>
  makeHandler(request as typeof engine.readRun, async (payload, { caller }) => {
    const { id, instance, reply, at, actor, key, ...input } = payload as typeof payload & Record<string, string>;
    const from = { ...(reply && { issue: Number(reply) }), ...readCallTime(at, key) };
    return call((await findRunRecord({ id, instance })).i, caller, { verb, run: id, ...from, input }, actor) as never;
  });
export const engineHandles = {
  ...makeHandler(engine.listWatches, async ({ id, instance }, { caller }) => {
    const i = id === undefined ? findInstance(instance!) : (await findRunRecord({ id, instance })).i;
    return readOwnedWatches(id === undefined ? i.data : readStore(i).getRunDir(id), caller);
  }),
  ...makeHandler(engine.readUsage, async ({ instance, after }) => {
    const i = findInstance(instance);
    return Effect.runPromise(readUsageSamples(after).pipe(Effect.provideService(Store, readStore(i)))).catch(error => {
      throw new Refused({ reason: String(error) });
    });
  }),
  ...makeHandler(engine.setMeasure, async ({ instance, ...input }, { caller }) => {
    const i = findInstance(instance);
    try {
      await Effect.runPromise(readUsageSamples(input.through).pipe(Effect.provideService(Store, readStore(i))));
      const { revision, changed } = writeMeasure(i.data, caller, input);
      if (changed) i.poke?.();
      return { revision };
    } catch (error) {
      throw new Refused({ reason: String(error) });
    }
  }),
  ...makeHandler(engine.setWatch, async ({ id, instance, key, ...watch }, host) => {
    const i = id === undefined ? findInstance(instance!) : (await findRunRecord({ id, instance })).i;
    if (watch.when.measure.op === 'published' && watch.action.kind === 'request')
      throw new Refused({ reason: 'published measure notifications are not supported; use a policy-wait action' });
    if (id === undefined && (watch.when.measure.op !== 'published' || watch.action.kind !== 'command'))
      throw new Refused({ reason: 'instance watches require a published measure and policy-wait action' });
    const store = readStore(i);
    const dir = id === undefined ? i.data : store.getRunDir(id);
    const before = readOwnedWatches(dir, host.caller).find(watch => watch.key === key)?.revision;
    const revision = writeWatch(dir, host.caller, key, watch) as string;
    if ('request' in watch.action && id !== undefined)
      await Effect.runPromise(
        startPolicyNotices(id, dir, revision, host, i.name).pipe(Effect.provideService(Store, store))
      );
    if (before !== revision) i.poke?.();
    return { revision };
  }),
  ...makeHandler(engine.removeWatch, async ({ id, instance, key, revision }, { caller }) => {
    const i = id === undefined ? findInstance(instance!) : (await findRunRecord({ id, instance })).i;
    const removed =
      writeWatch(id === undefined ? i.data : readStore(i).getRunDir(id), caller, key, { revision }) === true;
    if (removed) i.poke?.();
    return { removed };
  }),
  ...makeHandler(engine.readInstances, async () => getServed().map(readOn)),
  ...makeHandler(engine.startRun, async ({ instance, workflow, subject, at, key, actor, ...input }, { caller }) => {
    const i = findInstance(instance);
    const start = {
      verb: 'start',
      workflow,
      ...(subject !== undefined && { issue: Number(subject) }),
      input,
      ...readCallTime(at, key),
    };
    return call(i, caller, start, actor);
  }),
  ...makeHandler(engine.restoreRuns, async ({ instance, runs }) => {
    const i = findInstance(instance);
    const store = readStore(i);
    const marker = join(i.data, 'restoring');
    const gate = restoring.get(i.data) ?? restoring.set(i.data, Semaphore.makeUnsafe(1)).get(i.data)!;
    return Effect.runPromise(
      Effect.gen(function* () {
        const needed = existsSync(marker) || !(yield* store.listRecords()).length;
        if (needed && runs) {
          yield* Effect.promise(() => mkdir(i.data, { recursive: true }).then(() => writeFile(marker, '')));
          for (const run of runs) if (!(yield* store.getRecord(run.id))) yield* startRun({ ...run, sessions: {} });
          for (const run of runs)
            if (!(yield* store.getRecord(run.id)))
              return yield* new Refused({ reason: `run ${run.id} could not be restored` });
          yield* Effect.promise(() => rm(marker));
        }
        if (!needed || runs) delete i.unready;
        return { needed: needed && !runs };
      }).pipe(gate.withPermits(1), Effect.provideService(Store, store))
    );
  }),
  ...change(engine.tellRun, 'answer'),
  ...makeHandler(engine.inputRun, async ({ id, instance, text, key, mode }, { caller }) => {
    if (mode === 'steer') throw new Refused({ reason: 'live steering is not supported' });
    const { i } = await findRunRecord({ id, instance });
    const store = readStore(i);
    const callId = getSha(JSON.stringify([caller, id, key]));
    const accepted = await Effect.runPromise(
      Effect.gen(function* () {
        if (!(yield* Effect.isSuccess(store.lock(id, 'calls'))))
          return yield* new Refused({ reason: `run ${id} input is busy`, busy: true });
        const run = yield* store.getRecord(id);
        if (!run) return yield* new Refused({ reason: `no run ${id}` });
        const prior = (yield* Stream.runCollect(store.read(id))).find(t => 'call' in t && t.call.id === callId);
        if (prior && 'call' in prior) {
          if (prior.call.input.text !== text)
            return yield* new Refused({ reason: 'input key already used with different text' });
        } else {
          if (isRunDone(run) || run.archived || run.pendingStart)
            return yield* new Refused({ reason: `run ${id} cannot accept input while ${run.status}` });
          yield* queueVerbCall(run, {
            id: callId,
            at: new Date().toISOString(),
            verb: 'input',
            run: id,
            input: { text },
            source: { origin: caller, actor: caller, trusted: true },
          }).pipe(Effect.provideService(Store, store));
        }
        return { id: callId, status: 'queued' as const };
      }).pipe(Effect.scoped)
    );
    runCallWaiters(store.getRunDir(id));
    i.poke?.();
    return accepted;
  }),
  ...makeHandler(engine.readInput, async ({ id, instance, call }, { caller }) => {
    const { i, run } = await findRunRecord({ id, instance });
    const lines = await Effect.runPromise(Stream.runCollect(readStore(i).read(id)));
    const accepted = lines.find(line => 'call' in line && line.call.id === call && line.call.verb === 'input');
    if (!accepted || !('call' in accepted) || (caller !== 'engine' && accepted.call.source.origin !== caller))
      throw new Refused({ reason: `no input ${call}` });
    const receipts = lines.flatMap(line =>
      'handled' in line && line.handled.events.includes(call) ? [line.handled] : []
    );
    const why = receipts.at(-1)?.why;
    if (why !== undefined) return { id: call, status: 'refused' as const, why };
    if (
      run.answers?.some(answer => answer.call === call) ||
      lines.some(line => 'delivered' in line && line.delivered.events.includes(call)) ||
      receipts.length > 0
    )
      return { id: call, status: 'delivered' as const };
    return { id: call, status: 'queued' as const };
  }),
  ...change(engine.endSession, 'cancel'),
  ...change(engine.stopRun, 'stop'),
  ...change(engine.moveRun, 'move'),
  ...change(engine.restartRun, 'restart'),
  ...change(engine.resumeRun, 'resume'),
  ...change(engine.archiveRun, 'archive'),
  ...change(engine.unarchiveRun, 'unarchive'),
  ...makeHandler(engine.readRun, async given => {
    const { i, run } = await findRunRecord(given);
    return { run: await view(i, run) };
  }),
  ...makeHandler(engine.setRunMetadata, async ({ id, instance, metadata }, { caller }) => {
    if (Object.keys(metadata).length > 32 || Buffer.byteLength(JSON.stringify(metadata)) > 16_384)
      throw new Refused({ reason: 'run metadata exceeds its limit' });
    for (const entry of Object.values(metadata)) {
      if (!entry.url) continue;
      try {
        const url = new URL(entry.url);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('unsafe');
      } catch {
        throw new Refused({ reason: 'run metadata contains an invalid URL' });
      }
    }
    const { i } = await findRunRecord({ id, instance });
    const store = readStore(i);
    await Effect.runPromise(
      Effect.gen(function* () {
        if (!(yield* Effect.isSuccess(store.lock(id))))
          return yield* new Refused({ reason: `run ${id} is busy`, busy: true });
        const run = yield* store.getRecord(id);
        if (!run) return yield* new Refused({ reason: `no run ${id}` });
        yield* store.put({ ...run, metadata: { ...run.metadata, [caller]: metadata } });
      }).pipe(Effect.scoped)
    );
  }),
  ...makeHandler(engine.listCalls, async given => {
    const { i } = await findRunRecord(given);
    const trace = await Effect.runPromise(Stream.runCollect(readStore(i).read(given.id)));
    return trace.flatMap(t => ('call' in t ? [t.call] : []));
  }),
  ...makeHandler(engine.writeTrace, async ({ id, instance, ...line }, { caller }) => {
    if (('events' in line ? line.events : [line]).some(x => Buffer.byteLength(JSON.stringify(x)) > 16_384))
      throw new Refused({ reason: `trace data from plugin ${caller} is over 16 KiB` });
    const { i, run } = await findRun({ id, instance });
    const at = new Date().toISOString();
    if ('events' in line)
      return Effect.runPromise(
        Effect.as(Effect.provideService(writeReceivedEvents(run, line.events), Store, readStore(i)), { at })
      );
    const written = 'applied' in line ? line : { plugin: caller, data: line.data };
    await Effect.runPromise(readStore(i).trace(id, { at, step: run.step, ...written }));
    return { at };
  }),
  ...makeHandler(engine.listRuns, async ({ instance, subject, workflow, live }) =>
    (
      await Promise.all(
        listNamed(instance).map(async i =>
          Promise.all(
            (await Effect.runPromise(readStore(i).listRecords(workflow ? { workflow } : {})))
              .filter(r => subject === undefined || (isOnSubject(r) && isSameSubject(r, { subject })))
              .filter(r => live === undefined || live !== isRunDone(r))
              .map(r => view(i, r))
          )
        )
      )
    ).flat()
  ),
};
