import { Effect } from 'effect';
import type { Rpc } from 'effect/rpc';
import { findBranchPull, type Issue, isRunOn } from '../event.ts';
import { type FindHolds, makeTrackerError, type ReadBase, TrackerError } from '../subjects.ts';
import type { Run } from '../types.ts';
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

export const findHolds = (
  { listing, stacks, runs, live, issues, tried }: Rpc.Payload<typeof FindHolds>,
  find: Reads['find']
) =>
  Effect.gen(function* () {
    const need = new Set<number>();
    const isLanded = (template: string, n: number) => {
      const parent = issues.find(t => t.number === n);
      if (!tried.includes(n)) need.add(n);
      if (!parent) return Effect.succeed(true);
      if (parent.pull) return Effect.succeed(parent.state === 'merged');
      const branch =
        runs
          .filter(r => isRunOn(r, n) && !!r.checkout?.branch)
          .toSorted((a, b) => a.started.localeCompare(b.started))
          .at(-1)?.checkout?.branch ?? formatTemplate(template, parent);
      return Effect.suspend(() => find(branch)).pipe(
        Effect.catchDefect(e => Effect.fail(makeTrackerError(e))),
        Effect.map(found => found.some(p => p.pull?.branch === branch && p.state === 'merged')),
        Effect.catch(e => Effect.as(Effect.logWarning(`stack parent #${n}`, e), true))
      );
    };
    const held: Record<string, string> = {};
    for (const { id, template } of live) {
      const r = runs.find(r => r.id === id);
      const t = r && listing.find(t => isRunOn(r, t.number));
      if (!t) continue;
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
      if (why.length) held[id] = why.join('; ');
    }
    return need.size ? { held, need: [...need] } : { held };
  });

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
    const [decided] = tried;
    const pull = earlier && decided === undefined ? findBranchPull(yield* findPulls(earlier), earlier) : undefined;
    const closed = decided ?? (pull?.state === 'closed' ? pull.number : undefined);
    if (closed !== undefined && decided === undefined) return { need: [closed] as const };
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
