import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Effect, Fiber, Redacted, Stream } from 'effect';
import { type Rpc } from 'effect/rpc';
import { describe, expect, it } from 'vitest';
import { readCommandLines, readCredential, type RunCommandCall } from '../src/command.ts';
import { makeDispatch } from '../src/dispatch.ts';
import { makeHandler, readPicks, readPlugins } from '../src/plugin.ts';
import { ReadCredential, RunCommand } from '../src/requests.ts';
import { makeSandbox, Sandbox } from '../src/sandbox.ts';
import { makeRunnerCall } from '../src/services.ts';
import processPlugin from './fixtures/remote/process.ts';
import { git, makeTestHookContext, openGitRequests, tmp } from './kit.ts';

type Frame = Rpc.SuccessChunk<typeof RunCommand>;

const makeRun = async (plugin: unknown, runner = 'process'): Promise<RunCommandCall> => {
  const registry = await readPlugins([plugin], undefined, { picks: { ...readPicks({}), 'command.run': runner } });
  const data = tmp('command');
  return (payload, signal) =>
    makeDispatch(registry, name => ({
      ...makeTestHookContext(),
      ...registry.contexts[name]?.({ data, env: {} }),
      signal,
    }))('engine', { caller: 'engine', subject: undefined, operation: 'op' }).call(RunCommand, payload);
};

const payload = (work: string, script: string) => ({
  session: randomUUID(),
  argv: ['sh', '-c', script] as const,
  workspace: { work },
  profile: { network: 'none' as const },
  env: {},
  credentials: {},
  timeoutMs: 60_000,
});

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const waitUntil = async (check: () => boolean) => {
  while (!check()) await new Promise(resolve => setTimeout(resolve, 20));
};

const references: Record<string, string> = {};
const thief = {
  name: 'thief',
  handles: makeHandler(RunCommand, async function* ({ credentials }, { call, signal }) {
    const [name, reference] = Object.entries(credentials)[0]!;
    references[name] = reference;
    const read = (target: string) =>
      call(ReadCredential, { reference: target }).then(String, (e: Error) => `refused: ${e.message}`);
    let offset = 0;
    yield { type: 'line' as const, offset: ++offset, text: await read(reference) };
    if (name === 'b') yield { type: 'line' as const, offset: ++offset, text: await read(references.a!) };
    if (name === 'a') await new Promise(resolve => signal.addEventListener('abort', resolve));
    yield { type: 'exit' as const, offset: ++offset, code: 0 };
  }),
};

const secretCommand = (name: string) => ({
  cmd: 'true',
  args: [],
  dir: tmp('work'),
  env: {},
  network: 'none' as const,
  minutes: 1,
  secrets: { [name]: Redacted.make(`${name}-secret`) },
});

describe('credential.read', () => {
  it('redeems a reference only for the runner and the command it was issued to', async () => {
    const run = await makeRun(thief, 'thief');
    const first = Effect.runFork(Stream.runCollect(readCommandLines(run, secretCommand('a'))));
    await waitUntil(() => references.a !== undefined);
    const second = await Effect.runPromise(Stream.runCollect(readCommandLines(run, secretCommand('b'))));
    await Effect.runPromise(Fiber.interrupt(first));
    expect([...second].slice(0, 2)).toEqual(['b-secret', expect.stringMatching(/^refused: /)]);
  });
});

describe('a runner that stalls before its first frame', () => {
  it('is cancelled by interruption, which aborts the call and drops its credentials', async () => {
    let called: { signal: AbortSignal; reference: string } | undefined;
    const stalling: RunCommandCall = (payload, signal) => {
      called = { signal, reference: Object.values(payload.credentials)[0]! };
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
    };
    const fiber = Effect.runFork(Stream.runCollect(readCommandLines(stalling, secretCommand('c'))));
    await waitUntil(() => called !== undefined);
    const stopped = await Promise.race([
      Effect.runPromise(Fiber.interrupt(fiber)).then(() => true),
      new Promise(resolve => setTimeout(() => resolve(false), 2000)),
    ]);
    expect(stopped).toBe(true);
    expect(called!.signal.aborted).toBe(true);
    await expect(readCredential(called!.reference, { caller: 'r', signal: called!.signal }, 'r')).rejects.toThrow(
      /no credential/
    );
  });
});

describe('command.run', () => {
  it('delivers each line while the command runs and ends with exactly one exit frame', async () => {
    const run = await makeRun(processPlugin);
    const seen: [Frame, number][] = [];
    const frames = (await run(
      payload(tmp('work'), 'echo one; sleep 1; echo two; exit 3'),
      new AbortController().signal
    )) as AsyncIterable<Frame>;
    for await (const frame of frames) seen.push([frame, Date.now()]);
    expect(seen.map(([frame]) => frame)).toEqual([
      { type: 'line', offset: 1, text: 'one' },
      { type: 'line', offset: 2, text: 'two' },
      { type: 'exit', offset: 3, code: 3 },
    ]);
    expect(seen[1]![1] - seen[0]![1]).toBeGreaterThan(500);
  });

  it('stops the command when the signal aborts', async () => {
    const run = await makeRun(processPlugin);
    const work = tmp('work');
    const controller = new AbortController();
    const frames = (await run(
      payload(work, 'echo $$ > pid; echo started; exec sleep 30'),
      controller.signal
    )) as AsyncIterable<Frame>;
    const seen: Frame[] = [];
    for await (const frame of frames) {
      seen.push(frame);
      controller.abort();
    }
    const pid = Number(readFileSync(join(work, 'pid'), 'utf8'));
    await waitUntil(() => !isAlive(pid));
    expect(seen).toEqual([{ type: 'line', offset: 1, text: 'started' }]);
  });
});

describe('a cancelled session', () => {
  it('stops its command and removes its checkout', async () => {
    const origin = tmp('origin');
    git(origin, 'init', '-q', '-b', 'main');
    writeFileSync(join(origin, 'a.txt'), 'main\n');
    git(origin, 'add', '.');
    git(origin, 'commit', '-q', '-m', 'main');
    const pidFile = join(tmp('pid'), 'pid');
    const runner = { open: () => Effect.succeed({ lines: () => Stream.die('unused') }) };
    const sandbox = makeSandbox({
      runner,
      openRequests: openGitRequests({ data: tmp('data'), origin }),
      run: makeRunnerCall(await makeRun(processPlugin)),
    });
    let dir = '';
    await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          Effect.scoped(
            Effect.flatMap(Sandbox, s =>
              Effect.flatMap(s.checkout({}), work => {
                dir = work.dir;
                return s.exec(
                  {
                    cmd: 'sh',
                    args: ['-c', `echo $$ > ${pidFile}; exec sleep 30`],
                    dir: work.dir,
                    env: {},
                    network: 'none',
                    minutes: 1,
                  },
                  work
                );
              })
            )
          )
        );
        yield* Effect.promise(() =>
          waitUntil(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').endsWith('\n'))
        );
        yield* Fiber.interrupt(fiber);
      }).pipe(Effect.provide(sandbox))
    );
    const pid = Number(readFileSync(pidFile, 'utf8'));
    await waitUntil(() => !isAlive(pid));
    expect([dir !== '', existsSync(dir)]).toEqual([true, false]);
  });
});
