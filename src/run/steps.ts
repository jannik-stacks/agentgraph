import { Effect, Option } from 'effect';
import { type Workflow, formatTemplate, transition, isRunDone, removeThreads, formatParagraphs } from '../workflow.ts';
import { type Event, type Issue } from '../event.ts';
import { type Graph, makeRunGraph } from '../folder.ts';
import { Store } from '../store.ts';
import { findSubjects, readCheckoutBase, readSubject, type Subjects } from '../subjects.ts';
import { makeOutcomeLine } from '../trace.ts';
import { isRemark, verbTable } from '../verbs.ts';
import { getEvents } from '../context.ts';
import { Sandbox } from '../sandbox.ts';
import { ensureGraphRef, readGit, commitCheckout, readEngineVersions } from '../git.ts';
import {
  readIssueWithPull,
  readEventOutcome,
  formatEventKey,
  writeHandled,
  readContinuedRun,
  writeReceivedEvents,
  writeTakenCalls,
  findRouter,
  runHooks,
  runSessionHooks,
} from './events.ts';
import { type Services, formatFailure, slotRankRef, waitForSlot } from './execute.ts';
import { writeStatus, runEndChecks } from './settle.ts';
import { readOwnBranch } from './pull/closed.ts';
import { readBaseGain, moveCheckoutOnto, moveSavedWork } from './pull/follow.ts';
import { findStackBase } from './pull/branch.ts';
import { runSetup } from './checkout.ts';
import { runAttempt } from './attempt.ts';
import {
  type Outcome,
  type Run,
  type SessionStop,
  type StoreError,
  type TrackerError,
  formatCause,
  makeInfraError,
  type SandboxError,
} from '../types.ts';

const rejected = 'the model provider rejected the key or login. Fix it, then start a new run.';

export const runSteps = (w: Workflow, run: Run, graph: Graph): Effect.Effect<Run, StoreError, Services> =>
  Effect.gen(function* () {
    const store = yield* Store;
    let current = run;
    const settle = (outcome: Outcome, next: Run, failure?: SessionStop['reason']) =>
      Effect.gen(function* () {
        yield* store.trace(next.id, makeOutcomeLine(current.step, outcome, next, failure));
        current = yield* writeStatus(w, next, graph);
        yield* store.put(current);
      });
    const readQueued = (by: Run) =>
      Effect.gen(function* () {
        const t = Option.getOrUndefined(yield* Effect.option(readIssueWithPull(w, by, graph)));
        if (t) yield* writeReceivedEvents(by, getEvents(t));
        return { t, queued: yield* readEventOutcome(graph, w, by, t) };
      });
    const writeTaken = (events: readonly Event[]) =>
      Effect.andThen(
        writeHandled(
          current,
          events.filter(isRemark).map(m => formatEventKey(m.issue, m))
        ),
        writeTakenCalls(current, events)
      );
    const deliverEvents = (all: boolean) =>
      Effect.gen(function* () {
        const { t, queued } = yield* readQueued(current);
        const told = queued?.events.every(m => m.source !== undefined);
        if (queued && (all || told || queued.outcome.kind !== 'answer')) {
          current = yield* runHooks(graph, current, 'delivery', { events: queued.events });
          yield* settle(
            queued.outcome,
            yield* readContinuedRun(
              { ...transition(w, current, queued.outcome), eventCursor: queued.at, ended: queued.at },
              queued.events
            )
          );
          yield* writeTaken(queued.events);
        }
        if (current.status === 'running') yield* admit(t?.issue);
      });
    const admit = (issue?: Issue & { events: readonly Event[] }, stop?: 'timeout') =>
      Effect.gen(function* () {
        const hookResult = yield* runSessionHooks(graph, current, {
          ...(issue && { labels: issue.labels, events: issue.events }),
          ...(stop && { stop }),
        });
        if (JSON.stringify(hookResult.run) !== JSON.stringify(current)) yield* store.put((current = hookResult.run));
        const { call } = hookResult;
        const outcome = call && verbTable[call.verb].apply(current, call.input, call);
        if (outcome) yield* settle(outcome, transition(w, current, outcome));
        return outcome !== undefined;
      });
    const walk = Effect.gen(function* () {
      const base = w.base ?? (yield* readCheckoutBase);
      const issue = yield* readSubject(run.subject);
      current = yield* writeStatus(w, { ...current, title: issue.title, body: issue.body, graph: graph.sha }, graph);
      yield* store.put(current);
      const stacked =
        graph.stacks &&
        !current.stackBase &&
        issue.stacksOn !== undefined &&
        findStackBase(w, issue.stacksOn, yield* findSubjects({ state: 'open' }));
      if (stacked) yield* store.put((current = { ...current, stackBase: stacked }));
      const { own, ...closed } = yield* readOwnBranch(w, current, w.branch && formatTemplate(w.branch, issue));
      current = { ...current, ...closed };
      const ref =
        (own && issue.pull?.branch === own && issue.pull.base) ||
        ((issue.state === 'open' ? issue.pull?.branch : undefined) ??
          current.stackBase?.branch ??
          formatTemplate(base, issue));
      yield* store.put((current = { ...current, checkout: { base: ref, ...(own && { branch: own }) } }));
      const readonly = w.steps.every(s => 'agent' in s.does && graph.agents[s.does.agent]?.readonly);
      const made = yield* Effect.flatMap(Sandbox, s =>
        s.checkout(ref, own, `refs/agentgraph/runs/${run.id}`, { ...graph, readonly })
      ).pipe(waitForSlot(graph, 'parallel'));
      if (current.graphTree === undefined) {
        const { image } = made;
        const versions = {
          ...(yield* readEngineVersions),
          ...(image && {
            image: image.id,
            harnesses: Object.fromEntries(
              Object.values(graph.agents).map(a => [a.harness, image.packages[a.package ?? ''] ?? 'unknown'])
            ),
          }),
        };
        yield* store.put((current = { ...current, graphTree: yield* ensureGraphRef(made.git, graph.dir), versions }));
      }
      if (own) current = yield* moveSavedWork(made, own, current);
      if (current.moved) {
        const { moved, ...rest } = current;
        const gain = yield* readBaseGain(made.git, ref, moved.from, moved.onto);
        yield* store.put((current = { ...rest, feedback: formatParagraphs([rest.feedback, gain]) }));
      }
      if (!readonly) yield* runSetup(makeRunGraph(graph, current), made, current);
      const onto = current.onto?.sha ?? (made.saved && !made.head ? current.stackBase?.sha : undefined);
      const work = onto ? yield* moveCheckoutOnto(made, onto, !current.onto || current.tries === 0) : made;
      current = { ...current, startCommit: work.base };
      const attempts = `refs/agentgraph/attempts/${run.id}/`;
      let count = (yield* readGit(work.git, ['rev-parse', `--glob=${attempts}*`])).split('\n').filter(Boolean).length;
      while (current.status === 'running') {
        const tried = yield* runAttempt({ ...w, base }, current, makeRunGraph(graph, current), work, own);
        yield* commitCheckout({ ...work, ...(tried.tree && { tree: tried.tree }) }, `${attempts}${++count}`, '', [
          work.head ?? work.base,
          work.saved,
          work.published,
        ]);
        if ('failure' in tried) {
          current = tried.run;
          return yield* tried.failure;
        }
        if (
          tried.outcome.kind === 'failed' &&
          tried.outcome.proposals.some(a => !a.ok && a.proposal.kind === 'push' && a.moved)
        ) {
          current = tried.run;
          yield* store.put(current);
          return;
        }

        const { queued } = yield* readQueued(tried.run);
        if (queued && queued.outcome.kind !== 'answer') {
          const heard = yield* runHooks(graph, tried.run, 'delivery', { events: queued.events });
          yield* settle(tried.outcome, { ...transition(w, heard, queued.outcome), eventCursor: queued.at });
          yield* writeTaken(queued.events);
        } else yield* settle(tried.outcome, transition(w, tried.run, tried.outcome));
        if (!isRunDone(current)) yield* deliverEvents(true);
      }
      const files = made.written && (yield* Effect.promise(made.written));
      if (files !== undefined)
        yield* store.trace(run.id, { at: new Date().toISOString(), step: current.step, cache: { files } });
    });
    const halt = (
      e: SandboxError | SessionStop | TrackerError,
      admitted = false
    ): Effect.Effect<void, StoreError, Store | Subjects> => {
      const why = formatFailure(e);
      if (e._tag === 'SessionStop' && e.reason === 'human')
        return settle({ kind: 'stop', why }, transition(w, current, { kind: 'stop', why: 'Stopped by a person.' }));
      if (e._tag === 'SessionStop' && e.reason === 'login')
        return settle({ kind: 'stop', why }, transition(w, current, { kind: 'stop', why: rejected }), 'login');
      if (e._tag === 'SessionStop' && e.reason === 'budget' && !admitted)
        return Effect.flatMap(admit(), acted => (acted ? Effect.void : halt(e, true)));
      if ('reason' in e && e.reason === 'timeout' && !admitted)
        return Effect.flatMap(admit(undefined, 'timeout'), waits => (waits ? Effect.void : halt(e, true)));
      const host = e._tag === 'SandboxError' && e.reason === 'host';
      if (!current.retried && !host) return settle({ kind: 'ask', question: why }, { ...current, retried: true });
      return settle(
        { kind: 'ask', question: why },
        { ...removeThreads(current), status: 'waiting', waiting: { on: 'engine' }, retried: true }
      );
    };
    const routes = w.name === findRouter(graph)?.name;
    const rank = () =>
      routes ? undefined : { stage: w.steps.findIndex(s => s.name === current.step), started: run.started };
    yield* store.lock(run.id);
    current = (yield* store.get(run.id)) ?? run;
    if (current.status !== 'running') return { run: current, drove: false };
    yield* deliverEvents(false);
    while (current.status === 'running')
      yield* walk.pipe(
        Effect.catchDefect(defect =>
          Effect.andThen(Effect.logError(`run ${current.id}`, defect), makeInfraError(formatCause(defect)))
        ),
        Effect.scoped,
        Effect.provideService(slotRankRef, rank),
        Effect.catchTags({
          SandboxError: halt,
          SessionStop: halt,
          TrackerError: halt,
        })
      );
    return { run: current, drove: true };
  }).pipe(
    Effect.scoped,
    Effect.flatMap(({ run, drove }) =>
      drove && run.pendingChecks ? Effect.map(runEndChecks(graph, run.id), ended => ended ?? run) : Effect.succeed(run)
    )
  );
