import { randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Effect, Schema } from 'effect';
import type { RequestContext } from '../define.ts';
import { type Applied, findBranchPull, findLabelRefusal, findMergeRefusal } from '../event.ts';
import { isRecord } from '../meta.ts';
import { CommentId, type Proposal } from '../proposal.ts';
import { readFileUnder, writeFileUnder } from '../read.ts';
import { engine, Refused, type RunView } from '../requests.ts';
import type { PushReceipt } from '../types.ts';
import { formatParagraphs } from '../workflow.ts';
import { pickCommentPlaces } from './posts.ts';
import { type Open, findTracker, runLocked, type StatusTracker, StatusSettings } from './status.ts';

const Names = Schema.optionalKey(Schema.Array(Schema.String));

const inputs = {
  openPr: Schema.Struct({ title: Schema.NonEmptyString, body: Schema.String }),
  comment: Schema.Struct({ body: Schema.NonEmptyString, under: Schema.optionalKey(CommentId) }),
  label: Schema.Struct({ add: Names, remove: Names }),
  react: Schema.Struct({ comment: Schema.optionalKey(Schema.String), review: Schema.optionalKey(Schema.Boolean) }),
  field: Schema.Struct({ project: Schema.String, field: Schema.String, value: Schema.NullOr(Schema.String) }),
  issue: Schema.Struct({
    title: Schema.NonEmptyString,
    body: Schema.String,
    milestone: Schema.optionalKey(Schema.String),
    parent: Schema.optionalKey(Schema.Int),
    labels: Names,
  }),
  merge: Schema.Struct({ number: Schema.Int, head: Schema.String }),
};

type Tool = keyof typeof inputs;
type Input<T extends Tool> = (typeof inputs)[T]['Type'];

export const Ensure = Schema.Struct({
  ensure: Schema.optionalKey(Schema.Array(Schema.Literals(['openPr', 'comment', 'label']))),
});

export const TrackerKey = Schema.Struct({ ...StatusSettings.fields, ...Ensure.fields });

type View = typeof RunView.Type;
type Required = NonNullable<typeof Ensure.Type.ensure>;
type Draft = { [T in Tool]: { tool: T; input: Input<T> } }[Tool];
type Pending = { [T in Tool]: { tool: T; input?: Input<T> } }[Tool] & {
  by: 'agent' | 'plugin';
  step: string;
  attempt: string;
  issue: number;
  operation: string;
  pushed?: typeof PushReceipt.Type;
};
type Frozen = { attempt: string; step: string; ensure?: Required; drafts: (Draft & { issue: number })[] };
type Stored = { drafts?: (Draft & { attempt: string })[]; frozen?: Frozen; pending?: Pending[] };
type Context = Open &
  Pick<RequestContext<unknown>, 'files'> & { claim?: RequestContext<unknown>['claim']; log: (line: string) => void };

const folder = 'outcomes';
type Place = Pick<View, 'id' | 'instance'>;
const storedPath = (run: Place) => join(folder, run.instance ?? '', `${run.id}.json`);

const readStored = async (dir: string, run: Place): Promise<Stored> =>
  JSON.parse((await readFileUnder(dir, storedPath(run))) ?? '{}');

const writeStored = (dir: string, run: Place, { pending, ...stored }: Stored) =>
  writeFileUnder(dir, storedPath(run), JSON.stringify({ ...stored, ...(pending?.length && { pending }) }));

const lockStored = <A>(dir: string, run: Place, change: () => Promise<A>) =>
  runLocked(`${dir}#${run.instance}#${run.id}`, change);

const changeStored = (dir: string, run: Place, change: (stored: Stored) => Stored | undefined) =>
  lockStored(dir, run, async () => {
    const changed = change(await readStored(dir, run));
    if (changed) await writeStored(dir, run, changed);
  });

export const readTrackerKey = async (plugin: string, run: View, claim?: RequestContext<unknown>['claim']) => {
  const levels = claim
    ? await Promise.all([
        claim('settings', '', plugin),
        claim('workflow', run.workflow, plugin),
        claim('step', run.workflow, plugin, run.step),
      ])
    : [];
  return Schema.decodeUnknownSync(TrackerKey)(Object.assign({}, ...levels.filter(isRecord)));
};

const readPlace = (run: View) => {
  const base = run.checkout?.base;
  if (!run.branch || !base) throw new Refused({ reason: `run ${run.id} has no branch to open a pull request from` });
  return { branch: run.branch, base };
};

const readPushed = (run: View, { pushed }: Pending) => {
  if (!pushed?.branch || !pushed.published)
    throw new Refused({ reason: `run ${run.id} has no published push to open a pull request from` });
  return { branch: pushed.branch, base: pushed.base };
};

const findPr = async (tracker: StatusTracker, branch: string, state: 'open' | 'closed' = 'open') =>
  findBranchPull(await Effect.runPromise(tracker.find({ state, branch })), branch);

const findReplaced = async (run: View, tracker: StatusTracker, call: Context['call']) => {
  const runs = await call(engine.listRuns, {
    ...(run.instance !== undefined && { instance: run.instance }),
    subject: run.subject.id,
  });
  const earlier = runs
    .filter(r => r.workflow === run.workflow && r.id !== run.id && r.started < run.started && r.checkout?.branch)
    .toSorted((a, b) => a.started.localeCompare(b.started))
    .at(-1)?.checkout?.branch;
  return earlier && earlier !== run.branch ? (await findPr(tracker, earlier, 'closed'))?.number : undefined;
};

const formatPullBody = (body: string, replaces?: number, stacksOn?: number) =>
  formatParagraphs([
    body.replace(replaces ? /^(Stacks on|Replaces) #\d+\.?[ \t]*/gim : /^Stacks on #\d+\.?[ \t]*/gim, '').trim(),
    replaces && `Replaces #${replaces}`,
    stacksOn && `Stacks on #${stacksOn}`,
  ]);

const makePullRequest = async (run: View, p: Pending & { tool: 'openPr' }, tracker: StatusTracker, c: Context) => {
  const { branch, base } = readPushed(run, p);
  const n = run.subject.id;
  const { title, body } = p.input ?? { title: run.title ?? `#${n}`, body: `Closes #${n}` };
  const replaces = await findReplaced(run, tracker, c.call).catch(() => undefined);
  return {
    kind: 'pull_request',
    branch,
    base,
    title,
    body: formatPullBody(body, replaces, run.stackBase?.pull),
  } as const;
};

const makeProposal = async (run: View, p: Pending, tracker: StatusTracker, c: Context) => {
  if (p.tool !== 'openPr') return { kind: p.tool, ...p.input } as Proposal;
  if (p.by === 'plugin' && (await findPr(tracker, readPushed(run, p).branch))) return undefined;
  return makePullRequest(run, p, tracker, c);
};

const writePending = async (run: View, p: Pending, tracker: StatusTracker, c: Context) => {
  const proposal = await makeProposal(run, p, tracker, c);
  if (!proposal) return;
  const link = { run: run.id, step: p.step, operation: p.operation };
  const applied: Applied | undefined = await Effect.runPromise(tracker.write(p.issue, proposal, link));
  if (applied && !applied.ok) throw new Error(applied.reason ?? 'refused');
};

const landPending = (run: View, p: Pending, tracker: StatusTracker, c: Context) =>
  writePending(run, p, tracker, c).then(
    () => true,
    (e: unknown) => {
      c.log(`${p.tool} for run ${run.id}: ${e instanceof Error ? e.message : String(e)}; tried again on the next poll`);
      return false;
    }
  );

const traceLanded = async (run: View, p: Pending, tracker: StatusTracker, c: Context) => {
  const pr =
    p.tool === 'openPr' && run.branch ? (await findPr(tracker, run.branch).catch(() => undefined))?.number : undefined;
  await c
    .call(engine.writeTrace, {
      id: run.id,
      ...(run.instance !== undefined && { instance: run.instance }),
      data: { tool: p.tool, by: p.by, step: p.step, ...(pr && { pr }) },
    })
    .catch((e: unknown) => c.log(`trace of ${p.tool} for run ${run.id}: ${String(e)}`));
};

export const writeOutcomes = async (run: View, c: Context) => {
  const opened = await findTracker(run, c);
  if (!opened) return;
  const dir = c.files.dir;
  await lockStored(dir, run, async () => {
    const { pending = [], ...stored } = await readStored(dir, run);
    let left = run.status === 'stopped' ? [] : pending;
    const save = () => writeStored(dir, run, { ...stored, pending: left });
    if (left.length < pending.length) await save();
    for (const p of left) {
      if (!(await landPending(run, p, opened.tracker, c))) continue;
      left = left.filter(o => o.operation !== p.operation);
      await save();
      await traceLanded(run, p, opened.tracker, c);
    }
  });
};

const readMarks = (on: Record<string, Record<string, unknown>>) =>
  Object.values(on).flatMap(o => (isRecord(o.issues) && typeof o.issues.label === 'string' ? [o.issues.label] : []));

const findRefusal = async (
  run: View,
  { tool, input }: Draft,
  opened: NonNullable<Awaited<ReturnType<typeof findTracker>>>
) => {
  if (tool === 'openPr') readPlace(run);
  if (tool === 'label') return findLabelRefusal({ kind: tool, ...input }, readMarks(opened.instance.on));
  if (tool !== 'merge') return undefined;
  const own = run.branch ? (await findPr(opened.tracker, run.branch))?.number : undefined;
  return findMergeRefusal({ kind: tool, ...input }, run.branch, own === undefined ? {} : { [own]: run.branch });
};

const describe: Record<Tool, string> = {
  openPr: 'Open a pull request from this run branch, with this title and body.',
  comment: 'Post a comment on the issue; under answers a review comment by its id.',
  label: 'Add or remove labels on the issue.',
  react: 'React with eyes to the issue, or to a comment by its id.',
  field: 'Set a project field on the issue; null clears it.',
  issue: 'File a new issue.',
  merge: 'Merge pull request number at head sha.',
};

const makeTool = <T extends Tool>(tool: T, open: Omit<Open, 'call'>) => ({
  description: `${describe[tool]} It lands when this step passes. A later openPr call replaces an earlier one.`,
  input: inputs[tool] as unknown as Schema.Codec<Input<T>, unknown>,
  run: async (
    input: Input<T>,
    { run, files, call }: Pick<RequestContext<unknown>, 'files' | 'call'> & { run: View }
  ) => {
    const opened = await findTracker(run, { ...open, call });
    if (!opened) throw new Refused({ reason: `run ${run.id} is not on a ${open.plugin} subject` });
    const { attempt } = run;
    if (!attempt) throw new Refused({ reason: `run ${run.id} has no attempt in progress` });
    const draft = { tool, input } as Draft;
    const reason = await findRefusal(run, draft, opened);
    if (reason) throw new Refused({ reason });
    await changeStored(files.dir, run, stored => {
      const kept = (stored.drafts ?? []).filter(d => d.attempt !== attempt || tool !== 'openPr' || d.tool !== 'openPr');
      return { ...stored, drafts: [...kept, { ...draft, attempt }] };
    });
    return `The ${tool} lands when the ${run.step} step passes.`;
  },
});

export const makeOutcomeTools = (open: Omit<Open, 'call'>) => ({
  openPr: makeTool('openPr', open),
  comment: makeTool('comment', open),
  label: makeTool('label', open),
  react: makeTool('react', open),
  field: makeTool('field', open),
  issue: makeTool('issue', open),
  merge: makeTool('merge', open),
});

const placeDrafts = <D extends Pick<Pending, 'tool' | 'input'>>(run: View, drafts: D[]) =>
  pickCommentPlaces(
    run,
    drafts.map(d => ({ kind: d.tool, ...d.input }) as Proposal)
  ).map(([issue, { kind: _kind, ...input }], i) => ({ ...drafts[i]!, ...(drafts[i]!.input && { input }), issue }));

const pickPending = (
  run: View,
  { attempt, step, ensure = [], drafts }: Frozen,
  pushed: typeof PushReceipt.Type,
  log: Context['log']
) => {
  const make = (draft: Pick<Pending, 'tool' | 'input' | 'issue'>, by: Pending['by']) =>
    ({ ...draft, by, step, attempt, operation: randomUUID(), ...(draft.tool === 'openPr' && { pushed }) }) as Pending;
  const has = (tool: Tool) => drafts.some(d => d.tool === tool);
  const made: Pick<Pending, 'tool' | 'input'>[] = [];
  if (ensure.includes('openPr') && !has('openPr')) made.push({ tool: 'openPr' });
  const reported = run.reported?.[step]?.trim();
  if (ensure.includes('comment') && !has('comment')) {
    if (reported) made.push({ tool: 'comment', input: { body: reported } });
    else log(`run ${run.id} step ${step} needs a comment and reported nothing to post`);
  }
  if (ensure.includes('label') && !has('label')) log(`run ${run.id} step ${step} needs a label call and made none`);
  return [...drafts.map(d => make(d, 'agent')), ...placeDrafts(run, made).map(d => make(d, 'plugin'))];
};

const trimReplaced = (older: Pending, newer: Pending): Pending[] => {
  if (older.issue !== newer.issue) return [older];
  if (older.tool === 'openPr' && newer.tool === 'openPr') return [];
  if (older.tool === 'field' && newer.tool === 'field')
    return older.input?.project === newer.input?.project && older.input?.field === newer.input?.field ? [] : [older];
  if (older.tool !== 'label' || newer.tool !== 'label') return [older];
  const names = new Set([...(newer.input?.add ?? []), ...(newer.input?.remove ?? [])]);
  const add = (older.input?.add ?? []).filter(n => !names.has(n));
  const remove = (older.input?.remove ?? []).filter(n => !names.has(n));
  return add.length + remove.length > 0 ? [{ ...older, input: { add, remove } }] : [];
};

const trimPending = (pending: Pending[], newer: Pending) => pending.flatMap(o => trimReplaced(o, newer));

const addPending = (pending: Pending[], newer: Pending) => [...trimPending(pending, newer), newer];

export const takeDrafts = async (run: View, c: Context, passed?: typeof PushReceipt.Type) => {
  const { attempt } = run;
  if (!attempt || !(await findTracker(run, c))) return [];
  const ensure = passed ? undefined : (await readTrackerKey(c.plugin, run, c.claim)).ensure;
  let taken: Draft[] = [];
  await changeStored(c.files.dir, run, ({ drafts = [], frozen, pending = [], ...stored }) => {
    if (passed && frozen?.attempt !== attempt) return undefined;
    if (passed) return { ...stored, pending: pickPending(run, frozen!, passed, c.log).reduce(addPending, pending) };
    taken = drafts.flatMap(({ attempt: by, ...d }) => (by === attempt ? [d as Draft] : []));
    const placed = placeDrafts(run, taken);
    return { ...stored, pending, frozen: { attempt, step: run.step, ...(ensure && { ensure }), drafts: placed } };
  });
  return taken;
};

export const removeReplaced = async (
  proposal: Proposal,
  at: { run: string; issue: number },
  c: Pick<Context, 'call' | 'files'>
) => {
  if (proposal.kind !== 'label' && proposal.kind !== 'field') return;
  const { kind, ...input } = proposal;
  const newer = { tool: kind, input, issue: at.issue } as Pending;
  const run = (await c.call(engine.readRun, { id: at.run }).catch(() => undefined))?.run;
  if (run) await changeStored(c.files.dir, run, s => s.pending && { ...s, pending: trimPending(s.pending, newer) });
};

export const writePendingOutcomes = async (instance: string, c: Context) => {
  for (const name of await readdir(join(c.files.dir, folder, instance)).catch(() => [])) {
    const id = name.replace(/\.json$/, '');
    if (!(await readStored(c.files.dir, { id, instance })).pending?.length) continue;
    const { run } = await c.call(engine.readRun, { id, instance });
    await writeOutcomes(run, c);
  }
};
