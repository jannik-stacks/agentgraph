import { readFileSync } from 'node:fs';
import { Effect } from 'effect';
import { startArchivedRuns } from '../src/run/archive.ts';
import { Store } from '../src/store.ts';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { begin, transition, type Step } from '../src/workflow.ts';
import { makeTestGraph, reply, start, wrote } from './fixtures.ts';
import { git, issuePath, makeIssueSubject, writeIssueAt } from './kit.ts';
import { syncIssue } from '../src/run/sync.ts';
import { check, comment, driveStored, graph, pull, pullRequest, push, say, services, w, world } from './world.ts';
import { merging, parked } from './base-moved-fixtures.ts';
import { merging as waiting } from './tick-fixtures.ts';

const small = makeTestGraph('graph', { types: { run: '! grep -q TODO hello.txt' } });
const flow = small.workflows.issue!;
const at = (s: number) => `2026-10-16T00:00:0${s}.000Z`;
const begun = (more = {}) => ({
  ...begin(flow, { id: 'run-7', subject: makeIssueSubject(7), started: at(1) }),
  ...more,
});
const asks = (id: string) => [start(id), reply({ kind: 'ask', question: 'Which one?' })];
const shown = (where: ReturnType<typeof world>, text: string) => text.replaceAll(where.root, '<root>');
const step = (name: string, more: Partial<Step> = {}): Step =>
  ({ name, does: { agent: 'reviewer' }, checks: [], tries: 1, ...more }) as Step;

describe('prompt text', { timeout: 30_000 }, () => {
  it('asks with the comment that started the run and later ones, and leaves them out of the timeline', async () => {
    const where = world();
    pullRequest(where);
    const inline = (id: string, actor: string, body: string, s: number) => {
      const m = comment(8, actor, !actor.endsWith('[bot]'), body, at(s));
      return {
        ...m,
        id,
        comment: { ...m.comment!, id, path: 'hello.txt', line: 2, ...(id !== 'r0' && { under: 'r0' }) },
      };
    };
    say(where, inline('r0', 'ana', 'why hello?', 0));
    say(where, inline('b1', 'agentgraph[bot]', 'It greets.', 0));
    say(where, inline('r1', 'morgan', '/agent make it hi', 1));
    say(where, comment(7, 'ana', true, 'and the docs too', at(2)));
    say(where, check(8, 'test', 'failure', at(3)));
    const { specs, run } = services(where, [asks('a')]);
    await run(driveStored(flow, begun(), small));
    expect(shown(where, specs[0]!.prompt)).toMatchSnapshot();
  });

  it('resumes a session with the feedback, what is new and the outside lines', async () => {
    const where = world();
    pullRequest(where);
    const { specs, run } = services(where, [
      asks('a'),
      asks('a'),
      [start('a'), reply({ kind: 'comment', body: 'ok' })],
    ]);
    const asked = await run(driveStored(flow, begun(), small));
    say(where, comment(7, 'morgan', true, '/agent hello', '2099-01-01T00:00:01.000Z'));
    say(where, {
      issue: 8,
      kind: 'commit',
      actor: 'ana',
      trusted: false,
      at: '2099-01-01T00:00:02.000Z',
      commit: { sha: 'abcdef123', title: 'Tweak the greeting' },
    });
    const again = await run(driveStored(flow, transition(flow, asked, { kind: 'answer', text: 'hello' }), small));
    pullRequest(where, 'b2');
    say(where, check(8, 'test', 'success', '2099-01-01T00:00:03.000Z'));
    await run(driveStored(flow, transition(flow, again, { kind: 'answer', text: 'go on' }), small));
    expect(specs.slice(1).map(s => shown(where, s.prompt))).toMatchSnapshot();
  });

  it('gives every brief of a fan-out the same context, together and per item', async () => {
    const where = world();
    pullRequest(where);
    const together = {
      ...w,
      steps: [step('a', { reads: [], beside: ['b'] }), step('b', { reads: [], beside: ['a'] }), w.steps.at(-1)!],
    };
    const each = { ...w, steps: [step('a', { each: 'printf "one\\ntwo\\n"' }), w.steps.at(-1)!] };
    const first = services(where, [asks('a'), asks('b')]);
    await first.run(driveStored(together, begin(together, begun()), graph));
    const second = world();
    pullRequest(second);
    const items = services(second, [asks('c'), asks('d')]);
    await items.run(driveStored(each, begin(each, begun()), graph));
    expect([
      ...first.specs.map(s => shown(where, s.prompt)).toSorted(),
      ...items.specs.map(s => shown(second, s.prompt)).toSorted(),
    ]).toMatchSnapshot();
  });

  it('says to answer with comments only when a comment started the run and work is held', async () => {
    const replying = { replyTo: [{ issue: 7, id: at(0) }] };
    const held = world();
    pullRequest(held);
    const one = services(held, [asks('a')]);
    await one.run(driveStored(flow, begun(replying), small));
    const free = world();
    const two = services(free, [asks('b')]);
    await two.run(driveStored(flow, begun(replying), small));
    expect([shown(held, one.specs[0]!.prompt), shown(free, two.specs[0]!.prompt)]).toMatchSnapshot();
  });

  it('lists the open follow-up and graph issues only with the filing grant', async () => {
    const where = world();
    writeIssueAt(
      issuePath(where.tracker, 9),
      '---\ntitle: Tidy the greeting\nstate: open\nauthor: morgan\nlabels: [follow-up]\n---\n\nTidy it.\n\nFound while working on #7\n'
    );
    writeIssueAt(
      issuePath(where.tracker, 10),
      '---\ntitle: Check the docs\nstate: open\nauthor: morgan\nlabels: [graph]\n---\n\nCheck them.\n'
    );
    const { specs, run } = services(where, [asks('a')]);
    await run(driveStored(flow, begun(), small));
    const unfiling = {
      ...small,
      agents: Object.fromEntries(
        Object.entries(small.agents).map(([k, a]) => [k, { ...a, tools: a.tools.filter(t => !t.endsWith('.issue')) }])
      ),
    };
    const other = world();
    const plain = services(other, [asks('b')]);
    await plain.run(driveStored(flow, begun(), unfiling));
    expect([shown(where, specs[0]!.prompt), shown(other, plain.specs[0]!.prompt)]).toMatchSnapshot();
  });

  it('writes the full issue file for a shell step and asks a wait step without a pull request', async () => {
    const where = world();
    pullRequest(where);
    say(where, comment(8, 'ana', true, 'looks fine', at(2)));
    const copy = join(where.root, 'issue.md');
    const shell = {
      ...flow,
      steps: [{ name: 'gate', does: { run: `cp /input/issue.md ${copy}`, tools: [] }, checks: [], tries: 1 }],
    } as typeof flow;
    const { run } = services(where, []);
    await run(driveStored(shell, begin(shell, begun()), small));
    const waits = waiting.workflows.issue;
    const parking = { ...begin(waits, begun()), step: 'merge' };
    const asked = await services(world(), []).run(driveStored(waits, parking, waiting));
    const pulled = world();
    pullRequest(pulled);
    const open = await services(pulled, []).run(driveStored(waits, parking, waiting));
    expect([shown(where, readFileSync(copy, 'utf8')), asked.reason, open.reason]).toMatchSnapshot();
  });

  it('still hands checks the issue context after an attempt', async () => {
    const where = world();
    pullRequest(where);
    say(where, comment(8, 'ana', true, 'mind the edge case', at(2)));
    const copy = join(where.root, 'context.md');
    const copying = {
      ...small,
      checks: { ...small.checks, types: { ...small.checks.types!, run: `cp /input/context.md ${copy}` } },
    };
    const { run } = services(where, [[start('a'), wrote('hello.txt', 'hello\n'), reply(push, pull)]]);
    await run(driveStored(flow, begun(), copying));
    expect(shown(where, readFileSync(copy, 'utf8'))).toMatchSnapshot();
  });

  it('still hands checks the issue context after a base change', async () => {
    const moved = await parked();
    const caught = join(moved.root, 'context.md');
    const mover = join(moved.root, 'mover');
    git(moved.root, 'clone', '-q', moved.origin, mover);
    git(mover, 'commit', '-q', '--allow-empty', '-m', 'upstream');
    git(mover, 'push', '-q', 'origin', 'main');
    const catching = {
      ...graph,
      checks: {
        ...graph.checks,
        copy: { ...graph.checks.types!, name: 'copy', run: `cp /input/context.md ${caught}` },
      },
    };
    await services(moved, []).run(syncIssue(merging({ checks: ['copy'] }, catching)));
    expect(shown(moved, readFileSync(caught, 'utf8'))).toMatchSnapshot();
  });

  it('asks with the start an archived run queued', async () => {
    const where = world();
    const retro = { ...flow, name: 'retro', on: { archived: {} } };
    const g = { ...small, workflows: { ...small.workflows, retro } };
    const { specs, run } = services(where, [asks('a')]);
    const ended = { ...begun(), status: 'done' as const, ended: at(2), archived: at(3), pendingStarts: ['retro'] };
    await run(Effect.flatMap(Store, s => s.put(ended)));
    await run(startArchivedRuns(g, [ended]));
    const [child] = (await run(Effect.flatMap(Store, s => s.list()))).filter(r => r.workflow === 'retro');
    await run(driveStored(retro, child!, g));
    expect(shown(where, specs[0]!.prompt)).toMatchSnapshot();
  });

  it('shows a typed start once on the comment it came from, and a typed answer on the pull request', async () => {
    const where = world();
    pullRequest(where);
    say(where, comment(7, 'ana', true, '/agent add hello', at(1)));
    say(where, comment(8, 'ana', true, 'looks close', at(2)));
    const { specs, run } = services(where, [asks('a')]);
    const source = { origin: 'comments', actor: 'ana', trusted: true };
    const r = begun();
    const calls = [
      { id: 'c1', verb: 'start', workflow: 'issue', issue: 7, at: at(1), input: { comment: at(1) }, source },
      { id: 'c2', verb: 'answer', issue: 7, on: 8, at: at(3), input: { text: 'and the docs' }, source },
    ];
    await run(
      Effect.flatMap(Store, s =>
        Effect.andThen(
          s.put(r),
          s.trace(r.id, ...calls.map(call => ({ at: call.at, step: r.step, call })), {
            at: at(3),
            step: r.step,
            handled: { events: ['c2'] },
          })
        )
      )
    );
    await run(driveStored(flow, r, small));
    expect(shown(where, specs[0]!.prompt)).toMatchSnapshot();
  });
});
