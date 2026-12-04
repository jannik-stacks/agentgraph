import { comments } from '../examples/plugins/comments.ts';
import { defaults } from '../src/plugins/defaults.ts';
import { eyes } from '../src/plugins/index.ts';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { syncIssue } from '../src/run/sync.ts';
import { makePlugin, readPlugins } from '../src/plugin.ts';
import { Store } from '../src/store.ts';
import { Sandbox } from '../src/sandbox.ts';
import { reply, start } from './fixtures.ts';
import { git, issuePath, tmp, writeIssueAt, writePlugin, makeIssueSubject } from './kit.ts';
import { world, services, say, comment, closing, makeTestEvent, readTrace, syncWithStarts } from './world.ts';
import { merging, waiting } from './tick-fixtures.ts';

const issue = merging.workflows.issue;
const hears = (on: Partial<(typeof issue)['on']>) => ({
  ...merging,
  workflows: { issue: { ...issue, on: { ...issue.on, ...on } } },
});
const all = hears({ comment: 'answer' });
const at = (s: number) => `2026-10-16T00:00:0${s}.000Z`;
const open = () => {
  const where = world();
  git(join(where.root, 'seed'), 'push', '-q', where.origin, 'main:agentgraph/7');
  return where;
};

describe('syncIssue on the on: map of a workflow', () => {
  it('wakes a run at merge once on trusted comments without /agent, but not on bot or outsider ones', async () => {
    const where = open();
    say(where, comment(8, 'agentgraph[bot]', false, 'Pushed the fix.', at(3)));
    say(where, comment(8, 'mallory', false, 'rewrite everything', at(4)));
    say(where, comment(8, 'morgan', true, 'rename hello to greet', at(5)));
    say(where, comment(8, 'morgan', true, 'and keep the tests', at(6)));
    const { specs, run } = services(where, [[start('f'), reply()]]);
    const touched = await run(Effect.andThen(waiting(where), syncIssue(all, { issue: 7 })));
    expect(touched.map(r => [r.id, r.step, r.status])).toEqual([['run-7', 'merge', 'waiting']]);
    expect(specs).toHaveLength(1);
    expect(specs[0]!.prompt).toContain('rename hello to greet');
    expect(specs[0]!.prompt).toContain('and keep the tests');
    expect(specs[0]!.prompt).toContain('propose an empty list');
    expect(specs[0]!.prompt).not.toContain('rewrite everything');
    expect(await syncWithStarts(where, run, all, { issue: 7 })).toEqual([]);
    expect(specs).toHaveLength(1);
  });

  const catchUps = (where: ReturnType<typeof world>) =>
    readTrace(where.data, 'run-7').filter(t => JSON.stringify(t).includes('Catch-up failed')).length;
  const stored = (run: ReturnType<typeof services>['run']) => run(Effect.flatMap(Store, s => s.get('run-7')));

  it('retries a failing catch-up once, then waits until the base, branch or graph moves', async () => {
    const where = open();
    const { run } = services(where, []);
    await run(Effect.andThen(waiting(where), syncIssue(merging, { issue: 7 })));
    expect((await stored(run))?.blocked).toMatchObject({ graph: merging.sha, retry: true });
    await syncWithStarts(where, run, merging, { issue: 7 });
    await syncWithStarts(where, run, merging, { issue: 7 });
    expect(catchUps(where)).toBe(2);
    const after = await stored(run);
    expect(after).toMatchObject({ status: 'waiting', blocked: { graph: merging.sha } });
    expect(after?.blocked?.retry).toBeUndefined();
    expect(after?.retried).toBeUndefined();
  });

  it('tries a branch pushed during a failing catch-up retry', async () => {
    const where = open();
    const { run } = services(where, []);
    await run(Effect.andThen(waiting(where), syncIssue(merging, { issue: 7 })));
    const seed = join(where.root, 'seed');
    let pushed = false;
    const pushing = Effect.updateService(syncIssue(merging, { issue: 7 }), Sandbox, sandbox => ({
      ...sandbox,
      checkout: (...a: Parameters<typeof sandbox.checkout>) =>
        Effect.andThen(
          Effect.sync(() => {
            if (pushed) return;
            pushed = true;
            writeFileSync(join(seed, 'pushed.txt'), 'pushed\n');
            git(seed, 'add', '-A');
            git(seed, 'commit', '-qm', 'Pushed');
            git(seed, 'push', '-q', where.origin, 'HEAD:agentgraph/7');
          }),
          sandbox.checkout(...a)
        ),
    }));
    await run(pushing);
    expect(catchUps(where)).toBe(2);
    await syncWithStarts(where, run, merging, { issue: 7 });
    expect(catchUps(where)).toBe(3);
  });

  it('keeps the retry of an aside after a failed catch-up', async () => {
    const where = open();
    const { run } = services(where, []);
    await run(Effect.andThen(waiting(where), syncIssue(merging, { issue: 7 })));
    expect(catchUps(where)).toBe(1);
    say(where, comment(8, 'morgan', true, '/agent why the greeting?', at(5)));
    await syncWithStarts(where, run, merging, { issue: 7 });
    const after = await stored(run);
    expect(after).toMatchObject({ status: 'waiting', retried: true });
    expect(after?.waiting).toBeUndefined();
  });

  it('keeps the retry of a catch-up after a failed aside', async () => {
    const where = open();
    say(where, comment(8, 'morgan', true, '/agent why the greeting?', at(5)));
    const { run } = services(where, []);
    await run(Effect.andThen(waiting(where), syncIssue(merging, { issue: 7 })));
    expect(await stored(run)).toMatchObject({ retried: true, blocked: { retry: true } });
    const answered = services(where, [[start('f'), reply({ kind: 'comment', body: 'For the example.' })]]);
    await syncWithStarts(where, answered.run, merging, { issue: 7 });
    expect(catchUps(where)).toBe(2);
  });

  it.each([
    ['answers it in an aside', {}, 1],
    ['leaves it as context', { comment: 'none' as const }, 0],
  ])('%s on an unmarked comment when on is %o', async (_, on, sessions) => {
    const where = open();
    say(where, comment(8, 'morgan', true, 'rename hello to greet', at(5)));
    const { specs, run } = services(where, [[start('f'), reply()]]);
    await run(Effect.andThen(waiting(where), syncIssue(hears(on), { issue: 7 })));
    expect(specs).toHaveLength(sessions);
  });

  it('answers a changes-requested review with its line comments when the workflow says so', async () => {
    const where = open();
    const line = { ...comment(8, 'morgan', true, 'rename this', at(4)) };
    say(where, { ...line, comment: { ...line.comment!, path: 'hello.txt', line: 1 } });
    say(
      where,
      makeTestEvent({ issue: 8, kind: 'changes_requested', actor: 'morgan', trusted: true, at: at(5), id: 'r1' })
    );
    const { specs, run } = services(where, [[start('f'), reply()]]);
    await run(waiting(where));
    await syncWithStarts(where, run, hears({ changes_requested: 'answer' }), { issue: 7 });
    expect(specs).toHaveLength(1);
    expect(specs[0]!.prompt).toContain('hello.txt:1');
    expect(specs[0]!.prompt).toContain('changes requested');
    expect(await run(Effect.flatMap(Store, s => s.get('run-7')))).toMatchObject({ step: 'merge' });
    expect(readTrace(where.data, 'run-7').find(t => 'outcome' in t)).toMatchObject({ outcome: { kind: 'answer' } });
  });

  it('answers an unmarked comment in an aside of the live work run instead of starting the router, and nowhere else', async () => {
    const where = open();
    writeIssueAt(
      issuePath(where.tracker, 9),
      '---\ntitle: Other\nstate: open\nauthor: morgan\nlabels: []\n---\n\nOther.\n'
    );
    const step = { ...issue.steps[0]!, does: { agent: 'router' }, checks: [] };
    const router = { ...issue, name: 'router', on: { issue_comment: {} }, steps: [step] };
    const kit = {
      ...merging,
      workflows: { issue: { ...issue, on: { issues: { label: 'ready' }, comment: 'answer' as const } }, router },
      agents: { ...merging.agents, router: { ...merging.agents.implementor!, returns: ['tell' as const] } },
    };
    say(where, comment(8, 'morgan', true, 'thanks, looks good', at(5)));
    say(where, comment(9, 'morgan', true, 'unrelated note', at(5)));
    const { specs, run } = services(where, [[start('r'), reply()]]);
    await run(waiting(where));
    const touched = await syncWithStarts(where, run, kit);
    expect(touched.map(r => [r.id, r.workflow])).toEqual([['run-7', 'issue']]);
    expect(specs).toHaveLength(1);
    expect(specs[0]!.prompt).toContain('thanks, looks good');
    expect(specs[0]!.prompt).toContain('A person said this on #7');
    expect(await run(Effect.flatMap(Store, s => s.list({ subject: makeIssueSubject(9) })))).toEqual([]);
    expect(await run(Effect.flatMap(Store, s => s.get('run-7')))).toMatchObject({ step: 'merge', status: 'waiting' });
  });
});

const importPlugins = (files: Record<string, string>) =>
  Promise.all(Object.entries(files).map(([name, text]) => writePlugin(name, text)));

describe('syncIssue with on.delivery hooks', () => {
  const plugin = (name: string, delivery: string) => `
import { appendFileSync } from 'node:fs';
import { Schema } from 'effect';
import { makePlugin } from '@jannik-stacks/agi/plugins';
const settings = Schema.Struct({ log: Schema.String });
export default makePlugin<typeof settings.Type>({
  name: '${name}',
  settingsSchema: settings,
  on: {
    delivery: ({ run, events }, { settings, meta, subject }) => {
      appendFileSync(settings.log, JSON.stringify(['${name}', run, subject.id, events.map(e => e.comment?.body ?? e.kind)]) + '\\n');
      ${delivery}
    },
  },
});
`;

  const tally = (name: string) =>
    plugin(
      name,
      'return { meta: { delivered: [...(meta.read()?.delivered ?? []), ...events.map(e => e.comment?.body ?? e.kind)] } };'
    );

  const deliverTwice = async (files: Record<string, string>, shipped = [comments(), defaults(), eyes()]) => {
    const dir = tmp('delivery-plugins');
    const log = join(dir, 'log');
    const registry = await readPlugins(
      [...shipped, ...(await importPlugins(files))],
      Object.fromEntries(Object.keys(files).map(name => [name, { log }]))
    );
    const graph = { ...all, dir, registry };
    const where = open();
    say(where, comment(8, 'morgan', true, 'rename hello', at(5)));
    const { run } = services(where, [[start('f'), reply()]]);
    await run(Effect.andThen(waiting(where), syncIssue(graph, { issue: 7 })));
    say(where, closing(8, at(6)));
    await syncWithStarts(where, run, graph, { issue: 7 });
    const saved = await run(Effect.flatMap(Store, s => s.get('run-7')));
    const reactions = issuePath(where.tracker, 8, 'reactions');
    return {
      registry,
      lines: readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .map(l => JSON.parse(l)),
      status: saved?.status,
      meta: saved?.meta,
      reactions: existsSync(reactions) ? readFileSync(reactions, 'utf8') : '',
    };
  };

  it('hands each consumed event to every plugin in order, keeps their meta, and goes on past a failing hook', async () => {
    const { lines, status, meta } = await deliverTwice({
      broken: plugin('broken', "throw new Error('down');"),
      tally: tally('tally'),
    });
    expect(lines).toEqual([
      ['broken', 'run-7', '7', ['rename hello']],
      ['tally', 'run-7', '7', ['rename hello']],
      ['broken', 'run-7', '7', ['closed']],
      ['tally', 'run-7', '7', ['closed']],
    ]);
    expect([status, meta]).toEqual([
      'stopped',
      {
        tally: { delivered: ['rename hello', 'closed'] },
        eyes: { reactions: [{ issue: 8, comment: at(5) }] },
      },
    ]);
  });

  it('stores the meta of a plugin whose name has a hyphen', async () => {
    const { meta } = await deliverTwice({ 'my-plugin': tally('my-plugin') });
    expect(meta?.['my-plugin']).toEqual({ delivered: ['rename hello', 'closed'] });
  });

  it('puts no 👀 without eyes in the list and keeps the shipped triggers and everything else', async () => {
    const on = await deliverTwice({ tally: tally('tally') });
    const off = await deliverTwice({ tally: tally('tally') }, [comments(), defaults()]);
    expect([on.reactions !== '', off.reactions]).toEqual([true, '']);
    expect(off.registry.hooks.map(h => h.plugin)).toEqual(['tally']);
    expect(Object.keys(off.registry.triggers)).toEqual(Object.keys(on.registry.triggers));
    expect([off.lines, off.status, off.meta]).toEqual([on.lines, on.status, { tally: on.meta?.tally }]);
  });

  it('puts 👀 once on a plain review reply next to a waiting run', async () => {
    const calls: number[] = [];
    const count = makePlugin({
      name: 'count',
      on: { delivery: async ({ events }) => void calls.push(events.length) },
    });
    const registry = await readPlugins([defaults(), eyes(), count]);
    const graph = { ...merging, dir: tmp('retro-eyes'), registry };
    const where = open();
    const m = comment(8, 'morgan', true, 'why this name?', at(5));
    say(where, { ...m, comment: { ...m.comment!, id: 'r5', path: 'hello.txt', line: 1, under: 'r1' } });
    const { run } = services(where, [[start('f'), reply()]]);
    await run(Effect.andThen(waiting(where), syncIssue(graph, { issue: 7 })));
    const runs = await run(Effect.flatMap(Store, s => s.list()));
    expect([
      readFileSync(issuePath(where.tracker, 8, 'reactions'), 'utf8'),
      runs.find(r => r.workflow === 'issue')?.meta,
    ]).toEqual(['eyes r5\n', { eyes: { reactions: [{ issue: 8, comment: 'r5', review: true }] } }]);
    const reacted = runs.flatMap(r =>
      readTrace(where.data, r.id).filter(t => 'applied' in t && t.applied.proposal.kind === 'react')
    );
    expect([reacted.length, calls]).toEqual([1, [1]]);
  });
});
