import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { Effect, Exit, Stream } from 'effect';
import { Sandbox } from '../src/sandbox.ts';
import { describe, expect, it } from 'vitest';
import { runInstruction } from '../src/run/instruction.ts';
import { makeRunStart, pickCallRun, readOwner, startWorkflowRun } from '../src/run/start.ts';
import { syncIssue } from '../src/run/sync.ts';
import { Store, writeFileAtomic } from '../src/store.ts';
import { Subjects } from '../src/subjects.ts';
import { begin } from '../src/workflow.ts';
import { runStepChecks } from '../src/run/check.ts';
import { readFileUnder } from '../src/read.ts';
import { makeCliCall, reply, result, start } from './fixtures.ts';
import { fresh, graph, readChecks, readTrace, services, w, world, driveStored } from './world.ts';
import type { SessionSpec } from '../src/schemas.ts';
import { makeIssueSubject } from './kit.ts';
import { getSha } from '../src/hash.ts';

const ask = (question: string) => ({ kind: 'ask', question });

const plantOnce = (plant: (output: string) => void) => {
  let planted = false;
  return (spec: SessionSpec) => {
    if (!planted) plant(spec.output!);
    planted = true;
  };
};

describe('session input and output', () => {
  it('gives each session its own input and output under the run, and keeps only an output with files in it', async () => {
    const where = world();
    mkdirSync(join(where.data, 'run-7', 'files', 'notes'), { recursive: true });
    writeFileSync(join(where.data, 'run-7', 'files', 'notes', 'a.md'), 'attached\n');
    const seen: { input: string; output: string; files: string[] }[] = [];
    const { specs, run } = services(
      where,
      [
        [start('t1'), reply({ kind: 'comment', body: 'Brief: add hello.txt' })],
        [start('i1'), reply(ask('Which greeting?'))],
      ],
      spec => {
        seen.push({ input: spec.input!, output: spec.output!, files: readdirSync(spec.input!).sort() });
        expect(readFileSync(join(spec.input!, 'issue.md'), 'utf8')).toContain('## #7 Add a greeting');
        expect(readFileSync(join(spec.input!, 'files', 'notes', 'a.md'), 'utf8')).toBe('attached\n');
        if (seen.length === 2) writeFileSync(join(spec.output!, 'notes.txt'), 'kept\n');
      }
    );
    const asked = await run(driveStored(w, fresh(), graph));
    expect(asked).toMatchObject({ status: 'waiting', reason: 'Which greeting?' });
    expect(seen.map(s => s.files)).toEqual([
      expect.arrayContaining(['files', 'issue.md', 'news.md']),
      expect.arrayContaining(['files', 'issue.md', 'news.md']),
    ]);
    expect(new Set(seen.flatMap(s => [s.input, s.output])).size).toBe(4);
    expect(specs.map(s => s.read)).toEqual([
      ['/input', '/output'],
      ['/input', '/output'],
    ]);
    const keys = readTrace(where.data, 'run-7').flatMap(t => ('prompt' in t && t.key ? [t.key] : []));
    expect(seen.map(s => s.input)).toEqual(keys.map(key => join(where.data, 'run-7', key, 'input')));
    expect(seen.map(s => existsSync(s.input))).toEqual([false, false]);
    expect(seen.map(s => existsSync(s.output))).toEqual([false, true]);
    expect(readFileSync(join(seen[1]!.output, 'notes.txt'), 'utf8')).toBe('kept\n');
  });

  it('keeps only regular files and directories of a session output', async () => {
    const where = world();
    const outputs: string[] = [];
    const { run } = services(
      where,
      [[start('t1'), reply(ask('Done?'))]],
      plantOnce(output => {
        outputs.push(output);
        mkdirSync(join(output, 'notes'));
        writeFileSync(join(output, 'notes', 'a.txt'), 'kept\n');
        symlinkSync(join(where.root, 'outside.txt'), join(output, 'notes', 'link'));
        symlinkSync(where.root, join(output, 'dir-link'));
        execFileSync('mkfifo', [join(output, 'pipe')]);
      })
    );
    expect(await run(driveStored(w, fresh(), graph))).toMatchObject({ status: 'waiting', reason: 'Done?' });
    expect(readdirSync(outputs[0]!, { recursive: true }).sort()).toEqual(['notes', 'notes/a.txt']);
  });

  it('drops a session output over 64 MiB and fails the try with the reason', async () => {
    const where = world();
    const outputs: string[] = [];
    const { run } = services(
      where,
      [[start('t1'), reply()]],
      plantOnce(output => {
        outputs.push(output);
        writeFileSync(join(output, 'big'), '');
        truncateSync(join(output, 'big'), 64 * 1_048_576 + 1);
      })
    );
    const problem = '/output held over 64 MiB, so the engine dropped it; keep session output under 64 MiB';
    expect(await run(driveStored(w, fresh(), graph))).toMatchObject({
      status: 'waiting',
      reason: expect.stringContaining(problem),
    });
    expect(existsSync(outputs[0]!)).toBe(false);
  });

  it.each([true, false])(
    'takes a judge value from result.json over the result tool, and reads a bad file as unreadable',
    async live => {
      const where = world();
      const dir = join(where.root, 'work');
      mkdirSync(dir);
      mkdirSync(join(where.root, 'input'));
      const left = {
        run: 'run-7',
        subject: makeIssueSubject(7),
        context: 'the context',
        reply: '',
        dir,
        base: 'HEAD',
        git: { GIT_DIR: where.origin, GIT_WORK_TREE: dir },
        input: join(where.root, 'input'),
        proposals: [],
      };
      const outputs = [JSON.stringify({ pass: false, why: 'from the file' }), '[1]'];
      const visible: string[][] = [];
      const keys: string[] = [];
      const { run } = services(
        where,
        [
          [start('j'), result({ pass: true, why: 'from the tool' })],
          [start('k'), result({ pass: true, why: 'from the tool' })],
        ],
        spec => {
          keys.push(basename(dirname(spec.input!)));
          visible.push(readTrace(where.data, 'run-7').flatMap(line => ('command' in line ? [line.command] : [])));
          expect(readFileSync(join(spec.input!, 'context.md'), 'utf8')).toBe('the context');
          writeFileSync(join(spec.output!, 'result.json'), outputs.shift()!);
        }
      );
      const checks = {
        ...graph.checks,
        claims: { ...graph.checks.claims!, mode: 'warn' as const },
        again: { ...graph.checks.claims!, name: 'again', mode: 'warn' as const },
      };
      const withOutput = Effect.updateService(Sandbox, sandbox =>
        live ? { ...sandbox, readOutput: () => Stream.empty } : sandbox
      );
      await run(
        runStepChecks({ name: 'implement', does: { agent: 'implementor' }, checks: ['claims'], tries: 1 }, left, {
          ...graph,
          checks,
        }).pipe(withOutput)
      );
      await run(
        runStepChecks({ name: 'implement', does: { agent: 'implementor' }, checks: ['again'], tries: 1 }, left, {
          ...graph,
          checks,
        }).pipe(withOutput)
      );
      expect(readChecks(where.data, 'run-7').map(e => [e.check.pass, e.check.findings])).toEqual([
        [false, 'from the file'],
        [false, 'unreadable: result.json: not a JSON object'],
      ]);
      expect(visible).toEqual(live ? [[keys[0]], [keys[0], keys[1]]] : [[], []]);
    }
  );

  it('starts one run when two starts on one issue check and create at once', async () => {
    const where = world();
    const { run } = services(where, []);
    const p = { kind: 'run', workflow: 'issue', issue: 7 } as const;
    const started = await run(
      Effect.all([startWorkflowRun(graph, p, { parent: 'a' }), startWorkflowRun(graph, p, { parent: 'b' })], {
        concurrency: 'unbounded',
      })
    );
    expect(started.filter(r => r !== undefined)).toHaveLength(1);
  });

  it('keeps starts and named writes separate for owners with the same issue number', async () => {
    const where = world();
    const { run } = services(where, []);
    const foreign = {
      ...begin(w, { id: 'foreign-run', subject: { plugin: 'other', id: '7' }, started: '2026-11-04T10:00:00.000Z' }),
      definition: graph.definition!,
      startKey: 'same-key',
    };
    await run(Effect.flatMap(Store, s => s.put(foreign)));
    const call = makeCliCall('start', { id: 'same-key', issue: 7, workflow: 'issue' });
    const [started] = await run(
      Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.flatMap(Store, s => s.lock(getSha(JSON.stringify(foreign.subject)), 'issues'));
          return yield* runInstruction(graph, call);
        })
      )
    );
    expect(started?.subject).toEqual(makeIssueSubject(7));
    expect(started?.id).not.toBe(foreign.id);
    const refusal = await run(Effect.flip(runInstruction(graph, makeCliCall('stop', { run: foreign.id, issue: 7 }))));
    expect(refusal.message).toContain('belongs to another subject owner');
    expect(await run(Effect.flatMap(Store, s => s.get(foreign.id)))).toEqual(foreign);
  });

  it('passes only the current owner runs to call placement', async () => {
    const where = world();
    const { run } = services(where, []);
    const at = '2026-11-04T10:00:00.000Z';
    const local = {
      ...begin(w, { id: 'local', subject: makeIssueSubject(7), started: at }),
      definition: graph.definition!,
    };
    const foreign = { ...local, id: 'foreign', subject: { plugin: 'other', id: '7' } };
    let seen: string[] = [];
    await run(
      Effect.gen(function* () {
        const [store, subjects] = yield* Effect.all([Store, Subjects]);
        yield* store.put(local);
        yield* store.put(foreign);
        return yield* readOwner(graph, makeCliCall('answer', { issue: 7 })).pipe(
          Effect.provideService(
            Subjects,
            Subjects.of({
              ...subjects,
              send: (request, payload, subject, operation) => {
                if (request._tag === 'call.place') seen = (payload as { runs: { id: string }[] }).runs.map(r => r.id);
                return subjects.send(request, payload, subject, operation);
              },
            })
          )
        );
      })
    );
    expect(seen).toEqual(['local']);
  });

  it('finishes a start that crashed before its setup from the saved setup, on a retry or a sync', async () => {
    const where = world();
    const { run } = services(where, []);
    const at = '2026-11-04T10:00:00.000Z';
    const asked = (text: string) =>
      makeCliCall('start', { id: 'k1', at, issue: 7, workflow: 'issue', input: { text } });
    const { files: _files, ...call } = asked('go');
    const pending = (id: string, startKey: string, setup: object) => {
      writeFileAtomic(join(where.data, id, 'start.json'), setup);
      return Effect.flatMap(Store, s =>
        s.put({
          ...begin(w, { ...makeRunStart(w, makeIssueSubject(7), at), id }),
          definition: graph.definition!,
          status: 'stopped',
          startKey,
          pendingStart: true,
        })
      );
    };
    await run(pending('issue-7-a', 'k1', { files: { 'a.md': 'attached' }, inputs: true, call }));
    await run(pending('issue-7-b', 'k2', { files: { 'b.md': 'kept' }, inputs: true, call: { ...call, id: 'k2' } }));
    const other = await run(Effect.flip(runInstruction(graph, { ...asked('other'), files: { 'a.md': 'attached' } })));
    const [retried] = await run(runInstruction(graph, { ...asked('go'), files: { 'a.md': 'attached' } }));
    await run(syncIssue(graph, { issue: 7, marked: true }));
    const stored = await run(Effect.flatMap(Store, s => Effect.all([s.get('issue-7-a'), s.get('issue-7-b')])));
    const said = (id: string) =>
      readTrace(where.data, id).flatMap(t => ('inputs' in t ? ['inputs'] : 'call' in t ? [t.call.input.text] : []));
    expect({
      other: other.message,
      id: retried?.id,
      pending: stored.map(r => r?.pendingStart),
      a: said('issue-7-a'),
      b: said('issue-7-b'),
      files: [
        readFileSync(join(where.data, 'issue-7-a', 'files', 'a.md'), 'utf8'),
        readFileSync(join(where.data, 'issue-7-b', 'files', 'b.md'), 'utf8'),
      ],
    }).toEqual({
      other: 'start k1 was asked before with other files or text',
      id: 'issue-7-a',
      pending: [undefined, undefined],
      a: ['inputs', 'go'],
      b: ['inputs', 'go'],
      files: ['attached', 'kept'],
    });
  });

  it('lets a run whose setup another process holds block the issue, and refuses calls to it as busy', async () => {
    const where = world();
    const { run } = services(where, []);
    const at = '2026-11-04T10:00:00.000Z';
    writeFileAtomic(join(where.data, 'issue-7-a', 'start.json'), { inputs: true });
    const pending = {
      ...begin(w, { ...makeRunStart(w, makeIssueSubject(7), at), id: 'issue-7-a' }),
      pendingStart: true as const,
    };
    const stop = makeCliCall('stop', { id: 's1', at, issue: 7, run: 'issue-7-a' });
    const [refused, ids] = await run(
      Effect.gen(function* () {
        const store = yield* Store;
        yield* store.put(pending);
        yield* store.lock('issue-7-a');
        const refused = yield* Effect.flip(runInstruction(graph, stop));
        yield* syncIssue(graph, { issue: 7 });
        return [refused, (yield* store.list()).map(r => r.id)] as const;
      }).pipe(Effect.scoped)
    );
    expect([refused, ids]).toEqual([expect.objectContaining({ busy: true }), ['issue-7-a']]);
  });

  it('keeps start files out of the run record and its trace', async () => {
    const where = world();
    const { run } = services(where, []);
    const call = makeCliCall('start', { id: 'k1', at: '2026-11-04T10:00:00.000Z', issue: 7, workflow: 'issue' });
    const [started] = await run(runInstruction(graph, { ...call, files: { 'a.md': 'attached body' } }));
    const id = started!.id;
    const saved = JSON.stringify([readTrace(where.data, id), await run(Effect.flatMap(Store, s => s.list()))]);
    const kept = [saved.includes('attached body'), readFileSync(join(where.data, id, 'files', 'a.md'), 'utf8')];
    expect([...kept, existsSync(join(where.data, id, 'start.json'))]).toEqual([false, 'attached body', true]);
  });

  it.each(['missing', 'empty'])('keeps a run pending when its start setup is %s', async kind => {
    const where = world();
    const { run } = services(where, []);
    const at = '2026-11-04T10:00:00.000Z';
    const pending = {
      ...begin(w, { ...makeRunStart(w, makeIssueSubject(7), at), id: 'issue-7-a' }),
      pendingStart: true as const,
    };
    const stored = await run(
      Effect.gen(function* () {
        const store = yield* Store;
        yield* store.put(pending);
        if (kind === 'empty') writeFileSync(join(where.data, 'issue-7-a', 'start.json'), '');
        yield* syncIssue(graph, { issue: 7 });
        return yield* store.get('issue-7-a');
      })
    );
    expect(stored?.pendingStart).toBe(true);
  });

  it('refuses a call or a workflow tell to a run whose setup is not done as busy', async () => {
    const where = world();
    const { run } = services(where, []);
    const at = '2026-11-04T10:00:00.000Z';
    const pending = {
      ...begin(w, { ...makeRunStart(w, makeIssueSubject(7), at), id: 'issue-7-a' }),
      pendingStart: true as const,
    };
    const answer = makeCliCall('answer', { id: 'a1', at, issue: 7, run: 'issue-7-a', input: { text: 'Go on.' } });
    const picked = await run(
      Effect.andThen(
        Effect.flatMap(Store, s => s.put(pending)),
        pickCallRun(graph, answer, pending)
      )
    );
    expect(picked).toEqual({ why: 'run issue-7-a is busy', busy: true });
  });

  it('returns the run of a start key that a slower check of the same key did not see yet', async () => {
    const where = world();
    const { run } = services(where, []);
    const call = makeCliCall('start', { id: 'k1', at: '2026-11-04T10:00:00.000Z', issue: 7, workflow: 'issue' });
    const [first] = await run(runInstruction(graph, call));
    const again = await run(
      Effect.flatMap(Store, s => {
        let reads = 0;
        const stale = Store.of({ ...s, list: () => (reads++ === 0 ? Effect.succeed([]) : s.list()) });
        return Effect.provideService(runInstruction(graph, call), Store, stale);
      })
    );
    expect(again.map(r => r.id)).toEqual([first!.id]);
  });

  it('checks a keyed start again after setup and a service restart', async () => {
    const where = world();
    const first = services(where, []);
    const call = makeCliCall('start', {
      id: 'key',
      at: '2026-11-04T10:00:00.000Z',
      issue: 7,
      workflow: 'issue',
      input: { text: 'hello', extra: 'one' },
    });
    const [started] = await first.run(runInstruction(graph, { ...call, files: { 'b.md': 'B', 'a.md': 'A' } }));
    const restarted = services(where, []);
    const [same] = await restarted.run(
      runInstruction(graph, { ...call, input: { extra: 'one', text: 'hello' }, files: { 'a.md': 'A', 'b.md': 'B' } })
    );
    const changed = await restarted.run(
      Effect.flip(
        runInstruction(graph, { ...call, input: { ...call.input, extra: 'two' }, files: { 'a.md': 'A', 'b.md': 'B' } })
      )
    );
    const changedFile = await restarted.run(
      Effect.flip(runInstruction(graph, { ...call, files: { 'a.md': 'changed', 'b.md': 'B' } }))
    );
    expect([same?.id, changed.message, changedFile.message]).toEqual([
      started?.id,
      'start key was asked before with other files or text',
      'start key was asked before with other files or text',
    ]);
  });

  it('refuses an unverifiable retry of a legacy completed keyed start', async () => {
    const where = world();
    const { run } = services(where, []);
    const call = makeCliCall('start', { id: 'old', at: '2026-11-04T10:00:00.000Z', issue: 7, workflow: 'issue' });
    const legacy = {
      ...begin(w, { ...makeRunStart(w, makeIssueSubject(7), call.at), id: 'old-run' }),
      startKey: 'old',
      status: 'done' as const,
    };
    await run(Effect.flatMap(Store, store => store.put(legacy)));
    const refused = await run(Effect.flip(runInstruction(graph, call)));
    expect(refused.message).toBe('start old has no saved input identity; cannot verify retry');
  });

  it('queues an answer on a run that started after the call was placed', async () => {
    const where = world();
    const { run } = services(where, []);
    const late = {
      ...begin(w, { ...makeRunStart(w, makeIssueSubject(7), '2026-11-04T10:00:00.000Z'), id: 'issue-7-late' }),
      definition: graph.definition!,
    };
    const answer = makeCliCall('answer', { issue: 7, input: { text: 'Use hello.txt.' } });
    let placed = 0;
    await run(
      Effect.flatMap(Effect.all([Subjects, Store]), ([s, store]) =>
        Effect.provideService(
          runInstruction(graph, answer, true),
          Subjects,
          Subjects.of({
            ...s,
            send: (request, payload, subject, operation) =>
              Effect.tap(s.send(request, payload, subject, operation), () =>
                request._tag === 'call.place' && !placed++ ? Effect.orDie(store.put(late)) : Effect.void
              ),
          })
        )
      )
    );
    const queued = readTrace(where.data, late.id).flatMap(t => ('call' in t ? [t.call.input.text] : []));
    expect(queued).toEqual(['Use hello.txt.']);
  });

  it('refuses a call as busy when its owner changed between the placement before the gate and the one inside it', async () => {
    const where = world();
    const { run } = services(where, []);
    const answer = makeCliCall('answer', { issue: 7, input: { text: 'Use hello.txt.' } });
    let placed = 0;
    const refused = await run(
      Effect.flatMap(Subjects, s =>
        Effect.flip(
          Effect.provideService(
            runInstruction(graph, answer, true),
            Subjects,
            Subjects.of({
              ...s,
              send: (request, payload, subject, operation) =>
                Effect.map(s.send(request, payload, subject, operation), out =>
                  request._tag === 'call.place' && placed++ ? { ...(out as object), issue: 8, on: 7 } : out
                ),
            })
          )
        )
      )
    );
    expect([placed, refused]).toEqual([2, expect.objectContaining({ busy: true })]);
  });

  it('refuses a start as busy while another process holds the issue, beside a run lock of the same name', async () => {
    const where = world();
    const { run } = services(where, []);
    const refused = await run(
      Effect.scoped(
        Effect.gen(function* () {
          const store = yield* Store;
          yield* store.lock('issue-7');
          yield* store.lock(getSha(JSON.stringify(makeIssueSubject(7))), 'issues');
          return yield* Effect.flip(runInstruction(graph, makeCliCall('start', { issue: 7, workflow: 'issue' })));
        })
      )
    );
    expect([refused.message, 'busy' in refused && refused.busy]).toEqual([expect.stringContaining('#7 is busy'), true]);
  });

  it('returns the run of a start key and refuses a second key at the same time', async () => {
    const where = world();
    const { run } = services(where, []);
    const at = '2026-11-04T10:00:00.000Z';
    const startCall = (id: string, when: string) => makeCliCall('start', { id, at: when, issue: 7, workflow: 'issue' });
    const [first] = await run(runInstruction(graph, startCall('k1', at)));
    await run(Effect.flatMap(Store, s => s.put({ ...first!, status: 'stopped', ended: at })));
    const twin = await run(Effect.flip(runInstruction(graph, startCall('k2', at))));
    const [newer] = await run(runInstruction(graph, startCall('k3', '2026-11-04T11:00:00.000Z')));
    const [again] = await run(runInstruction(graph, startCall('k1', new Date().toISOString())));
    const runs = await run(Effect.flatMap(Store, s => s.list()));
    expect({
      twin: twin.message,
      newer: newer?.status,
      again: again?.id,
      runs: runs.map(r => r.startKey).toSorted(),
    }).toEqual({
      twin: 'could not start issue on #7: live run or taken id',
      newer: 'running',
      again: first!.id,
      runs: ['k1', 'k3'],
    });
  });

  it('puts start files under the run, refusing paths that leave it', async () => {
    const where = world();
    const { run } = services(where, []);
    const startCall = (files: Record<string, string>) => makeCliCall('start', { issue: 7, workflow: 'issue', files });
    for (const [path, body, why] of [
      ['../x', 'a', 'start file ../x is not a plain relative path'],
      ['/etc/passwd', 'a', 'start file /etc/passwd is not a plain relative path'],
      ['a/../../b', 'a', 'start file a/../../b is not a plain relative path'],
      ['big', 'x'.repeat(1_048_577), 'start files are over 1048576 bytes'],
    ] as const) {
      const exit = await Effect.runPromiseExit(
        Effect.promise(() => run(Effect.exit(runInstruction(graph, startCall({ [path]: body })))))
      );
      expect(Exit.isSuccess(exit) && Exit.isFailure(exit.value) && String(exit.value.cause)).toContain(why);
    }
    expect(existsSync(where.data)).toBe(false);
    const [started] = await run(runInstruction(graph, startCall({ 'notes/a.md': 'hello\n' })));
    expect(await readFileUnder(join(where.data, started!.id, 'files'), 'notes/a.md')).toBe('hello\n');
    const said = await Effect.runPromiseExit(
      Effect.promise(() =>
        run(Effect.exit(runInstruction(graph, makeCliCall('stop', { issue: 7, files: { a: 'b' } }))))
      )
    );
    expect(Exit.isSuccess(said) && Exit.isFailure(said.value) && String(said.value.cause)).toContain(
      'stop takes no files'
    );
  });
});
