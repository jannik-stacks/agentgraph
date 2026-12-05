import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Schema } from 'effect';
import type { RequestContext } from '../define.ts';
import { type Applied, findBranchPull } from '../event.ts';
import { CommentId, type Proposal } from '../proposal.ts';
import { readFileUnder, writeFileUnder } from '../read.ts';
import { engine, Refused, type RunView } from '../requests.ts';
import { FindSubjects, WriteSubject } from '../subjects.ts';
import { formatParagraphs } from '../workflow.ts';
import { runLocked } from './status.ts';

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

type View = typeof RunView.Type;
type Required = NonNullable<typeof Ensure.Type.ensure>;
type Draft = { tool: Tool; proposal: Proposal };
type Pending = Draft & { by: 'agent' | 'plugin'; issue: number; instance?: string };
type Stored = { step?: string; ensure?: Required; drafts?: Draft[]; pending?: Pending[] };
type Context = Pick<RequestContext<unknown>, 'call' | 'files'> & { log: (line: string) => void };
type Write = (issue: number, proposal: Proposal) => Promise<typeof Applied.Type>;

const folder = 'outcomes';
const storedPath = (id: string) => `${folder}/${id}.json`;

const readStored = async (dir: string, id: string): Promise<Stored> =>
  JSON.parse((await readFileUnder(dir, storedPath(id))) ?? '{}');

const updateStored = (dir: string, id: string, change: (stored: Stored) => Stored) =>
  runLocked(`${dir}#${id}`, async () =>
    writeFileUnder(dir, storedPath(id), JSON.stringify(change(await readStored(dir, id))))
  );

const readPlace = (run: View) => {
  const base = run.checkout?.base;
  if (!run.branch || !base) throw new Refused({ reason: `run ${run.id} has no branch to open a pull request from` });
  return { branch: run.branch, base };
};

const findPr = async (call: Context['call'], branch: string, state: 'open' | 'closed' = 'open') =>
  findBranchPull(await call(FindSubjects, { state, branch }), branch);

const findReplaced = async (run: View, call: Context['call']) => {
  const runs = await call(engine.listRuns, {
    ...(run.instance !== undefined && { instance: run.instance }),
    subject: run.subject.id,
  });
  const earlier = runs
    .filter(r => r.workflow === run.workflow && r.id !== run.id && r.started < run.started && r.checkout?.branch)
    .toSorted((a, b) => a.started.localeCompare(b.started))
    .at(-1)?.checkout?.branch;
  return earlier && earlier !== run.branch ? (await findPr(call, earlier, 'closed'))?.number : undefined;
};

const formatPullBody = (body: string, replaces?: number, stacksOn?: number) =>
  formatParagraphs([
    body.replace(replaces ? /^(Stacks on|Replaces) #\d+\.?[ \t]*/gim : /^Stacks on #\d+\.?[ \t]*/gim, '').trim(),
    replaces && `Replaces #${replaces}`,
    stacksOn && `Stacks on #${stacksOn}`,
  ]);

const makePullRequest = async (run: View, draft: Input<'openPr'> | undefined, call: Context['call']) => {
  const { branch, base } = readPlace(run);
  const n = run.subject.id;
  const { title, body } = draft ?? { title: run.title ?? `#${n}`, body: `Closes #${n}` };
  const replaces = await findReplaced(run, call).catch(() => undefined);
  const pull: Proposal = {
    kind: 'pull_request',
    branch,
    base,
    title,
    body: formatPullBody(body, replaces, run.stackBase?.pull),
  };
  return pull;
};

const land = async (run: View, pending: Pending, write: Write, c: Context) => {
  const applied = await write(pending.issue, pending.proposal).catch((e: unknown): typeof Applied.Type => ({
    proposal: pending.proposal,
    ok: false,
    reason: String(e),
  }));
  if (!applied.ok) {
    c.log(`${pending.tool} for run ${run.id}: ${applied.reason ?? 'refused'}; tried again on the next poll`);
    return false;
  }
  const { proposal } = pending;
  const pr =
    proposal.kind === 'pull_request'
      ? (await findPr(c.call, proposal.branch).catch(() => undefined))?.number
      : undefined;
  await c.call(engine.writeTrace, {
    id: run.id,
    ...(run.instance !== undefined && { instance: run.instance }),
    data: { tool: pending.tool, by: pending.by, ...(pr && { pr }) },
  });
  return true;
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

const makeTool = <T extends Tool>(tool: T) => ({
  description: `${describe[tool]} It lands when this step passes. A later openPr call replaces an earlier one.`,
  input: inputs[tool] as unknown as Schema.Codec<Input<T>, unknown>,
  run: async (input: Input<T>, { run, files }: Pick<RequestContext<unknown>, 'files'> & { run: View }) => {
    if (tool === 'openPr') readPlace(run);
    const proposal = { kind: tool === 'openPr' ? 'pull_request' : tool, ...input } as Proposal;
    await updateStored(files.dir, run.id, stored => ({
      ...stored,
      step: run.step,
      drafts: [...(stored.drafts ?? []).filter(d => tool !== 'openPr' || d.tool !== 'openPr'), { tool, proposal }],
    }));
    return `The ${tool} lands when the ${run.step} step passes.`;
  },
});

export const outcomeTools = {
  openPr: makeTool('openPr'),
  comment: makeTool('comment'),
  label: makeTool('label'),
  react: makeTool('react'),
  field: makeTool('field'),
  issue: makeTool('issue'),
  merge: makeTool('merge'),
};

const isPassed = ({ status, step, steps = [] }: View, from: string) =>
  status === 'done' || steps.indexOf(step) > steps.indexOf(from);

const pickPending = async (run: View, { drafts = [], ensure = [] }: Stored, c: Context) => {
  const at = { issue: Number(run.subject.id), ...(run.instance !== undefined && { instance: run.instance }) };
  const pending: Pending[] = [];
  for (const { tool, proposal } of drafts)
    pending.push({
      ...at,
      tool,
      by: 'agent',
      proposal: proposal.kind === 'pull_request' ? await makePullRequest(run, proposal, c.call) : proposal,
    });
  const has = (tool: Tool) => drafts.some(d => d.tool === tool);
  if (ensure.includes('openPr') && !has('openPr') && !(await findPr(c.call, readPlace(run).branch)))
    pending.push({ ...at, tool: 'openPr', by: 'plugin', proposal: await makePullRequest(run, undefined, c.call) });
  const reported = run.reported?.[run.step]?.trim();
  if (ensure.includes('comment') && !has('comment')) {
    if (reported) pending.push({ ...at, tool: 'comment', by: 'plugin', proposal: { kind: 'comment', body: reported } });
    else c.log(`run ${run.id} step ${run.step} needs a comment and reported nothing to post`);
  }
  if (ensure.includes('label') && !has('label'))
    c.log(`run ${run.id} step ${run.step} needs a label call and made none`);
  return pending;
};

const landAll = async (run: View, pending: readonly Pending[], write: Write, c: Context) => {
  const left: Pending[] = [];
  for (const o of pending) if (!(await land(run, o, write, c))) left.push(o);
  return left;
};

export const ensureOutcomes = async (run: View, context: Context & { ensure?: Required | undefined }) => {
  const dir = context.files.dir;
  const stored = await readStored(dir, run.id);
  const write: Write = (_, proposal) => context.call(WriteSubject, { proposal });
  const owing = await landAll(run, stored.pending ?? [], write, context);
  if (stored.step === run.step) {
    if (owing.length !== (stored.pending?.length ?? 0))
      await updateStored(dir, run.id, s => ({ ...s, pending: owing }));
    return;
  }
  const ended = stored.step !== undefined && isPassed(run, stored.step) ? { ...run, step: stored.step } : undefined;
  const pending = ended
    ? await pickPending(ended, stored, context).catch((e: unknown) => {
        context.log(`outcomes of run ${run.id} step ${stored.step}: ${String(e)}`);
        return [];
      })
    : [];
  const left = [...owing, ...(ended ? await landAll(ended, pending, write, context) : [])];
  await updateStored(dir, run.id, () => ({
    step: run.step,
    ...(context.ensure && { ensure: context.ensure }),
    ...(left.length > 0 && { pending: left }),
  }));
};

export const writePendingOutcomes = async (instance: string, write: Write, context: Context) => {
  const dir = context.files.dir;
  for (const name of await readdir(join(dir, folder)).catch(() => [])) {
    const id = name.replace(/\.json$/, '');
    const { pending = [] } = await readStored(dir, id);
    if (!pending.some(o => o.instance === instance)) continue;
    const { run } = await context.call(engine.readRun, { id, instance });
    const left = await landAll(run, pending, write, context);
    await updateStored(dir, id, s => ({ ...s, pending: left }));
  }
};
