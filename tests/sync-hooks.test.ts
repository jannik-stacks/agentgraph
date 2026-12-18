import { comments } from '../examples/plugins/comments.ts';
import { defaults } from '../src/plugins/defaults.ts';
import { eyes } from '../src/plugins/index.ts';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigProvider, Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { syncIssue } from '../src/run/sync.ts';
import { readHookMoves, readEventOutcome, readIssueWithPull, readRunSpend } from '../src/run/events.ts';
import { type EventHook, makePlugin, readPlugins } from '../src/plugin.ts';
import { Store } from '../src/store.ts';
import { Sandbox } from '../src/sandbox.ts';
import { mention as mentionPlugin } from './fixtures/triggers/mention.ts';
import { reply, start } from './fixtures.ts';
import { git, issuePath, makeTestHookContext, tmp, writeIssueAt, writePlugin, makeIssueSubject } from './kit.ts';
import { world, services, say, comment, closing, makeTestEvent, readTrace } from './world.ts';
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
const readHookLines = (where: ReturnType<typeof world>) =>
  readTrace(where.data, 'run-7').flatMap(t => ('hook' in t ? [t.hook] : []));
const seen = (run: ReturnType<typeof services>['run']) =>
  run(
    Effect.map(
      Effect.flatMap(Store, s => s.get('run-7')),
      r => [r?.status, r?.eventCursor]
    )
  );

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
    expect(await run(syncIssue(all, { issue: 7 }))).toEqual([]);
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
    await run(syncIssue(merging, { issue: 7 }));
    await run(syncIssue(merging, { issue: 7 }));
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
    await run(syncIssue(merging, { issue: 7 }));
    expect(catchUps(where)).toBe(3);
  });

  it('keeps the retry of an aside after a failed catch-up', async () => {
    const where = open();
    const { run } = services(where, []);
    await run(Effect.andThen(waiting(where), syncIssue(merging, { issue: 7 })));
    expect(catchUps(where)).toBe(1);
    say(where, comment(8, 'morgan', true, '/agent why the greeting?', at(5)));
    await run(syncIssue(merging, { issue: 7 }));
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
    await answered.run(syncIssue(merging, { issue: 7 }));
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
    await run(Effect.andThen(waiting(where), syncIssue(hears({ changes_requested: 'answer' }), { issue: 7 })));
    expect(specs).toHaveLength(1);
    expect(specs[0]!.prompt).toContain('hello.txt:1');
    expect(specs[0]!.prompt).toContain('requested changes');
    expect(await run(Effect.flatMap(Store, s => s.get('run-7')))).toMatchObject({ step: 'merge', eventCursor: at(5) });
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
    const touched = await run(syncIssue(kit));
    expect(touched.map(r => [r.id, r.workflow])).toEqual([['run-7', 'issue']]);
    expect(specs).toHaveLength(1);
    expect(specs[0]!.prompt).toContain('thanks, looks good');
    expect(specs[0]!.prompt).toContain('A person said this on #7');
    expect(await run(Effect.flatMap(Store, s => s.list({ subject: makeIssueSubject(9) })))).toEqual([]);
    expect(await run(Effect.flatMap(Store, s => s.get('run-7')))).toMatchObject({ step: 'merge', status: 'waiting' });
  });
});

const source = (name: string, body: string) => `
import { appendFileSync, existsSync } from 'node:fs';
import { Schema } from 'effect';
import { makePlugin } from '@jannik-stacks/agi/plugins';
const settings = Schema.Struct({ log: Schema.String });
export default makePlugin<typeof settings.Type>({
  name: '${name}',
  settingsSchema: settings,
  on: {
    event: ({ event, issue, run, move }, { settings, priceUsd }) => {
      appendFileSync(settings.log, JSON.stringify([event.comment?.body, issue.labels, run.step, move ?? null]) + '\\n');
      ${body}
    },
  },
});
`;
const importPlugins = (files: Record<string, string>) =>
  Promise.all(Object.entries(files).map(([name, text]) => writePlugin(name, text)));

const hooked = async (files: Record<string, string>) => {
  const dir = tmp('hook-plugins');
  const log = join(dir, 'log');
  const loaded = await importPlugins(
    Object.fromEntries(Object.entries(files).map(([name, body]) => [name, source(name, body)]))
  );
  const calls = () =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .map(l => JSON.parse(l))
      : [];
  return {
    graph: {
      ...merging,
      dir,
      registry: await readPlugins(
        [comments(), defaults(), ...loaded],
        Object.fromEntries(Object.keys(files).map(n => [n, { log }]))
      ),
    },
    calls,
    log,
  };
};

describe('syncIssue with an on.event hook', () => {
  it('wakes on the mention plugin, stays on none, and asks it once for each event', async () => {
    const graph = {
      ...merging,
      registry: await readPlugins([comments(), defaults(), mentionPlugin()], { mention: { words: ['@kit-bot'] } }),
    };
    const where = open();
    say(where, comment(8, 'morgan', true, 'thanks all', at(4)));
    const { specs, run } = services(where, [[start('f'), reply()]]);
    await run(Effect.andThen(waiting(where), syncIssue(graph, { issue: 7 })));
    await run(syncIssue(graph, { issue: 7 }));
    expect(specs).toHaveLength(0);
    expect(readHookLines(where)).toEqual([{ event: at(4), plugin: 'mention', move: 'none' }]);
    say(where, comment(8, 'morgan', true, '@kit-bot rename hello to greet', at(5)));
    await run(syncIssue(graph, { issue: 7 }));
    expect(specs).toHaveLength(1);
    expect(specs[0]!.prompt).toContain('rename hello to greet');
    expect(readHookLines(where).map(h => h.move)).toEqual(['none', 'answer']);
  });

  it('gives the hook the labels, the run and what the map does, and counts its spend', async () => {
    const { graph, calls } = await hooked({ priced: "return { move: 'none', why: 'for a person', usd: 0.25 };" });
    const where = open();
    writeIssueAt(
      issuePath(where.tracker, 7),
      '---\ntitle: Hello\nstate: open\nauthor: morgan\nlabels: [quiet]\n---\n\nHi.\n'
    );
    say(where, comment(8, 'morgan', true, 'rename hello', at(5)));
    const { specs, run } = services(where, [[start('f'), reply()]]);
    const withMap = { ...graph, workflows: all.workflows };
    await run(Effect.andThen(waiting(where), syncIssue(withMap, { issue: 7 })));
    await run(syncIssue(withMap, { issue: 7 }));
    expect(specs).toHaveLength(0);
    expect(calls()).toEqual([['rename hello', ['quiet'], 'merge', 'answer']]);
    expect(readHookLines(where)).toEqual([
      { event: at(5), plugin: 'priced', move: 'none', why: 'for a person', usd: 0.25 },
    ]);
    expect(await run(readRunSpend('run-7'))).toEqual({ usd: 0.25, input: 0, output: 0 });
  });

  it.each([
    ['a throw', "if (!existsSync(settings.log + '.up')) throw new Error('down'); return 'answer';"],
    ['an unknown word', "return existsSync(settings.log + '.up') ? 'answer' : 'maybe';"],
    ['a negative usd', "return existsSync(settings.log + '.up') ? 'answer' : { move: 'answer', usd: -5 };"],
  ])('leaves the event untaken on %s and asks again on the next pass', async (_, body) => {
    const { graph, calls, log } = await hooked({ flaky: body });
    const where = open();
    say(where, comment(8, 'morgan', true, 'rename hello', at(5)));
    const { specs, run } = services(where, [[start('f'), reply()]]);
    await run(Effect.andThen(waiting(where), syncIssue(graph, { issue: 7 })));
    expect([specs.length, readHookLines(where), await seen(run)]).toEqual([0, [], ['waiting', undefined]]);
    writeFileSync(`${log}.up`, '');
    await run(syncIssue(graph, { issue: 7 }));
    expect([specs.length, calls().length]).toEqual([1, 2]);
  });

  it('keeps a later comment waiting behind a failed hook, but still hears a stop', async () => {
    const { graph, calls } = await hooked({
      picky: "if (event.comment?.body === 'first') throw new Error('down'); return 'answer';",
    });
    const where = open();
    say(where, comment(8, 'morgan', true, 'first', at(4)));
    say(where, comment(8, 'morgan', true, 'second', at(5)));
    const { specs, run } = services(where, [[start('f'), reply()]]);
    await run(Effect.andThen(waiting(where), syncIssue(graph, { issue: 7 })));
    expect([specs.length, await seen(run)]).toEqual([0, ['waiting', undefined]]);
    expect(calls().map(c => c[0])).toEqual(['first']);
    say(where, closing(8, at(6)));
    await run(syncIssue(graph, { issue: 7 }));
    expect((await seen(run))[0]).toBe('stopped');
  });

  it('keeps the charge of a hook that ran before a failed one, and asks only the failed one again', async () => {
    const { graph, calls, log } = await hooked({
      paid: "return { move: 'none', usd: 0.25 };",
      flaky: "if (!existsSync(settings.log + '.up')) throw new Error('down'); return { move: 'answer', usd: 0.5 };",
    });
    const where = open();
    say(where, comment(8, 'morgan', true, 'rename hello', at(5)));
    const { specs, run } = services(where, [[start('f'), reply()]]);
    await run(Effect.andThen(waiting(where), syncIssue(graph, { issue: 7 })));
    expect([specs.length, await seen(run)]).toEqual([0, ['waiting', undefined]]);
    expect(readHookLines(where)).toEqual([{ event: at(5), plugin: 'paid', move: 'none', usd: 0.25 }]);
    expect(await run(readRunSpend('run-7'))).toEqual({ usd: 0.25, input: 0, output: 0 });
    writeFileSync(`${log}.up`, '');
    await run(syncIssue(graph, { issue: 7 }));
    expect(calls().map(c => c[3])).toEqual(['answer', 'none', 'none']);
    expect(readHookLines(where)).toEqual([
      { event: at(5), plugin: 'paid', move: 'none', usd: 0.25 },
      { event: at(5), plugin: 'flaky', move: 'answer', usd: 0.5 },
    ]);
    expect(specs).toHaveLength(1);
  });

  it('lets the last hook in settings order win, and keeps what the map does where pass does not apply', async () => {
    const { graph, calls } = await hooked({ b: "return 'answer';", a: "return 'pass';" });
    const where = world();
    const parked = {
      ...(await services(where, []).run(
        Effect.andThen(
          waiting(where),
          Effect.flatMap(Store, s => s.get('run-7'))
        )
      ))!,
      step: 'implement',
      status: 'running' as const,
    };
    const m = comment(7, 'morgan', true, 'rename hello', at(5));
    const { run } = services(where, []);
    const moves = await run(readHookMoves(graph, issue, parked, [m]));
    expect(calls().map(c => c[3])).toEqual([null, 'answer']);
    expect([...moves.hooked]).toEqual([[m.id, 'answer']]);
    expect(readHookLines(where)).toEqual([
      { event: m.id, plugin: 'b', move: 'answer' },
      { event: m.id, plugin: 'a', move: 'pass' },
    ]);
  });

  it('lets a stop from any hook win over a move a later hook says', async () => {
    const { graph, calls } = await hooked({ a: "return 'stop';", b: "return 'answer';" });
    const where = world();
    const { run } = services(where, []);
    const stored = (await run(
      Effect.andThen(
        waiting(where),
        Effect.flatMap(Store, s => s.get('run-7'))
      )
    ))!;
    const m = comment(7, 'morgan', true, 'rename hello', at(5));
    const moves = await run(readHookMoves(graph, issue, stored, [m]));
    expect([calls().map(c => c[3]), [...moves.hooked]]).toEqual([['answer', 'stop'], [[m.id, 'stop']]]);
  });

  it.each(['pass', 'back'] as const)('applies a %s said off a human wait once the run waits on a human', async move => {
    const { graph, calls } = await hooked({ late: `return '${move}';` });
    const where = world();
    const { run } = services(where, []);
    const stored = (await run(
      Effect.andThen(
        waiting(where),
        Effect.flatMap(Store, s => s.get('run-7'))
      )
    ))!;
    const m = comment(7, 'morgan', true, 'rename hello', at(5));
    const early = await run(readHookMoves(graph, issue, { ...stored, step: 'implement' }, [m]));
    const late = await run(readHookMoves(graph, issue, stored, [m]));
    expect([[...early.hooked], [...late.hooked], calls().length]).toEqual([[], [[m.id, move]], 1]);
  });

  it('passes a run at a human wait on the pass its hook said before the wait', async () => {
    const { graph, calls } = await hooked({ late: "return 'pass';" });
    const where = world();
    say(where, comment(8, 'morgan', true, 'ship it', at(5)));
    const { run } = services(where, []);
    const stored = (await run(
      Effect.andThen(
        waiting(where),
        Effect.flatMap(Store, s => s.get('run-7'))
      )
    ))!;
    const hear = (r: typeof stored) =>
      run(Effect.flatMap(readIssueWithPull(issue, r, graph), t => readEventOutcome(graph, issue, r, t)));
    const early = await hear({ ...stored, step: 'implement' });
    const late = await hear(stored);
    expect([early, late?.outcome, calls().length]).toEqual([undefined, { kind: 'pass' }, 1]);
  });

  it('prices a hook call with the instance price table', async () => {
    const { graph } = await hooked({ priced: "return { move: 'none', usd: priceUsd('m-test', { input: 3 }) };" });
    const table = join(tmp('hook-prices'), 'prices.json');
    writeFileSync(table, JSON.stringify({ 'acme/m-test': { input_cost_per_token: 2, output_cost_per_token: 1 } }));
    const where = world();
    const { run } = services(where, []);
    const stored = (await run(
      Effect.andThen(
        waiting(where),
        Effect.flatMap(Store, s => s.get('run-7'))
      )
    ))!;
    const m = comment(7, 'morgan', true, 'rename hello', at(5));
    await run(
      readHookMoves(graph, issue, stored, [m]).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({ env: { AGENTGRAPH_PRICES: table } })
        )
      )
    );
    expect(readHookLines(where)).toEqual([{ event: m.id, plugin: 'priced', move: 'none', usd: 6 }]);
  });

  it('skips hooks for commands, bots, tells of other kinds and a run paused on limits', async () => {
    const { graph, calls } = await hooked({ any: "return 'answer';" });
    const where = world();
    const { run } = services(where, []);
    const stored = (await run(
      Effect.andThen(
        waiting(where),
        Effect.flatMap(Store, s => s.get('run-7'))
      )
    ))!;
    const plain = comment(7, 'morgan', true, 'rename hello', at(5));
    const skipped = [
      {
        ...comment(7, 'morgan', true, '/agent:stop', at(5)),
        call: { verb: 'stop', input: { why: '' } },
      },
      { ...plain, bot: true },
      { ...plain, trusted: false },
      makeTestEvent({ issue: 7, kind: 'label', actor: 'morgan', trusted: true, at: at(5), label: 'approved' }),
    ];
    await run(readHookMoves(graph, issue, stored, skipped));
    await run(readHookMoves(graph, issue, { ...stored, waiting: { on: 'limits', why: 'over' } }, [plain]));
    expect(calls()).toEqual([]);
  });
});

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
    await run(syncIssue(graph, { issue: 7 }));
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

  it.each([
    ['waiting', 'issue'],
    ['done', 'retro'],
  ] as const)('puts 👀 once on a plain review reply that starts a retro next to a %s run', async (status, holder) => {
    const calls: number[] = [];
    const count = makePlugin({
      name: 'count',
      on: { delivery: async ({ events }) => void calls.push(events.length) },
    });
    const registry = await readPlugins([defaults(), eyes(), count]);
    const retro = { ...issue, name: 'retro', on: { feedback: {} } };
    const graph = { ...merging, workflows: { ...merging.workflows, retro }, dir: tmp('retro-eyes'), registry };
    const where = open();
    const m = comment(8, 'morgan', true, 'why this name?', at(5));
    say(where, { ...m, comment: { ...m.comment!, id: 'r5', path: 'hello.txt', line: 1, under: 'r1' } });
    const { run } = services(where, [[start('f'), reply()]]);
    const settle = Effect.flatMap(Store, s =>
      Effect.flatMap(s.get('run-7'), r => s.put(status === 'done' ? { ...r!, status, ended: at(3) } : r!))
    );
    await run(Effect.andThen(Effect.andThen(waiting(where), settle), syncIssue(graph, { issue: 7 })));
    const runs = await run(Effect.flatMap(Store, s => s.list()));
    expect([
      readFileSync(issuePath(where.tracker, 8, 'reactions'), 'utf8'),
      runs.find(r => r.workflow === holder)?.meta,
    ]).toEqual(['eyes r5\n', { eyes: { reactions: [{ issue: 8, comment: 'r5', review: true }] } }]);
    const reacted = runs.flatMap(r =>
      readTrace(where.data, r.id).filter(t => 'applied' in t && t.applied.proposal.kind === 'react')
    );
    expect([reacted.length, calls]).toEqual([1, [1]]);
  });
});

const makeHookInput = (body: string, more = {}) => ({
  event: { ...comment(7, 'morgan', true, body, at(5)), ...more },
  issue: { number: 7, labels: [], author: 'morgan' },
  run: { id: 'run-7', workflow: 'issue', step: 'merge', status: 'waiting' as const },
});

describe('the mention plugin', () => {
  const context = {
    ...makeTestHookContext({ words: ['@kit-bot'] }),
    signal: new AbortController().signal,
    priceUsd: () => undefined,
  } satisfies Parameters<EventHook<{ words: string[] }>>[1];
  it.each([
    ['@kit-bot rename it', {}, 'answer'],
    ['thanks all', {}, 'none'],
    ['> @kit-bot rename it', {}, 'none'],
    ['merged', { kind: 'merged' }, undefined],
  ])('hears %s as %s', (body, more, move) => {
    expect(mentionPlugin().on!.event!(makeHookInput(body, more), context)).toBe(move);
  });
});
