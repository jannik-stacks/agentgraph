import { Effect } from 'effect';
import type { Rpc } from 'effect/rpc';
import { isRunOn, makeSubject, type Subject } from '../event.ts';
import { findBranchPull, type Issue } from './events.ts';
import { makeTrackerError, type ReadBase, TrackerError } from '../subjects.ts';
import { engine, type Requests, type RequestHost } from '../requests.ts';
import type { Run } from '../record.ts';
import { formatParagraphs, formatSettled, formatTemplate } from '../workflow.ts';
import type { StatusTracker } from './status.ts';
import { formatSubjectContext } from './context.ts';

type Reads = {
  find: (branch: string) => Effect.Effect<Issue[], TrackerError>;
  base: Effect.Effect<string, TrackerError>;
};

const findStackBase = (template: string | undefined, stacksOn: number, open: readonly Issue[]): Run['stackBase'] => {
  const on = open.find(t => t.number === stacksOn);
  const branch = template && formatTemplate(template, on ?? { number: stacksOn });
  const pull = on?.pull ? on : findBranchPull([...open], branch);
  return pull?.pull && { pull: pull.number, branch: pull.pull.branch, sha: pull.pull.head };
};

export const readCheckoutWait = async (
  { run: id }: Rpc.Payload<Requests['session.checked']>,
  host: Pick<RequestHost, 'call' | 'subject' | 'tracker'>,
  open: (repo: string) => Pick<StatusTracker, 'read' | 'find'>
) => {
  const { subject } = host;
  if (!subject || subject.plugin !== host.tracker?.plugin) return undefined;
  const instance = (await host.call(engine.readInstances, undefined)).find(i => i.name === id.instance);
  if (!instance) throw new Error(`no instance ${id.instance}`);
  const { run } = await host.call(engine.readRun, id);
  const template = instance.branches?.[run.workflow];
  if (template === undefined) return undefined;
  const reads = open(instance.repo);
  const issue = await Effect.runPromise(reads.read(Number(subject.id)));
  if (
    issue.state !== 'open' ||
    (!issue.dependsOn?.length && (!instance.stacks || run.checkout || issue.stacksOn === undefined))
  )
    return undefined;
  const listing = await Effect.runPromise(reads.find({ state: 'open' }));
  const closes = (issue.dependsOn ?? []).filter(n => listing.some(o => o.number === n)).map(n => `#${n}`);
  const on = instance.stacks && !run.checkout ? issue.stacksOn : undefined;
  const parent = listing.find(o => o.number === on);
  const waits = parent && !findStackBase(template, on!, listing);
  const dropped =
    on !== undefined &&
    !parent &&
    !(await Effect.runPromise(
      Effect.gen(function* () {
        const closed = yield* reads.read(on).pipe(Effect.orElseSucceed(() => undefined));
        if (!closed) return true;
        if (closed.pull) return closed.state === 'merged';
        const runs = yield* Effect.promise(() => host.call(engine.listRuns, { instance: instance.name }));
        const branch =
          runs
            .filter(r => isRunOn(r, makeSubject(subject, on)) && !!r.checkout?.branch)
            .toSorted((a, b) => a.started.localeCompare(b.started))
            .at(-1)?.checkout?.branch ?? formatTemplate(template, closed);
        return yield* Effect.suspend(() => reads.find({ branch })).pipe(
          Effect.catchDefect(e => Effect.fail(makeTrackerError(e))),
          Effect.map(found => found.some(p => p.pull?.branch === branch && p.state === 'merged')),
          Effect.catch(e => Effect.as(Effect.logWarning(`stack parent #${on}`, e), true))
        );
      })
    ));
  const until = [
    closes.length && `${closes.join(', ')} ${closes.length > 1 ? 'close' : 'closes'}`,
    waits && `#${on} has a pull request`,
  ].filter(Boolean);
  const why = [
    until.length && `until ${until.join(' and ')}`,
    dropped && `#${on}, which it stacks on, closed without a merged pull request`,
  ].filter(Boolean);
  return why.length ? { wait: why.join('; ') } : undefined;
};

export const pickCheckout = (
  {
    workflow,
    run: id,
    stacks,
    template,
    base,
    issue,
    listing = [],
    runs,
    taken,
    issues,
    tried,
  }: Rpc.Payload<typeof ReadBase>,
  subject: Subject,
  { find, base: readBase }: Reads
) =>
  Effect.gen(function* () {
    const findPulls = (branch: string) =>
      Effect.map(find(branch), found => found.filter(t => t.pull?.branch === branch));
    const run = runs.find(r => r.id === id);
    const named = template && formatTemplate(template, issue);
    const stackBase =
      stacks && !run?.stackBase && issue.stacksOn !== undefined
        ? findStackBase(template, issue.stacksOn, listing)
        : undefined;
    const before = runs
      .filter(
        r =>
          isRunOn(r, makeSubject(subject, issue.number)) &&
          r.workflow === workflow &&
          r.id !== id &&
          r.started < (run?.started ?? '') &&
          !!r.checkout?.branch
      )
      .toSorted((a, b) => a.started.localeCompare(b.started))
      .at(-1);
    const earlier = run?.checkout || !named ? undefined : (before?.checkout?.branch ?? named);
    const [closed] = tried;
    const pull = earlier && closed === undefined ? findBranchPull(yield* findPulls(earlier), earlier) : undefined;
    if (pull?.state === 'closed') return { need: [pull.number] as const };
    let fresh: string | undefined;
    if (closed !== undefined && named) {
      const last = taken.at(-1);
      let n = last === undefined ? 2 : Number(last.slice(named.length + 1)) + 1;
      while (runs.some(r => r.checkout?.branch === `${named}-${n}`) || (yield* findPulls(`${named}-${n}`)).length > 0)
        n++;
      fresh = `${named}-${n}`;
    }
    const branch = run?.checkout?.branch ?? fresh ?? earlier ?? named;
    const resolved = base ?? (yield* readBase);
    const ref =
      (branch && issue.pull?.branch === branch && issue.pull.base) ||
      ((issue.state === 'open' ? issue.pull?.branch : undefined) ??
        (run?.stackBase ?? stackBase)?.branch ??
        formatTemplate(resolved, issue));
    const picked = {
      base: resolved,
      ref,
      ...(branch && { branch }),
      ...(fresh && { fresh: true as const }),
      ...(stackBase && { stackBase }),
    };
    if (closed === undefined) return picked;
    const closedPull = issues.find(t => t.number === closed);
    if (!closedPull) return yield* new TrackerError({ message: `could not read pull request #${closed}` });
    const feedback = formatParagraphs([
      `## The earlier attempt\n\nPull request #${closedPull.number} from ${earlier} was closed without merging: ${closedPull.url}. This run starts over on a new branch from the current base. Learn from it; do not copy it blindly.`,
      before && `Its run: ${formatSettled(before)}.`,
      formatSubjectContext({ read: { issue: closedPull } }, subject.id).context,
      run?.feedback,
    ]);
    return { ...picked, feedback };
  });
