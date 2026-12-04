import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect, Exit } from 'effect';
import { describe, expect, it } from 'vitest';
import { runInstruction } from '../src/run/instruction.ts';
import { startProposedRun } from '../src/run/start.ts';
import { runStepChecks } from '../src/run/check.ts';
import { runSteps } from '../src/run/steps.ts';
import { readFileUnder } from '../src/read.ts';
import { makeCliCall, reply, result, start } from './fixtures.ts';
import { fresh, graph, readChecks, readTrace, services, w, world } from './world.ts';
import type { SessionSpec } from '../src/types.ts';
import { makeIssueSubject } from './kit.ts';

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
    const asked = await run(runSteps(w, fresh(), graph));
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

  it('takes the proposals in output/result.json over the reply block', async () => {
    const where = world();
    const { run } = services(
      where,
      [[start('t1'), reply(ask('From the reply?'))]],
      plantOnce(output => writeFileSync(join(output, 'result.json'), JSON.stringify([ask('From the file?')])))
    );
    expect(await run(runSteps(w, fresh(), graph))).toMatchObject({ status: 'waiting', reason: 'From the file?' });
  });

  it.each([
    [
      'a symlink',
      (output: string, outside: string) => symlinkSync(outside, join(output, 'result.json')),
      /^result\.json: result\.json is a symlink$/,
    ],
    ['a directory', (output: string) => mkdirSync(join(output, 'result.json')), /not a regular file/],
    [
      'over the size cap',
      (output: string) => writeFileSync(join(output, 'result.json'), `[${' '.repeat(1_048_577)}]`),
      /over 1048576 bytes/,
    ],
    ['a fifo', (output: string) => execFileSync('mkfifo', [join(output, 'result.json')]), /not a regular file/],
    [
      'not JSON',
      (output: string) => writeFileSync(join(output, 'result.json'), 'nope'),
      /^result\.json: Unexpected token/,
    ],
  ])('fails the try, not the run, when result.json is %s', async (_name, plant, problem) => {
    const where = world();
    const outside = join(where.root, 'outside.json');
    writeFileSync(outside, JSON.stringify([ask('Read through a link?')]));
    const { run } = services(
      where,
      [[start('t1'), reply(ask('Ignored'))]],
      plantOnce(output => plant(output, outside))
    );
    expect(await run(runSteps(w, fresh(), graph))).toMatchObject({
      status: 'waiting',
      reason: expect.stringMatching(problem),
    });
    const failed = readTrace(where.data, 'run-7').flatMap(t =>
      'outcome' in t && t.outcome.kind === 'failed' ? t.outcome.problems : []
    );
    expect(failed).toEqual([expect.stringMatching(problem)]);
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
    expect(await run(runSteps(w, fresh(), graph))).toMatchObject({ status: 'waiting', reason: 'Done?' });
    expect(readdirSync(outputs[0]!, { recursive: true }).sort()).toEqual(['notes', 'notes/a.txt']);
  });

  it('drops a session output over 64 MiB and fails the try with the reason', async () => {
    const where = world();
    const outputs: string[] = [];
    const { run } = services(
      where,
      [[start('t1'), reply(ask('Ignored'))]],
      plantOnce(output => {
        outputs.push(output);
        writeFileSync(join(output, 'result.json'), JSON.stringify([ask('From the file?')]));
        writeFileSync(join(output, 'big'), '');
        truncateSync(join(output, 'big'), 64 * 1_048_576 + 1);
      })
    );
    const problem = '/output held over 64 MiB, so the engine dropped it; keep session output under 64 MiB';
    expect(await run(runSteps(w, fresh(), graph))).toMatchObject({
      status: 'waiting',
      reason: expect.stringContaining(problem),
    });
    expect(existsSync(outputs[0]!)).toBe(false);
  });

  it('takes a judge value from result.json over the result tool, and reads a bad file as unreadable', async () => {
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
    const { run } = services(
      where,
      [
        [start('j'), result({ pass: true, why: 'from the tool' })],
        [start('k'), result({ pass: true, why: 'from the tool' })],
      ],
      spec => {
        expect(readFileSync(join(spec.input!, 'context.md'), 'utf8')).toBe('the context');
        writeFileSync(join(spec.output!, 'result.json'), outputs.shift()!);
      }
    );
    const checks = {
      ...graph.checks,
      claims: { ...graph.checks.claims!, mode: 'warn' as const },
      again: { ...graph.checks.claims!, name: 'again', mode: 'warn' as const },
    };
    await run(
      runStepChecks({ name: 'implement', does: { agent: 'implementor' }, checks: ['claims'], tries: 1 }, left, {
        ...graph,
        checks,
      })
    );
    await run(
      runStepChecks({ name: 'implement', does: { agent: 'implementor' }, checks: ['again'], tries: 1 }, left, {
        ...graph,
        checks,
      })
    );
    expect(readChecks(where.data, 'run-7').map(e => [e.check.pass, e.check.findings])).toEqual([
      [false, 'from the file'],
      [false, 'unreadable: result.json: not a JSON object'],
    ]);
  });

  it('starts one run when two starts on one issue check and create at once', async () => {
    const where = world();
    const { run } = services(where, []);
    const p = { kind: 'run', workflow: 'issue', issue: 7 } as const;
    const started = await run(
      Effect.all([startProposedRun(graph, { id: 'a' }, p), startProposedRun(graph, { id: 'b' }, p)], {
        concurrency: 'unbounded',
      })
    );
    expect(started.filter(r => r !== undefined)).toHaveLength(1);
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
