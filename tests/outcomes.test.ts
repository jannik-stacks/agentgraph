import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import type { Issue } from '../src/event.ts';
import {
  removeReplaced,
  writeOutcomes,
  takeDrafts,
  makeOutcomeTools,
  readTrackerKey,
  writePendingOutcomes,
} from '../src/plugins/outcomes.ts';
import type { StatusTracker } from '../src/plugins/status.ts';
import type { Proposal } from '../src/proposal.ts';
import type { RunView } from '../src/requests.ts';
import type { SubjectFilter } from '../src/subjects.ts';

type View = typeof RunView.Type;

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

const pushed = { branch: 'agentgraph/7', base: 'main', published: 'p1', ok: true };

type Call = (request: { _tag: string }, payload: unknown) => Promise<unknown>;

const placed = (step: string) => run(step, { branch: 'agentgraph/7', checkout: { base: 'main' } });
const foreign = (step: string, more = {}) => run(step, { subject: { plugin: 'github', id: '7' }, ...more });
const replying = (step: string) => run(step, { replyTo: [{ issue: 8, id: 'e1', under: 'c5' }] });

const makeWorld = (
  o: {
    refuse?: () => string | undefined;
    find?: (f: SubjectFilter) => Issue[];
    current?: () => View;
    ensure?: string[];
  } = {}
) => {
  const written: { issue: number; proposal: Proposal; operation: string }[] = [];
  const posted = new Set<string>();
  const traced: unknown[] = [];
  const lines: string[] = [];
  const tracker: StatusTracker = {
    read: () => Effect.die('unused'),
    find: f => Effect.sync(() => o.find?.(f) ?? []),
    setStatus: () => Effect.void,
    setHeader: () => Effect.void,
    write: (issue, proposal, { operation }) =>
      Effect.promise(async () => {
        if (posted.has(operation)) return undefined;
        await new Promise(r => setTimeout(r, 1));
        const reason = o.refuse?.();
        if (reason) return { proposal, ok: false, reason };
        posted.add(operation);
        written.push({ issue, proposal, operation });
        return { proposal, ok: true };
      }),
  };
  const on = { issue: { issues: { label: 'agent' } } };
  const call: Call = async (request, payload) => {
    if (request._tag === 'instances.read')
      return ['main', 'other'].map(name => ({ name, repo: 'r', every: 1, data: '', on }));
    if (request._tag === 'run.read') return { run: o.current?.() ?? run('merge') };
    if (request._tag === 'trace.write') return traced.push((payload as { data: unknown }).data) && { at: '' };
    return [];
  };
  const files = { dir: mkdtempSync(join(tmpdir(), 'outcomes-')) };
  const log = (line: string) => void lines.push(line);
  const claim = async (at: string, _name: string, key: string) =>
    at === 'step' && key === 'folder' && o.ensure ? { ensure: o.ensure } : undefined;
  const context = { plugin: 'folder', call: call as never, files, log, open: () => tracker, claim };
  const tools = makeOutcomeTools({ plugin: 'folder', open: () => tracker });
  const at = (r: View) => ({ run: r, files, call: call as never });
  const stored = (instance = 'main') =>
    JSON.parse(readFileSync(join(files.dir, 'outcomes', instance, 'r1.json'), 'utf8'));
  const pass = async (from: View, to: View) => {
    await takeDrafts(from, context);
    await takeDrafts(from, context, pushed);
    await writeOutcomes(to, context);
  };
  return { written, traced, lines, tracker, call, files, context, tools, at, stored, pass };
};

describe('required outcomes', () => {
  it('keeps a comment that fails to post and posts it on the next poll', async () => {
    let down = true;
    const w = makeWorld({ refuse: () => (down ? 'down' : undefined) });
    await writeOutcomes(run('implement'), w.context);
    await w.tools.comment.run({ body: 'Added hello.' }, w.at(run('implement')));
    await w.pass(run('implement'), run('merge'));
    expect(w.traced).toEqual([]);
    expect(w.lines).toEqual(['comment for run r1: down; tried again on the next poll']);
    expect(w.stored().pending).toHaveLength(1);

    down = false;
    await writePendingOutcomes('main', w.context);
    expect(w.written.map(x => x.proposal)).toEqual([{ kind: 'comment', body: 'Added hello.' }]);
    expect(w.traced).toEqual([{ tool: 'comment', by: 'agent', step: 'implement' }]);
    expect(w.stored().pending).toBeUndefined();
  });

  it('adds Stacks on and Replaces to the pull request the agent asked for', async () => {
    const stacked = (step: string) =>
      run(step, {
        branch: 'agentgraph/7',
        checkout: { base: 'main' },
        stackBase: { pull: 3, branch: 'agentgraph/3', sha: 'abc' },
      });
    const closed = { number: 5, state: 'closed', pull: { branch: 'agentgraph/7-a' } } as Issue;
    const w = makeWorld({ find: f => (f.state === 'closed' ? [closed] : []) });
    const earlier = { ...run('merge'), id: 'r0', started: '2026-12-04T00:00:00.000Z' };
    const call: Call = async (request, payload) =>
      request._tag === 'run.list' ? [{ ...earlier, checkout: { branch: 'agentgraph/7-a' } }] : w.call(request, payload);
    const context = { ...w.context, call: call as never };
    await writeOutcomes(stacked('implement'), context);
    await w.tools.openPr.run(
      { title: 'Add hello', body: 'Stacks on #9\nCloses #7' },
      { ...w.at(stacked('implement')), call: call as never }
    );
    await takeDrafts(stacked('implement'), context);
    await takeDrafts(stacked('implement'), context, pushed);
    await writeOutcomes(stacked('merge'), context);
    expect(w.written.map(x => x.proposal)).toEqual([
      {
        kind: 'pull_request',
        branch: 'agentgraph/7',
        base: 'main',
        title: 'Add hello',
        body: 'Closes #7\n\nReplaces #5\n\nStacks on #3',
      },
    ]);
  });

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

  it('lands only the drafts of the attempt that passed', async () => {
    const w = makeWorld();
    const tried = (attempt: string) => run('implement', { attempt });
    await writeOutcomes(tried('a1'), w.context);
    await w.tools.issue.run({ title: 'Follow up', body: '' }, w.at(tried('a1')));
    await takeDrafts(tried('a1'), w.context);
    await w.tools.issue.run({ title: 'Follow up', body: '' }, w.at(tried('a2')));
    await w.pass(tried('a2'), run('merge', { attempt: 'a2' }));
    expect(w.written.map(x => x.proposal)).toEqual([{ kind: 'issue', title: 'Follow up', body: '' }]);
  });

  it('keeps the drafts of the next attempt when a late call of an earlier attempt lands', async () => {
    const w = makeWorld();
    const tried = (attempt: string) => run('implement', { attempt });
    await writeOutcomes(tried('a2'), w.context);
    await w.tools.issue.run({ title: 'Follow up', body: '' }, w.at(tried('a2')));
    await w.tools.issue.run({ title: 'Late', body: '' }, w.at(tried('a1')));
    await w.pass(tried('a2'), run('merge', { attempt: 'a2' }));
    expect(w.written.map(x => x.proposal)).toEqual([{ kind: 'issue', title: 'Follow up', body: '' }]);
  });

  it('drops the drafts of an attempt that did not pass', async () => {
    const w = makeWorld();
    await writeOutcomes(run('implement'), w.context);
    await w.tools.issue.run({ title: 'Follow up', body: '' }, w.at(run('implement')));
    await takeDrafts(run('implement'), w.context);
    await writeOutcomes(run('merge', { attempt: undefined }), w.context);
    expect(w.written).toEqual([]);
  });

  it('refuses a tool call whose attempt is no longer in progress', async () => {
    const w = makeWorld();
    await expect(
      w.tools.issue.run({ title: 'Late', body: '' }, w.at(run('implement', { attempt: undefined })))
    ).rejects.toThrow('has no attempt in progress');
  });

  it('writes once when a poll and a status change land at the same time', async () => {
    let down = true;
    const w = makeWorld({ refuse: () => (down ? 'down' : undefined) });
    await writeOutcomes(run('implement'), w.context);
    await w.tools.issue.run({ title: 'Follow up', body: '' }, w.at(run('implement')));
    await w.pass(run('implement'), run('merge'));
    down = false;
    await Promise.all([writePendingOutcomes('main', w.context), writeOutcomes(run('merge'), w.context)]);
    expect(w.written).toHaveLength(1);
  });

  it('lands the drafts of the last step when the run ends done', async () => {
    const w = makeWorld();
    await writeOutcomes(run('merge'), w.context);
    await w.tools.comment.run({ body: 'Merged.' }, w.at(run('merge')));
    await w.pass(run('merge'), run('merge', { status: 'done' }));
    await writeOutcomes(run('merge', { status: 'done' }), w.context);
    expect(w.written.map(x => x.proposal)).toEqual([{ kind: 'comment', body: 'Merged.' }]);
  });

  it('finds a post whose write failed after posting instead of posting it again', async () => {
    const w = makeWorld();
    const write = w.tracker.write;
    let fail = true;
    w.tracker.write = (n, p, link) =>
      Effect.flatMap(write(n, p, link), applied => {
        if (!fail) return Effect.succeed(applied);
        fail = false;
        return Effect.die(new Error('connection reset'));
      });
    await writeOutcomes(run('implement'), w.context);
    await w.tools.comment.run({ body: 'Added hello.' }, w.at(run('implement')));
    await w.pass(run('implement'), run('merge'));
    expect(w.stored().pending).toHaveLength(1);
    await writePendingOutcomes('main', w.context);
    expect(w.written).toHaveLength(1);
    expect(w.stored().pending).toBeUndefined();
  });

  it('keeps a required pull request when the lookup fails and opens it on the next poll', async () => {
    let down = true;
    const w = makeWorld({
      current: () => placed('merge'),
      find: () => {
        if (down) throw new Error('lookup down');
        return [];
      },
      ensure: ['openPr'],
    });
    await writeOutcomes(placed('implement'), w.context);
    await w.pass(placed('implement'), placed('merge'));
    expect(w.written).toEqual([]);
    expect(w.stored().pending).toHaveLength(1);
    down = false;
    await writePendingOutcomes('main', w.context);
    expect(w.written.map(x => x.proposal.kind)).toEqual(['pull_request']);
  });

  it('opens no pull request without a head the engine published', async () => {
    const w = makeWorld({ current: () => placed('merge'), ensure: ['openPr'] });
    const { published: _published, ...unpushed } = pushed;
    await takeDrafts(placed('implement'), w.context);
    await takeDrafts(placed('implement'), w.context, unpushed);
    await writeOutcomes(placed('merge'), w.context);
    expect(w.written).toEqual([]);
    expect(w.stored().pending).toHaveLength(1);
    expect(w.lines).toEqual([
      'openPr for run r1: run r1 has no published push to open a pull request from; tried again on the next poll',
    ]);
  });

  it('lets a newer label write replace an older pending one', async () => {
    let down = true;
    const w = makeWorld({ refuse: () => (down ? 'down' : undefined) });
    const steps = ['implement', 'review', 'merge'];
    await writeOutcomes(run('implement', { steps }), w.context);
    await w.tools.label.run({ add: ['ready'] }, w.at(run('implement', { steps })));
    await w.pass(run('implement', { steps }), run('review', { steps }));
    down = false;
    const next = run('review', { steps, attempt: 'a2' });
    await w.tools.label.run({ remove: ['ready'] }, w.at(next));
    await w.pass(next, run('merge', { steps, attempt: 'a2' }));
    await writePendingOutcomes('main', w.context);
    expect(w.written.map(x => x.proposal)).toEqual([{ kind: 'label', remove: ['ready'] }]);
  });

  it('replays nothing for a stopped run', async () => {
    let down = true;
    const w = makeWorld({
      refuse: () => (down ? 'down' : undefined),
      current: () => run('merge', { status: 'stopped' }),
    });
    await writeOutcomes(run('implement'), w.context);
    await w.tools.issue.run({ title: 'Follow up', body: '' }, w.at(run('implement')));
    await w.pass(run('implement'), run('merge'));
    down = false;
    await writePendingOutcomes('main', w.context);
    expect(w.written).toEqual([]);
  });

  it('refuses tools and writes nothing for a subject another tracker owns', async () => {
    const w = makeWorld({ ensure: ['comment'] });
    await expect(w.tools.comment.run({ body: 'Hi' }, w.at(foreign('implement')))).rejects.toThrow(
      'not on a folder subject'
    );
    await writeOutcomes(foreign('implement'), w.context);
    const reported = { reported: { implement: 'Done.' } };
    await w.pass(foreign('implement', reported), foreign('merge', reported));
    expect(w.written).toEqual([]);
  });

  it('keeps the drafts of two instances with the same run id apart', async () => {
    const w = makeWorld();
    await w.tools.issue.run({ title: 'Main', body: '' }, w.at(run('implement')));
    await w.tools.issue.run({ title: 'Other', body: '' }, w.at(run('implement', { instance: 'other' })));
    const titles = (instance: string) =>
      w.stored(instance).drafts.map((d: { input: { title: string } }) => d.input.title);
    expect(titles('main')).toEqual(['Main']);
    expect(titles('other')).toEqual(['Other']);
  });

  it('posts a reply to a review comment on the pull request it came from', async () => {
    const w = makeWorld();
    await writeOutcomes(replying('implement'), w.context);
    await w.tools.comment.run({ body: 'Fixed.', under: 'c5' }, w.at(replying('implement')));
    await w.tools.comment.run({ body: 'Thanks.' }, w.at(replying('implement')));
    await w.pass(replying('implement'), replying('merge'));
    expect(w.written.map(x => [x.issue, x.proposal])).toEqual([
      [8, { kind: 'comment', body: 'Fixed.', under: 'c5' }],
      [8, { kind: 'comment', body: 'Thanks.' }],
    ]);
  });

  it('lands a passed batch when the next attempt starts before a status hook lands it', async () => {
    const w = makeWorld();
    const steps = ['implement', 'review', 'merge'];
    await writeOutcomes(run('implement', { steps }), w.context);
    await w.tools.issue.run({ title: 'First', body: '' }, w.at(run('implement', { steps })));
    await takeDrafts(run('implement', { steps }), w.context);
    await takeDrafts(run('implement', { steps }), w.context, pushed);
    const next = run('review', { steps, attempt: 'a2' });
    await w.tools.issue.run({ title: 'Second', body: '' }, w.at(next));
    await takeDrafts(next, w.context);
    await writeOutcomes(next, w.context);
    expect(w.written.map(x => x.proposal)).toEqual([{ kind: 'issue', title: 'First', body: '' }]);
  });

  it('posts a required comment once when an older status hook arrives after a newer one', async () => {
    const w = makeWorld({ ensure: ['comment'] });
    const reported = { reported: { implement: 'Done.' } };
    await writeOutcomes(run('implement'), w.context);
    await w.pass(run('implement', reported), run('merge', reported));
    await writeOutcomes(run('implement', reported), w.context);
    await writeOutcomes(run('merge', reported), w.context);
    expect(w.written.map(x => x.proposal)).toEqual([{ kind: 'comment', body: 'Done.' }]);
  });

  it('lands required outcomes of a step that passed before any status hook', async () => {
    const w = makeWorld({ ensure: ['comment'] });
    const reported = { reported: { implement: 'Done.' } };
    await w.pass(run('implement', reported), run('merge', reported));
    expect(w.written.map(x => x.proposal)).toEqual([{ kind: 'comment', body: 'Done.' }]);
  });

  it('replies under the review comment even when a push dropped the threads before the step passed', async () => {
    const w = makeWorld();
    await writeOutcomes(replying('implement'), w.context);
    await w.tools.comment.run({ body: 'Fixed.', under: 'c5' }, w.at(replying('implement')));
    await takeDrafts(replying('implement'), w.context);
    await takeDrafts(run('implement'), w.context, pushed);
    await writeOutcomes(run('merge'), w.context);
    expect(w.written.map(x => [x.issue, x.proposal])).toEqual([[8, { kind: 'comment', body: 'Fixed.', under: 'c5' }]]);
  });

  it('lands the drafts of a run that ended before its status hook, on the next poll', async () => {
    const w = makeWorld({ current: () => run('merge', { status: 'done' }) });
    await writeOutcomes(run('merge'), w.context);
    await w.tools.comment.run({ body: 'Merged.' }, w.at(run('merge')));
    await takeDrafts(run('merge'), w.context);
    await takeDrafts(run('merge'), w.context, pushed);
    await writePendingOutcomes('main', w.context);
    expect(w.written.map(x => x.proposal)).toEqual([{ kind: 'comment', body: 'Merged.' }]);
  });

  it('cancels an older pending label write when a proposal on the same label lands', async () => {
    let down = true;
    const w = makeWorld({ refuse: () => (down ? 'down' : undefined) });
    await writeOutcomes(run('implement'), w.context);
    await w.tools.label.run({ add: ['ready'], remove: ['old'] }, w.at(run('implement')));
    await w.pass(run('implement'), run('merge'));
    down = false;
    await removeReplaced({ kind: 'label', remove: ['ready'] }, { run: 'r1', issue: 7 }, w.context);
    await writePendingOutcomes('main', w.context);
    expect(w.written.map(x => x.proposal)).toEqual([{ kind: 'label', add: [], remove: ['old'] }]);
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
