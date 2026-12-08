import { makeFolderLayer } from '../examples/plugins/trackers/folder.ts';
import { appendFileSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import type { CliHost } from '../src/plugin.ts';
import type { Proposal } from '../src/plugins/proposal.ts';
import { getServed } from '../src/run/served.ts';

import { verbs, writeTriggeringIssue } from '../examples/plugins/trackers/folder-cli.ts';
import { harnesses, reply, start, wrote, makeCliCall, makeTell, loadShippedGraph } from './fixtures.ts';
import { git, issuePath, writeIssueAt } from './kit.ts';

import { makeTrackerWorld as world } from './tracker-cli-fixtures.ts';
import { type SessionEvent } from '../src/schemas.ts';
const sandboxGraph = join(import.meta.dirname, '..', 'examples', 'sandbox');

const seedPull = async (w: ReturnType<typeof world>) => {
  await w.tracker('init', w.seed);
  await w.tracker('issue', 'Existing');
  await w.tracker('issue', 'Change');
  git(w.seed, 'push', '-q', w.origin, 'HEAD:refs/heads/agentgraph/1');
  writeIssueAt(
    issuePath(w.dir, 2, 'pull.json'),
    JSON.stringify({ branch: 'agentgraph/1', base: 'main', head: git(w.seed, 'rev-parse', 'HEAD') })
  );
  await w.tracker('comment', '2', 'baseline');
};

describe('the human verbs on a tracker folder', () => {
  it.each([
    ['open', ['New issue'], {}, 'Nothing was filed.'],
    ['say', ['1', 'Hello'], { label: ['extra'] }, 'Nothing was posted.'],
    ['say', ['2', 'Hello'], { line: ['hello.txt:1'] }, 'Nothing was posted.'],
    ['review', ['2', 'changes', 'Revise'], {}, 'Nothing was posted.'],
  ])('refuses %s before source writes when preparation fails', async (verb, args, flags, message) => {
    const w = world();
    const other = world();
    await seedPull(w);
    await seedPull(other);
    const before = [await w.tracker('show', '1'), await other.tracker('show', '1')];
    const listings = [await w.tracker('show'), await other.tracker('show')];
    const timelines = [w, other].map(v => readFileSync(issuePath(v.dir, 2, 'events.jsonl'), 'utf8'));
    const prepare = vi.fn(async () => {
      throw new Error('provider unavailable');
    });
    const drive = vi.fn(async () => {});
    const host: CliHost = {
      instance: { data: w.data, dir: w.root, checkout: w.seed, owner: 'morgan' },
      layer: trust => makeFolderLayer(w.dir, 'morgan', trust),
      sync: async () => {},
      prepare,
      drive,
      report: async () => {},
      fail: message => {
        throw new Error(message);
      },
    };
    await expect(verbs[verb]!.run({ args, flags }, host)).rejects.toThrow('provider unavailable');
    expect(prepare).toHaveBeenCalledWith(message);
    expect(drive).not.toHaveBeenCalled();
    expect([await w.tracker('show', '1'), await other.tracker('show', '1')]).toEqual(before);
    expect([w, other].map(v => readFileSync(issuePath(v.dir, 2, 'events.jsonl'), 'utf8'))).toEqual(timelines);
    expect([await w.tracker('show'), await other.tracker('show')]).toEqual(listings);
  });

  it.each([0, 1])('approves on the selected tracker after sync without preparing or driving', async selected => {
    const w = world();
    const other = world();
    await seedPull(w);
    await seedPull(other);
    const target = [w, other][selected]!;
    const untouched = [other, w][selected]!;
    const before = readFileSync(issuePath(untouched.dir, 2, 'events.jsonl'), 'utf8');
    const sync = vi.fn(async () => {
      expect(readFileSync(issuePath(target.dir, 2, 'events.jsonl'), 'utf8')).not.toContain('"approved"');
    });
    const prepare = vi.fn(async () => {
      throw new Error('provider unavailable');
    });
    const drive = vi.fn(async () => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const host: CliHost = {
      instance: { data: target.data, dir: target.root, checkout: target.seed, owner: 'morgan' },
      layer: trust => makeFolderLayer(target.dir, 'morgan', trust),
      sync,
      prepare,
      drive,
      report: async () => {},
      fail: message => {
        throw new Error(message);
      },
    };
    await verbs.review!.run({ args: ['2', 'approve', 'Looks good'], flags: {} }, host);
    expect(sync).toHaveBeenCalledOnce();
    expect(prepare).not.toHaveBeenCalled();
    expect(drive).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith('approved #2');
    const events = readFileSync(issuePath(target.dir, 2, 'events.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
    expect(events.at(-1)).toMatchObject({ kind: 'approved', comment: { body: 'Looks good' } });
    expect(readFileSync(issuePath(untouched.dir, 2, 'events.jsonl'), 'utf8')).toBe(before);
    log.mockRestore();
  });

  it('files an issue, runs it to a pull request, sends it back from the pull request, and merges', async () => {
    const w = world();
    await w.tracker('init', w.seed);
    writeFileSync(join(w.root, 'body.md'), 'Add hello.txt.\n');
    expect(await w.tracker('issue', 'Add a greeting', '--body', join(w.root, 'body.md'))).toBe('#1');
    await w.tracker('label', '1', 'agent:ready');

    const push = (message: string): Proposal => ({ kind: 'push', branch: 'agentgraph/1', message });
    const pull: Proposal = {
      kind: 'pull_request',
      branch: 'agentgraph/1',
      base: 'main',
      title: 'Add hello',
      body: 'Adds hello.txt.',
    };
    const first = await w.run([
      [start('i'), wrote('hello.txt', 'hello\n'), reply(push('feat: add hello'), pull)],
      [start('r'), reply({ kind: 'comment', body: 'Looks right.' })],
    ]);
    expect(w.seen[0]!.trackerDir).toBe(w.dir);
    expect(first.map(r => [r.step, r.status])).toEqual([['merge', 'waiting']]);
    expect(readFileSync(issuePath(w.dir, 2, 'diff.patch'), 'utf8')).toContain('+hello');
    expect(await w.tracker('show')).toBe(
      '#1 open Add a greeting [agent:ready]\n#2 open Add hello (agentgraph/1 into main)'
    );

    await w.tracker('comment', '2', '/agent say hello world');
    const routed = await w.run([[start('o'), reply(makeTell(1, 'say hello world'))]]);
    expect(routed.map(r => [r.workflow, r.status])).toEqual([['router', 'done']]);
    const second = await w.run([
      [start('i'), wrote('hello.txt', 'hello world\n'), reply(push('fix: say hello world'))],
      [start('r'), reply({ kind: 'comment', body: 'Looks right.' })],
    ]);
    expect(second.map(r => [r.step, r.status])).toEqual([['merge', 'waiting']]);
    expect(await w.tracker('show', '2')).toContain('+hello world');

    expect(await w.tracker('merge', '2')).toMatch(/^main at [0-9a-f]{40}$/);
    expect(git(w.origin, 'show', 'main:hello.txt')).toBe('hello world');
    expect(await w.tracker('show')).toBe(
      '#1 closed Add a greeting [agent:ready]\n#2 merged Add hello (agentgraph/1 into main)'
    );
    const last = await w.run([]);
    expect(last.map(r => [r.subject?.id, r.step, r.status])).toEqual([['1', 'merge', 'done']]);
    expect(await w.tracker('show')).toBe(
      '#1 closed Add a greeting [agent:ready]\n#2 merged Add hello (agentgraph/1 into main)'
    );
  });

  it('starts a run on a dropped issue file once, and reads one without frontmatter', async () => {
    const w = world();
    await w.tracker('init', w.seed);
    writeIssueAt(issuePath(w.dir, 1), '# Fix the typo\n\nIn the readme.\n');
    writeIssueAt(
      issuePath(w.dir, 2),
      '---\ntitle: Add a greeting\nauthor: morgan\nlabels: [agent:ready]\n---\n\nAdd hello.txt.\n'
    );
    expect(await w.tracker('show')).toBe('#1 open Fix the typo\n#2 open Add a greeting [agent:ready]');
    expect(await w.tracker('show', '2')).toMatch(/morgan label agent:ready/);
    const pull: Proposal = {
      kind: 'pull_request',
      branch: 'agentgraph/2',
      base: 'main',
      title: 'Add hello',
      body: 'Adds it.',
    };
    const first = await w.run([
      [
        start('i'),
        wrote('hello.txt', 'hello\n'),
        reply({ kind: 'push', branch: 'agentgraph/2', message: 'feat: add hello' }, pull),
      ],
      [start('r'), reply({ kind: 'comment', body: 'Looks right.' })],
    ]);
    expect(first.map(r => [r.subject?.id, r.step, r.status])).toEqual([['2', 'merge', 'waiting']]);
    expect(await w.tracker('show', '3')).toContain('+hello');
    expect(await w.run([])).toEqual([]);
    expect(readdirSync(w.data).filter(d => d.startsWith('issue-'))).toHaveLength(1);
    await w.tracker('close', '1');
    expect(await w.tracker('show')).toMatch(/^#1 closed Fix the typo\n/);
    expect(await w.tracker('show', '1')).toContain('In the readme.');
  });

  it('reads a CRLF issue file and skips a torn last timeline line', async () => {
    const w = world();
    writeIssueAt(issuePath(w.dir, 1), '---\r\ntitle: Fix\r\nauthor: morgan\r\n---\r\n\r\nIn the readme.\r\n');
    await w.tracker('comment', '1', 'first');
    appendFileSync(issuePath(w.dir, 1, 'events.jsonl'), '{"issue":1,"kind":"comm');
    expect(await w.tracker('show')).toBe('#1 open Fix');
    expect(await w.tracker('show', '1')).toContain('first');
  });

  it('goes from text to a run to a diff with no GitHub', async () => {
    const w = world();
    await w.tracker('init', w.seed);
    const graph = await Effect.runPromise(loadShippedGraph(sandboxGraph, harnesses));
    await expect(
      writeTriggeringIssue(graph, makeFolderLayer(w.dir, 'morgan'), 'Add a greeting', 'morgan', 'router')
    ).rejects.toThrow('name one workflow with a label: --workflow <name>');
    await expect(
      writeTriggeringIssue(graph, makeFolderLayer(w.dir, 'morgan'), 'Add a greeting', 'morgan')
    ).rejects.toThrow('issue|triage');
    await expect(
      writeTriggeringIssue(graph, makeFolderLayer(w.dir, 'morgan'), 'Add a greeting', 'x[bot]', 'issue')
    ).rejects.toThrow('x[bot] may not');
    await expect(
      writeTriggeringIssue(
        { ...graph, trust: ['ann'] },
        makeFolderLayer(w.dir, 'morgan'),
        'Add a greeting',
        'morgan',
        'issue'
      )
    ).rejects.toThrow('morgan may not');
    expect(
      await writeTriggeringIssue(
        graph,
        makeFolderLayer(w.dir, 'morgan'),
        'Add a greeting\n\nAdd hello.txt.',
        'morgan',
        'issue'
      )
    ).toBe(1);
    expect(await w.tracker('show', '1')).toMatch(
      /^#1 open Add a greeting by morgan \[agent:ready\]\n\nAdd hello.txt.\n/
    );
    const pull: Proposal = {
      kind: 'pull_request',
      branch: 'agentgraph/1',
      base: 'main',
      title: 'Add hello',
      body: 'Adds it.',
    };
    const runs = await w.run(
      [
        [
          start('i'),
          wrote('hello.txt', 'hello\n'),
          reply({ kind: 'push', branch: 'agentgraph/1', message: 'feat: add hello' }, pull),
        ],
        [start('r'), reply({ kind: 'comment', body: 'Looks right.' })],
      ],
      1,
      undefined,
      0,
      true
    );
    expect(runs.map(r => [r.workflow, r.step, r.status])).toEqual([['issue', 'merge', 'waiting']]);
    expect(await w.tracker('show', '2')).toContain('+hello');
    expect(await w.tracker('show', '1')).toMatch(/\n\nAdd hello\.txt\.\n\n\S+ morgan label agent:ready$/);
  });

  it('sends a pull request back with the line comments posted just before the review in its reason', async () => {
    const w = world();
    await w.tracker('init', w.seed);
    await w.tracker('issue', 'Add a greeting');
    await w.tracker('label', '1', 'agent:ready');
    const push = (message: string): Proposal => ({ kind: 'push', branch: 'agentgraph/1', message });
    const pull: Proposal = {
      kind: 'pull_request',
      branch: 'agentgraph/1',
      base: 'main',
      title: 'Add hello',
      body: 'Adds it.',
    };
    const [waiting] = await w.run([
      [start('i'), wrote('hello.txt', 'hello\n'), reply(push('feat: add hello'), pull)],
      [start('r'), reply({ kind: 'comment', body: 'Looks right.' })],
    ]);
    await w.tracker('comment', '2', 'say hello world', '--line', 'hello.txt:1');
    await w.tracker('review', '2', 'changes', 'see the line note');
    await w.run([
      [start('i'), wrote('hello.txt', 'hello world\n'), reply(push('fix: say hello world'))],
      [start('r'), reply({ kind: 'comment', body: 'Looks right.' })],
    ]);
    const backs = readFileSync(join(w.data, waiting!.id, 'trace.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(l => JSON.parse(l) as { outcome?: { kind: string; why?: string } })
      .flatMap(l => (l.outcome?.kind === 'back' ? [l.outcome.why] : []));
    expect(backs).toEqual([expect.stringMatching(/^see the line note\nhello.txt:1, id \S+: say hello world$/)]);
  });

  it('runs a stacked issue on the pull request of the one it stacks on', async () => {
    const w = world();
    await w.tracker('init', w.seed);
    await w.tracker('issue', 'Add a greeting');
    writeFileSync(join(w.root, 'body.md'), 'Add bye.txt.\n\nStacks on #1\n');
    await w.tracker('issue', 'Say bye', '--body', join(w.root, 'body.md'));
    await w.tracker('label', '1', 'agent:ready');
    await w.tracker('label', '2', 'agent:ready');
    const turn = (n: number, file: string): SessionEvent[][] => [
      [
        start(`i${n}`),
        wrote(file, `${file}\n`),
        reply(
          { kind: 'push', branch: `agentgraph/${n}`, message: `feat: add ${file}` },
          { kind: 'pull_request', branch: `agentgraph/${n}`, base: 'main', title: `Add ${file}`, body: `Adds ${file}.` }
        ),
      ],
      [start(`r${n}`), reply({ kind: 'comment', body: 'Looks right.' })],
    ];
    await w.run([...turn(1, 'hello.txt'), ...turn(2, 'bye.txt')]);
    expect(await w.tracker('show')).toContain('#3 open Add hello.txt (agentgraph/1 into main)');
    expect(await w.tracker('show')).toContain('#4 open Add bye.txt (agentgraph/2 into agentgraph/1)');

    await w.tracker('merge', '3');
    expect(await w.tracker('show')).toContain('#4 open Add bye.txt (agentgraph/2 into main)');
    await w.tracker('merge', '4');
    expect(git(w.origin, 'show', 'main:bye.txt')).toBe('bye.txt');
    expect(existsSync(issuePath(w.dir, 2))).toBe(true);
  });

  it('starts the router on a bare mention, stops a waiting run when the issue closes, and starts nothing on a stop comment', async () => {
    const w = world();
    await w.tracker('init', w.seed);
    await w.tracker('issue', 'Add a greeting');
    await w.tracker('comment', '1', '/agent:stop');
    expect(await w.run([])).toEqual([]);

    await w.tracker('comment', '1', '/agent');
    const asked = await w.run([[start('a'), reply({ kind: 'ask', question: 'Hello or hi?' })]]);
    expect(asked.map(r => [r.step, r.status])).toEqual([['router', 'waiting']]);

    await w.tracker('close', '1');
    const stopped = await w.run([]);
    expect(stopped.map(r => [r.step, r.status, r.reason])).toEqual([['router', 'stopped', 'closed']]);
  });

  it.each([0, 1])('routes say without a reply target with %i checkout failures', async failures => {
    const w = world();
    await w.tracker('init', w.seed);
    await w.tracker('issue', 'Add a greeting');
    await w.tracker('label', '1', 'agent:ready');
    const [waiting] = await w.run([
      [
        start('i'),
        wrote('hello.txt', 'hello\n'),
        reply(
          { kind: 'push', branch: 'agentgraph/1', message: 'feat: hello' },
          { kind: 'pull_request', branch: 'agentgraph/1', base: 'main', title: 'Hello', body: 'Hello' }
        ),
      ],
      [start('r'), reply({ kind: 'comment', body: 'Looks right.' })],
    ]);
    await w.tracker('comment', '2', 'This line?', '--line', 'hello.txt:1');
    const routed = await w.run(
      [
        ...(failures ? [] : [[start('aside'), reply({ kind: 'comment', body: 'It is.' })]]),
        [start('cli-router'), reply({ kind: 'comment', body: 'Answer in thread.' }, makeTell(1, 'Please revise it'))],
      ],
      2,
      makeCliCall('answer', { issue: 2, input: { text: 'Please explain this line' } }),
      failures
    );
    const router = routed.find(r => r.workflow === 'router')!;
    expect(router.status).toBe('done');
    const trace = readFileSync(join(w.data, router.id, 'trace.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map(l => JSON.parse(l));
    expect(trace.some(t => t.call?.source.origin === 'cli')).toBe(true);
    expect(trace.find(t => t.prompt)!.prompt.prompt).toContain('hello.txt:1');
    expect(trace.some(t => t.prompt?.prompt.includes('Please explain this line'))).toBe(true);
    const timeline = readFileSync(issuePath(w.dir, 2, 'events.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map(l => JSON.parse(l));
    expect(timeline.some(m => m.comment?.body.includes('Answer in thread.') && m.comment.under === undefined)).toBe(
      true
    );
    expect(readFileSync(join(w.data, waiting!.id, 'trace.jsonl'), 'utf8')).toContain('"text":"Please revise it"');
  });

  it('reads its own tracker on a second drive of the same instance name after the first one is gone', async () => {
    const drive = async () => {
      const w = world();
      await w.tracker('init', w.seed);
      writeFileSync(join(w.root, 'body.md'), 'Add hello.txt.\n');
      await w.tracker('issue', 'Add a greeting', '--body', join(w.root, 'body.md'));
      await w.tracker('label', '1', 'agent:ready');
      const push: Proposal = { kind: 'push', branch: 'agentgraph/1', message: 'feat: add hello' };
      const pull: Proposal = {
        kind: 'pull_request',
        branch: 'agentgraph/1',
        base: 'main',
        title: 'Add hello',
        body: 'Adds hello.txt.',
      };
      const runs = await w.run([
        [start('i'), wrote('hello.txt', 'hello\n'), reply(push, pull)],
        [start('r'), reply({ kind: 'comment', body: 'Looks right.' })],
      ]);
      expect(getServed().filter(i => i.name === 'seed')).toEqual([]);
      return { w, runs };
    };
    const first = await drive();
    rmSync(first.w.root, { recursive: true, force: true });
    const { w, runs } = await drive();
    expect(runs.map(r => [r.step, r.status])).toEqual([['merge', 'waiting']]);
    expect(await w.tracker('show')).toBe(
      '#1 open Add a greeting [agent:ready]\n#2 open Add hello (agentgraph/1 into main)'
    );
  });
});
