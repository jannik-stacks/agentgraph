import { Effect, Schema, Struct } from 'effect';
import { Rpc } from 'effect/rpc';
import { Comment, type Issue, isRunOn, PositiveInt, readIssueNumber } from '../event.ts';
import { definePlugin, optional } from '../plugin.ts';
import type { PluginRequest } from '../requests.ts';
import { fileStore, Store } from '../store.ts';
import {
  FindSubjects,
  makePulls,
  makeTrackerError,
  onBranch,
  ReadBranches,
  ReadFollow,
  ReadPlan,
  ReadSubject,
  readSubject,
  runSubjectRequest,
  SubjectClose,
} from '../subjects.ts';
import { TrackerError } from '../types.ts';
import { formatTemplate } from '../workflow.ts';

export const PullRead = Rpc.make('pull.read', {
  payload: onBranch,
  success: Schema.UndefinedOr(Schema.Struct({ number: PositiveInt, diff: Schema.String })),
  error: TrackerError,
});

export const PullReview = Rpc.make('pull.review', {
  payload: {
    ...onBranch,
    kind: Schema.Literals(['approved', 'changes_requested', 'comment']),
    comment: Schema.Struct(Struct.pick(Comment.fields, ['body', 'path', 'line'])),
  },
  error: TrackerError,
});

export const PullMerge = Rpc.make('pull.merge', {
  payload: onBranch,
  success: Schema.Struct({ base: Schema.String, head: Schema.String, branch: Schema.String }),
  error: TrackerError,
});

export const PullExport = Rpc.make('pull.export', {
  payload: {
    ...onBranch,
    checkout: Schema.String,
    as: Schema.optionalKey(Schema.String),
    patch: Schema.optionalKey(Schema.String),
    auto: Schema.optionalKey(Schema.Boolean),
  },
  success: Schema.UndefinedOr(
    Schema.Union([
      Schema.Struct({ ref: Schema.String, base: Schema.String, stat: Schema.String }),
      Schema.Struct({ why: Schema.String }),
    ])
  ),
  error: TrackerError,
});

type Item = Pick<Issue, 'number' | 'state' | 'parent' | 'pull'>;

export const findBranchPull = <T extends Item>(issues: readonly T[], branch: string | undefined) =>
  issues
    .filter((t): t is T & Required<Pick<T, 'pull'>> => branch !== undefined && t.pull?.branch === branch)
    .toSorted((a, b) => Number(b.state === 'open') - Number(a.state === 'open') || b.number - a.number)[0];

export const findPull = (issues: readonly Issue[], n: number, branch: string | undefined) => {
  const own = issues.find(t => t.number === n && t.pull);
  return findBranchPull(own ? [own] : issues, own?.pull?.branch ?? branch);
};

const readRuns = (data: string) =>
  Effect.flatMap(Store, s => s.list()).pipe(Effect.provide(fileStore(data)), Effect.mapError(makeTrackerError));

export const findBranch = (data: string, issue: number) =>
  Effect.map(
    readRuns(data),
    runs =>
      runs
        .filter(r => isRunOn(r, issue) && r.checkout?.branch)
        .toSorted((a, b) => a.started.localeCompare(b.started))
        .at(-1)?.checkout?.branch
  );

export const findBranchIssue = (data: string, branch: string) =>
  Effect.map(
    readRuns(data),
    runs => runs.filter(r => r.checkout?.branch === branch).map(r => readIssueNumber(r.subject))[0]
  );

export const runPullRequest = <R extends PluginRequest>(
  request: R,
  data: string,
  issue: number,
  payload: Omit<Rpc.Payload<R>, 'branch'>
) =>
  Effect.flatMap(findBranch(data, issue), branch =>
    runSubjectRequest(request, issue, { ...payload, ...(branch && { branch }) } as Rpc.Payload<R>)
  );

const writeBranchIssueClosed = (data: string, branch: string | undefined) =>
  Effect.gen(function* () {
    const issue = branch === undefined ? undefined : yield* findBranchIssue(data, branch);
    return issue === undefined ? [] : yield* runSubjectRequest(SubjectClose, issue, {});
  });

export const mergePull = (data: string, issue: number) =>
  Effect.gen(function* () {
    const pull = yield* runPullRequest(PullMerge, data, issue, {});
    yield* writeBranchIssueClosed(data, pull.branch);
    return pull;
  });

export const writeClosedIssue = (data: string, issue: number) =>
  Effect.gen(function* () {
    const closed = yield* runPullRequest(SubjectClose, data, issue, {});
    const own = yield* Effect.map(readSubject(issue), t => t.pull?.branch).pipe(Effect.orElseSucceed(() => undefined));
    const moved = yield* writeBranchIssueClosed(data, own ?? (yield* findBranch(data, issue)));
    return [...new Set([...closed, ...moved])];
  });

type Placing = Rpc.Payload<typeof ReadPlan>;

const findStackBase = (run: Placing['run'], on: number, open: readonly Item[]) => {
  const parent = open.find(t => t.number === on);
  const named = run.template && formatTemplate(run.template, parent ?? { number: on });
  const pull = parent?.pull ? parent : findBranchPull(open, named);
  return pull?.pull && { pull: pull.number, branch: pull.pull.branch, sha: pull.pull.head };
};

const findNewest = (saved: Placing['saved'], keep: (r: Placing['saved'][number]) => boolean) =>
  saved
    .filter(keep)
    .toSorted((a, b) => a.started.localeCompare(b.started))
    .at(-1);

const makeLines = (replaces: number | undefined, stacksOn: number | undefined) => ({
  lines: [...(replaces ? [`Replaces #${replaces}`] : []), ...(stacksOn ? [`Stacks on #${stacksOn}`] : [])],
  drop: replaces ? ['Stacks on', 'Replaces'] : ['Stacks on'],
});

export default definePlugin({
  name: 'pulls',
  needs: { find: optional(FindSubjects), read: optional(ReadSubject) },
  handles: [ReadBranches, ReadPlan, ReadFollow],
  hooks: {
    'branches.read': async ({ runs, pulls }, { needs: { find } }) => {
      const named = runs.flatMap(r => {
        const branch = r.branch ?? (r.template && formatTemplate(r.template, { number: r.issue, parent: r.parent }));
        return branch ? [[r.id, branch] as const] : [];
      });
      const branches = [...new Set(named.map(([, branch]) => branch))];
      const found =
        pulls ?? (find ? makePulls((await Promise.all(branches.map(branch => find({ branch })))).flat()) : []);
      const ranked = found.toSorted((a, b) => Number(b.open) - Number(a.open) || b.number - a.number);
      return Object.fromEntries(
        named.map(([id, branch]) => [id, { branch, pulls: ranked.filter(p => p.branch === branch) }])
      );
    },
    'plan.read': async ({ stacks, run, saved, open }, { needs: { find, read }, log }) => {
      const lookup = async (branch: string) => (find ? await find({ branch }) : []);
      let listing: Promise<readonly Item[]> | undefined;
      const listed = () =>
        (listing ??= open ? Promise.resolve(open) : find ? find({ state: 'open' }) : Promise.resolve([]));
      const named = run.template && formatTemplate(run.template, { number: run.issue, parent: run.parent });
      const on = stacks && !run.checkout ? run.stacksOn : undefined;
      const isLanded = async (on: number) => {
        const parent = await read?.();
        if (!parent) return true;
        if (parent.pull) return parent.state === 'merged';
        const branch =
          findNewest(saved, r => r.issue === on)?.branch ?? (run.template && formatTemplate(run.template, parent));
        return branch === undefined || (await lookup(branch)).some(p => p.state === 'merged');
      };
      const landed = (on: number) =>
        isLanded(on).catch(
          (e: unknown) => (log(`stack parent #${on}: ${e instanceof Error ? e.message : String(e)}`), true)
        );
      const findHold = async () => {
        const all = await listed();
        if (named === undefined || !all.some(t => t.number === run.issue)) return;
        const closes = (run.dependsOn ?? []).filter(n => all.some(o => o.number === n)).map(n => `#${n}`);
        const parent = all.some(o => o.number === on);
        const waits = parent && !findStackBase(run, on!, all);
        const dropped = on !== undefined && !parent && !(await landed(on));
        const until = [
          closes.length && `${closes.join(', ')} ${closes.length > 1 ? 'close' : 'closes'}`,
          waits && `#${on} has a pull request`,
        ].filter(Boolean);
        const why = [
          until.length && `until ${until.join(' and ')}`,
          dropped && `#${on}, which it stacks on, closed without a merged pull request`,
        ].filter(Boolean);
        return why.length ? why.join('; ') : undefined;
      };
      const hold = run.dependsOn?.length || on !== undefined ? await findHold() : undefined;
      const stacked =
        stacks && !run.stackBase && run.stacksOn !== undefined && findStackBase(run, run.stacksOn, await listed());
      const stackBase = stacked || run.stackBase;
      const placed = { ...(hold && { hold }), ...(stacked && { stackBase: stacked }) };
      const kept = run.plan?.replaces;
      if (run.checkout || named === undefined) {
        const branch = run.checkout?.branch ?? named;
        return {
          ...placed,
          ...makeLines(kept?.pull, stackBase?.pull),
          ...(branch && { branch }),
          ...(kept && { replaces: kept }),
        };
      }
      const before = findNewest(
        saved,
        r => r.issue === run.issue && r.workflow === run.workflow && r.started < run.started
      );
      const pull = findBranchPull(await lookup(before?.branch ?? named), before?.branch ?? named);
      const replaces = pull?.state === 'closed' ? { pull: pull.number, ...(before && { run: before.id }) } : undefined;
      return {
        ...placed,
        ...makeLines(replaces?.pull, stackBase?.pull),
        branch: replaces ? named : (before?.branch ?? named),
        ...(replaces && { replaces }),
      };
    },
    'follow.read': async ({ run, open }, { needs: { find, read } }) => {
      const base = run.stackBase;
      const branch =
        run.checkout?.branch ??
        (run.template && formatTemplate(run.template, { number: run.issue, parent: run.parent }));
      const on = base && (open?.find(t => t.number === base.pull) ?? (await read?.()));
      if (!base || !branch || !on?.pull || (on.state !== 'open' && on.state !== 'merged')) return {};
      const tip = findBranchPull(open ?? [], branch)?.pull.head;
      const child = { branch, ...(tip && { tip }) };
      if (on.state === 'open') return { ...child, base: base.branch, pull: base.pull, head: on.pull.head };
      const parent = findBranchPull(open ?? (find ? await find({ state: 'open' }) : []), on.pull.base);
      const pull = (find ? await find({ branch }) : []).find(p => p.state === 'open');
      const retarget = pull && {
        kind: 'pull_request' as const,
        branch,
        base: on.pull.base,
        title: pull.title,
        body: pull.body.replace(/^Stacks on #\d+\.?\s*/gim, parent ? `Stacks on #${parent.number}\n\n` : ''),
      };
      return { ...child, base: on.pull.base, ...(parent && { pull: parent.number }), ...(retarget && { retarget }) };
    },
  },
});
