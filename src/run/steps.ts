import { randomUUID } from 'node:crypto';
import { Effect, Struct } from 'effect';
import { type Workflow, transition, isRunDone, removeReplyTargets, formatParagraphs } from '../workflow.ts';
import { readIssueNumber } from '../event.ts';
import { type Event, type Issue } from '../plugins/events.ts';
import { type Graph, makeRunGraph } from '../folder.ts';
import { Store, StoreError } from '../store.ts';
import {
  findSubjects,
  ReadBase,
  readNeededSubjects,
  readSubject,
  runSubjectRequest,
  type Subjects,
  type TrackerError,
} from '../subjects.ts';
import { makeOutcomeLine } from '../trace.ts';
import { Sandbox } from '../sandbox.ts';
import { readEngineVersions, readGit } from '../git.ts';
import { readQueuedOutcome, writeHandled, findRouter } from './events.ts';
import { formatFailure, slotRankRef, waitForSlot } from './execute.ts';
import { writeRun, runAdmission, runEndChecks, findPublished, readApplied } from './settle.ts';
import { readBaseGain, moveSavedWork, type runCatchUp } from './pull/follow.ts';
import { runSetup } from './checkout.ts';
import { runAttempt } from './attempt.ts';
import { type Outcome, type Run } from '../record.ts';
import { loginRejected, type SessionStop } from '../schemas.ts';
import { formatCause } from '../read.ts';
import { makeInfraError, type SandboxError } from '../exec.ts';
import { readRunGraph } from './definition.ts';

const driveSteps = (
  w: Workflow,
  run: Run,
  graph: Graph,
  list?: ReturnType<typeof findSubjects>,
  catchUp: (run: Run) => ReturnType<typeof runCatchUp> | undefined = () => undefined
) =>
  Effect.gen(function* () {
    const store = yield* Store;
    let current = run;
    const settle = (outcome: Outcome, next: Run, failure?: SessionStop['reason']) =>
      Effect.gen(function* () {
        yield* store.trace(next.id, makeOutcomeLine(current.step, outcome, next, failure));
        current = yield* writeRun(graph, next);
      });
    const deliverCalls = () =>
      Effect.gen(function* () {
        const { t, queued } = yield* readQueuedOutcome(graph, w, current, true);
        if (queued) {
          const next = transition(w, current, queued.outcome);
          yield* settle(queued.outcome, { ...next, ...(isRunDone(next) && { ended: queued.at }) });
          yield* writeHandled(current, queued.events);
        }
        if (current.status === 'running' || (current.waiting && 'why' in current.waiting)) yield* admit(t?.issue);
      });
    const admit = (issue?: Issue & { events: readonly Event[] }, stop?: 'timeout') =>
      Effect.gen(function* () {
        const admitted = yield* runAdmission(graph, current, {
          ...(issue && { labels: issue.labels, events: issue.events }),
          ...(stop && { stop }),
        });
        current = admitted.run;
        return admitted.why !== undefined;
      });
    const walk = Effect.gen(function* () {
      const issue = yield* readSubject(run.subject);
      current = yield* writeRun(graph, { ...current, title: issue.title, body: issue.body, graph: graph.sha });
      const sandbox = yield* Sandbox;
      const runs = yield* store.list();
      const listing =
        graph.stacks && !current.stackBase && issue.stacksOn !== undefined
          ? yield* findSubjects({ state: 'open' })
          : undefined;
      const taken: string[] = [];
      const prepared = yield* readNeededSubjects(read =>
        Effect.gen(function* () {
          for (;;) {
            const answer = yield* runSubjectRequest(ReadBase, readIssueNumber(run.subject), {
              workflow: w.name,
              run: run.id,
              stacks: !!graph.stacks,
              ...(w.branch !== undefined && { template: w.branch }),
              ...(w.base !== undefined && { base: w.base }),
              issue,
              ...(listing && { listing }),
              runs,
              taken,
              ...read,
            });
            if ('need' in answer || !answer.fresh || !answer.branch) return answer;
            if (!(yield* Effect.isSuccess(sandbox.readHead({ ref: answer.branch })))) return answer;
            taken.push(answer.branch);
          }
        })
      );
      const { base, ref, branch: own, stackBase, feedback } = prepared;
      if (stackBase && !current.stackBase) yield* store.put((current = { ...current, stackBase }));
      current = { ...current, ...(feedback !== undefined && { feedback }) };
      yield* store.put((current = { ...current, checkout: { base: ref, ...(own && { branch: own }) } }));
      const readonly = w.steps.every(s => 'agent' in s.does && graph.agents[s.does.agent]?.readonly);
      const made = yield* sandbox
        .checkout({ run: run.id, from: ref, ...(own && { branch: own }) }, { ...graph, readonly })
        .pipe(waitForSlot(graph, 'parallel'));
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
        yield* store.put(
          (current = { ...current, graphTree: yield* sandbox.writeGraph({ dir: graph.dir }), versions })
        );
      }
      if (own) current = yield* moveSavedWork(made, own, current);
      if (current.moved) {
        const { moved, ...rest } = current;
        const gain = yield* readBaseGain(current.subject, made, ref, moved.from, moved.onto);
        yield* store.put((current = { ...rest, feedback: formatParagraphs([rest.feedback, gain]) }));
      }
      if (!readonly) yield* runSetup(makeRunGraph(graph, current), made, current);
      const onto = current.onto?.sha ?? (made.saved && !made.head ? current.stackBase?.sha : undefined);
      if (onto && (!current.onto || current.tries === 0)) yield* sandbox.moveWorkspace({ work: made, onto });
      const work = onto ? Object.assign(made, { base: onto }) : made;
      current = { ...current, startCommit: work.base };
      const pin = current.passed;
      const published = pin && work.head !== pin.head && findPublished(yield* readApplied(current));
      const moved =
        published &&
        (yield* readGit(work.git, ['log', '-1', '--format=%T %b', published]).pipe(Effect.orElseSucceed(() => '')));
      if (pin && (pin.base !== work.base || (work.head !== pin.head && moved !== `${pin.tree} ${work.head}`)))
        current = Struct.omit(current, ['passed']);
      while (current.status === 'running') {
        yield* store.put((current = { ...current, attempt: (current.passed && current.attempt) || randomUUID() }));
        const tried = yield* runAttempt({ ...w, base }, current, makeRunGraph(graph, current), work, own, list);
        if (!('saved' in tried))
          yield* sandbox.saveWorkspace({ run: run.id, work, ...(tried.tree && { tree: tried.tree }) });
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

        const { queued } = yield* readQueuedOutcome(graph, w, tried.run, true);
        if (queued && queued.outcome.kind !== 'answer') {
          yield* settle(tried.outcome, transition(w, tried.run, queued.outcome));
          yield* writeHandled(current, queued.events);
        } else yield* settle(tried.outcome, transition(w, tried.run, tried.outcome));
        if (!isRunDone(current)) yield* deliverCalls();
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
        return settle({ kind: 'stop', why }, transition(w, current, { kind: 'stop', why: loginRejected }), 'login');
      if (e._tag === 'SessionStop' && e.reason === 'budget' && !admitted)
        return Effect.flatMap(admit(), acted => (acted ? Effect.void : halt(e, true)));
      if ('reason' in e && e.reason === 'timeout' && !admitted)
        return Effect.flatMap(admit(undefined, 'timeout'), waits => (waits ? Effect.void : halt(e, true)));
      const host = e._tag === 'SandboxError' && e.reason === 'host';
      if (!current.retried && !host) return settle({ kind: 'ask', question: why }, { ...current, retried: true });
      return settle(
        { kind: 'ask', question: why },
        { ...removeReplyTargets(current), status: 'waiting', waiting: { on: 'engine' }, retried: true, reason: why }
      );
    };
    const routes = w.name === findRouter(graph)?.name;
    const rank = () =>
      routes ? undefined : { stage: w.steps.findIndex(s => s.name === current.step), started: run.started };
    yield* store.lock(run.id);
    current = (yield* store.get(run.id)) ?? run;
    const checks = catchUp(current);
    if (checks) {
      const caught = yield* checks;
      if (!caught) return { run: current, drove: false };
      current = caught.run;
      if (caught.outcome) yield* settle(caught.outcome, transition(w, current, caught.outcome));
      else return { run: yield* writeRun(graph, current), drove: false };
      if (current.status !== 'running') return { run: current, drove: true };
    }
    if (current.status !== 'running' && !(current.waiting && 'why' in current.waiting))
      return { run: current, drove: false };
    yield* deliverCalls();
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
    Effect.flatMap(result =>
      result.drove && result.run.pendingChecks
        ? Effect.map(runEndChecks(graph, result.run.id), ended => ({ ...result, run: ended ?? result.run }))
        : Effect.succeed(result)
    )
  );

export const runSteps = (...[workflow, run, graph, list, catchUp]: Parameters<typeof driveSteps>) =>
  Effect.flatMap(readRunGraph(graph, run), saved => {
    const selected = saved.workflows[workflow.name];
    return selected
      ? driveSteps(selected, run, saved, list, catchUp)
      : Effect.fail(new StoreError({ path: run.id, cause: new Error(`saved workflow ${workflow.name} is missing`) }));
  });
