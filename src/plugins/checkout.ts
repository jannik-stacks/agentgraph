import { Effect } from 'effect';
import type { Rpc } from 'effect/rpc';
import { findBranchPull, type Issue, isRunOn } from '../event.ts';
import type { ReadBase, ReadSubject, TrackerError } from '../subjects.ts';
import type { Run } from '../types.ts';
import { formatParagraphs, formatSettled, formatTemplate } from '../workflow.ts';
import { formatSubjectContext } from './context.ts';

type Reads = {
  read: (n: number) => Effect.Effect<Rpc.Success<typeof ReadSubject>, TrackerError>;
  find: (branch: string) => Effect.Effect<Issue[], TrackerError>;
  base: Effect.Effect<string, TrackerError>;
};

const findStackBase = (
  template: string | undefined,
  stacksOn: number,
  open: readonly Issue[]
): Run['stackBase'] => {
  const on = open.find(t => t.number === stacksOn);
  const branch = template && formatTemplate(template, on ?? { number: stacksOn });
  const pull = on?.pull ? on : findBranchPull([...open], branch);
  return pull?.pull && { pull: pull.number, branch: pull.pull.branch, sha: pull.pull.head };
};

export const pickCheckout = (
  { workflow, run: id, stacks, template, base, issue, listing = [], runs, taken }: Rpc.Payload<typeof ReadBase>,
  subject: string,
  { read, find, base: readBase }: Reads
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
    const pull = earlier ? findBranchPull(yield* findPulls(earlier), earlier) : undefined;
    const closed = pull?.state === 'closed' ? pull : undefined;
    let fresh: string | undefined;
    if (closed && named) {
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
    if (!closed) return picked;
    const closedPull = yield* read(closed.number);
    const feedback = formatParagraphs([
      `## The earlier attempt\n\nPull request #${closedPull.number} from ${earlier} was closed without merging: ${closedPull.url}. This run starts over on a new branch from the current base. Learn from it; do not copy it blindly.`,
      before && `Its run: ${formatSettled(before)}.`,
      (yield* formatSubjectContext({ read: { issue: closedPull } }, subject, read)).context,
      run?.feedback,
    ]);
    return { ...picked, feedback };
  });
