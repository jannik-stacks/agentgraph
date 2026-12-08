import { execFile } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect, Layer, Stream, Struct, type Scope } from 'effect';
import { describe, expect, it, onTestFinished } from 'vitest';
import { definePlugin, readPlugins } from '../src/plugin.ts';
import workspacePlugin from '../src/plugins/workspace.ts';
import { OpenWorkspace, CloseWorkspace, RunCommand } from '../src/requests.ts';
import { Sandbox, makeSandbox } from '../src/sandbox.ts';
import { fileStore, Store } from '../src/store.ts';
import type { SandboxError } from '../src/exec.ts';
import type { RunRecord } from '../src/record.ts';
import { startHeartbeat } from '../src/owner.ts';
import { tmp } from './kit.ts';
import { fresh, graph } from './world.ts';

const setup = async () => {
  const data = tmp('plain-workspace');
  onTestFinished(() => rmSync(data, { recursive: true, force: true }));
  const process = definePlugin({
    name: 'process',
    runner: () =>
      Effect.succeed({
        open: () =>
          Effect.succeed({
            lines: command =>
              Stream.unwrap(
                Effect.promise(
                  () =>
                    new Promise<Stream.Stream<string | { code: number }, SandboxError>>(resolve => {
                      execFile(
                        command.cmd,
                        command.args,
                        { cwd: command.dir, env: command.env, timeout: command.minutes * 60000 },
                        (error, stdout, stderr) => {
                          const code =
                            error && 'code' in error && typeof error.code === 'number' ? error.code : error ? 1 : 0;
                          resolve(Stream.fromIterable([...`${stdout}${stderr}`.trimEnd().split('\n'), { code }]));
                        }
                      );
                    })
                )
              ),
          }),
      }),
  });
  const registry = await readPlugins([workspacePlugin, process], undefined, { picks: { 'command.run': 'process' } });
  const host = { data, env: {} };
  const call = (signal?: AbortSignal) => registry.openRequests('engine', host, signal).call;
  const sandbox = Layer.unwrap(
    Effect.map(registry.runners.process!(host), runner =>
      makeSandbox({
        openRequests: signal => ({ call: call(signal) }),
        run: (payload, signal) => call(signal)(RunCommand, payload),
        runner,
      })
    )
  );
  const run = <A, E>(effect: Effect.Effect<A, E, Store | Sandbox | Scope.Scope>) =>
    Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide(Layer.merge(fileStore(data), sandbox))));
  const record: RunRecord = { ...Struct.omit(fresh(), ['subject']), id: 'plain:alpha', definition: graph.definition! };
  await run(Effect.flatMap(Store, store => store.put(record)));
  return { data, registry, call, run, record, graph: { ...graph, registry } };
};

describe('plain workspaces', () => {
  it('executes through the normal command protocol with no Git or source plugin', async () => {
    const test = await setup();
    expect([...test.registry.handlers.keys()].some(tag => tag.startsWith('git.'))).toBe(false);
    const result = await test.run(
      Effect.gen(function* () {
        const work = yield* Effect.flatMap(Sandbox, sandbox => sandbox.open({ run: test.record.id }, test.graph));
        expect(work).not.toHaveProperty('git');
        expect(work).not.toHaveProperty('base');
        expect(existsSync(join(work.dir, '.git'))).toBe(false);
        expect((yield* (yield* Store).getRecord(test.record.id))?.workspace).toEqual({
          owner: 'workspace',
          dir: work.dir,
        });
        const output = yield* (yield* Sandbox).exec({
          cmd: 'sh',
          args: ['-c', 'printf plain > result.txt; cat result.txt'],
          dir: work.dir,
          env: {},
          network: 'none',
          minutes: 1,
        });
        return { work, output };
      })
    );
    expect(result.output).toMatchObject({ code: 0, output: 'plain\n' });
    expect(readFileSync(join(result.work.dir, 'result.txt'), 'utf8')).toBe('plain');
  });

  it('restores the saved folder after reconstruction and fences a delayed close', async () => {
    const test = await setup();
    const first = await test.call()(OpenWorkspace, { run: test.record.id, owner: startHeartbeat() });
    writeFileSync(join(first.dir, 'kept.txt'), 'kept');
    await test.call()(CloseWorkspace, { work: first.dir, lease: first.lease });
    const restored = await test.call()(OpenWorkspace, {
      run: test.record.id,
      restore: first.dir,
      owner: startHeartbeat(),
    });
    expect(restored.dir).toBe(first.dir);
    expect(restored.lease).not.toBe(first.lease);
    await expect(test.call()(CloseWorkspace, { work: first.dir, lease: first.lease })).rejects.toThrow('does not hold');
    expect(readFileSync(join(restored.dir, 'kept.txt'), 'utf8')).toBe('kept');
    await test.call()(CloseWorkspace, { work: restored.dir, lease: restored.lease });
  });

  it('refuses another or missing configured opener without replacing saved work', async () => {
    const test = await setup();
    const first = await test.run(Effect.flatMap(Sandbox, sandbox => sandbox.open({ run: test.record.id }, test.graph)));
    writeFileSync(join(first.dir, 'kept.txt'), 'kept');
    const handlers = new Map(test.registry.handlers);
    const open = handlers.get(OpenWorkspace._tag)!;
    const close = handlers.get(CloseWorkspace._tag)!;
    handlers.set(OpenWorkspace._tag, { ...open, plugin: 'another' });
    handlers.set(CloseWorkspace._tag, { ...close, plugin: 'another' });
    const other = { ...test.graph, registry: { ...test.registry, handlers } };
    await expect(
      test.run(Effect.flatMap(Sandbox, sandbox => sandbox.open({ run: test.record.id }, other)))
    ).rejects.toThrow('is not configured');
    handlers.delete(OpenWorkspace._tag);
    await expect(
      test.run(Effect.flatMap(Sandbox, sandbox => sandbox.open({ run: test.record.id }, other)))
    ).rejects.toThrow('must own both');
    expect(readFileSync(join(first.dir, 'kept.txt'), 'utf8')).toBe('kept');
    expect((await test.run(Effect.flatMap(Store, store => store.getRecord(test.record.id))))?.workspace).toEqual({
      owner: 'workspace',
      dir: first.dir,
    });
  });
});
