import { LockHeldError } from '../owner.ts';
import { runStoredRestart } from './restart.ts';
import { findUntakenCalls } from '../verbs.ts';
import { randomUUID } from 'node:crypto';
import { Effect, Stream, Struct } from 'effect';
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
  runSubjectEffect,
  type TrackerError,
} from '../subjects.ts';
import { makeOutcomeLine } from '../trace.ts';
import { Sandbox } from '../sandbox.ts';
import { readEngineVersions, readGit } from '../git.ts';
import { readQueuedOutcome, writeHandled, findRouter, readCallOutcome } from './events.ts';
import { formatFailure, slotRankRef, waitForSlot, runSessionEffect, runAgentStep } from './execute.ts';
import { writeRun, runAdmission, runEndChecks, findPublished, readApplied } from './settle.ts';
import { readBaseGain, moveSavedWork, type runCatchUp } from './pull/follow.ts';
import { runSetup } from './checkout.ts';
import { runAttempt, runScriptStep } from './attempt.ts';
import { formatReason, isOnSubject, type Outcome, type Run, type RunRecord } from '../record.ts';
import { loginRejected, type SessionStop } from '../schemas.ts';
import { formatCause } from '../read.ts';
import { makeInfraError, type SandboxError } from '../exec.ts';
import { readRunGraph } from './definition.ts';
import { runStepChecks } from './check.ts';
import { runWorkflowControls } from './live.ts';
import { OpenCheckout } from '../plugins/git/checkout/requests.ts';

const driveSteps = (
  w: Workflow,
  run: RunRecord,
  graph: Graph,
  list?: ReturnType<typeof findSubjects>,
  catchUp: (run: Run) => ReturnType<typeof runCatchUp> | undefined = () => undefined
) =>
  Effect.gen(function* () {
    const store = yield* Store;
    let current = run;
    const settle = (outcome: Outcome, next: RunRecord, failure?: SessionStop['reason']) =>
      Effect.gen(function* () {
        yield* store.trace(next.id, makeOutcomeLine(current.step, outcome, next, failure));
        current = yield* writeRun(graph, next);
      });
    const deliverCalls = () =>
      Effect.gen(function* () {
        const { t, queued } = yield* readQueuedOutcome(graph, w, current, true);
        if (queued) {
          const inputs = queued.events.filter(
            call => call.verb === 'input' && !current.answers?.some(answer => answer.call === call.id)
          );
          const received = inputs.length
            ? {
                ...current,
                feedback: formatParagraphs([current.feedback, ...inputs.map(call => call.input.text)]),
                answers: [
                  ...(current.answers ?? []),
                  ...inputs.map(call => ({
                    question: formatReason(current) ?? '',
                    answer: call.input.text ?? '',
                    call: call.id,
                  })),
                ],
              }
            : current;
          const next = queued.events.every(call => call.verb === 'input')
            ? inputs.length
              ? { ...transition(w, current, queued.outcome), ...Struct.pick(received, ['feedback', 'answers']) }
              : current
            : transition(w, received, queued.outcome);
          yield* settle(queued.outcome, {
            ...Struct.omit(next, ['pendingCalls']),
            ...(isRunDone(next) && { ended: queued.at }),
          });
          yield* writeHandled(
            current,
            queued.events.filter(
              call => (current.subject && !current.workspace && !current.opener) || call.verb !== 'restart'
            )
          );
        }
        if (current.status === 'running' || (current.waiting && 'why' in current.waiting)) yield* admit(t?.issue);
      });
    const admit = (context?: Issue & { events: readonly Event[] }, stop?: 'timeout') =>
      Effect.gen(function* () {
        if (context) current = { ...current, title: context.title, body: context.body };
        const admitted = yield* runAdmission(graph, current, {
          ...(context && { labels: context.labels, events: context.events }),
          ...(stop && { stop }),
        });
        current = admitted.run;
        return admitted.why !== undefined;
      });
    const prepareGit = (run: Run) =>
      Effect.gen(function* () {
        let current = run;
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
        return { kind: 'git' as const, work, own, base, run: current };
      });
    const walk = Effect.gen(function* () {
      const sandbox = yield* Sandbox;
      const prepared =
        !current.workspace &&
        !current.opener &&
        graph.registry.implicitWorkspace &&
        graph.registry.handlers.has(OpenCheckout._tag) &&
        isOnSubject(current)
          ? yield* runSubjectEffect(prepareGit(current))
          : yield* Effect.gen(function* () {
              if (current.checkout || current.startCommit)
                return yield* makeInfraError('saved Git work cannot switch to another workspace preparation');
              if (
                w.branch !== undefined ||
                w.base !== undefined ||
                w.steps.some(
                  step =>
                    step.each || step.beside?.length || ('agent' in step.does && graph.agents[step.does.agent]?.reads)
                )
              )
                return yield* makeInfraError(
                  'plain workflows do not yet support Git settings, trace-reading agents, fan-out or parallel steps'
                );
              const work = yield* sandbox.open({ run: current.id }, graph);
              current = (yield* store.getRecord(current.id)) ?? current;
              yield* runSetup(makeRunGraph(graph, current), work, current);
              return { kind: 'workspace' as const, work, run: current };
            });
      current = prepared.run;
      const work = prepared.work;
      while (current.status === 'running') {
        yield* store.put((current = { ...current, attempt: (current.passed && current.attempt) || randomUUID() }));
        const tried = yield* prepared.kind === 'git' && isOnSubject(current)
          ? runSessionEffect(
              runSubjectEffect(
                runAttempt(
                  { ...w, base: prepared.base },
                  current,
                  makeRunGraph(graph, current),
                  prepared.work,
                  prepared.own,
                  list
                )
              )
            )
          : Effect.gen(function* () {
              const step = w.steps.find(step => step.name === current.step)!;
              if ('wait' in step.does)
                return { run: current, outcome: { kind: 'ask' as const, question: `${step.name} waits for a human` } };
              const performed =
                'run' in step.does
                  ? yield* Effect.map(
                      runScriptStep({ ...step, does: step.does }, current, makeRunGraph(graph, current), work),
                      ({ result, ...output }) => ({
                        ...output,
                        run: current,
                        checks: result.pass ? [] : [result],
                        failure: undefined,
                      })
                    )
                  : yield* runAgentStep({ ...step, does: step.does }, current, makeRunGraph(graph, current), work);
              current = performed.run;
              if (performed.failure) return yield* performed.failure;
              if ('cut' in performed && performed.cut) return { run: current, outcome: performed.cut.outcome };
              const controls = yield* runWorkflowControls(graph, current);
              const back = controls.find(control => control.kind === 'back');
              if (back && !step.back)
                return {
                  run: current,
                  outcome: {
                    kind: 'failed' as const,
                    checks: [],
                    proposals: [],
                    problems: [`${step.name} may not propose back`],
                  },
                };
              const question = controls.find(control => control.kind === 'ask');
              if (question)
                return {
                  run: current,
                  outcome: {
                    kind: 'ask' as const,
                    question: 'runner' in question ? question.runner : question.question,
                  },
                };
              const { reply, refused } = performed;
              const failed = performed.checks;
              const checked =
                failed.length || refused.length
                  ? { outcome: { kind: 'failed' as const, checks: failed, proposals: [], problems: [...refused] } }
                  : yield* runStepChecks(
                      step,
                      {
                        ...work,
                        run: current.id,
                        context: formatParagraphs([current.title, current.body]),
                        reply,
                        answers: current.answers,
                        ...(current.judges && { judges: current.judges }),
                      },
                      makeRunGraph(graph, current)
                    );
              if ('judges' in checked && checked.judges)
                current = { ...current, judges: { ...current.judges, ...checked.judges } };
              const outcome: Outcome =
                checked.outcome.kind === 'pass'
                  ? back
                    ? { kind: 'back', why: back.why }
                    : { ...checked.outcome, reported: { [step.name]: reply } }
                  : checked.outcome;
              return { run: current, outcome };
            });
        if (prepared.kind === 'git' && !('saved' in tried))
          yield* sandbox.saveWorkspace({
            run: run.id,
            work: prepared.work,
            ...('tree' in tried && tried.tree && { tree: tried.tree }),
          });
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
          yield* writeHandled(
            current,
            queued.events.filter(
              call => (current.subject && !current.workspace && !current.opener) || call.verb !== 'restart'
            )
          );
        } else yield* settle(tried.outcome, transition(w, tried.run, tried.outcome));
        if (!isRunDone(current)) yield* deliverCalls();
      }
      const files = work.written && (yield* Effect.promise(work.written));
      if (files !== undefined)
        yield* store.trace(run.id, { at: new Date().toISOString(), step: current.step, cache: { files } });
    });
    const halt = (
      e: SandboxError | SessionStop | TrackerError,
      admitted = false
    ): Effect.Effect<void, StoreError, Store> => {
      const why = formatFailure(e);
      if (e._tag === 'SessionStop' && e.reason === 'human')
        return settle({ kind: 'stop', why }, transition(w, current, { kind: 'stop', why: 'Stopped by a person.' }));
      if (e._tag === 'SessionStop' && e.reason === 'login')
        return settle({ kind: 'stop', why }, transition(w, current, { kind: 'stop', why: loginRejected }), 'login');
      if (e._tag === 'SessionStop' && e.reason === 'budget' && !admitted) return Effect.asVoid(admit());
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
    current = (yield* store.getRecord(run.id)) ?? run;
    const checks =
      !current.workspace && !current.opener && graph.registry.implicitWorkspace && isOnSubject(current)
        ? catchUp(current)
        : undefined;
    if (checks) {
      const caught = yield* runSessionEffect(runSubjectEffect(checks)).pipe(
        Effect.mapError(cause => (cause._tag === 'StoreError' ? cause : new StoreError({ path: run.id, cause })))
      );
      if (!caught) return { run: current, drove: false };
      current = caught.run;
      if (caught.outcome) yield* settle(caught.outcome, transition(w, current, caught.outcome));
      else return { run: yield* writeRun(graph, current), drove: false };
      if (current.status !== 'running') return { run: current, drove: true };
    }
    if (
      current.status !== 'running' &&
      !(current.waiting && 'why' in current.waiting) &&
      !current.pendingCalls &&
      !(yield* readCallOutcome(w, current))
    )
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
        ? Effect.map(
            Effect.andThen(
              runEndChecks(graph, result.run.id),
              Effect.flatMap(Store, store => store.getRecord(result.run.id))
            ),
            ended => ({
              ...result,
              run: ended ?? result.run,
            })
          )
        : Effect.succeed(result)
    )
  );

export function runSteps(
  workflow: Workflow,
  run: Run,
  graph: Graph,
  list?: Parameters<typeof driveSteps>[3],
  catchUp?: Parameters<typeof driveSteps>[4]
): Effect.Effect<
  { run: Run; drove: boolean },
  Effect.Error<ReturnType<typeof driveSteps>>,
  Effect.Services<ReturnType<typeof driveSteps>>
>;
export function runSteps(...args: Parameters<typeof driveSteps>): ReturnType<typeof driveSteps>;
export function runSteps(
  ...[workflow, run, graph, list, catchUp]: Parameters<typeof driveSteps>
): ReturnType<typeof driveSteps> {
  return Effect.flatMap(readRunGraph(graph, run), saved => {
    const selected = saved.workflows[workflow.name];
    return selected
      ? Effect.flatMap(driveSteps(selected, run, saved, list, catchUp), result =>
          Effect.gen(function* () {
            if (result.drove && (!result.run.subject || result.run.workspace || result.run.opener)) {
              const pending = findUntakenCalls(
                yield* Effect.flatMap(Store, store => Stream.runCollect(store.read(run.id)))
              ).find(call => call.verb === 'restart');
              if (pending) {
                const child = yield* runStoredRestart(graph, pending).pipe(
                  Effect.catchTag('TrackerError', cause =>
                    cause.busy ? Effect.succeed(undefined) : Effect.fail(new StoreError({ path: run.id, cause }))
                  )
                );
                if (child) {
                  const pinned = yield* readRunGraph(graph, child);
                  yield* runSteps(pinned.workflows[child.workflow]!, child, pinned).pipe(
                    Effect.catchIf(
                      cause => cause.cause instanceof LockHeldError,
                      () => Effect.void
                    )
                  );
                }
              }
            }
            return result;
          })
        )
      : Effect.fail(new StoreError({ path: run.id, cause: new Error(`saved workflow ${workflow.name} is missing`) }));
  });
}
