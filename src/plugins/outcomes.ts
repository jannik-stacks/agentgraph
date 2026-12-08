import { Effect, Result, Schema } from 'effect';
import type { Rpc } from 'effect/rpc';
import type { RequestContext } from '../define.ts';
import { formatEventKey, labelPrefix } from '../event.ts';
import { Event, findBranchPull } from './events.ts';
import { getSha } from '../hash.ts';
import { isRecord } from '../meta.ts';
import { isOnSubject } from '../record.ts';
import { CommentId } from '../proposal.ts';
import { Drafted, IssueProposal } from './proposal.ts';
import { engine, type FreezeDrafts, Refused, type RunRecordView, type RunView } from '../requests.ts';
import { formatParagraphs, formatTemplate } from '../workflow.ts';
import { pickCommentPlaces } from './posts.ts';
import { findAnswered, readReplyTarget, type Replies } from './replies.ts';
import { writeThreadTargets } from './thread-ledger.ts';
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
  field: Event.fields.field.schema,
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

export const readTrackerKey = async (
  plugin: string,
  run: Pick<View, 'workflow' | 'step'>,
  claim?: RequestContext<unknown>['claim']
) => {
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

const findLabelRefusal = (
  p: { readonly kind: string; readonly add?: readonly string[]; readonly remove?: readonly string[] },
  marks: readonly string[]
) => {
  const human =
    p.kind === 'label'
      ? [...(p.add ?? []), ...(p.remove ?? [])].filter(l => marks.includes(l) || l.startsWith(labelPrefix))
      : [];
  return human.length > 0 ? `only a human adds or removes ${human.join(', ')}` : undefined;
};

const findMergeRefusal = (p: Drafted, own: string | undefined, pull: number | undefined) =>
  p.kind === 'merge' && (!own || p.number !== pull)
    ? `merge #${p.number} is not from this run's branch ${own ?? '(none)'}`
    : undefined;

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
  return findMergeRefusal(draft, run.branch, own);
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
    { run, files, call }: Pick<RequestContext<unknown>, 'files' | 'call'> & { run: typeof RunRecordView.Type }
  ) => {
    if (run.workspace) throw new Refused({ reason: 'source drafts for this workspace are not supported yet' });
    if (!isOnSubject(run)) throw new Refused({ reason: `run ${run.id} is not on a ${open.plugin} subject` });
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

const takeOwnDrafts = async (run: View, c: Context, opened: Opened | undefined, ensure?: true) => {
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
const unpushed =
  'files changed but nothing was pushed: end with a push proposal, which the engine commits and pushes, or ask';
const engineKinds = new Set(['ask', 'back', 'push', 'run', 'tell']);

const pickVerdict = (
  { run, frozen = [], aside, tools = [], base, ...f }: Omit<Rpc.Payload<typeof FreezeDrafts>, 'run'> & { run: View },
  own: readonly unknown[],
  { marks, pull }: { marks: readonly string[]; pull: number | undefined }
): NonNullable<Rpc.Success<typeof FreezeDrafts>['verdict']> => {
  const malformed = own.flatMap(d =>
    Result.isSuccess(decodeDraft(d))
      ? []
      : [`the ${isRecord(d) ? d.kind : 'draft'} draft is not a proposal this tracker writes`]
  );
  const drafted = [...frozen.map(d => d.draft), ...own].filter(Schema.is(Drafted));
  if (aside !== undefined)
    return {
      problems: [
        ...malformed,
        ...drafted.flatMap(p =>
          engineKinds.has(p.kind)
            ? []
            : p.kind !== 'comment' && p.kind !== 'issue'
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
  const problems = [
    ...malformed,
    ...drafted.flatMap(p => [
      ...((p.kind === 'push' || p.kind === 'pull_request') && p.branch !== run.branch
        ? [`branch ${p.branch} is not this run's branch ${run.branch ?? '(none)'}`]
        : []),
      ...(p.kind === 'pull_request' && !run.stackBase && p.base !== base
        ? [`pull request base ${p.base} is not this run's base ${base}`]
        : []),
      ...[findMergeRefusal(p, run.branch, pull)].filter(r => r !== undefined),
    ]),
  ];
  const has = (tool: string) => tools.some(t => t.endsWith(`.${tool}`));
  const back = drafted.some(p => p.kind === 'back');
  const world = drafted.filter(p => p.kind !== 'ask' && p.kind !== 'back');
  const commentsOnly = !back && world.every(p => p.kind === 'comment');
  const answer = commentsOnly && f.replying && f.held && f.untouched && drafted.length === frozen.length + own.length;
  if (!answer && !back && has('push') && !world.some(p => p.kind === 'push') && f.dirty)
    return { problems, end: { problems: [unpushed] } };
  if (f.replying && commentsOnly && world.length > 0 && !f.held && (has('push') || has('openPr')))
    return { problems, end: { problems: [needsPull] } };
  if (!back && !world.some(p => p.kind === 'issue') && !f.held && has('push') && !f.changed)
    return {
      problems,
      end: { problems: ['no change was made: change the files the issue needs and push them, or ask'], replace: true },
    };
  const unpulled =
    !back &&
    !answer &&
    has('openPr') &&
    !f.pulled &&
    !drafted.some(p => p.kind === 'pull_request' || ('relation' in p && p.relation === 'part'));
  const labels = drafted.flatMap(p => {
    const reason = findLabelRefusal(p, marks);
    return reason === undefined ? [] : [`label failed: ${reason}`];
  });
  return { problems: [...problems, ...(unpulled ? [needsPull] : []), ...labels], ...(answer && { answer }) };
};

const makePlan = (
  { run, aside, base, to }: Omit<Rpc.Payload<typeof FreezeDrafts>, 'run'> & { run: View & Replies },
  drafted: readonly Drafted[],
  replaces: number | undefined
) => {
  const writes = drafted.filter(p => !engineKinds.has(p.kind));
  const ordered = [...writes.filter(p => !('relation' in p)), ...writes.filter(p => 'relation' in p)];
  const placed = pickCommentPlaces(run, ordered, to, aside !== undefined);
  const targets: Replies['replyTo'] = run.replyTo;
  const planned = ordered.map((p, i) => {
    const [issue, q] = placed[i]!;
    const answered =
      aside === undefined
        ? p.kind === 'comment'
          ? targets?.find(
              s => s.id !== undefined && s.issue === issue && s.under === ('under' in q ? q.under : undefined)
            )
          : undefined
        : findAnswered(run, 'under' in p ? p.under : undefined);
    const on =
      p.kind === 'comment'
        ? { issue, ...('under' in q && q.under !== undefined && { under: q.under }) }
        : answered && { issue: answered.issue, ...(answered.under !== undefined && { under: answered.under }) };
    const body =
      p.kind === 'pull_request' &&
      formatParagraphs([
        p.body.replace(replaces ? /^(Stacks on|Replaces) #\d+\.?[ \t]*/gim : /^Stacks on #\d+\.?[ \t]*/gim, '').trim(),
        replaces && `Replaces #${replaces}`,
        run.stackBase && `Stacks on #${run.stackBase.pull}`,
      ]);
    return {
      proposal: p.kind === 'pull_request' ? { ...p, base: base ?? p.base, body: body || '' } : p,
      ...(on && { on }),
      ...(answered && { answers: formatEventKey(answered.issue, answered.id) }),
    };
  });
  const isFiling = (w: (typeof planned)[number]) => aside !== undefined && 'relation' in w.proposal;
  return planned.map((w, i) => {
    const ahead = planned.slice(0, i).filter(o => isFiling(o) && o.answers === w.answers).length;
    return isFiling(w) ? { ...w, operation: getSha(JSON.stringify([run.id, w.answers, 'issue', ahead])) } : w;
  });
};

const findReplaced = async (run: View, { instance, tracker }: Opened, call: Context['call']) => {
  const before = (await call(engine.listRuns, { instance: instance.name, subject: run.subject.id }))
    .filter(r => r.workflow === run.workflow && r.id !== run.id && r.started < run.started && r.checkout?.branch)
    .toSorted((a, b) => a.started.localeCompare(b.started))
    .at(-1)?.checkout?.branch;
  const template = instance.branches?.[run.workflow];
  const issue = !before && template ? await Effect.runPromise(tracker.read(Number(run.subject.id))) : undefined;
  const named = before ?? (template && issue && formatTemplate(template, issue));
  if (!named || named === run.branch) return undefined;
  const pull = findBranchPull(await Effect.runPromise(tracker.find({ branch: named })), named);
  return pull?.state === 'closed' ? pull.number : undefined;
};

export const takeOutcomeDrafts = async (input: Rpc.Payload<typeof FreezeDrafts>, c: Context) => {
  const { run } = input;
  if (!isOnSubject(run)) return { drafts: [] };
  const opened = run.attempt ? await findTracker(run, c) : undefined;
  const drafts = await takeOwnDrafts(run, c, opened, input.ensure);
  if (!input.frozen) return { drafts };
  const frozen = input.frozen.map(d => d.draft);
  const drafted = frozen.toSpliced(input.position ?? frozen.length, 0, ...drafts).filter(Schema.is(Drafted));
  const pull =
    opened && run.branch && drafted.some(p => p.kind === 'merge')
      ? (await findPr(opened.tracker, run.branch))?.number
      : undefined;
  const replaces =
    opened && run.branch && drafted.some(p => p.kind === 'pull_request')
      ? await findReplaced(run, opened, c.call)
      : undefined;
  const marks = opened ? readMarks(opened.instance.on) : [];
  const replyTo = await Promise.all(
    (run.replyTo ?? []).map(async s => ({ ...s, ...(await readReplyTarget(c.files.dir, s.issue, s.id)) }))
  );
  if (replyTo.length && run.status !== 'done' && run.status !== 'stopped')
    await writeThreadTargets(c.files.dir, run.id, replyTo);
  return {
    drafts,
    verdict: pickVerdict({ ...input, run }, drafts, { marks, pull }),
    plan: makePlan({ ...input, run: { ...run, replyTo } }, drafted, replaces),
  };
};
