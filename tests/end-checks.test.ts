import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect, Result } from 'effect';
import { describe, expect, it } from 'vitest';
import { runInstruction } from '../src/run/instruction.ts';
import { startWorkflowRun } from '../src/run/start.ts';
import { syncIssue } from '../src/run/sync.ts';
import { scanIssuesAndRunningRuns } from '../src/run/scan.ts';
import type { Graph } from '../src/folder.ts';
import { Store } from '../src/store.ts';
import { CloseWorkspace, OpenWorkspace } from '../src/requests.ts';
import { transition } from '../src/workflow.ts';
import { addTestHook, result, start } from './fixtures.ts';
import { runEndChecks } from '../src/run/settle.ts';
import { fresh, graph, pullRequest, say, services, readChecks, w, world, syncWithStarts, takeStarts } from './world.ts';
import { runLaterChecks, runStepChecks } from '../src/run/check.ts';
import { issuePath, makeIssueSubject } from './kit.ts';
import type { Check, SessionEvent } from '../src/schemas.ts';
import { type Run } from '../src/record.ts';

const ending = (checks: Record<string, Partial<Check>>): Graph => ({
  ...graph,
  checks: {
    ...graph.checks,
    ...Object.fromEntries(
      Object.entries(checks).map(([name, c]) => [
        name,
        { name, path: `checks/${name}.md`, body: '', mode: 'warn', version: 'v1', ...c },
      ])
    ),
  },
  workflows: { issue: { ...w, checks: Object.keys(checks) } },
});

const left = (where: ReturnType<typeof world>) => {
  const dir = join(where.root, 'work');
  mkdirSync(dir);
  mkdirSync(join(where.root, 'input'));
  return {
    run: 'run-7',
    subject: makeIssueSubject(7),
    context: '',
    reply: '',
    dir,
    base: 'HEAD',
    git: { GIT_DIR: where.origin, GIT_WORK_TREE: dir },
    input: join(where.root, 'input'),
    proposals: [],
  };
};

const git = (where: ReturnType<typeof world>, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '--git-dir', where.origin, ...args], {
    env: { ...process.env, GIT_INDEX_FILE: join(where.root, 'index') },
  })
    .toString()
    .trim();

const keep = (where: ReturnType<typeof world>, branch?: string) => {
  const startCommit = git(where, 'rev-parse', 'main');
  git(where, 'read-tree', 'main');
  if (branch) {
    const blob = execFileSync('git', ['--git-dir', where.origin, 'hash-object', '-w', '--stdin'], { input: 'hello\n' });
    git(where, 'update-index', '--add', '--cacheinfo', `100644,${blob.toString().trim()},hello.txt`);
  }
  const tree = git(where, 'write-tree');
  const tip = branch ? git(where, 'commit-tree', tree, '-p', startCommit, '-m', 'Add hello') : startCommit;
  if (branch) git(where, 'update-ref', `refs/heads/${branch}`, tip);
  git(where, 'update-ref', 'refs/agentgraph/runs/run-7', git(where, 'commit-tree', tree, '-p', tip, '-m', 'kept'));
  return startCommit;
};

const results = (data: string, id = 'run-7') => {
  const file = join(data, id, 'run.json');
  const { ended } = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Run) : {};
  return readChecks(data, id).flatMap(e =>
    e.item === undefined ? [{ ...e.check, end: ended !== undefined && e.at >= ended, later: e.later === true }] : []
  );
};

const judge = (pass: boolean, why = pass ? 'fine' : 'wrong'): SessionEvent[] => [start('j'), result({ pass, why })];
const silent: SessionEvent[] = [start('j'), { type: 'text', text: 'maybe' }];
const count = { type: 'object', required: ['n'], properties: { n: { type: 'number' } } } as const;
const measure = (command: string) => ({
  mode: 'info' as const,
  returns: count,
  run: `echo "{\\"n\\": $(${command})}"`,
});
const implement = (...checks: string[]) => ({ name: 'implement', does: { agent: 'implementor' }, checks, tries: 1 });

describe('a check result', () => {
  it('still blocks a step when a script returns the wrong type', async () => {
    const where = world();
    const h = ending({ counted: { mode: 'block', returns: count, run: 'echo \'{"n": "three"}\'' } });
    const step = implement('counted');
    const workflow = { ...w, steps: [step, { ...step, name: 'next', checks: [] }] };
    const { run } = services(where, []);
    const { outcome } = await run(runStepChecks(step, left(where), h));
    expect(outcome).toMatchObject({
      kind: 'failed',
      checks: [{ check: 'counted', pass: false, empty: true, findings: expect.stringContaining('result.n') }],
    });
    expect(transition(workflow, { ...fresh(), step: step.name }, outcome)).toMatchObject({
      step: 'implement',
      status: 'waiting',
    });
  });

  it('is the exit and output of a plain script, and the JSON object a script with its own returns prints last', async () => {
    const where = world();
    const h = ending({
      plain: { run: 'echo fine' },
      failing: { run: 'echo broken; exit 1' },
      counted: { mode: 'info', returns: count, run: 'echo measuring; echo \'{"n": 3, "why": "three"}\'' },
      text: { mode: 'info', returns: count, run: 'echo 3' },
      broken: { mode: 'info', returns: count, run: 'echo "{n: 3"' },
      exited: { returns: count, pass: { properties: { n: { minimum: 0 } } }, run: 'echo \'{"n": 3}\'; exit 1' },
    });
    const { run } = services(where, []);
    await run(runStepChecks(implement('plain', 'failing', 'counted', 'text', 'broken', 'exited'), left(where), h));
    const by = Object.fromEntries(results(where.data).map(r => [r.check, r]));
    expect(by.plain).toMatchObject({ pass: true });
    expect(by.plain).not.toHaveProperty('value');
    expect(by.failing).toMatchObject({ pass: false, findings: 'broken' });
    expect(by.counted).toMatchObject({ pass: true, value: { n: 3 } });
    expect(by.counted).not.toHaveProperty('empty');
    expect(by.text).toMatchObject({ pass: true, empty: true, findings: 'unreadable: its last line is no JSON object' });
    expect(by.broken).toMatchObject({ pass: true, empty: true, findings: expect.stringContaining('no JSON object') });
    expect(by.exited).toMatchObject({ pass: false, value: { n: 3 }, findings: 'exit 1' });
  });

  it.each([
    ['npm test', 'not-installed-tool'],
    ["sh -c 'not-installed-tool'", 'not-installed-tool'],
    ['exit 127', 'exit 127'],
    ['(not-installed-tool)', 'not-installed-tool'],
  ])('records exit 127 from %s as a failed check with its output', async (script, output) => {
    const where = world();
    const work = left(where);
    writeFileSync(join(work.dir, 'package.json'), JSON.stringify({ scripts: { test: 'not-installed-tool' } }));
    const h = ending({ tests: { mode: 'block', run: script } });
    const { run } = services(where, []);
    const { outcome } = await run(runStepChecks(implement('tests'), work, h));
    expect(outcome).toMatchObject({
      kind: 'failed',
      checks: [{ check: 'tests', pass: false, findings: expect.stringContaining(output) }],
    });
    expect(readChecks(where.data, 'run-7')[0]).toMatchObject({ exit: 127 });
  });

  it('passes when it matches pass, so a threshold fails a valid result', async () => {
    const where = world();
    const cheap = { properties: { n: { maximum: 2 } } };
    const h = ending({
      under: { returns: count, pass: cheap, run: 'echo \'{"n": 1}\'' },
      over: { returns: count, pass: cheap, run: 'echo \'{"n": 5, "why": "five calls"}\'' },
    });
    const { run } = services(where, []);
    await run(runStepChecks(implement('under', 'over'), left(where), h));
    const by = Object.fromEntries(results(where.data).map(r => [r.check, r]));
    expect(by.under).toMatchObject({ pass: true, value: { n: 1 } });
    expect(by.over).toMatchObject({ pass: false, value: { n: 5 }, findings: 'result.n must be at most 2\nfive calls' });
  });

  it('gives a judge the result tool typed by returns, and keeps the value it records', async () => {
    const where = world();
    const h = ending({ wasted: { mode: 'info', returns: count, agent: 'claim-checker' } });
    const { run, specs } = services(where, [[start('j'), result({ n: 2, why: 'two redid work' })]]);
    await run(runStepChecks(implement('wasted'), left(where), h));
    expect(results(where.data)[0]).toMatchObject({ pass: true, value: { n: 2 } });
    expect(specs[0]).toMatchObject({ returns: count });
    expect(specs[0]?.prompt).toContain('Call the result tool');
  });
});

describe('a check with items', () => {
  it('gives the share of items that passed, a real 0 when all fail, and empty when there were none', async () => {
    const where = world();
    const h = ending({
      most: { each: 'seq 4', agent: 'claim-checker' },
      none: { each: 'true', agent: 'claim-checker' },
    });
    const { run } = services(where, [judge(true), judge(true), judge(false), judge(true)]);
    await run(runStepChecks(implement('most', 'none'), left(where), h));
    const by = Object.fromEntries(results(where.data).map(r => [r.check, r]));
    expect(by.most).toMatchObject({ pass: false, share: 0.75 });
    expect(by.none).toMatchObject({ pass: true, empty: true });
    expect(by.none).not.toHaveProperty('share');

    const zero = world();
    const all = services(zero, [judge(false), judge(false)]);
    await all.run(
      runStepChecks(implement('most'), left(zero), {
        ...h,
        checks: { ...h.checks, most: { ...h.checks.most!, each: 'seq 2' } },
      })
    );
    expect(results(zero.data)[0]).toMatchObject({ pass: false, share: 0 });
  });

  it('applies pass to each item and keeps item values on the item lines', async () => {
    const where = world();
    const h = ending({
      sizes: {
        returns: count,
        pass: { properties: { n: { maximum: 2 } } },
        each: 'seq 3',
        run: 'echo "{\\"n\\": $AGENTGRAPH_ITEM}"',
      },
    });
    const { run } = services(where, []);
    await run(runStepChecks(implement('sizes'), left(where), h));
    const items = readChecks(where.data, 'run-7').flatMap(t => (t.item ? [t.check] : []));
    expect(items.map(i => [i.pass, i.value])).toEqual([
      [true, { n: 1 }],
      [true, { n: 2 }],
      [false, { n: 3 }],
    ]);
    expect(results(where.data)[0]).toMatchObject({ pass: false, share: 2 / 3 });
  });

  it('gives no share and fails when a judge gives no result on an item', async () => {
    const where = world();
    const h = ending({ most: { each: 'seq 2', agent: 'claim-checker' } });
    const { run } = services(where, [judge(true), silent, silent]);
    await run(runStepChecks(implement('most'), left(where), h));
    const [result] = results(where.data);
    expect(result).toMatchObject({
      pass: false,
      empty: true,
      findings: expect.stringContaining('could not be judged'),
    });
    expect(result).not.toHaveProperty('share');
  });
});

describe('a judge', () => {
  const step = {
    name: 'implement',
    does: { agent: 'implementor' },
    checks: ['claims'],
    tries: 1,
  };
  const h = ending({ claims: { agent: 'claim-checker' } });

  it('decides with the result tool, its why as the findings, and its last valid call counts', async () => {
    const where = world();
    const { run, specs } = services(where, [
      [
        start('j'),
        result({ pass: true, why: 'fine' }),
        {
          type: 'tool',
          id: 'v2',
          name: 'agentgraph_result',
          input: { pass: false, why: 'off by one' },
          ok: true,
        },
        result({ pass: 'yes', why: 'bad' }),
      ],
    ]);
    await run(runStepChecks(step, left(where), h));
    expect(results(where.data)[0]).toMatchObject({
      check: 'claims',
      pass: false,
      findings: 'off by one',
    });
    expect(specs[0]).toMatchObject({ returns: { required: ['pass'] } });
    expect(specs[0]?.prompt).toContain('Call the result tool');
  });

  it('is resumed once and told to call the tool when it stops without a result', async () => {
    const where = world();
    const { run, specs } = services(where, [silent, [result({ pass: true, why: 'fine' })]]);
    await run(runStepChecks(step, left(where), h));
    expect(results(where.data)[0]).toMatchObject({
      check: 'claims',
      pass: true,
    });
    expect(specs[1]).toMatchObject({
      resume: { id: 'j', home: '/homes/j' },
      check: 'claims',
    });
    expect(specs[1]?.prompt).toMatch(/^You ended without calling the result tool/);
  });

  it('starts fresh, not resumed, when a session fails even after recording a result', async () => {
    const where = world();
    const failed: SessionEvent[] = [
      start('j'),
      result({ pass: true, why: 'fine' }),
      { type: 'end', final: '', ended: 'error', exit: 1 },
    ];
    const { run, specs } = services(where, [failed, judge(false, 'off by one')]);
    await run(runStepChecks(step, left(where), h));
    expect(specs.map(s => s.resume)).toEqual([undefined, undefined]);
    expect(results(where.data)[0]).toMatchObject({
      pass: false,
      findings: 'off by one',
    });
  });

  it('reads this run trace, written in the checkout input', async () => {
    const where = world();
    const traced = ending({
      lines: measure('wc -l < $AGENTGRAPH_RUN_TRACE'),
    });
    const { run } = services(where, []);
    const session = { resumed: false, ended: 'stop' as const, usd: 0 };
    await run(Effect.flatMap(Store, s => s.trace('run-7', { at: '2026-10-16T00:00:02.000Z', step: 'merge', session })));
    await run(runStepChecks({ ...step, checks: ['lines'] }, left(where), traced));
    expect(results(where.data)[0]).toMatchObject({ pass: true, value: { n: 1 } });
  });

  it('could not be judged when the resumed session still gives none, counting a refused call as none', async () => {
    const where = world();
    const refused: SessionEvent = {
      type: 'tool',
      id: 'v',
      name: 'mcp__agentgraph__result',
      input: { pass: true, why: 'fine' },
      ok: false,
    };
    const { run, specs } = services(where, [[start('j'), refused], silent]);
    await run(runStepChecks(step, left(where), h));
    expect(specs).toHaveLength(2);
    expect(results(where.data)[0]).toMatchObject({
      pass: false,
      findings: expect.stringContaining('could not be judged'),
    });
  });
});

describe('end checks', () => {
  it('owe the workflow checks from the move that ends a run', () => {
    const h = ending({ lines: measure('echo 1') });
    const running: Run = { ...fresh(), step: 'review', status: 'running' };
    expect(transition(h.workflows.issue!, running, { kind: 'stop', why: 'no' }).pendingChecks).toEqual(['lines']);
    const waiting: Run = { ...fresh(), step: 'merge', status: 'waiting' };
    expect(transition(h.workflows.issue!, waiting, { kind: 'pass' })).toMatchObject({
      status: 'done',
      pendingChecks: ['lines'],
    });
    expect(transition(w, waiting, { kind: 'pass' })).not.toHaveProperty('pendingChecks');
  });

  it('run once a merge ends the run, on its kept files, and leave its status alone', async () => {
    const where = world();
    const h = ending({
      lines: measure('wc -l < hello.txt'),
      changed: { each: 'files', run: 'test -s "$AGENTGRAPH_ITEM"' },
    });
    const startCommit = keep(where, 'agentgraph/7');
    const kept = git(where, 'rev-parse', 'refs/agentgraph/runs/run-7');
    pullRequest(where);
    const { run } = services(where, []);
    await run(Effect.flatMap(Store, s => s.put({ ...fresh(), step: 'merge', status: 'waiting', startCommit })));
    const at = '2026-10-16T00:10:00.000Z';
    for (const n of [7, 8]) {
      const file = issuePath(where.tracker, n);
      writeFileSync(file, readFileSync(file, 'utf8').replace('state: open', `state: ${n === 7 ? 'closed' : 'merged'}`));
    }
    say(where, { issue: 7, kind: 'closed', actor: 'morgan', trusted: true, at });
    say(where, { issue: 8, kind: 'merged', actor: 'morgan', trusted: true, at });
    git(where, 'update-ref', 'refs/heads/main', 'refs/heads/agentgraph/7');
    await takeStarts(where, run, h);
    await run(scanIssuesAndRunningRuns(h));
    expect(await run(Effect.flatMap(Store, s => s.get('run-7')))).toMatchObject({ status: 'done' });
    expect(await run(Effect.flatMap(Store, s => s.get('run-7')))).not.toHaveProperty('pendingChecks');
    const ends = results(where.data).filter(r => r.end);
    expect(ends).toEqual([
      expect.objectContaining({ check: 'lines', pass: true, value: { n: 1 } }),
      expect.objectContaining({ check: 'changed', pass: true, share: 1 }),
    ]);
    expect(git(where, 'rev-parse', 'refs/agentgraph/runs/run-7')).toBe(kept);
  });

  it('run only what a killed pass left pendingChecks, and nothing on the next look', async () => {
    const where = world();
    const h = ending({ present: { run: 'echo present' }, lines: measure('echo 3') });
    const { commands, run } = services(where, []);
    const startCommit = keep(where);
    await run(
      Effect.flatMap(Store, s =>
        s.put({ ...fresh(), status: 'done', step: 'merge', pendingChecks: ['lines'], startCommit })
      )
    );
    await syncWithStarts(where, run, h, { issue: 7, marked: true });
    await syncWithStarts(where, run, h, { issue: 7, marked: true });
    expect(commands.filter(c => c.args.some(a => a.startsWith('echo'))).map(c => c.args.at(-1))).toEqual([
      measure('echo 3').run,
    ]);
    const [stored] = await run(Effect.flatMap(Store, s => s.list()));
    expect(stored).toMatchObject({ status: 'done' });
    expect(stored).not.toHaveProperty('pendingChecks');
    expect(results(where.data)).toEqual([expect.objectContaining({ check: 'lines', value: { n: 3 }, end: true })]);
  });

  it.each([
    ['accepted save', false, false],
    ['result save', true, false],
    ['accepted import save', false, true],
    ['import result save', true, true],
  ])('recovers manual checks after interruption at %s', async (_, resultSaved, imported) => {
    const where = world();
    const h = ending({ first: { run: 'printf first' }, second: { run: 'printf second' } });
    const initial = services(where, []);
    const startCommit = keep(where);
    const { subject, definition, ...record } = fresh();
    await initial.run(
      Effect.flatMap(Store, store =>
        store.put({
          ...record,
          status: 'done',
          step: 'merge',
          startCommit,
          ...(imported ? { workflow: 'import' } : { subject, definition: definition! }),
        })
      )
    );
    await initial.run(
      runLaterChecks(h, 'run-7', ['first', 'second']).pipe(
        Effect.updateService(Store, store => ({
          ...store,
          put: saved =>
            Effect.andThen(store.put(saved), !resultSaved && saved.checkRequest ? Effect.interrupt : Effect.void),
          addChecks: (id, ...entries) =>
            Effect.andThen(store.addChecks(id, ...entries), resultSaved ? Effect.interrupt : Effect.void),
        })),
        Effect.exit
      )
    );
    const accepted = await initial.run(Effect.flatMap(Store, store => store.getRecord('run-7')));
    expect(accepted?.pendingChecks).toEqual(['first', 'second']);
    expect(accepted?.checkRequest).toBeDefined();
    expect(results(where.data).map(result => result.check)).toEqual(resultSaved ? ['first'] : []);
    const recovered = services(where, []);
    await recovered.run(scanIssuesAndRunningRuns(h));
    await recovered.run(scanIssuesAndRunningRuns(h));
    const finished = await recovered.run(Effect.flatMap(Store, store => store.getRecord('run-7')));
    expect(finished).not.toHaveProperty('pendingChecks');
    expect(finished).not.toHaveProperty('checkRequest');
    expect(results(where.data)).toEqual([
      expect.objectContaining({ check: 'first', pass: true, later: true }),
      expect.objectContaining({ check: 'second', pass: true, later: true }),
    ]);
    expect(
      [...initial.commands, ...recovered.commands]
        .map(command => command.args.at(-1))
        .filter(command => command === 'printf first' || command === 'printf second')
    ).toEqual(['printf first', 'printf second']);
    expect([...initial.specs, ...recovered.specs]).toEqual([]);
  });

  it('keeps accepted check work exclusive until recovery completes', async () => {
    const where = world();
    const h = ending({ measured: measure('echo 3') });
    const { run } = services(where, []);
    await run(Effect.flatMap(Store, store => store.put({ ...fresh(), status: 'done', startCommit: keep(where) })));
    await run(
      runLaterChecks(h, 'run-7', ['measured']).pipe(
        Effect.updateService(Store, store => ({
          ...store,
          put: saved => Effect.andThen(store.put(saved), saved.checkRequest ? Effect.interrupt : Effect.void),
        })),
        Effect.exit
      )
    );
    const refused = await run(
      Effect.result(
        runInstruction(h, {
          id: 'restart-pending-checks',
          at: '2099-01-01T00:00:00.000Z',
          verb: 'restart',
          run: 'run-7',
          input: {},
          source: { origin: 'folder', actor: 'operator', trusted: true },
        })
      )
    );
    const started = await run(startWorkflowRun(h, { workflow: 'issue', issue: 7 }));
    expect(Result.isFailure(refused) ? refused.failure.message : undefined).toBe(
      'run run-7 is finishing accepted checks'
    );
    expect(started).toBeUndefined();
    await run(runEndChecks(h, 'run-7'));
    expect(results(where.data)).toEqual([expect.objectContaining({ check: 'measured', value: { n: 3 }, later: true })]);
  });

  it.each(['sync', 'scan'])('keeps accepted checks within their source owner during %s', async mode => {
    const where = world();
    const h = ending({ measured: measure('echo 3') });
    const { run } = services(where, []);
    const own = {
      ...fresh(),
      status: 'done' as const,
      startCommit: keep(where),
      pendingChecks: ['measured'],
      checkRequest: { after: 0 },
    };
    await run(
      Effect.flatMap(Store, store =>
        Effect.all([store.put(own), store.put({ ...own, id: 'foreign-7', subject: { plugin: 'github', id: '7' } })])
      )
    );
    const foreign = await run(Effect.flatMap(Store, store => store.getRecord('foreign-7')));
    await run(mode === 'sync' ? syncIssue(h, { issue: 7, marked: true }) : scanIssuesAndRunningRuns(h));
    const after = await run(Effect.flatMap(Store, store => store.getRecord('foreign-7')));
    expect(after).toEqual(foreign);
    expect(readChecks(where.data, 'foreign-7')).toEqual([]);
    expect(results(where.data)).toEqual([expect.objectContaining({ check: 'measured', value: { n: 3 }, later: true })]);
  });

  it('skips a busy source-bound restart and still scans the rest', async () => {
    const where = world();
    const base = ending({});
    const handlers = new Map(base.registry.handlers);
    const handler = { plugin: 'workspace' } as never;
    handlers.set(OpenWorkspace._tag, handler);
    handlers.set(CloseWorkspace._tag, handler);
    const h = { ...base, registry: { ...base.registry, handlers } };
    const { run } = services(where, []);
    await run(
      Effect.flatMap(Store, store =>
        Effect.andThen(
          store.put({ ...fresh(), status: 'done', opener: 'workspace', checkRequest: { after: 0 } }),
          store.trace('run-7', {
            at: '2099-01-01T00:00:00.000Z',
            step: 'review',
            call: {
              id: 'busy-restart',
              at: '2099-01-01T00:00:00.000Z',
              verb: 'restart',
              run: 'run-7',
              input: {},
              source: { origin: 'folder', actor: 'operator', trusted: true },
            },
          })
        )
      )
    );
    await expect(run(scanIssuesAndRunningRuns(h))).resolves.toBeInstanceOf(Array);
  });

  it('publishes completed accepted checks after interruption before status delivery', async () => {
    const where = world();
    const seen: string[] = [];
    const h = addTestHook(ending({ measured: measure('echo 3') }), {
      name: 'completion',
      on: {
        status: ({ run }: { run: Run }) => {
          if (!run.pendingChecks) seen.push(run.id);
        },
      },
    });
    const initial = services(where, []);
    await initial.run(
      Effect.flatMap(Store, store => store.put({ ...fresh(), status: 'done', startCommit: keep(where) }))
    );
    await initial.run(
      runLaterChecks(h, 'run-7', ['measured']).pipe(
        Effect.updateService(Store, store => ({
          ...store,
          put: saved =>
            Effect.andThen(
              store.put(saved),
              saved.checkRequest && !saved.pendingChecks ? Effect.interrupt : Effect.void
            ),
        })),
        Effect.exit
      )
    );
    const interrupted = await initial.run(Effect.flatMap(Store, store => store.getRecord('run-7')));
    expect(interrupted?.checkRequest).toBeDefined();
    expect(interrupted?.pendingChecks).toBeUndefined();
    expect(seen).toEqual([]);
    const recovered = services(where, []);
    await recovered.run(scanIssuesAndRunningRuns(h));
    await recovered.run(scanIssuesAndRunningRuns(h));
    const completed = await recovered.run(Effect.flatMap(Store, store => store.getRecord('run-7')));
    expect(completed?.checkRequest).toBeUndefined();
    expect(seen).toEqual(['run-7']);
    expect(results(where.data)).toHaveLength(1);
    expect(recovered.commands).toEqual([]);
    expect(recovered.specs).toEqual([]);
  });

  it('retains completed checks until their source acknowledges status', async () => {
    const where = world();
    let accepting = false;
    const seen: string[] = [];
    const h = addTestHook(ending({ first: measure('echo 3'), next: measure('echo 4') }), {
      name: 'completion',
      on: {
        status: ({ run }: { run: Run }) => {
          if (run.pendingChecks) return;
          seen.push(run.id);
          if (!accepting) throw new Error('status unavailable');
        },
      },
    });
    const initial = services(where, []);
    await initial.run(
      Effect.flatMap(Store, store => store.put({ ...fresh(), status: 'done', startCommit: keep(where) }))
    );
    await initial.run(runLaterChecks(h, 'run-7', ['first']));
    const pending = await initial.run(Effect.flatMap(Store, store => store.getRecord('run-7')));
    expect(pending?.checkRequest).toBeDefined();
    expect(pending?.pendingChecks).toBeUndefined();
    await expect(initial.run(runLaterChecks(h, 'run-7', ['next']))).rejects.toThrow('waiting for status publication');
    accepting = true;
    const recovered = services(where, []);
    await recovered.run(scanIssuesAndRunningRuns(h));
    await recovered.run(scanIssuesAndRunningRuns(h));
    const completed = await recovered.run(Effect.flatMap(Store, store => store.getRecord('run-7')));
    expect(completed?.checkRequest).toBeUndefined();
    expect(seen).toEqual(['run-7', 'run-7', 'run-7']);
    expect(results(where.data).map(result => result.check)).toEqual(['first']);
    expect(recovered.commands).toEqual([]);
  });

  it('give a check gone from the graph an empty result naming why, and one on a run that kept no change n/a', async () => {
    const where = world();
    const h = ending({ lines: measure('echo 3') });
    const { run } = services(where, []);
    await run(
      Effect.flatMap(Store, s =>
        s.put({ ...fresh(), status: 'stopped', step: 'merge', pendingChecks: ['gone', 'lines'] })
      )
    );
    await syncWithStarts(where, run, h, { issue: 7, marked: true });
    expect(results(where.data)).toEqual([
      expect.objectContaining({
        check: 'gone',
        pass: false,
        empty: true,
        findings: 'the graph has no check gone',
        end: true,
      }),
      expect.objectContaining({ check: 'lines', empty: true, na: true, findings: 'the run kept no change' }),
    ]);
  });

  it('publish the run to the status hooks once after they ran, though its status did not change', async () => {
    const where = world();
    const seen: unknown[] = [];
    const h = addTestHook(ending({ lines: measure('echo 3') }), {
      name: 'recorder',
      on: { status: ({ run }: { run: Run }) => void seen.push([run.status, run.pendingChecks]) },
    });
    const { run } = services(where, []);
    const stopped = { ...fresh(), status: 'stopped' as const, step: 'merge', pendingChecks: ['lines'] };
    await run(Effect.flatMap(Store, s => s.put(stopped)));
    await run(runEndChecks(h, 'run-7'));
    expect(seen).toEqual([['stopped', undefined]]);
  });

  it('run again later on stored runs that ended, each on the files setup left, and refuse a check the graph lacks', async () => {
    const where = world();
    const h = ending({ wipe: { run: 'rm README.md' }, lines: measure('wc -l < README.md') });
    const { run } = services(where, []);
    const startCommit = keep(where);
    await run(Effect.flatMap(Store, s => s.put({ ...fresh(), status: 'done', step: 'merge', startCommit })));
    const [after] = await run(runInstruction(h, { kind: 'check', checks: ['wipe', 'lines'], issue: 7 }));
    expect(after).toMatchObject({ status: 'done' });
    expect(after).not.toHaveProperty('pendingChecks');
    expect(results(where.data)).toEqual([
      expect.objectContaining({ check: 'wipe', pass: true, end: true, later: true }),
      expect.objectContaining({ check: 'lines', value: { n: 1 }, end: true, later: true }),
    ]);
    await run(runInstruction(h, { kind: 'check', checks: ['wipe', 'lines'], issue: 7 }));
    expect(results(where.data)).toHaveLength(2);
    const changed = { ...h, checks: { ...h.checks, lines: { ...h.checks.lines!, version: 'v2' } } };
    await run(runInstruction(changed, { kind: 'check', checks: ['wipe', 'lines'], issue: 7 }));
    expect(results(where.data).map(r => r.check)).toEqual(['wipe', 'lines', 'lines']);
    const refused = await run(Effect.result(runInstruction(h, { kind: 'check', checks: ['nope'] })));
    expect(Result.isFailure(refused) && refused.failure.message).toBe('the graph has no check nope');
  });

  it('score a run with no issue, which the live reads of the store never see', async () => {
    const where = world();
    const h = ending({ hello: measure('wc -l < hello.txt') });
    const { run } = services(where, []);
    const startCommit = keep(where, 'imported');
    const { subject: _subject, definition: _definition, ...detached } = fresh();
    await run(
      Effect.flatMap(Store, s =>
        s.put({ ...detached, workflow: 'import', status: 'done', title: 'Add hello', startCommit })
      )
    );
    const [hidden, live] = await run(Effect.flatMap(Store, s => Effect.all([s.get('run-7'), s.list()])));
    expect(hidden).toBeUndefined();
    expect(live.map(r => r.id)).not.toContain('run-7');
    await run(runInstruction(h, { kind: 'check', checks: ['hello'] }));
    expect(results(where.data)).toEqual([expect.objectContaining({ check: 'hello', value: { n: 1 }, later: true })]);
    expect((await run(Effect.flatMap(Store, s => s.getRecord('run-7'))))?.status).toBe('done');
  });

  it.each([
    ['its saved files are gone', true, { empty: true, pass: false }],
    ['it kept no change', false, { empty: true, na: true, findings: 'the run kept no change' }],
  ])('run a trace check beside a file check when %s', async (_, kept, file) => {
    const where = world();
    const h = ending({
      lines: { ...measure('wc -l < $AGENTGRAPH_RUN_TRACE'), reads: 'traces' },
      files: measure('wc -l < README.md'),
    });
    const { run } = services(where, []);
    const startCommit = kept ? git(where, 'rev-parse', 'main') : undefined;
    const session = { resumed: false, ended: 'stop' as const, usd: 0 };
    await run(
      Effect.flatMap(Store, s =>
        Effect.andThen(
          s.put({ ...fresh(), status: 'done', step: 'merge', ...(startCommit && { startCommit }) }),
          s.trace('run-7', { at: '2026-10-16T00:00:02.000Z', step: 'merge', session })
        )
      )
    );
    await run(runInstruction(h, { kind: 'check', checks: ['lines', 'files'] }));
    expect(results(where.data)).toEqual([
      expect.objectContaining({ check: 'lines', pass: true, value: { n: expect.any(Number) } }),
      expect.objectContaining({ check: 'files', ...file }),
    ]);
  });

  it('run no later check on an archived run, from check --runs or directly', async () => {
    const where = world();
    const h = ending({ lines: { ...measure('wc -l < $AGENTGRAPH_RUN_TRACE'), reads: 'traces' } });
    const { run } = services(where, []);
    const archived = { ...fresh(), status: 'done' as const, step: 'merge', archived: '2026-10-16T00:00:03.000Z' };
    await run(Effect.flatMap(Store, s => s.put(archived)));
    const listed = await run(runInstruction(h, { kind: 'check', checks: ['lines'] }));
    const direct = await run(runLaterChecks(h, 'run-7', ['lines']));
    expect([listed, direct, results(where.data)]).toEqual([[], undefined, []]);
  });

  it('run checks that read only traces in an empty folder, without the files of the run', async () => {
    const where = world();
    const h = ending({ lines: { ...measure('wc -l < $AGENTGRAPH_RUN_TRACE'), reads: 'traces' } });
    const { run } = services(where, []);
    await run(Effect.flatMap(Store, s => s.put({ ...fresh(), status: 'done', step: 'merge' })));
    await run(runInstruction(h, { kind: 'check', checks: ['lines'] }));
    expect(results(where.data)).toEqual([
      expect.objectContaining({ check: 'lines', na: true, findings: 'the run has no trace' }),
    ]);
    const session = { resumed: false, ended: 'stop' as const, usd: 0 };
    await run(Effect.flatMap(Store, s => s.trace('run-7', { at: '2026-10-16T00:00:02.000Z', step: 'merge', session })));
    await run(
      runInstruction(
        { ...h, checks: { lines: { ...h.checks.lines!, version: 'v2' } } },
        { kind: 'check', checks: ['lines'] }
      )
    );
    expect(results(where.data).at(-1)).toMatchObject({ check: 'lines', pass: true, value: { n: expect.any(Number) } });
  });
});
