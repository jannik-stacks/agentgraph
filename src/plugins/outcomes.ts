import { Effect, Result, Schema } from 'effect';
import type { Rpc } from 'effect/rpc';
import type { RequestContext } from '../define.ts';
import { findAnswered, findBranchPull, findLabelRefusal, findMergeRefusal } from '../event.ts';
import { isRecord } from '../meta.ts';
import { CommentId, Drafted, IssueProposal } from '../proposal.ts';
import { type FreezeDrafts, Refused, type RunView } from '../requests.ts';
import { takeDrafts, writeDraft } from './drafts.ts';
import { deepest } from './subjects.ts';
import { type Open, findTracker, type StatusTracker, StatusSettings } from './status.ts';

const Names = Schema.optionalKey(Schema.Array(Schema.String));
const part = IssueProposal.members[0].fields;

const inputs = {
  openPr: Schema.Struct({ title: Schema.NonEmptyString, body: Schema.String }),
  comment: Schema.Struct({ body: Schema.NonEmptyString, under: Schema.optionalKey(CommentId) }),
  label: Schema.Struct({ add: Names, remove: Names }),
  react: Schema.Struct({ comment: Schema.optionalKey(Schema.String), review: Schema.optionalKey(Schema.Boolean) }),
  field: Schema.Struct({ project: Schema.String, field: Schema.String, value: Schema.NullOr(Schema.String) }),
  issue: Schema.Struct({
    title: Schema.NonEmptyString,
    body: Schema.String,
    relation: Schema.optionalKey(Schema.Literals(['part', 'follow-up', 'graph'])),
    size: Schema.optionalKey(part.size),
    stacks_on: part.stacks_on,
    depends_on: part.depends_on,
    under: Schema.optionalKey(CommentId),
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
type Context = Open &
  Pick<RequestContext<unknown>, 'files'> & { claim?: RequestContext<unknown>['claim']; log: (line: string) => void };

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

const findPr = async (tracker: StatusTracker, branch: string) =>
  findBranchPull(await Effect.runPromise(tracker.find({ state: 'open', branch })), branch);

const readMarks = (on: Record<string, Record<string, unknown>>) =>
  Object.values(on).flatMap(o => (isRecord(o.issues) && typeof o.issues.label === 'string' ? [o.issues.label] : []));

const decodeDraft = Schema.decodeUnknownResult(Drafted, { onExcessProperty: 'error' });

const issueShape =
  'issue: a part sets size and may set stacks_on and depends_on; a follow-up or graph issue may set under; an issue without relation may set milestone, parent and labels';

const makeDraft = (run: View, tool: Tool, input: Input<Tool>) => {
  const decoded = decodeDraft(
    tool === 'openPr' ? { kind: 'pull_request', ...readPlace(run), ...input } : { kind: tool, ...input }
  );
  if (Result.isSuccess(decoded)) return decoded.success;
  throw new Refused({ reason: tool === 'issue' ? issueShape : `${tool}: ${decoded.failure.message}` });
};

type Opened = NonNullable<Awaited<ReturnType<typeof findTracker>>>;

const findIssueRefusal = async (
  run: View,
  draft: Exclude<Extract<Drafted, { kind: 'issue' }>, { relation: unknown }>,
  opened: Opened
) => {
  if (!/^## Done when[ \t]*\r?$/im.test(draft.body))
    return `${draft.title}: say when it is done under a "## Done when" heading`;
  const labels = findLabelRefusal({ kind: 'label', add: draft.labels ?? [] }, readMarks(opened.instance.on));
  if (labels) return labels;
  const read = (n: number) => Effect.runPromise(opened.tracker.read(n));
  if ((await read(Number(run.subject.id))).withheld) return `#${run.subject.id} is withheld text from an outsider`;
  let depth = 0;
  for (let k = draft.parent && (await read(draft.parent)).parent; k !== undefined && depth < deepest; depth++)
    k = (await read(k)).parent;
  return depth >= deepest ? `#${draft.parent} sits ${depth} issues deep; split it by hand` : undefined;
};

const findRefusal = async (run: View, draft: Drafted, opened: Opened) => {
  if (draft.kind === 'issue' && !('relation' in draft)) return findIssueRefusal(run, draft, opened);
  if (draft.kind === 'label') return findLabelRefusal(draft, readMarks(opened.instance.on));
  if (draft.kind !== 'merge') return undefined;
  const own = run.branch ? (await findPr(opened.tracker, run.branch))?.number : undefined;
  return findMergeRefusal(draft, run.branch, own === undefined ? {} : { [own]: run.branch });
};

const describe: Record<Tool, string> = {
  openPr: 'Open a pull request from this run branch, with this title and body.',
  comment: 'Post a comment on the issue; under answers a review comment by its id.',
  label: 'Add or remove labels on the issue.',
  react: 'React with eyes to the issue, or to a comment by its id.',
  field: 'Set a project field on the issue; null clears it.',
  issue:
    'File an issue. A part of this issue sets relation part and a size, and may stack on or depend on earlier parts by position; a follow-up or graph issue sets that relation. The body says when it is done under a "## Done when" heading.',
  merge: 'Merge pull request number at head sha.',
};

const makeTool = <T extends Tool>(tool: T, open: Omit<Open, 'call'>) => ({
  description: `${describe[tool]} It lands when the engine accepts this session's work. A later openPr call replaces an earlier one.`,
  input: inputs[tool] as unknown as Schema.Codec<Input<T>, unknown>,
  run: async (
    input: Input<T>,
    { run, files, call }: Pick<RequestContext<unknown>, 'files' | 'call'> & { run: View }
  ) => {
    const opened = await findTracker(run, { ...open, call });
    if (!opened) throw new Refused({ reason: `run ${run.id} is not on a ${open.plugin} subject` });
    if (!run.attempt) throw new Refused({ reason: `run ${run.id} has no attempt in progress` });
    const draft = makeDraft(run, tool, input);
    const reason = await findRefusal(run, draft, opened);
    if (reason) throw new Refused({ reason });
    await writeDraft(files.dir, run, draft, older => draft.kind === 'pull_request' && older.kind === 'pull_request');
    return `The ${tool} lands when the engine accepts this session's work.`;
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

const takeOwnDrafts = async (run: View, c: Context, ensure?: true) => {
  const opened = run.attempt ? await findTracker(run, c) : undefined;
  if (!opened) return [];
  const drafts = await takeDrafts<Drafted>(c.files.dir, run);
  if (!ensure) return drafts;
  const required = (await readTrackerKey(c.plugin, run, c.claim)).ensure ?? [];
  const has = (kind: Drafted['kind']) => drafts.some(d => d.kind === kind);
  const n = run.subject.id;
  const made: Drafted[] = [];
  if (required.includes('openPr') && !has('pull_request') && !(await findPr(opened.tracker, readPlace(run).branch)))
    made.push({ kind: 'pull_request', ...readPlace(run), title: run.title ?? `#${n}`, body: `Closes #${n}` });
  const reported = run.reported?.[run.step]?.trim();
  if (required.includes('comment') && !has('comment')) {
    if (reported) made.push({ kind: 'comment', body: reported });
    else c.log(`run ${run.id} step ${run.step} needs a comment and reported nothing to post`);
  }
  if (required.includes('label') && !has('label'))
    c.log(`run ${run.id} step ${run.step} needs a label call and made none`);
  return [...drafts, ...made];
};

const needsPull = 'a pass needs a pull request or an ask';

const pickVerdict = (
  { run, frozen = [], aside, tools = [], ...f }: Rpc.Payload<typeof FreezeDrafts>,
  own: readonly unknown[]
): NonNullable<Rpc.Success<typeof FreezeDrafts>['verdict']> => {
  const malformed = own.flatMap(d =>
    Result.isSuccess(decodeDraft(d))
      ? []
      : [`the ${isRecord(d) ? d.kind : 'draft'} draft is not a proposal this tracker writes`]
  );
  const mine = own.filter(Schema.is(Drafted));
  if (aside !== undefined)
    return {
      problems: [
        ...malformed,
        ...mine.flatMap(p =>
          p.kind !== 'comment' && p.kind !== 'issue'
            ? [`${aside} may not propose ${p.kind} here`]
            : p.kind === 'issue' && (!('relation' in p) || p.relation !== 'follow-up')
              ? [
                  `an aside files follow-up issues, not ${'relation' in p ? `${p.relation} issues` : 'issues without relation'}`,
                ]
              : !findAnswered(run, p.under)
                ? [`${p.kind}: ${p.under || 'no under'} is not the id of one of these comments`]
                : []
        ),
      ],
    };
  const drafted = [...frozen.map(d => d.draft), ...own].filter(Schema.is(Drafted));
  const has = (tool: string) => tools.some(t => t.endsWith(`.${tool}`));
  const back = drafted.some(p => p.kind === 'back');
  const world = drafted.filter(p => p.kind !== 'ask' && p.kind !== 'back');
  const commentsOnly = !back && world.every(p => p.kind === 'comment');
  const answer = commentsOnly && f.replying && f.held && f.untouched && drafted.length === frozen.length + own.length;
  if (f.replying && commentsOnly && world.length > 0 && !f.held && (has('push') || has('openPr')))
    return { problems: malformed, end: { problems: [needsPull] } };
  if (!back && !world.some(p => p.kind === 'issue') && !f.held && has('push') && !f.changed)
    return {
      problems: malformed,
      end: { problems: ['no change was made: change the files the issue needs and push them, or ask'], replace: true },
    };
  const unpulled =
    !back &&
    !answer &&
    has('openPr') &&
    !f.pulled &&
    !drafted.some(p => p.kind === 'pull_request' || ('relation' in p && p.relation === 'part'));
  return { problems: [...malformed, ...(unpulled ? [needsPull] : [])], ...(answer && { answer }) };
};

export const takeOutcomeDrafts = async (input: Rpc.Payload<typeof FreezeDrafts>, c: Context) => {
  const drafts = await takeOwnDrafts(input.run, c, input.ensure);
  return input.frozen ? { drafts, verdict: pickVerdict(input, drafts) } : { drafts };
};
