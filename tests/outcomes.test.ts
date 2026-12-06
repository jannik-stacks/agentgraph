import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import type { Issue } from '../src/event.ts';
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
  o: { find?: (f: SubjectFilter) => Issue[]; ensure?: string[]; read?: (n: number) => Partial<Issue> } = {}
) => {
  const lines: string[] = [];
  const tracker: StatusTracker = {
    read: n => Effect.sync(() => ({ number: n, ...o.read?.(n) }) as never),
    find: f => Effect.sync(() => o.find?.(f) ?? []),
    setStatus: () => Effect.void,
    setHeader: () => Effect.void,
    write: () => Effect.die('unused'),
  };
  const on = { issue: { issues: { label: 'agent' } } };
  const call: Call = async request =>
    request._tag === 'instances.read'
      ? ['main', 'other'].map(name => ({ name, repo: 'r', every: 1, data: '', on }))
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
  const keep = (...drafts: object[]) => {
    mkdirSync(join(files.dir, 'drafts', 'main'), { recursive: true });
    writeFileSync(
      join(files.dir, 'drafts', 'main', 'r1.json'),
      JSON.stringify(drafts.map(draft => ({ attempt: 'a1', draft })))
    );
  };
  return { lines, at, tools, take, takeAside, stored, judge, keep, context };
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

  it('gives a verdict only as the subject plugin, and carries a stored draft it cannot write', async () => {
    const w = makeWorld();
    w.keep({ kind: 'comment', body: 'Hi' }, { kind: 'label', add: 5 });
    expect((await takeOutcomeDrafts({ run: run('implement') }, w.context)).verdict).toBeUndefined();
    expect(await w.judge(run('implement'))).toEqual({
      problems: ['the label draft is not a proposal this tracker writes'],
    });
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
