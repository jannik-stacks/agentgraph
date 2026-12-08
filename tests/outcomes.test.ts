import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { writeReplyTarget } from '../src/plugins/replies.ts';
import type { Issue } from '../src/plugins/events.ts';
import { takeOutcomeDrafts, makeOutcomeTools, readTrackerKey } from '../src/plugins/outcomes.ts';
import type { StatusTracker } from '../src/plugins/status.ts';
import type { RunView } from '../src/requests.ts';
import type { SubjectFilter } from '../src/subjects.ts';
import workflow from '../src/plugins/workflow.ts';

type View = typeof RunView.Type;

const done = 'Text.\n\n## Done when\n\nIt is there.';

const run = (step: string, more: object = {}) =>
  ({
    id: 'r1',
    instance: 'main',
    subject: { plugin: 'folder', id: '7' },
    workflow: 'issue',
    step,
    steps: ['implement', 'merge'],
    status: 'running',
    started: '2026-12-05T00:00:00.000Z',
    attempt: 'a1',
    ...more,
  }) as unknown as View;

type Call = (request: { _tag: string }, payload: unknown) => Promise<unknown>;

const placed = (step: string, more: object = {}) =>
  run(step, { branch: 'agentgraph/7', checkout: { base: 'main' }, title: 'Add hello', ...more });
const foreign = (step: string, more = {}) => run(step, { subject: { plugin: 'github', id: '7' }, ...more });

const makeWorld = (
  o: {
    find?: (f: SubjectFilter) => Issue[];
    ensure?: string[];
    read?: (n: number) => Partial<Issue>;
    on?: Record<string, unknown>;
    runs?: object[];
    branches?: Record<string, string>;
  } = {}
) => {
  const lines: string[] = [];
  const tracker: StatusTracker = {
    read: n => Effect.sync(() => ({ number: n, ...o.read?.(n) }) as never),
    find: f => Effect.sync(() => o.find?.(f) ?? []),
    setStatus: () => Effect.void,
    setHeader: () => Effect.void,
    write: () => Effect.die('unused'),
  };
  const on = o.on ?? { issue: { issues: { label: 'agent' } } };
  const call: Call = async request =>
    request._tag === 'instances.read'
      ? ['main', 'other'].map(name => ({ name, repo: 'r', every: 1, data: '', on, branches: o.branches }))
      : request._tag === 'run.list'
        ? (o.runs ?? [])
        : [];
  const files = { dir: mkdtempSync(join(tmpdir(), 'outcomes-')) };
  const log = (line: string) => void lines.push(line);
  const claim = async (at: string, _name: string, key: string) =>
    at === 'step' && key === 'folder' && o.ensure ? { ensure: o.ensure } : undefined;
  const context = { plugin: 'folder', call: call as never, files, log, open: () => tracker, claim };
  const tools = makeOutcomeTools({ plugin: 'folder', open: () => tracker });
  const at = (r: View) => ({ run: r, files, call: call as never });
  const take = async (r: View) => (await takeOutcomeDrafts({ run: r, ensure: true }, context)).drafts;
  const takeAside = async (r: View) => (await takeOutcomeDrafts({ run: r }, context)).drafts;
  const stored = (instance = 'main') =>
    JSON.parse(readFileSync(join(files.dir, 'drafts', instance, 'r1.json'), 'utf8'));
  const judge = async (r: View, facts: object = {}) =>
    (await takeOutcomeDrafts({ run: r, frozen: [], ...facts }, context)).verdict;
  const target = (issue: number, id: string, under: string | null = id) =>
    writeReplyTarget(files.dir, { issue, comment: { id, ...(under !== null && { under }) } });
  const keep = (...drafts: object[]) => {
    mkdirSync(join(files.dir, 'drafts', 'main'), { recursive: true });
    writeFileSync(
      join(files.dir, 'drafts', 'main', 'r1.json'),
      JSON.stringify(drafts.map(draft => ({ attempt: 'a1', draft })))
    );
  };
  return { lines, at, tools, take, takeAside, stored, judge, keep, target, context };
};

describe('outcome tools', () => {
  it('refuses a protected label and a merge of a pull request from another branch', async () => {
    const w = makeWorld({ find: () => [{ number: 4, state: 'open', pull: { branch: 'agentgraph/7' } } as Issue] });
    const at = w.at(run('implement', { branch: 'agentgraph/7' }));
    await expect(w.tools.label.run({ add: ['agent:done'] }, at)).rejects.toThrow(
      'only a human adds or removes agent:done'
    );
    await expect(w.tools.label.run({ remove: ['agent'] }, at)).rejects.toThrow('only a human adds or removes agent');
    await expect(w.tools.merge.run({ number: 9, head: 'abc' }, at)).rejects.toThrow(
      "merge #9 is not from this run's branch"
    );
    await expect(w.tools.merge.run({ number: 4, head: 'abc' }, at)).resolves.toContain('lands');
  });

  it('refuses an issue without relation that a filed part would be refused for, or with a protected label', async () => {
    const parents: Record<number, number> = { 9: 8, 8: 6, 6: 5 };
    const w = makeWorld({ read: n => (n === 7 ? {} : { ...(parents[n] && { parent: parents[n] }) }) });
    const at = w.at(run('implement'));
    await expect(w.tools.issue.run({ title: 'Loose', body: 'Text.' }, at)).rejects.toThrow(
      'Loose: say when it is done under a "## Done when" heading'
    );
    await expect(w.tools.issue.run({ title: 'Loose', body: done, labels: ['agent'] }, at)).rejects.toThrow(
      'only a human adds or removes agent'
    );
    await expect(w.tools.issue.run({ title: 'Loose', body: done, parent: 9 }, at)).rejects.toThrow(
      '#9 sits 3 issues deep; split it by hand'
    );
    await expect(w.tools.issue.run({ title: 'Loose', body: done, parent: 8 }, at)).resolves.toContain('lands');
    const hidden = makeWorld({ read: n => (n === 7 ? { withheld: true } : {}) });
    await expect(hidden.tools.issue.run({ title: 'Loose', body: done }, hidden.at(run('implement')))).rejects.toThrow(
      '#7 is withheld text from an outsider'
    );
  });

  it('freezes only the drafts of the attempt in progress', async () => {
    const w = makeWorld();
    const tried = (attempt: string) => run('implement', { attempt });
    await w.tools.issue.run({ title: 'Early', body: '', relation: 'follow-up' }, w.at(tried('a1')));
    await w.tools.issue.run({ title: 'Follow up', body: '', relation: 'follow-up' }, w.at(tried('a2')));
    await w.tools.issue.run({ title: 'Late', body: '', relation: 'follow-up' }, w.at(tried('a1')));
    expect(await w.take(tried('a2'))).toEqual([{ kind: 'issue', title: 'Follow up', body: '', relation: 'follow-up' }]);
    expect(await w.take(tried('a1'))).toEqual([]);
  });

  it("plans the subject plugin's drafts at its registry place among the other plugins' drafts", async () => {
    const w = makeWorld();
    const r = placed('implement');
    const part = (title: string, more = {}) => ({
      kind: 'issue',
      relation: 'part',
      title,
      body: done,
      size: 'S',
      ...more,
    });
    w.keep({ kind: 'label', add: ['x'] }, part('A'));
    const frozen = [
      { plugin: 'aux', draft: { kind: 'label', remove: ['x'] } },
      { plugin: 'aux', draft: part('B', { depends_on: [1] }) },
    ];
    const plan = async (position: number) =>
      (await takeOutcomeDrafts({ run: r, frozen, position }, w.context)).plan!.map(p => p.proposal);
    const [remove, b] = frozen.map(d => d.draft);
    expect(await plan(0)).toEqual([{ kind: 'label', add: ['x'] }, remove, part('A'), b]);
    expect(await plan(2)).toEqual([remove, { kind: 'label', add: ['x'] }, b, part('A')]);
  });

  it('gives a verdict only as the subject plugin, and carries a stored draft it cannot write', async () => {
    const w = makeWorld();
    w.keep({ kind: 'comment', body: 'Hi' }, { kind: 'label', add: 5 });
    expect((await takeOutcomeDrafts({ run: run('implement') }, w.context)).verdict).toBeUndefined();
    expect(await w.judge(run('implement'))).toEqual({
      problems: ['the label draft is not a proposal this tracker writes'],
    });
  });

  it('refuses a stored foreign merge, branch and protected label with the tool texts', async () => {
    const w = makeWorld({ find: () => [{ number: 4, state: 'open', pull: { branch: 'agentgraph/7' } } as Issue] });
    w.keep(
      { kind: 'merge', number: 9, head: 'abc' },
      { kind: 'merge', number: 4, head: 'abc' },
      { kind: 'pull_request', branch: 'other', base: 'main', title: 't', body: 'b' },
      { kind: 'label', add: ['agent:done'] }
    );
    expect((await w.judge(placed('implement'), { base: 'main' }))?.problems).toEqual([
      "merge #9 is not from this run's branch agentgraph/7",
      "branch other is not this run's branch agentgraph/7",
      'label failed: only a human adds or removes agent:done',
    ]);
  });

  it.each([
    ['no workflow marks a label', {}, ['agent:x']],
    ['one workflow marks a label', { issue: { issues: { label: 'triage' } } }, ['triage', 'agent:x']],
    [
      'several workflows, some without a mark',
      { a: { issues: { label: 'bug' } }, b: { issues: {} }, c: { comments: {} }, d: { issues: { label: 'ready' } } },
      ['bug', 'ready', 'agent:x'],
    ],
  ])('protects every label a trigger names, at the tool and in stored drafts: %s', async (_, ons, protectedLabels) => {
    const workflows = Object.fromEntries(Object.entries(ons).map(([name, on]) => [name, { name, on }]));
    const w = makeWorld({ on: Object.fromEntries(Object.values(workflows).map(f => [f.name, f.on])) });
    const refused: string[][] = [];
    for (const label of [...protectedLabels, 'free']) {
      const tool = await w.tools.label.run({ add: [label] }, w.at(run('implement'))).catch((e: Error) => e.message);
      w.keep({ kind: 'label', remove: [label] });
      refused.push([tool, ...((await w.judge(run('implement')))?.problems ?? [])]);
    }
    expect(refused).toEqual([
      ...protectedLabels.map(label => [
        `only a human adds or removes ${label}`,
        `label failed: only a human adds or removes ${label}`,
      ]),
      ["The label lands when the engine accepts this session's work."],
    ]);
  });

  it('stores the closed pull request a fresh branch replaces in the plan, scoped to the workflow', async () => {
    const earlier = (id: string, workflow: string, branch: string, started: string) => ({
      id,
      workflow,
      started,
      checkout: { base: 'main', branch },
    });
    const w = makeWorld({
      runs: [
        earlier('r0', 'issue', 'agentgraph/7-old', '2026-12-04T00:00:00.000Z'),
        earlier('r9', 'other', 'agentgraph/7-x', '2026-12-04T12:00:00.000Z'),
      ],
      find: f =>
        f.branch === 'agentgraph/7-old' ? [{ number: 5, state: 'closed', pull: { branch: f.branch } } as Issue] : [],
    });
    w.keep({ kind: 'pull_request', branch: 'agentgraph/7', base: 'main', title: 't', body: 'Replaces #2\nBody' });
    const { plan } = await takeOutcomeDrafts({ run: placed('implement'), frozen: [], base: 'main' }, w.context);
    expect(plan).toEqual([
      {
        proposal: {
          kind: 'pull_request',
          branch: 'agentgraph/7',
          base: 'main',
          title: 't',
          body: 'Body\n\nReplaces #5',
        },
      },
    ]);
  });

  it('replaces the closed pull request on the workflow branch when no earlier run names a branch', async () => {
    const w = makeWorld({
      branches: { issue: 'agentgraph/{issue}' },
      find: f =>
        f.branch === 'agentgraph/7' ? [{ number: 4, state: 'closed', pull: { branch: f.branch } } as Issue] : [],
    });
    w.keep({ kind: 'pull_request', branch: 'agentgraph/7-2', base: 'main', title: 't', body: 'Body' });
    const r = placed('implement', { branch: 'agentgraph/7-2' });
    const { plan } = await takeOutcomeDrafts({ run: r, frozen: [], base: 'main' }, w.context);
    expect(plan!.map(p => 'body' in p.proposal && p.proposal.body)).toEqual(['Body\n\nReplaces #4']);
  });

  it('replaces the closed pull request on a workflow branch whose parent placeholder is empty', async () => {
    const w = makeWorld({
      branches: { issue: 'agentgraph/a{parent}/{issue}' },
      find: f =>
        f.branch === 'agentgraph/a/7' ? [{ number: 42, state: 'closed', pull: { branch: f.branch } } as Issue] : [],
    });
    w.keep({ kind: 'pull_request', branch: 'agentgraph/a/7-2', base: 'main', title: 't', body: 'Body' });
    const r = placed('implement', { branch: 'agentgraph/a/7-2' });
    const { plan } = await takeOutcomeDrafts({ run: r, frozen: [], base: 'main' }, w.context);
    expect(plan!.map(p => 'body' in p.proposal && p.proposal.body)).toEqual(['Body\n\nReplaces #42']);
  });

  it('resolves where each comment lands and which remark an aside answers', async () => {
    const w = makeWorld();
    w.keep({ kind: 'comment', body: 'Done.' }, { kind: 'comment', body: 'Fixed.', under: 'r2' }, { kind: 'react' });
    await w.target(8, 'r1');
    await w.target(8, 'r2');
    const woken = placed('implement', {
      replyTo: [
        { issue: 8, id: 'r1' },
        { issue: 8, id: 'r2' },
      ],
    });
    expect((await takeOutcomeDrafts({ run: woken, frozen: [], to: 8 }, w.context)).plan).toEqual([
      { proposal: { kind: 'comment', body: 'Done.' }, on: { issue: 8, under: 'r1' }, answers: '8:r1' },
      { proposal: { kind: 'comment', body: 'Fixed.', under: 'r2' }, on: { issue: 8, under: 'r2' }, answers: '8:r2' },
      { proposal: { kind: 'react' } },
    ]);
    const follow = { kind: 'issue', title: 'T', body: done, relation: 'follow-up', under: '8:e2' };
    w.keep(follow, { kind: 'comment', body: 'Yes.', under: '8:e2' });
    await w.target(8, 'e2', 'r2');
    await w.target(7, 'c1', null);
    const answering = run('merge', {
      replyTo: [
        { issue: 7, id: 'c1' },
        { issue: 8, id: 'e2' },
      ],
    });
    expect((await takeOutcomeDrafts({ run: answering, frozen: [], aside: 'merge' }, w.context)).plan).toEqual([
      { proposal: { kind: 'comment', body: 'Yes.', under: '8:e2' }, on: { issue: 8, under: 'r2' }, answers: '8:e2' },
      {
        proposal: follow,
        on: { issue: 8, under: 'r2' },
        answers: '8:e2',
        operation: 'dc4b5357ffc0ebd4ba2f6a82e030ae13c218782a2cd8286f60e0fb4316d1be0b',
      },
    ]);
  });

  it('names each follow-up issue of an aside by the remark it answers and its place among them', async () => {
    const w = makeWorld();
    const issue = { kind: 'issue', title: 'Tidy', body: done, relation: 'follow-up' };
    w.keep(
      { kind: 'comment', body: 'Yes.', under: '8:e2' },
      { ...issue, under: '8:e2' },
      { ...issue, title: 'More', under: '8:e2' },
      { ...issue, under: '7:c1' }
    );
    await w.target(8, 'e2', 'r2');
    await w.target(7, 'c1', null);
    const answering = run('merge', {
      replyTo: [
        { issue: 7, id: 'c1' },
        { issue: 8, id: 'e2' },
      ],
    });
    const { plan } = await takeOutcomeDrafts({ run: answering, frozen: [], aside: 'merge' }, w.context);
    expect(plan!.map(p => [p.answers, 'operation' in p ? p.operation : undefined])).toEqual([
      ['8:e2', undefined],
      ['8:e2', 'dc4b5357ffc0ebd4ba2f6a82e030ae13c218782a2cd8286f60e0fb4316d1be0b'],
      ['8:e2', '08315a379d8c46857eee1eed5146697a98b8d93b274003010946c3b25ce9f2d8'],
      ['7:c1', '93062885ec97fb509c5964800ea11cac18ed279fb47e8129f183b54597a48560'],
    ]);
  });

  it('accepts in an aside a reply another plugin drafted on the remark, and refuses its other kinds', async () => {
    const w = makeWorld();
    await w.target(7, 'c1', null);
    const answering = run('merge', { replyTo: [{ issue: 7, id: 'c1' }] });
    const yes = { kind: 'comment', body: 'Yes.', under: '7:c1' };
    const frozen = [yes, { kind: 'label', add: ['x'] }].map(draft => ({ plugin: 'aux', draft }));
    const { verdict, plan } = await takeOutcomeDrafts({ run: answering, frozen, aside: 'merge' }, w.context);
    expect([verdict?.problems, plan?.[0]]).toEqual([
      ['merge may not propose label here'],
      { proposal: yes, on: { issue: 7 }, answers: '7:c1' },
    ]);
  });

  it('refuses in an aside what is not a follow-up or a reply to one of its comments', async () => {
    const w = makeWorld();
    w.keep(
      { kind: 'label', add: ['x'] },
      { kind: 'issue', title: 'T', body: done, relation: 'part', size: 'S' },
      { kind: 'comment', body: 'Hi', under: '8:1' },
      { kind: 'comment', body: 'Hi', under: '7:c2' }
    );
    const answering = run('merge', { replyTo: [{ issue: 7, id: 'c2' }] });
    expect(await w.judge(answering, { aside: 'merge' })).toEqual({
      problems: [
        'merge may not propose label here',
        'an aside files follow-up issues, not part issues',
        'comment: 8:1 is not the id of one of these comments',
      ],
    });
  });

  it('refuses a tool call whose attempt is no longer in progress', async () => {
    const w = makeWorld();
    await expect(
      w.tools.issue.run({ title: 'Late', body: '' }, w.at(run('implement', { attempt: undefined })))
    ).rejects.toThrow('has no attempt in progress');
  });

  it('refuses tools and freezes nothing for a subject another tracker owns', async () => {
    const w = makeWorld({ ensure: ['comment'] });
    await expect(w.tools.comment.run({ body: 'Hi' }, w.at(foreign('implement')))).rejects.toThrow(
      'not on a folder subject'
    );
    expect(await w.take(foreign('implement', { reported: { implement: 'Done.' } }))).toEqual([]);
  });

  it('keeps the drafts of two instances with the same run id apart', async () => {
    const w = makeWorld();
    await w.tools.issue.run({ title: 'Main', body: done }, w.at(run('implement')));
    await w.tools.issue.run({ title: 'Other', body: done }, w.at(run('implement', { instance: 'other' })));
    const titles = (instance: string) => w.stored(instance).map((d: { draft: { title: string } }) => d.draft.title);
    expect(titles('main')).toEqual(['Main']);
    expect(titles('other')).toEqual(['Other']);
  });

  it('lets a later openPr call replace an earlier one', async () => {
    const w = makeWorld();
    await w.tools.openPr.run({ title: 'First', body: '' }, w.at(placed('implement')));
    await w.tools.comment.run({ body: 'Hi' }, w.at(placed('implement')));
    await w.tools.openPr.run({ title: 'Second', body: 'Closes #7' }, w.at(placed('implement')));
    expect(await w.take(placed('implement'))).toEqual([
      { kind: 'comment', body: 'Hi' },
      { kind: 'pull_request', branch: 'agentgraph/7', base: 'main', title: 'Second', body: 'Closes #7' },
    ]);
  });

  it('refuses an issue whose fields do not fit its relation', async () => {
    const w = makeWorld();
    const at = w.at(run('implement'));
    await expect(w.tools.issue.run({ title: 'Part', body: '', relation: 'part' }, at)).rejects.toThrow(
      'a part sets size'
    );
    await expect(w.tools.issue.run({ title: 'Part', body: '', relation: 'follow-up', size: 'S' }, at)).rejects.toThrow(
      'a part sets size'
    );
    await expect(w.tools.issue.run({ title: 'Part', body: '', relation: 'part', size: 'S' }, at)).resolves.toContain(
      'lands'
    );
  });
});

describe('workflow tools', () => {
  it('refuses an ask that sets both a question and a runner, or neither', async () => {
    const tool = workflow.handles!['tool.call']!;
    const call = (input: object) =>
      tool.hook({ id: 'r1', attempt: 'a1', session: 's1', tool: 'ask', input }, {
        call: async () => ({ run: run('implement') }),
        files: { dir: mkdtempSync(join(tmpdir(), 'workflow-')) },
        signal: new AbortController().signal,
      } as never);
    await expect(call({ question: 'a', runner: 'b' })).rejects.toThrow('set one of question and runner');
    await expect(call({})).rejects.toThrow('set one of question and runner');
    await expect(call({ question: 'Ship it?' })).resolves.toContain('takes effect');
  });
});

describe('required outcomes', () => {
  it('fills a pull request when the step opened none and the branch has none', async () => {
    const w = makeWorld({ ensure: ['openPr'] });
    expect(await w.take(placed('implement'))).toEqual([
      { kind: 'pull_request', branch: 'agentgraph/7', base: 'main', title: 'Add hello', body: 'Closes #7' },
    ]);
    const open = makeWorld({
      ensure: ['openPr'],
      find: () => [{ number: 4, state: 'open', pull: { branch: 'agentgraph/7' } } as Issue],
    });
    expect(await open.take(placed('implement'))).toEqual([]);
  });

  it('fills nothing the step requires when an aside freezes its drafts', async () => {
    const w = makeWorld({ ensure: ['openPr', 'comment'] });
    await w.tools.comment.run({ body: 'Noted.' }, w.at(placed('merge')));
    expect(await w.takeAside(placed('merge', { reported: { merge: 'Done.' } }))).toEqual([
      { kind: 'comment', body: 'Noted.' },
    ]);
  });

  it('fills a comment from the report of the step, once', async () => {
    const w = makeWorld({ ensure: ['comment'] });
    const reported = { reported: { implement: 'Done.' } };
    expect(await w.take(run('implement', reported))).toEqual([{ kind: 'comment', body: 'Done.' }]);
    await w.tools.comment.run({ body: 'Own words.' }, w.at(run('implement')));
    expect(await w.take(run('implement', reported))).toEqual([{ kind: 'comment', body: 'Own words.' }]);
    expect(await w.take(run('implement'))).toEqual([{ kind: 'comment', body: 'Own words.' }]);
  });

  it('logs a required comment or label the step left out', async () => {
    const w = makeWorld({ ensure: ['comment', 'label'] });
    expect(await w.take(run('implement'))).toEqual([]);
    expect(w.lines).toEqual([
      'run r1 step implement needs a comment and reported nothing to post',
      'run r1 step implement needs a label call and made none',
    ]);
  });

  it('merges its own ensure and status fields across settings, workflow and step', async () => {
    const blocks: Record<string, object> = {
      settings: { status: { done: 'shipped' }, ensure: ['label'] },
      workflow: { ensure: ['openPr'] },
      step: { ensure: ['comment'] },
    };
    const claim = async (at: string, _name: string, key: string) => (key === 'folder' ? blocks[at] : undefined);
    expect(await readTrackerKey('folder', run('implement'), claim)).toEqual({
      status: { done: 'shipped' },
      ensure: ['comment'],
    });
  });
});
