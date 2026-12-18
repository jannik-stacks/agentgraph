import { makeIssueSubject } from './kit.ts';
import { describe, expect, it } from 'vitest';
import { formatRunMark, makeBodyWithStatus, makeStatusLabel, removeRunLink } from '../src/plugins/posts.ts';
import { formatContext, formatSubjectContext } from '../src/plugins/context.ts';
import type { IssueWithPull } from '../src/subjects.ts';
import { findIssueStatus, formatStatusHeader, proposeQuestion } from '../src/plugins/status.ts';
import { type Issue } from '../src/plugins/events.ts';

import { type Run } from '../src/record.ts';

const run: Run = {
  id: 'issue-7',
  workflow: 'issue',
  subject: makeIssueSubject(7),
  step: 'implement',
  status: 'running',
  tries: 0,
  rounds: {},
  sessions: {},
  started: '2026-10-22T10:00:00Z',
};
const issue: Issue = { number: 7, title: 't', body: '', state: 'open', labels: [], author: 'a', url: '' };
const pr: Issue = {
  ...issue,
  number: 8,
  url: 'https://github.com/o/r/pull/8',
  pull: { branch: 'b', base: 'main', head: 'h' },
};
const spoke = (actor: string, trusted = true) => ({
  id: actor,
  bot: actor.endsWith('[bot]'),
  issue: 7,
  kind: 'comment' as const,
  actor,
  trusted,
  at: '2026-10-22T10:01:00Z',
  comment: { id: actor, author: actor, body: '/agent go', at: '2026-10-22T10:01:00Z' },
});
const on = (pull?: Issue, events = [spoke('maintainer'), spoke('bot[bot]')]): IssueWithPull => ({
  issue: { ...issue, events },
  ...(pull && { pull: { ...pull, events: [] } }),
});
const bodies = (before: Run | undefined, now: Run, t = on(), runs: Run[] = []) =>
  proposeQuestion(before, now, t, runs, 'http://studio:5492/').map(p => p.body);

describe('the issue status', () => {
  it('comes from the runs on the issue', () => {
    expect(findIssueStatus([run], false)).toBe('working');
    expect(findIssueStatus([{ ...run, status: 'waiting' }], true)).toBe('needs-review');
    expect(findIssueStatus([{ ...run, status: 'waiting' }], false)).toBe('needs-answer');
    expect(findIssueStatus([{ ...run, status: 'waiting', reason: 'Which one?' }], true)).toBe('needs-answer');
    expect(findIssueStatus([{ ...run, status: 'waiting', waiting: { on: 'engine' } }], true)).toBe('needs-answer');
    expect(findIssueStatus([{ ...run, status: 'done' }], true)).toBe('done');
    expect(findIssueStatus([], true)).toBeUndefined();
  });

  it('ranks a question over a review over work, else takes the newest run', () => {
    const later = { ...run, id: 'later', started: '2026-10-22T11:00:00Z' };
    expect(
      findIssueStatus(
        [
          { ...run, status: 'waiting' },
          { ...later, status: 'waiting', reason: 'q' },
        ],
        true
      )
    ).toBe('needs-answer');
    expect(findIssueStatus([{ ...run, status: 'waiting' }, later], true)).toBe('needs-review');
    expect(
      findIssueStatus(
        [
          { ...later, status: 'stopped' },
          { ...run, status: 'done' },
        ],
        true
      )
    ).toBe('stopped');
  });

  it('takes an ended work run over a later router run', () => {
    const routed = { ...run, id: 'router-7', workflow: 'router', started: '2026-10-22T11:00:00Z' };
    const stopped = { ...run, status: 'stopped' as const };
    expect([
      findIssueStatus([stopped, { ...routed, status: 'done' }], true, 'router'),
      findIssueStatus([stopped, { ...routed, status: 'waiting', reason: 'Which one?' }], true, 'router'),
      findIssueStatus([{ ...routed, status: 'done' }], true, 'router'),
    ]).toEqual(['stopped', 'needs-answer', 'done']);
    const steps = () => ['plan', 'implement'];
    const header = formatStatusHeader(
      [stopped, { ...routed, status: 'done' }],
      true,
      steps,
      () => ({ usd: 0 }),
      {},
      'router'
    );
    expect(header.split('\n')[0]).toBe('> ※ Stopped at implement, step 2 of 2');
  });

  it('counts a run waiting on a run it started as working', () => {
    const child = { ...run, id: 'child', parent: run.id, status: 'done' as const };
    expect(findIssueStatus([{ ...run, status: 'waiting', waiting: { on: 'run', id: 'child' } }, child], true)).toBe(
      'working'
    );
  });

  it('takes a question worded like a wait on a run as a question', () => {
    const child = { ...run, id: 'child', parent: run.id, status: 'done' as const };
    expect(findIssueStatus([{ ...run, status: 'waiting', reason: 'waiting on child' }, child], true)).toBe(
      'needs-answer'
    );
  });
});

describe('the question', () => {
  it('is the only comment: nothing while a run works, moves, opens a pull request, ends or stops', () => {
    expect(bodies(run, { ...run, tries: 2 })).toEqual([]);
    expect(bodies(undefined, run)).toEqual([]);
    expect(bodies(run, { ...run, step: 'review', status: 'waiting' }, on(pr))).toEqual([]);
    expect(bodies(run, { ...run, status: 'done' }, on(pr))).toEqual([]);
    expect(bodies(run, { ...run, status: 'stopped', reason: 'Spent $3.' })).toEqual([]);
  });

  it('is asked once, mentioning who last spoke', () => {
    const asked = { ...run, status: 'waiting' as const, reason: 'Which one?' };
    expect(bodies(run, asked, on())).toEqual([
      '@maintainer Which one?\n\nTo answer, run `agi answer 7` and your answer. To end the run, run `agi stop 7`.\n\nRun: http://studio:5492/runs/issue-7',
    ]);
    expect(proposeQuestion(run, asked, on(), []).map(p => p.body)).toEqual([
      '@maintainer Which one?\n\nTo answer, run `agi answer 7` and your answer. To end the run, run `agi stop 7`.',
    ]);
    expect(bodies(asked, asked)).toEqual([]);
    expect(bodies(asked, { ...asked, reason: 'Which one?\n\nAnd where?' })[0]).toMatch(
      /^@maintainer Which one\?\n\nAnd where\?\n\n/
    );
    expect(bodies(run, asked, on(undefined, [spoke('stranger', false)]))[0]).toMatch(/^@a Which one\?/);
  });

  it('says a parked run waits on a retry, and nothing for a run waiting on its own child', () => {
    const parked = { ...run, status: 'waiting' as const, waiting: { on: 'engine' as const }, retried: true as const };
    expect(bodies(run, parked)[0]).toBe(
      '@maintainer Paused on an agentgraph problem, not this change. To retry, run `agi resume issue-7`.\n\nRun: http://studio:5492/runs/issue-7'
    );
    const child = { ...run, id: 'child', parent: run.id };
    expect(bodies(run, { ...run, status: 'waiting', waiting: { on: 'run', id: 'child' } }, on(), [child])).toEqual([]);
  });

  it('posts what to do for a run waiting on its limits, once per reason', () => {
    const why = 'Spent $10.00 of the $10 usd-per-run limit, from settings.yaml. Add agent:usd-per-run:15.';
    const over = { ...run, status: 'waiting' as const, waiting: { why } };
    expect(bodies(run, over)).toEqual([
      `@maintainer ${why}\n\nTo end the run, run \`agi stop 7\`.\n\nRun: http://studio:5492/runs/issue-7`,
    ]);
    expect(bodies(over, over)).toEqual([]);
  });
});

describe('the status header', () => {
  const three = () => ['plan', 'implement', 'review'];
  const header = (runs: Run[], pulled = false, steps = three) =>
    formatStatusHeader(
      runs,
      pulled,
      steps,
      r => (r.id === 'priced' ? { usd: 0.4215 } : { usd: 0.4215, unpriced: 'm' }),
      {
        pull: 'https://github.com/o/r/pull/8',
        studio: 'http://studio:5492/',
      }
    );
  const line = (runs: Run[], pulled = false, steps = three) => header(runs, pulled, steps).split('\n')[0];

  it('names the status in one quoted line, with the step, where it is among the steps and a link to the run', () => {
    const mark = '> [※](http://studio:5492/runs/issue-7)';
    expect(line([run])).toBe(`${mark} Working on implement, step 2 of 3`);
    expect(line([{ ...run, step: 'review', status: 'waiting' }], true)).toBe(
      `${mark} Waiting for review at review, step 3 of 3`
    );
    expect(line([{ ...run, step: 'plan', status: 'waiting', reason: 'Which?' }])).toBe(
      `${mark} Waiting for an answer at plan, step 1 of 3`
    );
    expect(line([{ ...run, status: 'stopped' }])).toBe(`${mark} Stopped at implement, step 2 of 3`);
    expect(line([{ ...run, status: 'done' }])).toBe(`${mark} 3 of 3 steps done`);
    expect(line([{ ...run, status: 'done' }], false, () => ['implement'])).toBe(`${mark} Done`);
    const refused = { ...run, status: 'waiting' as const, waiting: { why: 'until checks pass' } };
    expect([findIssueStatus([refused], true), line([refused])]).toEqual([
      'working',
      `${mark} Waiting at implement, step 2 of 3`,
    ]);
    expect(header([refused])).toContain('waiting: until checks pass');
    expect(line([run], false, () => ['implement'])).toBe(`${mark} Working on implement`);
    expect(header([])).toBe('');
  });

  it('keeps the mark plain without a studio url', () => {
    expect(formatStatusHeader([run], false, three, () => ({ usd: 0 })).split('\n')[0]).toBe(
      '> ※ Working on implement, step 2 of 3'
    );
  });

  it('keeps the runs in a collapsed table after the line', () => {
    expect(header([{ ...run, id: 'priced' }])).toContain('| running | $0.42 |');
    expect(header([{ ...run, checkout: { branch: 'b', base: 'main' } }], true)).toBe(
      [
        '> [※](http://studio:5492/runs/issue-7) Working on implement, step 2 of 3',
        '<details><summary>Runs</summary>',
        '| Workflow | Step | State | Cost | Pull request | Studio |\n| --- | --- | --- | --- | --- | --- |\n| issue | implement | running | $0.42+ | https://github.com/o/r/pull/8 | [issue-7](http://studio:5492/runs/issue-7) |',
        '</details>',
      ].join('\n\n')
    );
  });

  it('shows the spend against the usd-per-run a run works with', () => {
    const limited = { ...run, id: 'priced', costNote: 'of $40' };
    expect(header([limited])).toContain('| running | $0.42 of $40 |');
  });

  it('replaces only its own section at the top of a body, and removes it when empty', () => {
    const once = makeBodyWithStatus('Human text.\n\nMore.', '※ done');
    expect(once).toBe('<!-- agentgraph status -->\n※ done\n<!-- end agentgraph status -->\n\nHuman text.\n\nMore.');
    const edited = once.replace('More.', 'More, edited.');
    expect(makeBodyWithStatus(edited, '※ working on x')).toBe(
      '<!-- agentgraph status -->\n※ working on x\n<!-- end agentgraph status -->\n\nHuman text.\n\nMore, edited.'
    );
    expect(makeBodyWithStatus(once, '※ done')).toBe(once);
    expect(makeBodyWithStatus(once, '')).toBe('Human text.\n\nMore.');
    expect(makeBodyWithStatus('', '※ a $& b')).toBe(
      '<!-- agentgraph status -->\n※ a $& b\n<!-- end agentgraph status -->'
    );
    expect(removeRunLink(once)).toBe('Human text.\n\nMore.');
  });
});

describe('the provenance mark', () => {
  it('sits on a line of its own after the text, and strips in its inline and line forms', () => {
    expect(formatRunMark('Fixed it.\n', 'http://s/runs/r?at=t')).toBe('Fixed it.\n\n[⁂](http://s/runs/r?at=t)');
    expect(formatRunMark('Fixed it.')).toBe('Fixed it.\n\n⁂');
    expect(formatRunMark('```\ncode\n```')).toBe('```\ncode\n```\n\n⁂');
    expect(formatRunMark('')).toBe('⁂');
    expect(formatRunMark('x', 'http://s/a(b)')).toBe('x\n\n[⁂](http://s/a%28b%29)');
    expect(removeRunLink('Fixed it.\n\n[⁂](http://s/runs/r?at=t)\n<!-- agentgraph run=r -->')).toBe('Fixed it.');
    expect(removeRunLink('Fixed it.\n\n⁂\n<!-- agentgraph run=r -->')).toBe('Fixed it.');
    expect(removeRunLink('Stacks on #4 [⁂](http://s/runs/r?at=t)\n<!-- agentgraph run=r -->')).toBe('Stacks on #4');
    expect(removeRunLink('Fixed it. ⁂\n<!-- agentgraph run=r -->')).toBe('Fixed it.');
  });
});

describe('the agent context', () => {
  it('keeps a bot comment and shrinks older entries past its size cap', () => {
    const said = (actor: string, body: string, at: string) => ({
      ...spoke(actor),
      at,
      comment: { id: at, author: actor, body, at },
    });
    const long = `${'a'.repeat(200)}\n${'b'.repeat(30_000)}`;
    const text = formatContext({
      issue: {
        ...issue,
        events: [
          said('maintainer', long, '2026-10-22T10:01:00Z'),
          said('bot[bot]', 'Done.\n\nRun: http://studio:5492/runs/issue-7', '2026-10-22T10:02:00Z'),
          said('maintainer', 'Thanks', '2026-10-22T10:03:00Z'),
        ],
      },
    });
    expect(text).toContain('Done.');
    expect(text).not.toContain('b'.repeat(10));
    expect(text).toContain(`${'a'.repeat(100)}`);
    expect(text).toContain('Thanks');
  });

  it('leaves out of the timeline what the request already shows', () => {
    const said = (body: string, at: string) => ({
      ...spoke('maintainer'),
      at,
      comment: { id: at, author: 'maintainer', body, at },
    });
    const request = said('/agent rename the helper', '2026-10-22T10:01:00Z');
    const text = formatContext({ issue: { ...issue, events: [request, said('Thanks', '2026-10-22T10:03:00Z')] } }, [
      request,
    ]);
    expect(text).not.toContain('rename the helper');
    expect(text).toContain('Thanks');
  });

  it('formats aside remarks from the queued calls', () => {
    const source = { origin: 'folder', actor: 'morgan', trusted: true };
    const remark = { id: 'k1', verb: 'answer', input: { text: 'rename it', comment: 'c1' }, at: run.started, source };
    const { header } = formatSubjectContext(
      {
        read: { issue: { ...issue, events: [] } },
        remarks: [
          { ...remark, issue: 7 },
          { ...remark, id: 'k2', verb: 'stop', input: { why: 'enough' } },
        ],
        aside: { open: false, step: 'review' },
      },
      '7'
    );
    expect(header?.split('\n\n').slice(1, 3)).toEqual(['id 7:c1, @morgan: rename it', 'id 0:k2, @morgan: enough']);
  });
});

describe('status labels', () => {
  it('default to agent:<status> and drop the other statuses', () => {
    expect(makeStatusLabel('done')).toEqual({
      kind: 'label',
      add: ['agent:done'],
      remove: ['agent:working', 'agent:needs-review', 'agent:needs-answer', 'agent:stopped'],
    });
  });
});
