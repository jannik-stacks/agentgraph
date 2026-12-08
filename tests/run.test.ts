import { runSteps } from '../src/run/steps.ts';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, delimiter, dirname, join } from 'node:path';
import { Effect, Exit, Fiber, Layer, Redacted, Stream } from 'effect';
import { beforeAll, describe, expect, it } from 'vitest';
import { dockerSandbox } from './docker-fixtures.ts';
import { harnessSession } from '../src/harnesses.ts';
import { Sandbox } from '../src/sandbox.ts';
import { fileStore, Store } from '../src/store.ts';
import { begin, transition } from '../src/workflow.ts';
import { getCallOutcome, isParked } from '../src/verbs.ts';
import { hostSandbox } from './doubles/sandbox.ts';
import { replaySession } from './doubles/session.ts';
import { findSubjects, readSubject, writeSubject, Subjects, WriteSubject } from '../src/subjects.ts';
import {
  fakeDocker,
  harnesses,
  makeCommentCall,
  makeTestGraph,
  reply,
  start,
  wrote,
  wrapRequest,
  readSubjectEvents,
  addTestHook,
} from './fixtures.ts';
import { folder, makeFolderLayer } from '../examples/plugins/trackers/folder.ts';
import { findStatus, git, issuePath, tmp, writePlugin, writeIssueAt, makeIssueSubject } from './kit.ts';
import { startTime } from './setup/global.ts';
import {
  graph,
  w,
  world,
  push,
  pull,
  judged,
  services,
  readChecks,
  readTrace,
  bodies,
  driveStored,
  fresh,
} from './world.ts';
import { readEngineVersion } from '../src/git.ts';
import { definePlugin, readPlugins } from '../src/plugin.ts';
import { board, github, limits } from '../src/plugins/index.ts';
import { writeRun } from '../src/run/settle.ts';
import { runUnaskedStatusHooks } from '../src/run/live.ts';
import { type Run } from '../src/record.ts';
import { type Checkout } from '../src/types.ts';
import { type SessionEvent } from '../src/schemas.ts';
import { type SandboxCommand, SandboxError } from '../src/exec.ts';

const writeStatusHook = (name: string, body: string) =>
  writePlugin(
    name,
    `import { FindSubjects, definePlugin } from '@jannik-stacks/agi/plugins';\nexport default definePlugin({ name: '${name}', hooks: { 'status.changed': async (change, ctx) => { ${body} } } });\n`
  );

describe('drive', () => {
  it('replays a saved terminal reply obligation after a restart', async () => {
    const where = world();
    const pending = { ...fresh(), status: 'stopped' as const, pendingReplies: [{ issue: 8, id: 'r1' }] };
    const seen: unknown[] = [];
    const hooked = addTestHook(
      graph,
      { name: 'folder', on: { status: ({ run }: { run: Run }) => void seen.push(run.pendingReplies) } },
      hook => hook.plugin !== 'folder'
    );
    await services(where, []).run(Effect.flatMap(Store, store => store.put(pending)));
    const restarted = services(where, []);
    await restarted.run(runUnaskedStatusHooks(hooked, [pending]));
    const saved = await restarted.run(Effect.flatMap(Store, store => store.get(pending.id)));
    expect(seen).toEqual([[{ issue: 8, id: 'r1' }]]);
    expect(saved?.pendingReplies).toBeUndefined();
  });

  it('keeps a terminal reply obligation when its source hook fails', async () => {
    const where = world();
    const initial = { ...fresh(), replyTo: [{ issue: 8, id: 'r1' }] };
    let attempts = 0;
    const hooked = addTestHook(
      graph,
      {
        name: 'folder',
        on: {
          status: () => {
            if (!attempts++) throw new Error('source down');
          },
        },
      },
      hook => hook.plugin !== 'folder'
    );
    const first = services(where, []);
    await first.run(Effect.flatMap(Store, store => store.put(initial)));
    const ended = await first.run(writeRun(hooked, { ...initial, status: 'done' }));
    expect([ended.pendingStatus, ended.replyTo, ended.pendingReplies]).toEqual([
      true,
      [{ issue: 8, id: 'r1' }],
      undefined,
    ]);
    const restarted = services(where, []);
    await restarted.run(runUnaskedStatusHooks(hooked, [ended]));
    expect((await restarted.run(Effect.flatMap(Store, store => store.get(ended.id))))?.pendingStatus).toBeUndefined();
    expect(attempts).toBe(2);
  });
  beforeAll(() => fakeDocker().restore);

  it.each(['docker', 'host'])('preserves the checkout and index when saving work fails: %s', async kind => {
    const where = world();
    const small = makeTestGraph('graph');
    const flow = { ...small.workflows.issue!, steps: small.workflows.issue!.steps.map(s => ({ ...s, checks: [] })) };
    let work: Checkout | undefined;
    const sandbox = Layer.effect(
      Sandbox,
      Effect.map(Sandbox, s => ({
        ...s,
        checkout: (...args: Parameters<typeof s.checkout>) =>
          s.checkout(...args).pipe(
            Effect.tap(made =>
              Effect.sync(() => {
                work = made;
                const refs = join(kind === 'host' ? where.origin : made.git.GIT_DIR, 'refs', 'agentgraph', 'runs');
                mkdirSync(refs, { recursive: true });
                writeFileSync(join(refs, 'run-7.lock'), 'blocked');
              })
            )
          ),
      }))
    ).pipe(
      Layer.provide(
        kind === 'host'
          ? hostSandbox(where.origin)
          : dockerSandbox({ data: where.data, origin: where.origin, cache: '' })
      )
    );
    const layer = Layer.mergeAll(
      makeFolderLayer(where.tracker),
      fileStore(where.data),
      sandbox,
      replaySession([[start('a'), wrote('pending.txt', 'keep me\n'), reply({ kind: 'ask', question: 'Continue?' })]])
    );
    const exit = await Effect.runPromiseExit(
      driveStored(
        flow,
        begin(flow, { id: 'run-7', subject: makeIssueSubject(7), started: fresh().started }),
        small
      ).pipe(Effect.provide(layer))
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(readFileSync(join(work!.dir, 'pending.txt'), 'utf8')).toBe('keep me\n');
    expect(existsSync(work!.git.GIT_INDEX_FILE ?? join(work!.git.GIT_DIR, 'index'))).toBe(true);
    expect(String(Exit.isFailure(exit) && exit.cause)).toContain(work!.dir);
    if (kind === 'docker') {
      writeFileSync(`${work!.dir}.owner`, '999999:gone');
      const restarted = Layer.mergeAll(
        makeFolderLayer(where.tracker),
        fileStore(where.data),
        dockerSandbox({ data: where.data, origin: where.origin, cache: '' }),
        replaySession([[start('b'), reply({ kind: 'ask', question: 'Other run' })]])
      );
      await Effect.runPromise(
        driveStored(
          flow,
          begin(flow, { id: 'other', subject: makeIssueSubject(7), started: fresh().started }),
          small
        ).pipe(Effect.provide(restarted))
      );
      expect(readFileSync(join(work!.dir, 'pending.txt'), 'utf8')).toBe('keep me\n');
    }
  });

  it('cleans a partially acquired checkout after index setup fails', async () => {
    const where = world();
    const small = makeTestGraph('graph');
    const flow = {
      ...small.workflows.issue!,
      steps: small.workflows.issue!.steps.map(step => ({ ...step, checks: [] })),
    };
    mkdirSync(where.data, { recursive: true });
    let preserved = false;
    const sandbox = Layer.effect(
      Sandbox,
      Effect.map(Sandbox, s => ({
        ...s,
        checkout: (...args: Parameters<typeof s.checkout>) =>
          Effect.andThen(
            Effect.sync(() => {
              mkdirSync(join(where.data, 'cache'), { recursive: true });
              writeFileSync(join(where.data, 'cache', 'index'), 'blocked');
            }),
            s.checkout(...args)
          ).pipe(
            Effect.onError(() =>
              Effect.sync(() => {
                preserved = readFileSync(join(where.data, 'cache', 'index'), 'utf8') === 'blocked';
                rmSync(join(where.data, 'cache', 'index'));
              })
            )
          ),
      }))
    ).pipe(Layer.provide(dockerSandbox({ data: where.data, origin: where.origin, cache: '' })));
    const layer = Layer.mergeAll(makeFolderLayer(where.tracker), fileStore(where.data), sandbox, replaySession([]));
    const done = await Effect.runPromise(
      driveStored(
        flow,
        begin(flow, { id: 'run-7', subject: makeIssueSubject(7), started: fresh().started }),
        small
      ).pipe(Effect.provide(layer))
    );
    expect(done).toMatchObject({ status: 'waiting', retried: true });
    expect(readdirSync(join(where.data, 'cache', 'work')).filter(name => !name.endsWith('.owner'))).toEqual([]);
    const admin = join(where.data, 'mirror.git', 'worktrees');
    expect(existsSync(admin) ? readdirSync(admin) : []).toEqual([]);
    expect(preserved).toBe(true);
  });

  it('waits for host git and its helpers to stop before releasing a cancelled drive', async () => {
    const where = world();
    const small = makeTestGraph('graph');
    const flow = {
      ...small.workflows.issue!,
      steps: small.workflows.issue!.steps.map(step => ({ ...step, checks: [] })),
    };
    const bin = join(where.root, 'bin');
    mkdirSync(bin);
    const pidFile = join(where.root, 'git.pid');
    const childFile = join(where.root, 'helper.pid');
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    writeFileSync(
      join(bin, 'git'),
      `#!/bin/sh\ncase " $* " in *" fetch "*)\n echo $$ > "${pidFile}"\n sleep 30 &\n echo $! > "${childFile}"\n wait\n exit 0;;\nesac\nexec "${realGit}" "$@"\n`,
      { mode: 0o755 }
    );
    const previous = process.env.PATH;
    process.env.PATH = `${bin}${delimiter}${previous}`;
    const layer = Layer.mergeAll(
      makeFolderLayer(where.tracker),
      fileStore(where.data),
      dockerSandbox({ data: where.data, origin: where.origin, cache: '' }),
      replaySession([])
    );
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            driveStored(
              flow,
              begin(flow, { id: 'run-7', subject: makeIssueSubject(7), started: fresh().started }),
              small
            )
          );
          yield* Effect.gen(function* () {
            while (!existsSync(childFile)) yield* Effect.sleep('10 millis');
          }).pipe(
            Effect.timeoutOrElse({ duration: '3 seconds', orElse: () => Effect.fail(new Error('git did not start')) })
          );
          const pid = Number(readFileSync(pidFile, 'utf8'));
          const child = Number(readFileSync(childFile, 'utf8'));
          yield* Fiber.interrupt(fiber);
          expect(startTime(pid)).toBeUndefined();
          expect(startTime(child)).toBeUndefined();
          expect(existsSync(join(where.data, '.locks', 'run-7.lock'))).toBe(false);
        }).pipe(Effect.provide(layer))
      );
    } finally {
      for (const file of [childFile, pidFile]) {
        if (existsSync(file)) {
          try {
            process.kill(Number(readFileSync(file, 'utf8')), 'SIGKILL');
          } catch {}
        }
      }
      process.env.PATH = previous;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  });

  it.each(['initialized', 'empty'])('does not steal a live run lock: %s', async kind => {
    const where = world();
    const previous = process.env.AGENTGRAPH_STATE;
    process.env.AGENTGRAPH_STATE = join(where.root, 'state');
    mkdirSync(join(where.root, 'state', 'owners'), { recursive: true });
    writeFileSync(join(where.root, 'state', 'owners', 'other'), '');
    mkdirSync(join(where.data, '.locks'), { recursive: true });
    writeFileSync(join(where.data, '.locks', 'run-7.lock'), kind === 'empty' ? '' : `${process.pid}:other`);
    const { specs, run } = services(where, [[start('a'), reply({ kind: 'ask', question: 'Continue?' })]]);
    try {
      await expect(run(driveStored(w, fresh(), graph))).rejects.toThrow();
      expect(specs).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.AGENTGRAPH_STATE;
      else process.env.AGENTGRAPH_STATE = previous;
    }
  });

  it('does not remove a replacement lock when its walk closes', async () => {
    const where = world();
    const lock = join(where.data, '.locks', 'run-7.lock');
    const { run } = services(where, [[start('a'), reply({ kind: 'ask', question: 'Continue?' })]], () => {
      writeFileSync(lock, 'replacement');
    });
    await run(driveStored(w, fresh(), graph));
    expect(readFileSync(lock, 'utf8')).toBe('replacement');
  });

  it('tells status hooks about the run change, and a failing hook does not stop the run', async () => {
    const where = world();
    const a = await writeStatusHook('a', "throw new Error('board down');");
    const b = await writeStatusHook(
      'b',
      "await ctx.files.write('seen.json', JSON.stringify({ change, found: await ctx.call(FindSubjects, { query: 'hello' }) })); await ctx.write(Number(ctx.subject.id), { kind: 'field', project: 'acme/3', field: 'Status', value: change.run.status }); await ctx.files.write('stray.json', JSON.stringify(await ctx.write(Number(ctx.subject.id) + 1, { kind: 'field', project: 'acme/3', field: 'Status', value: 'stray' })));"
    );
    const { run } = services(where, [[start('a'), reply({ kind: 'ask', question: 'Continue?' })]]);
    const fields: unknown[] = [];
    const registry = await readPlugins([folder(), a, b]);
    const asked = await run(
      Effect.flatMap(Subjects, s =>
        driveStored(w, fresh(), { ...graph, registry }).pipe(
          Effect.provideService(
            Subjects,
            wrapRequest(WriteSubject, (payload, subject, send) =>
              payload.proposal.kind === 'field'
                ? Effect.sync(
                    () => (
                      fields.push([Number(subject?.id), payload.proposal]),
                      { proposal: payload.proposal, ok: true }
                    )
                  )
                : send
            )(s)
          )
        )
      )
    );
    expect(asked).toMatchObject({ status: 'waiting', reason: 'Continue?' });
    expect(fields.at(-1)).toEqual([7, { kind: 'field', project: 'acme/3', field: 'Status', value: 'waiting' }]);
    expect(fields).not.toContainEqual([8, expect.anything()]);
    expect(JSON.parse(readFileSync(join(where.data, 'plugins', 'b', 'stray.json'), 'utf8'))).toMatchObject({
      ok: false,
      reason: 'issue 8 is outside this call',
    });
    const seen = JSON.parse(readFileSync(join(where.data, 'plugins', 'b', 'seen.json'), 'utf8'));
    expect(seen.change).toMatchObject({
      run: { id: asked.id, instance: expect.any(String), status: 'waiting', reason: 'Continue?' },
      from: { status: 'running', step: asked.step },
    });
    expect(seen.found).toEqual(expect.any(Array));
  });

  it('writes a board field through the github plugin', async () => {
    const where = world();
    const { run, specs } = services(where, [[start('a'), reply({ kind: 'ask', question: 'Continue?' })]]);
    const fields: unknown[] = [];
    const settings = { board: { project: 'acme/3', fields: { Status: { 'needs-answer': 'Stuck' } } } };
    const bridge = definePlugin({
      name: 'github',
      handlers: { 'github.setField': github().handles!['github.setField']! },
    });
    const registry = await readPlugins([folder(), board(), bridge], settings);
    await run(
      Effect.flatMap(Subjects, s =>
        driveStored(w, fresh(), { ...graph, registry }).pipe(
          Effect.provideService(
            Subjects,
            wrapRequest(WriteSubject, (payload, subject, send) =>
              payload.proposal.kind === 'field'
                ? Effect.sync(
                    () => (
                      fields.push([Number(subject?.id), payload.proposal]),
                      { proposal: payload.proposal, ok: true }
                    )
                  )
                : send
            )(s)
          )
        )
      )
    );
    expect(fields.at(-1)).toEqual([7, { kind: 'field', project: 'acme/3', field: 'Status', value: 'Stuck' }]);
    expect(specs).toHaveLength(1);
  });

  it('stamps the image and the harness versions it holds', async () => {
    const docker = fakeDocker({ 'image inspect': 'sha256:stamped' });
    const where = world();
    const small = makeTestGraph('graph');
    const flow = { ...small.workflows.issue!, steps: small.workflows.issue!.steps.map(s => ({ ...s, checks: [] })) };
    const agents = Object.fromEntries(
      Object.entries(small.agents).map(([n, a]) => [n, { ...a, package: 'opencode-ai' }])
    );
    const layer = Layer.mergeAll(
      makeFolderLayer(where.tracker),
      fileStore(where.data),
      dockerSandbox({ data: where.data, origin: where.origin, cache: '' }),
      replaySession([[start('a'), reply({ kind: 'ask', question: 'Continue?' })]])
    );
    const asked = await Effect.runPromise(
      driveStored(flow, begin(flow, { id: 'run-7', subject: makeIssueSubject(7), started: fresh().started }), {
        ...small,
        agents,
      }).pipe(Effect.provide(layer))
    ).finally(docker.restore);
    expect(asked.versions).toMatchObject({ image: 'sha256:stamped', harnesses: { opencode: '1.19.0' } });
  });

  it.each([
    ['its package version', '{"version":"1.2.3"}', '1.2.3'],
    ['unknown without a version', '{}', 'unknown'],
    ['unknown without a package.json', undefined, 'unknown'],
  ])('falls back from a failing git describe to %s', (_, pkg, version) => {
    const root = tmp('engine-root');
    writeFileSync(join(root, '.git'), 'gitdir: /nonexistent\n');
    if (pkg) writeFileSync(join(root, 'package.json'), pkg);
    expect(readEngineVersion(root)).toBe(version);
  });

  it('stamps what produced the run once, without an image on the host, and keeps it across a resume', async () => {
    const where = world();
    const ask = [start('a'), reply({ kind: 'ask', question: 'Continue?' })];
    const { run } = services(where, [ask, ask]);
    const asked = await run(driveStored(w, fresh(), graph));
    const resumed = await run(driveStored(w, { ...asked, status: 'running', versions: { engine: 'earlier' } }, graph));
    expect([asked.versions, resumed.versions]).toEqual([
      { engine: expect.stringMatching(/\S/), ...(process.env.AGENTGRAPH_CONFIG && { config: expect.any(String) }) },
      { engine: 'earlier' },
    ]);
  });

  it('drives the run as stored once it holds the lock, not the snapshot it was given', async () => {
    const where = world();
    const { specs, run } = services(where, [[start('a'), reply({ kind: 'ask', question: 'Continue?' })]]);
    const advanced: Run = { ...fresh(), step: 'review', status: 'waiting', reason: 'Ready?' };
    await run(Effect.flatMap(Store, s => s.put(advanced)));
    const { run: driven } = await run(runSteps(w, fresh(), graph));
    expect(driven).toMatchObject({ step: 'review', status: 'waiting', reason: 'Ready?' });
    expect(specs).toEqual([]);
    expect(await run(Effect.flatMap(Store, s => s.get('run-7')))).toMatchObject({ step: 'review', reason: 'Ready?' });
  });

  it.each([1, 2])('judges generated files and saves them after %i attempts', async attempts => {
    const where = world();
    const small = {
      ...graph,
      checks: {
        ...graph.checks,
        types: { ...graph.checks.types!, run: 'grep -q second input.txt' },
        claims: { ...graph.checks.claims!, each: 'cp input.txt generated.txt; echo generated.txt' },
      },
    };
    const flow = { ...w, steps: [w.steps.find(s => s.name === 'implement')!] };
    const turns = (attempts === 1 ? ['second'] : ['first', 'second']).flatMap(input => [
      [
        start('i1'),
        wrote('.gitignore', 'input.txt\n'),
        wrote('input.txt', `${input}\n`),
        wrote('generated.txt', 'before\n'),
        wrote('hello.txt', 'hello\n'),
        reply(push, pull),
      ],
      judged,
    ]);
    const { specs, run } = services(where, turns);
    const ended = await run(driveStored(flow, { ...fresh(), step: 'implement' }, small));
    expect(ended).toMatchObject({ status: 'done' });
    expect(specs.filter(s => s.check === 'claims').map(s => s.prompt)).toEqual(
      Array.from({ length: attempts }, () => expect.stringContaining('generated.txt'))
    );
    expect(git(where.origin, 'show', `refs/agentgraph/attempts/run-7/${attempts}:generated.txt`)).toBe('second');
    expect(git(where.origin, 'show', 'agentgraph/7:generated.txt')).toBe('second');
  });

  it('walks a whole run: retry in the same session, a fresh review sending it back, a round cap, an answer, a merge', async () => {
    const where = world();
    const { specs, run } = services(where, [
      [start('t1'), reply({ kind: 'comment', body: 'Brief: add hello.txt' })],
      [start('i1'), wrote('hello.txt', 'TODO\n'), { type: 'usage', input: 10, output: 5, usd: 0.5 }, reply(push, pull)],
      judged,
      [start('i1'), wrote('hello.txt', 'hello\n'), reply(push, pull)],
      judged,
      [start('r1'), reply({ kind: 'back', why: 'say hello world' })],
      [start('i1'), wrote('hello.txt', 'hello world\n'), reply(push)],
      judged,
      [start('r2'), reply({ kind: 'back', why: 'add a newline' })],
      [start('i1'), wrote('hello.txt', 'hello world\n\n'), reply(push)],
      judged,
      [start('r3'), reply({ kind: 'back', why: 'still not right' })],
      [start('r4'), reply({ kind: 'comment', body: 'Ready to merge.' })],
    ]);

    const asked = await run(driveStored(w, fresh(), graph));
    expect(asked).toMatchObject({ step: 'review', status: 'waiting', reason: 'still not right' });
    expect(asked.rounds).toEqual({ review: 2 });
    expect(asked.sessions.implement).toMatchObject({
      id: 'i1',
      home: '/homes/i1',
      newsCursor: { at: expect.any(String) },
    });

    const tracker = await run(readSubject(7));
    const pr = await run(readSubject(8));
    expect(bodies(tracker)).toEqual(['/agent', 'Brief: add hello.txt']);
    expect(readFileSync(issuePath(where.tracker, 8), 'utf8')).toContain(
      '<!-- agentgraph status -->\n> ※ Waiting for an answer at review, step 3 of 4\n'
    );
    expect(bodies(pr).at(-1)).toMatch(/^@\S+ still not right\n\nTo answer, run `agi answer 7` and your answer/);
    expect(findStatus(where.tracker, 7)).toBe('needs-answer');
    expect(pr.pull).toMatchObject({ branch: 'agentgraph/7', base: 'main' });
    expect(git(where.origin, 'show', 'agentgraph/7:hello.txt')).toBe('hello world');
    expect(pr.pull?.head).toBe(git(where.origin, 'rev-parse', 'agentgraph/7'));
    expect(existsSync(issuePath(where.tracker, 8, 'diff.patch'))).toBe(true);

    const tried = git(where.origin, 'for-each-ref', '--format=%(refname)', 'refs/agentgraph/attempts/run-7/');
    expect(tried.split('\n')).toHaveLength(8);
    expect(git(where.origin, 'show', 'refs/agentgraph/attempts/run-7/2:hello.txt')).toBe('TODO');
    expect(git(where.origin, 'show', 'refs/agentgraph/attempts/run-7/3:hello.txt')).toBe('hello');

    expect(specs.map(s => s.resume?.id)).toEqual([
      undefined,
      undefined,
      undefined,
      'i1',
      undefined,
      undefined,
      'i1',
      undefined,
      undefined,
      'i1',
      undefined,
      undefined,
    ]);
    expect(specs[2]!.prompt).toContain('+TODO');
    expect(specs[3]!.prompt).toMatch(/^types: /);
    expect(specs[6]!.prompt.split('\n\nPeople may comment')[0]).toBe('the review step sent this back: say hello world');
    expect(specs[1]!.prompt).toContain('Add hello.txt.');
    expect(specs[5]!.prompt).toContain('no hunk needs a change before it can merge');
    expect(specs[5]!.prompt).toContain('+hello');

    const trace = readTrace(where.data, 'run-7');
    const prompts = trace.flatMap(t => ('prompt' in t ? [t.prompt] : []));
    const strip = ({ mcp: _mcp, tools: _tools, ...rest }: { mcp?: unknown; tools?: unknown }) => rest;
    expect(prompts.map(strip)).toEqual(specs.filter(s => !s.check).map(strip));
    const first = trace.findIndex(t => 'prompt' in t && t.step === 'implement');
    expect(trace[first + 1]).toMatchObject({ step: 'implement', sessionEvent: { type: 'start', session: 'i1' } });
    const replayed: Partial<Run> = {};
    for (const t of trace) {
      if (!('saved' in t)) continue;
      Object.assign(replayed, t.saved);
      for (const k of t.cleared ?? []) delete replayed[k];
    }
    expect(replayed).toEqual(asked);
    const resumed = trace.flatMap(t => ('saved' in t && t.saved.sessions ? [t.saved.sessions] : []));
    expect(resumed).toContainEqual(
      expect.objectContaining({ implement: expect.objectContaining({ id: 'i1', home: '/homes/i1' }) })
    );
    const sessions = trace.flatMap(t => ('session' in t ? [t.session] : []));
    expect(sessions[1]).toEqual({ id: 'i1', resumed: false, ended: 'stop', exit: 0, usd: 0.5 });
    expect(sessions[2]).toMatchObject({ id: 'i1', resumed: true, ended: 'stop', exit: 0 });
    expect(sessions.some(s => s.id === 'j')).toBe(false);
    const types = readChecks(where.data, 'run-7').filter(t => t.check.check === 'types');
    expect(types[0]).toMatchObject({ check: { pass: false }, exit: 1 });
    expect(types[1]).toMatchObject({ check: { pass: true }, exit: 0 });
    const outcomes = trace.flatMap(t => ('outcome' in t ? [[t.step, t.outcome.kind, t.run.tries, t.run.rounds]] : []));
    expect(outcomes).toEqual([
      ['triage', 'pass', 0, {}],
      ['implement', 'failed', 1, {}],
      ['implement', 'pass', 0, {}],
      ['review', 'back', 0, { review: 1 }],
      ['implement', 'pass', 0, { review: 1 }],
      ['review', 'back', 0, { review: 2 }],
      ['implement', 'pass', 0, { review: 2 }],
      ['review', 'back', 0, { review: 2 }],
    ]);

    where.human('/agent it is fine, ship it', '2026-10-17T00:00:00.000Z');
    const said = await run(readSubjectEvents('2026-10-16T23:00:00.000Z'));
    const calls = said.flatMap(m => makeCommentCall(graph, m) ?? []);
    const answer = calls.flatMap(c => getCallOutcome(w, asked, c) ?? [])[0]!;
    expect(answer).toEqual({ kind: 'answer', text: 'it is fine, ship it' });
    const waiting = await run(driveStored(w, transition(w, asked, answer), graph));
    expect(waiting).toMatchObject({ step: 'merge', status: 'waiting', rounds: { review: 1 } });
    expect(specs.at(-1)!.prompt).toContain('it is fine, ship it');
    expect(transition(w, waiting, { kind: 'pass' })).toMatchObject({ status: 'done' });
  });

  it('starts a fresh agent anew every try and keeps a same agent and judge in one session per run', async () => {
    const where = world();
    const sessions = { implementor: 'fresh', reviewer: 'same', 'claim-checker': 'same' } as const;
    const kinds = {
      ...graph,
      agents: {
        ...graph.agents,
        ...Object.fromEntries(
          Object.entries(sessions).map(([name, session]) => [name, { ...graph.agents[name]!, session }])
        ),
      },
    };
    const { specs, run } = services(where, [
      [start('t1'), reply({ kind: 'comment', body: 'Brief: add hello.txt' })],
      [start('i1'), wrote('hello.txt', 'TODO\n'), reply(push, pull)],
      judged,
      [start('i2'), wrote('hello.txt', 'hello\n'), reply(push, pull)],
      judged,
      [start('r1'), reply({ kind: 'back', why: 'say hello world' })],
      [start('i3'), wrote('hello.txt', 'hello world\n'), reply(push)],
      judged,
      [start('r1'), reply({ kind: 'comment', body: 'Ready to merge.' })],
    ]);
    const waiting = await run(driveStored(w, fresh(), kinds));
    expect(waiting).toMatchObject({ step: 'merge', status: 'waiting' });
    expect(specs.map(s => s.resume?.id)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      'j',
      undefined,
      undefined,
      'j',
      'r1',
    ]);
    expect(specs[3]!.prompt).toContain('Add hello.txt.');
    expect(specs[3]!.prompt).toContain('types: ');
    expect(specs[4]!.prompt).toMatch(/^The change may have moved since you last judged it/);
    expect(specs[8]!.prompt).toContain('+hello world');
    expect(waiting.sessions).toMatchObject({
      implement: { id: 'i3', harness: 'opencode' },
      review: { id: 'r1', same: true },
    });
    expect(waiting.judges).toEqual({ claims: { id: 'j', home: '/homes/j', harness: 'opencode' } });
  });

  it('judges each item as one more turn of the session of a same agent', async () => {
    const where = world();
    const { specs, run } = services(where, [
      [start('r'), reply({ kind: 'comment', body: 'One.' })],
      [start('r'), reply({ kind: 'comment', body: 'Two.' })],
    ]);
    const fan = { ...w, steps: [{ name: 'review', does: { agent: 'reviewer' }, checks: [], tries: 1, each: 'seq 2' }] };
    const same = {
      ...graph,
      agents: { ...graph.agents, reviewer: { ...graph.agents.reviewer!, session: 'same' as const } },
    };
    const done = await run(
      driveStored(
        fan,
        begin(fan, { id: 'run-7', subject: makeIssueSubject(7), started: '2026-10-16T00:00:01.000Z' }),
        same
      )
    );
    expect(done.status).toBe('done');
    expect(specs.map(s => s.resume?.id)).toEqual([undefined, 'r']);
    expect(specs[0]!.prompt).toMatch(/## Item\n\n1$/);
    expect(specs[1]!.prompt).not.toContain('Add hello.txt.');
    expect(specs[1]!.prompt).toContain('## Item\n\n2');
  });

  it('writes to the tracker under the run, its step, the session that proposed the write and its operation', async () => {
    const where = world();
    const { marks, run } = services(where, [
      [start('t1'), reply({ kind: 'comment', body: 'Brief: add hello.txt' })],
      [start('i1'), wrote('hello.txt', 'hello\n'), reply(push, pull)],
      judged,
      [start('r1'), reply({ kind: 'back', why: 'say hello world' })],
    ]);
    await run(driveStored(w, fresh(), graph));
    const at = (step: string, session?: string) => ({ run: 'run-7', step, ...(session && { session }) });
    const landed = (step: string, session: string) => ({ ...at(step, session), operation: expect.any(String) });
    expect(marks).toEqual([
      ['comment', landed('triage', 't1')],
      ['push', landed('implement', 'i1')],
      ['pull_request', landed('implement', 'i1')],
    ]);
    const review = (await run(findSubjects({}))).find(t => t.pull)!;
    const raw = execFileSync('grep', [
      '-rhoE',
      'agentgraph run=run-7 [^>]*',
      dirname(issuePath(where.tracker, review.number)),
    ]);
    expect(String(raw).trim().split('\n')).toEqual([
      expect.stringMatching(/^agentgraph run=run-7 step=implement session=i1 operation=\w+ at=\S+ --$/),
      expect.stringMatching(/^agentgraph run=run-7 step=implement session=i1 operation=\w+ at=\S+ --$/),
    ]);
  });

  it('inherits graph resources and isolates step overrides across sessions, scripts and checks', async () => {
    const where = world();
    const flow = {
      ...w,
      steps: [
        { name: 'screenshots', does: { agent: 'reviewer' }, checks: ['types'], tries: 1, limits: { memory: '8g' } },
        { name: 'script', does: { run: 'true', tools: [] }, checks: [], tries: 1, limits: { cpus: 4 } },
        { name: 'describe', does: { agent: 'reviewer' }, checks: [], tries: 1 },
        w.steps.at(-1)!,
      ],
    };
    const configured = {
      ...graph,
      limits: { ...graph.limits, memory: '6g', cpus: 2 },
      checks: { ...graph.checks, types: { ...graph.checks.types!, run: 'true' } },
    };
    const { specs, commands, run } = services(where, [
      [start('s1'), reply()],
      [start('d1'), reply()],
    ]);
    const done = await run(driveStored(flow, begin(flow, fresh()), configured));
    expect(done).toMatchObject({ step: 'merge', status: 'waiting' });
    expect(specs.map(s => s.limits)).toEqual([
      expect.objectContaining({ memory: '8g', cpus: 2 }),
      expect.objectContaining({ memory: '6g', cpus: 2 }),
    ]);
    expect(commands.map(c => c.limits)).toEqual([
      expect.objectContaining({ memory: '8g', cpus: 2 }),
      expect.objectContaining({ memory: '6g', cpus: 4 }),
    ]);
    expect(configured.limits).toMatchObject({ memory: '6g', cpus: 2 });
  });

  it.each([undefined, ['screenshots']])(
    'passes a framed screenshot reply only to a step that reads it: %s',
    async reads => {
      const where = world();
      const screenshots = { name: 'screenshots', does: { agent: 'reviewer' }, checks: [], tries: 1 };
      const describe = { name: 'describe', does: { agent: 'reviewer' }, checks: [], tries: 1, ...(reads && { reads }) };
      const flow = { ...w, steps: [screenshots, describe, w.steps.at(-1)!] };
      const table =
        '| Page / region | Theme / width | Before | After |\n| --- | --- | --- | --- |\n| Home | dark desktop | ![before](https://images.example/before.png) | ![after](https://images.example/after.png) |';
      const { specs, run } = services(where, [
        [start('s1'), { type: 'end', final: table, ended: 'stop', exit: 0 }],
        [start('d1'), reply()],
      ]);
      const done = await run(driveStored(flow, begin(flow, fresh()), graph));
      expect(done).toMatchObject({ step: 'merge', status: 'waiting' });
      expect(specs[1]!.prompt.includes(table)).toBe(reads !== undefined);
      expect(specs[1]!.prompt.includes(`## What the screenshots step reported\n\n${table}`)).toBe(reads !== undefined);
      expect(git(where.origin, 'ls-tree', '-r', 'refs/agentgraph/runs/run-7')).not.toContain('.screenshots');
    }
  );

  const ended = (text: string) => [start(text), { type: 'end' as const, final: text, ended: 'stop' as const, exit: 0 }];

  it('runs two reviews together, each in its own step, and hands both reports to the triage', async () => {
    const step = (name: string, more = {}) => ({ name, does: { agent: 'reviewer' }, checks: [], tries: 1, ...more });
    const flow = {
      ...w,
      steps: [
        step('review-a', { reads: [], beside: ['review-b'] }),
        step('review-b', { reads: [], beside: ['review-a'] }),
        step('triage', { reads: ['review-a', 'review-b'] }),
        w.steps.at(-1)!,
      ],
    };
    const replay = async (r: Run) => {
      const where = world();
      const { specs, run } = services(where, [ended('finding A'), ended('finding B'), [start('t'), reply()]]);
      const done = await run(driveStored(flow, r, graph));
      return { where, specs, done, trace: readTrace(where.data, 'run-7') };
    };
    const { specs, done, trace } = await replay(begin(flow, fresh()));
    expect(done).toMatchObject({ step: 'merge', status: 'waiting' });
    const prompts = trace.flatMap((t, i) => ('prompt' in t ? [[t.step, i] as const] : []));
    const ends = trace.flatMap((t, i) => ('sessionEvent' in t && t.sessionEvent.type === 'end' ? [i] : []));
    const said = Object.fromEntries(
      trace.flatMap(t =>
        'sessionEvent' in t && t.sessionEvent.type === 'end' ? [[t.step, t.sessionEvent.final.split('\n')[0]]] : []
      )
    );
    expect(prompts.map(([name]) => name).toSorted()).toEqual(['review-a', 'review-b', 'triage']);
    expect(Math.max(prompts[0]![1], prompts[1]![1])).toBeLessThan(Math.min(...ends));
    expect([said['review-a'], said['review-b']].toSorted()).toEqual(['finding A', 'finding B']);
    expect([specs[0]!.prompt, specs[1]!.prompt].join('\n')).not.toMatch(/finding [AB]/);
    expect(specs[2]!.prompt).toContain(
      `## What the review-a step reported\n\n${said['review-a']}\n\n## What the review-b step reported\n\n${said['review-b']}`
    );
    const restarted = await replay(begin(flow, fresh(), flow.steps[1]));
    expect(restarted.trace.flatMap(t => ('prompt' in t ? [t.step] : [])).toSorted()).toEqual([
      'review-a',
      'review-b',
      'triage',
    ]);
  });

  it('lets a later step rewrite the title and body of the open pull request', async () => {
    const where = world();
    const describe = { name: 'describe', does: { agent: 'implementor' }, checks: [], tries: 1 };
    const describing = { ...w, steps: [...w.steps.slice(0, -1), describe, w.steps.at(-1)!] };
    const { run } = services(where, [
      [start('t1'), reply({ kind: 'comment', body: 'Brief' })],
      [start('i1'), wrote('hello.txt', 'hello\n'), reply(push, pull)],
      judged,
      [start('r1'), reply({ kind: 'comment', body: 'Looks right.' })],
      [start('d1'), reply({ ...pull, title: 'feat: greet', body: 'Adds `hello.txt`.' })],
    ]);
    expect(await run(driveStored(describing, fresh(), graph))).toMatchObject({ step: 'merge', status: 'waiting' });
    expect(await run(readSubject(8))).toMatchObject({ title: 'feat: greet', body: 'Adds `hello.txt`.' });
    await run(writeSubject(7, { ...pull, title: 'feat: greet', body: 'Rewritten.' }));
    expect(readFileSync(issuePath(where.tracker, 8), 'utf8')).toMatch(
      /\n<!-- agentgraph status -->\n> ※ Waiting for review at merge, [^]*<!-- end agentgraph status -->\n\nRewritten\.\n$/
    );
  });

  it('forbids committing and pushing in the prompt but leaves reading with git to the agent', async () => {
    const where = world();
    const { specs, run } = services(where, [[start('r'), reply({ kind: 'comment', body: 'Looked.' })]]);
    await run(
      driveStored(
        w,
        begin(w, { id: 'run-7', subject: makeIssueSubject(7), started: '2026-10-16T00:00:01.000Z' }),
        graph
      )
    );
    expect(specs[0]!.prompt).toContain('so do not commit, push or post to the tracker yourself');
    expect(specs[0]!.prompt).not.toContain('do not run git');
  });

  it('takes an ask about the runner as a question for a person, asked once', async () => {
    const where = world();
    const stuck = [start('t'), reply({ kind: 'ask', runner: 'the npm registry is blocked' })];
    const { specs, run } = services(where, [stuck, stuck]);
    const asked = await run(driveStored(w, fresh(), graph));
    expect(specs).toHaveLength(1);
    expect(asked).toMatchObject({ step: 'triage', status: 'waiting', reason: 'the npm registry is blocked' });
    expect([asked.waiting, asked.retried]).toEqual([undefined, undefined]);
    const said = (await run(readSubject(7))).events.flatMap(m => m.comment?.body ?? []);
    expect(said.filter(b => b.includes('npm registry'))).toHaveLength(1);
  });

  it.each([
    ['', []],
    [', also over a back the step may not propose', [{ kind: 'back', why: 'redo' }]],
  ])('parks a quiet run whose agent says the runner blocks it, so a person can resume it%s', async (_, back) => {
    const where = world();
    const quiet = { ...w, on: { ...w.on, conflict: {} } };
    const stuck = [start('t'), reply(...back, { kind: 'ask', runner: 'the npm registry is blocked' })];
    const { specs, run } = services(where, [stuck, stuck]);
    const parked = await run(driveStored(quiet, fresh(), graph));
    expect([specs.length, isParked(parked), parked.reason]).toEqual([
      2,
      true,
      'SandboxError: the agent is blocked: the npm registry is blocked',
    ]);
  });

  it('opens one session over all items when a step fans out past 20', async () => {
    const where = world();
    const { specs, run } = services(where, [[start('r'), reply({ kind: 'comment', body: 'Looked.' })]]);
    const fan = {
      ...w,
      steps: [{ name: 'review', does: { agent: 'reviewer' }, checks: [], tries: 1, each: 'seq 21' }],
    };
    const done = await run(
      driveStored(
        fan,
        begin(fan, { id: 'run-7', subject: makeIssueSubject(7), started: '2026-10-16T00:00:01.000Z' }),
        graph
      )
    );
    expect(done.status).toBe('done');
    expect(specs).toHaveLength(1);
    expect(specs[0]!.prompt).toContain('1\n\n2\n\n');
    expect(specs[0]!.prompt).toContain('\n\n21');
  });

  it('shows a judging agent the diff host git sees, whatever attributes the checkout sets', async () => {
    const where = world();
    const { specs, run } = services(where, [
      [start('t1'), reply({ kind: 'comment', body: 'Brief' })],
      [start('i1'), wrote('.gitattributes', '* -diff\n'), wrote('hello.txt', 'hello\n'), reply(push, pull)],
      judged,
      [start('r1'), reply({ kind: 'ask', question: 'Done?' })],
    ]);
    await run(driveStored(w, fresh(), graph));
    expect(specs[2]!.agent).toBe('claim-checker');
    expect(specs[2]!.prompt).toContain('+hello');
    expect(specs[2]!.prompt).not.toContain('Binary files');
  });

  it('ends the run at once when a stop check fails: no try spent, nothing lands, the findings posted', async () => {
    const where = world();
    const { specs, run } = services(where, [
      [start('t1'), reply({ kind: 'comment', body: 'Brief' })],
      [start('i1'), wrote('hello.txt', 'hello\n'), wrote('secret.txt', 'key\n'), reply(push, pull)],
      judged,
    ]);
    const stopped = await run(driveStored(w, fresh(), graph));
    expect(stopped).toMatchObject({ step: 'implement', status: 'stopped', tries: 0 });
    expect(stopped.reason).toMatch(/^safety: /);
    expect(specs).toHaveLength(3);
    expect(() => git(where.origin, 'rev-parse', '--verify', '-q', 'agentgraph/7')).toThrow();
    const issue = await run(readSubject(7));
    expect(bodies(issue).at(-1)).toBe('Brief');
    expect(readFileSync(issuePath(where.tracker, 7), 'utf8')).toContain('\n> ※ Stopped at implement, step 2 of 4\n');
    expect(findStatus(where.tracker, 7)).toBe('stopped');
    const runs = await run(Effect.flatMap(Store, s => s.list({ status: 'stopped' })));
    expect(runs.map(r => r.id)).toEqual(['run-7']);
  });

  it('leaves the label and the comments to the loud runs when a quiet run works on the issue', async () => {
    const where = world();
    const retro = { ...w, name: 'retro', on: { conflict: {} } };
    const quiet = { ...graph, workflows: { ...graph.workflows, retro } };
    const { run } = services(where, []);
    const comments = async () => bodies(await run(readSubject(7)));
    const settle = async (r: Run) => void (await run(writeRun(quiet, r)));
    await settle({ ...fresh(), status: 'waiting', reason: 'Which one?' });
    const asked = await comments();
    const working = {
      ...begin(retro, { id: 'retro-7', subject: makeIssueSubject(7), started: '2026-10-16T00:00:02.000Z' }),
      parent: 'run-7',
    };
    await settle(working);
    await settle({ ...working, status: 'stopped', reason: 'nothing to learn' });
    expect([findStatus(where.tracker, 7), await comments()]).toEqual(['needs-answer', asked]);
    await settle({ ...fresh(), status: 'done' });
    expect(findStatus(where.tracker, 7)).toBe('done');
  });

  it('shows a status the tracker refused on the next poll of the tracker plugin, with no new transition', async () => {
    const where = world();
    const { run } = services(where, [
      [start('t1'), reply({ kind: 'comment', body: 'Brief' })],
      [start('i1'), wrote('secret.txt', 'key\n'), reply(push, pull)],
      judged,
    ]);
    const registry = await readPlugins([limits(), folder()]);
    const refusing = join(where.tracker, 'stopped');
    mkdirSync(refusing);
    chmodSync(refusing, 0o555);
    await run(driveStored(w, fresh(), { ...graph, registry }));
    expect(findStatus(where.tracker, 7)).toBe('working');
    chmodSync(refusing, 0o755);
    const host = { data: where.data, env: {} };
    const instance = {
      name: basename(dirname(where.data)),
      repo: graph.repo,
      every: 1,
      data: where.data,
      on: {},
      tracker: { plugin: 'folder', dir: where.tracker },
    };
    await registry.instancesChanged.folder!({ ...host, instances: [instance] });
    await registry.instancesChanged.folder!({ ...host, instances: [] });
    expect(findStatus(where.tracker, 7)).toBe('stopped');
  });

  it.each([
    [{ stopped: 'halted', done: 'shipped' }, 'halted'],
    [false, ''],
  ] as const)('shows the status by the names in the folder plugin status: %j', async (status, folder) => {
    const where = world();
    const { run } = services(where, [
      [start('t1'), reply({ kind: 'comment', body: 'Brief' })],
      [start('i1'), wrote('secret.txt', 'key\n'), reply(push, pull)],
      judged,
    ]);
    await run(
      driveStored(w, fresh(), {
        ...graph,
        keys: [{ at: 'settings', name: '', path: 'settings.yaml', blocks: { plugins: { folder: { status } } } }],
      })
    );
    expect(findStatus(where.tracker, 7)).toBe(folder);
  });

  it('traces a ref to the full output of every check it ran, which the store resolves', async () => {
    const where = world();
    const { run } = services(where, [
      [start('t1'), reply({ kind: 'comment', body: 'Brief' })],
      [start('i1'), wrote('hello.txt', 'hello\n'), reply(push, pull)],
      judged,
    ]);
    const loud = makeTestGraph('kit', {
      types: { run: 'echo types ok' },
      safety: { run: 'echo secret.txt found; exit 1' },
      claims: { agent: 'claim-checker' },
    });
    await run(driveStored(w, fresh(), loud));
    const logged = readChecks(where.data, 'run-7').filter(t => t.log);
    const texts = await run(Effect.forEach(logged, t => Effect.flatMap(Store, s => s.readLog(t.log!.hash))));
    const byName = logged.map((t, i) => [t.check.check, t.check.pass, texts[i]] as const);
    expect(byName.sort(([a], [b]) => a.localeCompare(b))).toEqual([
      ['claims', true, expect.stringContaining('"prompt"')],
      ['safety', false, 'secret.txt found\n'],
      ['types', true, 'types ok\n'],
    ]);
    expect(logged.map(t => t.log!.bytes)).toEqual(texts.map(t => Buffer.byteLength(t!)));
  });

  it('measures a rework of its own open pull request from the pull request base, so a check sees earlier commits too', async () => {
    const where = world();
    const clone = join(where.root, 'clone');
    git(where.root, 'clone', '-q', where.origin, clone);
    git(clone, 'checkout', '-q', '-b', 'agentgraph/8');
    writeFileSync(join(clone, 'CHAT.md'), 'early\n');
    git(clone, 'add', '-A');
    git(clone, 'commit', '-q', '-m', 'Touch CHAT.md');
    git(clone, 'push', '-q', 'origin', 'agentgraph/8');
    writeIssueAt(
      issuePath(where.tracker, 8),
      '---\ntitle: Add hello\nstate: open\nauthor: agentgraph[bot]\n---\n\nCloses #7\n'
    );
    writeIssueAt(
      issuePath(where.tracker, 8, 'pull.json'),
      JSON.stringify({ branch: 'agentgraph/8', base: 'main', head: git(clone, 'rev-parse', 'HEAD') })
    );
    const { run } = services(where, [
      [start('t1'), reply({ kind: 'comment', body: 'Brief' })],
      [start('i1'), wrote('hello.txt', 'hello\n'), reply({ ...push, branch: 'agentgraph/8' })],
    ]);
    const scoped = makeTestGraph('kit', {
      safety: { run: '! git diff --name-only $AGENTGRAPH_BASE | grep -qx CHAT.md' },
    });
    const stopped = await run(
      driveStored(w, begin(w, { id: 'run-8', subject: makeIssueSubject(8), started: fresh().started }), scoped)
    );
    expect(stopped).toMatchObject({ step: 'implement', status: 'stopped' });
    expect(stopped.reason).toMatch(/^safety: /);
  });

  it('lets a check read the issue as the agent saw it, its number and the reply', async () => {
    const where = world();
    const { specs, commands, run } = services(where, [
      [start('t1'), reply({ kind: 'comment', body: 'Brief: add hello.txt' })],
      [start('i1'), wrote('hello.txt', 'hello\n'), reply(push, pull)],
    ]);
    const reads = makeTestGraph('kit', {
      safety: { run: 'cat "$AGENTGRAPH_CONTEXT"; echo "issue $AGENTGRAPH_ISSUE"; cat "$AGENTGRAPH_REPLY"; exit 1' },
    });
    const stopped = await run(driveStored(w, fresh(), reads));
    expect(stopped.reason).toContain('## #7 Add a greeting\n\nAdd hello.txt.');
    expect(stopped.reason).toContain(': Brief: add hello.txt');
    expect(stopped.reason).toContain('issue 7\nDone.');
    const seen = stopped.reason!.slice('safety: '.length, stopped.reason!.indexOf('issue 7'));
    expect(specs[1]!.prompt).toContain(seen.trim());
    expect(commands.find(c => c.env.AGENTGRAPH_CONTEXT)?.env).toMatchObject({
      AGENTGRAPH_CONTEXT: '/input/context.md',
      AGENTGRAPH_REPLY: '/input/reply.md',
    });
    expect(JSON.stringify([specs, commands.map(c => [c.args, c.env])])).not.toContain('agentgraph-input-');
  });

  it('prompts a step with its skill, then the skills it uses, in order', async () => {
    const where = world();
    const { specs, run } = services(where, [[start('t1'), reply({ kind: 'ask', question: 'Which file?' })]]);
    const rules = { name: 'rules', path: 'skills/rules.md', body: 'Keep it small.' };
    const uses = { ...graph.skills.triage!, uses: ['rules', 'implement'] };
    const triage = { ...graph.agents.triager!, tools: ['inspect'] };
    await run(
      driveStored(w, fresh(), {
        ...graph,
        agents: { ...graph.agents, triager: triage },
        skills: { ...graph.skills, rules, triage: uses },
      })
    );
    expect(specs[0]!.prompt).toContain('You are triage.\n\nKeep it small.\n\nYou are implement.');
    expect(specs[0]!.prompt).toContain('People may comment while you work: /input/news.md holds what is new');
    expect(specs[0]!.prompt).toContain('Use /scratch for large temporary files');
    expect(specs[0]!.read).toEqual(['/input', '/output']);
  });

  it('fails an implementing try that changed nothing, with feedback, instead of passing it on', async () => {
    const where = world();
    const { specs, run } = services(where, [
      [start('t1'), reply({ kind: 'comment', body: 'Brief: add hello.txt' })],
      [start('i1'), reply({ kind: 'comment', body: 'This already appears to be implemented.' })],
      [start('i1'), reply({ kind: 'ask', question: 'Is it done already?' })],
    ]);
    const asked = await run(driveStored(w, fresh(), graph));
    expect(asked).toMatchObject({ step: 'implement', status: 'waiting', reason: 'Is it done already?' });
    expect(specs[2]!.prompt).toContain('no change was made');
    const outcomes = readTrace(where.data, 'run-7').flatMap(t => ('outcome' in t ? [t.outcome] : []));
    expect(outcomes).toContainEqual(
      expect.objectContaining({ kind: 'failed', problems: [expect.stringMatching(/^no change was made/)] })
    );
  });

  it('parks at once with what to fix on the host when the sandbox cannot start there', async () => {
    const where = world();
    const detail =
      'The image ghcr.io/x/sandbox:1 is missing on the runner host. Run `docker pull ghcr.io/x/sandbox:1` there.';
    const missing = Layer.effect(
      Sandbox,
      Effect.map(Sandbox, s => ({ ...s, checkout: () => Effect.fail(new SandboxError({ reason: 'host', detail })) }))
    ).pipe(Layer.provide(hostSandbox(where.origin)));
    const layer = Layer.mergeAll(makeFolderLayer(where.tracker), fileStore(where.data), missing, replaySession([]));
    const parked = await Effect.runPromise(driveStored(w, fresh(), graph).pipe(Effect.provide(layer)));
    expect(parked).toMatchObject({ status: 'waiting', waiting: { on: 'engine' } });
    const outcomes = readTrace(where.data, 'run-7').flatMap(t => ('outcome' in t ? [t.outcome] : []));
    expect(outcomes).toEqual([{ kind: 'ask', question: `SandboxError: ${detail}` }]);
  });

  it('parks the run at its step when a session cannot run, and an answer tries that step again', async () => {
    const where = world();
    const { run } = services(where, []);
    const parked = await run(driveStored(w, { ...fresh(), feedback: 'fix the typo' }, graph));
    expect(parked).toMatchObject({ step: 'triage', status: 'waiting', feedback: 'fix the typo' });
    expect(parked.waiting).toEqual({ on: 'engine' });
    const stops = readTrace(where.data, 'run-7').flatMap(t => ('outcome' in t ? [t.outcome] : []));
    expect(stops).toContainEqual({ kind: 'ask', question: 'SessionStop: no scripted session left' });
    const sessions = readTrace(where.data, 'run-7').flatMap(t => ('session' in t ? [t.session] : []));
    expect(sessions[0]).toEqual({ resumed: false, ended: 'provider', usd: 0 });
    const again = services(where, [[start('t1'), reply({ kind: 'ask', question: 'Which file?' })]]);
    const resumed = await again.run(driveStored(w, transition(w, parked, { kind: 'answer', text: 'go on' }), graph));
    expect(resumed).toMatchObject({ step: 'triage', status: 'waiting', reason: 'Which file?' });
    expect(again.specs[0]!.prompt).toContain('go on');
    expect(again.specs[0]!.prompt).toContain('fix the typo');
    expect(resumed.retried).toBeUndefined();
  });

  it.each([
    'Failed to authenticate. API Error: 401 OAuth access token is invalid.',
    'Invalid API key · Fix external API key',
  ])('stops at once when the provider rejects the login: %s', async final => {
    const where = world();
    const { run } = services(where, [[start('t1'), { type: 'end', final, ended: 'error', exit: 1 }]]);
    const stopped = await run(driveStored(w, fresh(), graph));
    expect(stopped).toMatchObject({ status: 'stopped', reason: expect.stringContaining('rejected the key or login') });
    expect(readTrace(where.data, 'run-7').flatMap(t => ('session' in t ? [t.session.ended] : []))).toContain('login');
    expect(
      readTrace(where.data, 'run-7').some(t => 'outcome' in t && t.outcome.kind === 'stop' && t.failure === 'login')
    ).toBe(true);
  });

  it('never writes a proxy key into the trace, even when the harness prints it', async () => {
    const where = world();
    const key = 'sk-bh-fake-0123456789abcdef';
    const sandbox = Layer.effect(
      Sandbox,
      Effect.map(Sandbox, s => ({
        ...s,
        lines: () =>
          Stream.fromIterable([
            JSON.stringify({ type: 'text', sessionID: 's1', part: { type: 'text', text: `the key is ${key}` } }),
            JSON.stringify({
              type: 'tool_use',
              sessionID: 's1',
              part: {
                type: 'tool',
                tool: 'bash',
                callID: 'c1',
                state: { status: 'completed', input: { command: 'env' }, output: `AGENTGRAPH_LLM_API_KEY=${key}` },
              },
            }),
            { code: 0 },
          ]),
      }))
    ).pipe(Layer.provide(hostSandbox(where.origin)));
    const keys = Redacted.make(
      Object.keys(graph.agents)
        .map(agent => `${agent}=${key}`)
        .join(',')
    );
    const session = harnessSession({ data: where.data, proxy: { url: 'http://proxy', keys }, harnesses }).pipe(
      Layer.provide(sandbox)
    );
    const layer = Layer.mergeAll(makeFolderLayer(where.tracker), fileStore(where.data), sandbox, session);
    await Effect.runPromise(driveStored(w, fresh(), graph).pipe(Effect.provide(layer)));
    const text = readFileSync(join(where.data, 'run-7', 'trace.jsonl'), 'utf8');
    expect(text).toContain('"prompt"');
    expect(text).toContain('AGENTGRAPH_LLM_API_KEY=[redacted]');
    expect(text).not.toContain(key);
  });
});

describe('setup', () => {
  const stopping = (): SessionEvent[][] => [
    [start('t1'), reply({ kind: 'comment', body: 'Brief' })],
    [start('i1'), wrote('hello.txt', 'hello\n'), wrote('secret.txt', 'key\n'), reply(push, pull)],
  ];

  it('runs once per checkout with network before the first step', async () => {
    const where = world();
    const { order, commands, run } = services(where, stopping());
    await run(driveStored(w, fresh(), { ...graph, setup: 'test -e README.md' }));
    const setups = commands.filter(c => c.args.includes('test -e README.md'));
    expect(setups).toHaveLength(1);
    expect(order[0]).toBe(setups[0]);
    expect(setups[0]).toMatchObject({ cmd: 'sh', network: 'proxy' });
    expect(commands.length).toBeGreaterThan(1);
    expect(commands.slice(1).every(c => c.network === 'none')).toBe(true);
    const setup = readTrace(where.data, 'run-7').flatMap(t => ('setup' in t ? [t] : []));
    expect(setup).toEqual([expect.objectContaining({ step: 'triage', setup: { ms: expect.any(Number), exit: 0 } })]);
  });

  it('starts a workflow of read-only agents without the sandbox setup', async () => {
    const where = world();
    const graphs: unknown[] = [];
    const commands: SandboxCommand[] = [];
    const sandbox = Layer.effect(
      Sandbox,
      Effect.map(Sandbox, s => ({
        ...s,
        checkout: (...args: Parameters<typeof s.checkout>) => (graphs.push(args[1]), s.checkout(...args)),
        exec: (c: SandboxCommand, work: Parameters<typeof s.exec>[1]) => (commands.push(c), s.exec(c, work)),
      }))
    ).pipe(Layer.provide(hostSandbox(where.origin)));
    const layer = Layer.mergeAll(
      makeFolderLayer(where.tracker),
      fileStore(where.data),
      sandbox,
      replaySession(stopping().slice(0, 1))
    );
    const triager = { ...graph.agents.triager!, readonly: true as const };
    const readonly = { ...graph, setup: 'test -e README.md', agents: { ...graph.agents, triager } };
    await Effect.runPromise(
      driveStored({ ...w, steps: w.steps.slice(0, 1) }, fresh(), readonly).pipe(Effect.provide(layer))
    );
    expect(graphs).toEqual([expect.objectContaining({ readonly: true })]);
    expect(commands.some(c => c.args.includes('test -e README.md'))).toBe(false);
  });

  it('traces the memory and CPU time the setup and session containers reported', async () => {
    const where = world();
    const used = { peak: 2 ** 30, cpu: 1200, oom: true as const };
    const sandbox = Layer.effect(
      Sandbox,
      Effect.map(Sandbox, s => ({
        ...s,
        exec: (c: SandboxCommand, work: Parameters<typeof s.exec>[1]) =>
          Effect.map(s.exec(c, work), e => ({ ...e, used })),
        lines: () => Stream.fromIterable([{ code: 0, used }]),
      }))
    ).pipe(Layer.provide(hostSandbox(where.origin)));
    const session = harnessSession({
      data: where.data,
      proxy: { url: 'http://proxy', keys: Redacted.make('') },
      harnesses,
    }).pipe(Layer.provide(sandbox));
    const layer = Layer.mergeAll(makeFolderLayer(where.tracker), fileStore(where.data), sandbox, session);
    await Effect.runPromise(
      driveStored(w, fresh(), { ...graph, setup: 'test -e README.md' }).pipe(Effect.provide(layer))
    );
    const trace = readTrace(where.data, 'run-7');
    expect(trace.flatMap(t => ('setup' in t ? [t.setup.used] : []))).toContainEqual(used);
    expect(trace.flatMap(t => ('session' in t ? [t.session.used] : []))).toContainEqual(used);
  });

  it('traces how many files the checkout wrote over the shared cache', async () => {
    const where = world();
    const sandbox = Layer.effect(
      Sandbox,
      Effect.map(Sandbox, s => ({
        ...s,
        checkout: (...args: Parameters<typeof s.checkout>) =>
          Effect.map(s.checkout(...args), made => ({ ...made, written: async () => 2 })),
      }))
    ).pipe(Layer.provide(hostSandbox(where.origin)));
    const layer = Layer.mergeAll(
      makeFolderLayer(where.tracker),
      fileStore(where.data),
      sandbox,
      replaySession(stopping())
    );
    await Effect.runPromise(driveStored(w, fresh(), graph).pipe(Effect.provide(layer)));
    const cache = readTrace(where.data, 'run-7').flatMap(t => ('cache' in t ? [t.cache] : []));
    expect(cache).toEqual([{ files: 2 }]);
  });

  it('parks the run as infra with the output when setup fails, before any step', async () => {
    const where = world();
    const { specs, run } = services(where, []);
    const failing = { ...graph, setup: 'echo registry unreachable; exit 3' };
    const parked = await run(Effect.flatMap(driveStored(w, fresh(), failing), r => driveStored(w, r, failing)));
    expect(parked).toMatchObject({ step: 'triage', status: 'waiting', tries: 0 });
    expect(specs).toHaveLength(0);
    const stops = readTrace(where.data, 'run-7').flatMap(t => ('outcome' in t ? [t.outcome] : []));
    expect(stops).toContainEqual({ kind: 'ask', question: 'SandboxError: setup exited 3: registry unreachable' });
    expect(readTrace(where.data, 'run-7').some(t => 'setup' in t && t.setup.exit === 3)).toBe(true);
  });

  it('runs nothing with network when the graph has no setup', async () => {
    const where = world();
    const { commands, run } = services(where, stopping());
    await run(driveStored(w, fresh(), graph));
    expect(commands.length).toBeGreaterThan(0);
    expect(commands.some(c => c.network === 'proxy')).toBe(false);
  });
});
