import { Effect } from 'effect';
import type { Rpc } from 'effect/rpc';
import { findBranchPull, type Issue, isRunOn } from '../event.ts';
import { makeTrackerError, type ReadBase, type SubjectFilter, TrackerError } from '../subjects.ts';
import { engine, type Requests, type RequestHost } from '../requests.ts';
import type { Run } from '../record.ts';
import { formatParagraphs, formatSettled, formatTemplate } from '../workflow.ts';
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

export const findCheckoutWait = (
  {
    listing,
    stacks,
    runs,
    issue,
    template,
    run,
  }: Pick<Rpc.Payload<typeof ReadBase>, 'stacks' | 'runs' | 'issue' | 'template'> & {
    listing: readonly Issue[];
    run: Run;
  },
  find: Reads['find'],
  read: (n: number) => Effect.Effect<Issue, TrackerError>
) => {
  const isLanded = (template: string, n: number) =>
    Effect.gen(function* () {
      const parent = yield* read(n).pipe(Effect.orElseSucceed(() => undefined));
      if (!parent) return true;
      if (parent.pull) return parent.state === 'merged';
      const branch =
        runs
          .filter(r => isRunOn(r, n) && !!r.checkout?.branch)
          .toSorted((a, b) => a.started.localeCompare(b.started))
          .at(-1)?.checkout?.branch ?? formatTemplate(template, parent);
      return yield* Effect.suspend(() => find(branch)).pipe(
        Effect.catchDefect(e => Effect.fail(makeTrackerError(e))),
        Effect.map(found => found.some(p => p.pull?.branch === branch && p.state === 'merged')),
        Effect.catch(e => Effect.as(Effect.logWarning(`stack parent #${n}`, e), true))
      );
    });
  return Effect.gen(function* () {
    if (!template) return undefined;
    const r = run;
    const t = issue;
    const closes = (t.dependsOn ?? []).filter(n => listing.some(o => o.number === n)).map(n => `#${n}`);
    const on = stacks && !r.checkout ? t.stacksOn : undefined;
    const parent = listing.find(o => o.number === on);
    const waits = parent && !findStackBase(template, on!, listing);
    const dropped = on !== undefined && !parent && !(yield* isLanded(template, on));
    const until = [
      closes.length && `${closes.join(', ')} ${closes.length > 1 ? 'close' : 'closes'}`,
      waits && `#${on} has a pull request`,
    ].filter(Boolean);
    const why = [
      until.length && `until ${until.join(' and ')}`,
      dropped && `#${on}, which it stacks on, closed without a merged pull request`,
    ].filter(Boolean);
    return why.length ? why.join('; ') : undefined;
  });
};

export const readCheckoutWait = async (
  plugin: string,
  { run: id }: Rpc.Payload<Requests['session.checked']>,
  host: Pick<RequestHost, 'call' | 'subject'>,
  open: () => {
    read: (n: number) => Effect.Effect<Issue, TrackerError>;
    find: (filter: SubjectFilter) => Effect.Effect<Issue[], TrackerError>;
  }
) => {
  if (host.subject?.plugin !== plugin) return undefined;
  const reads = open();
  const instance = (await host.call(engine.readInstances, undefined)).find(i => i.name === id.instance);
  if (!instance) throw new Error(`no instance ${id.instance}`);
  const runs = await host.call(engine.listRuns, { instance: instance.name });
  const run = runs.find(r => r.id === id.id);
  if (!run) throw new Error(`no run ${id.id}`);
  const template = instance.branches?.[run.workflow];
  if (template === undefined) return undefined;
  const issue = await Effect.runPromise(reads.read(Number(host.subject.id)));
  if (
    issue.state !== 'open' ||
    (!issue.dependsOn?.length && (!instance.stacks || run.checkout || issue.stacksOn === undefined))
  )
    return undefined;
  const listing = await Effect.runPromise(reads.find({ state: 'open' }));
  const wait = await Effect.runPromise(
    findCheckoutWait(
      { issue, listing, runs, run, stacks: !!instance.stacks, template },
      branch => reads.find({ branch }),
      reads.read
    )
  );
  return wait === undefined ? undefined : { wait };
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
  subject: string,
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
          isRunOn(r, issue.number) &&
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
      formatSubjectContext({ read: { issue: closedPull } }, subject).context,
      run?.feedback,
    ]);
    return { ...picked, feedback };
  });
