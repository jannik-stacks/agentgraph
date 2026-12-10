import { replaySession } from './doubles/session.ts';
import { addTestHook, result as judgeResult, start as startSession, wrote } from './fixtures.ts';
import { startRecordRun } from '../src/run/start.ts';
import { writeArchive } from '../src/run/archive.ts';
import { makePlainRunner } from './fixtures/plain-runner.ts';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Deferred, Effect, Layer, Stream, Struct, type Scope } from 'effect';
import { describe, expect, it, onTestFinished } from 'vitest';
import { readPlugins } from '../src/plugin.ts';
import { makeProcessArgs } from '../src/serve.ts';
import toolPlugin from './fixtures/remote/tooled.ts';
import workspacePlugin from '../src/plugins/workspace.ts';
import workflowPlugin from '../src/plugins/workflow.ts';
import { OpenWorkspace, CloseWorkspace, RunCommand, engine } from '../src/requests.ts';
import { Sandbox, makeSandbox } from '../src/sandbox.ts';
import { makeRunnerCall } from '../src/services.ts';
import { fileStore, Store, StoreError } from '../src/store.ts';
import type { SandboxCommand } from '../src/exec.ts';
import type { RunRecord } from '../src/record.ts';
import { createLock, startHeartbeat } from '../src/owner.ts';
import { runStoredRestart } from '../src/run/restart.ts';
import { makeWatchHost } from '../src/run/watch.ts';
import { spendMeasures } from '../src/result.ts';
import { callAs, tmp } from './kit.ts';
import { runInstruction } from '../src/run/instruction.ts';
import { scanStoredRuns } from '../src/run/scan.ts';
import { runSteps } from '../src/run/steps.ts';
import { Session } from '../src/session.ts';
import type { Agent, Check, SessionSpec } from '../src/schemas.ts';
import type { StepFile } from '../src/workflow.ts';
import { loadGraph } from '../src/folder.ts';
import { fresh, graph } from './world.ts';

const setup = async (
  plugins: Parameters<typeof readPlugins>[0] = [],
  settings?: Parameters<typeof readPlugins>[1],
  options?: Parameters<typeof readPlugins>[2]
) => {
  const data = tmp('plain-workspace');
  onTestFinished(() => rmSync(data, { recursive: true, force: true }));
  const commands: SandboxCommand[] = [];
  const process = makePlainRunner(command => commands.push(command));
  const registry = await readPlugins([workspacePlugin, process, ...plugins], settings, {
    ...options,
    data,
    picks: { ...options?.picks, 'command.run': 'process' },
  });
  const host = { data, env: {} };
  const call = (signal?: AbortSignal) => registry.openRequests('engine', host, signal).call;
  const sandbox = Layer.unwrap(
    Effect.map(registry.runners.process!(host), runner =>
      makeSandbox({
        openRequests: signal => ({ call: call(signal) }),
        run: makeRunnerCall((payload: typeof RunCommand.payloadSchema.Type, signal) =>
          call(signal)(RunCommand, payload)
        ),
        runner,
      })
    )
  );
  const run = <A, E>(effect: Effect.Effect<A, E, Store | Sandbox | Scope.Scope>, signal?: AbortSignal) =>
    Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide(Layer.merge(fileStore(data), sandbox))), {
      ...(signal && { signal }),
    });
  const record: RunRecord = { ...Struct.omit(fresh(), ['subject']), id: 'plain:alpha', definition: graph.definition! };
  await run(Effect.flatMap(Store, store => store.put(record)));
  const load = async (
    steps: Record<string, typeof StepFile.Type>,
    checks: Record<string, Partial<Check>> = {},
    ending: string[] = [],
    agents: Record<string, Partial<Agent>> = {}
  ) => {
    const dir = join(data, 'workflow');
    mkdirSync(join(dir, 'workflows'), { recursive: true });
    writeFileSync(join(dir, 'settings.yaml'), '{}');
    writeFileSync(
      join(dir, 'workflows', 'plain.md'),
      `---\n${JSON.stringify({ on: {}, steps, checks: ending })}\n---\n`
    );
    if (Object.keys(checks).length)
      writeFileSync(
        join(dir, 'workflows', 'checkable.md'),
        `---\n${JSON.stringify({ on: {}, steps: { inspect: { run: 'true', checks: Object.keys(checks) } } })}\n---\n`
      );
    mkdirSync(join(dir, 'agents'), { recursive: true });
    for (const [name, agent] of Object.entries(agents))
      writeFileSync(
        join(dir, 'agents', `${name}.md`),
        `---\n${JSON.stringify({ harness: 'claude', ...agent })}\n---\nWork only in this folder.`
      );
    mkdirSync(join(dir, 'checks'), { recursive: true });
    for (const [name, check] of Object.entries(checks))
      writeFileSync(join(dir, 'checks', `${name}.md`), `---\n${JSON.stringify(check)}\n---\n`);
    return Effect.runPromise(loadGraph(dir, graph.harnesses, undefined, [], undefined, registry));
  };
  return { data, registry, call, run, record, load, commands, graph: { ...graph, registry } };
};

const makeScanStart = (id: string) => ({
  id,
  at: '2026-12-01T10:00:00.000Z',
  verb: 'start',
  workflow: 'plain',
  input: {},
  source: { origin: 'operator', actor: 'operator', trusted: true },
});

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
        const output = yield* (yield* Sandbox).exec(
          {
            cmd: 'sh',
            args: ['-c', 'printf plain > result.txt; cat result.txt'],
            dir: work.dir,
            env: {},
            network: 'none',
            minutes: 1,
          },
          work
        );
        return { work, output };
      })
    );
    expect(result.output).toMatchObject({ code: 0, output: 'plain\n' });
    expect(readFileSync(join(result.work.dir, 'result.txt'), 'utf8')).toBe('plain');
  });

  it.each(['in-process', 'served'])(
    'calls ordinary tools from a plain agent through the %s plugin transport',
    async transport => {
      const test =
        transport === 'in-process'
          ? await setup([toolPlugin])
          : await setup(
              [],
              { './tooled.ts': { container: true } },
              {
                dir: new URL('./fixtures/remote/', import.meta.url).pathname,
                launch: makeProcessArgs,
              }
            );
      const configured = await test.load({ work: { agent: 'worker' }, review: { wait: 'human' } }, {}, [], {
        worker: { tools: ['tooled.shout', 'workflow.start'] },
      });
      const watching = makeWatchHost();
      await watching.serve({
        name: 'plain-tools',
        repo: configured.repo,
        every: 5,
        data: test.data,
        graph: configured,
        drive: instruction => test.run(runInstruction(configured, instruction)),
      });
      onTestFinished(() => watching.stop());
      const [result] = await test.run(
        runInstruction(configured, {
          id: 'plain-tools',
          at: new Date().toISOString(),
          source: { origin: 'cli', actor: 'human', trusted: true },
          verb: 'start',
          workflow: 'plain',
          input: {},
        }).pipe(
          Effect.provide(
            replaySession([
              [
                startSession('tool-session'),
                {
                  type: 'text',
                  text:
                    '```tools\n' +
                    JSON.stringify([
                      { tool: 'tooled.shout', input: { text: 'plain' } },
                      { tool: 'workflow.start', input: { workflow: 'plain', issue: 7 } },
                    ]) +
                    '\n```',
                },
              ],
            ])
          )
        )
      );
      expect(result).toMatchObject({ status: 'waiting', step: 'review' });
      expect(result).not.toHaveProperty('subject');
      const lines = await test.run(Effect.flatMap(Store, store => Stream.runCollect(store.read(result!.id))));
      const tools = lines.flatMap(line =>
        'sessionEvent' in line && line.sessionEvent.type === 'tool' ? [line.sessionEvent] : []
      );
      expect(tools).toMatchObject([
        { name: 'tooled.shout', ok: true, output: `PLAIN in ${result!.id}` },
        { name: 'workflow.start', ok: false, output: expect.stringContaining('workspace does not yet support') },
      ]);
    }
  );

  it('calls an ordinary tool from a plain script through the shared endpoint', async () => {
    const test = await setup([toolPlugin]);
    const invoke = `import { runTool } from ${JSON.stringify(new URL('../infra/local/sandbox/tool.ts', import.meta.url).href)}; console.log(await runTool(${JSON.stringify(['tooled.shout', JSON.stringify({ text: 'script' })])}));`;
    const script = `${JSON.stringify(process.execPath)} --import ${JSON.stringify(new URL('./doubles/internal-dns.mjs', import.meta.url).href)} --input-type=module -e '${invoke}' > reply.txt`;
    const configured = await test.load({ work: { run: script, tools: ['tooled.shout'] }, review: { wait: 'human' } });
    const watching = makeWatchHost();
    await watching.serve({
      name: 'script-tools',
      repo: configured.repo,
      every: 5,
      data: test.data,
      graph: configured,
      drive: instruction => test.run(runInstruction(configured, instruction)),
    });
    onTestFinished(() => watching.stop());
    const [result] = await test.run(
      runInstruction(configured, {
        id: 'script-tools',
        at: new Date().toISOString(),
        source: { origin: 'cli', actor: 'human', trusted: true },
        verb: 'start',
        workflow: 'plain',
        input: {},
      })
    );
    expect(await test.run(Effect.flatMap(Store, store => store.readChecks(result!.id)))).toMatchObject([
      { check: { pass: true } },
    ]);
    expect(result).toMatchObject({ status: 'waiting', step: 'review' });
    expect(readFileSync(join(result!.workspace!.dir, 'reply.txt'), 'utf8')).toBe(`SCRIPT in ${result!.id}\n`);
  });

  it.each(['in-process', 'served'])(
    'recovers a plain workflow question and answers in the same session through %s controls',
    async transport => {
      const test = await setup([], transport === 'served' ? { workflow: { container: true } } : undefined, {
        launch: makeProcessArgs,
      });
      const configured = await test.load(
        { work: { agent: 'worker', checks: ['verify'] } },
        { verify: { run: 'test "$(cat progress.txt)" = answered', mode: 'block' } },
        [],
        { worker: { session: 'same' } }
      );
      const watching = makeWatchHost();
      await watching.serve({
        name: 'plain-question',
        repo: configured.repo,
        every: 5,
        data: test.data,
        graph: configured,
        drive: instruction => test.run(runInstruction(configured, instruction)),
      });
      onTestFinished(() => watching.stop());
      const [asked] = await test.run(
        runInstruction(configured, {
          id: 'plain-question',
          at: new Date().toISOString(),
          source: { origin: 'cli', actor: 'human', trusted: true },
          verb: 'start',
          workflow: 'plain',
          input: {},
        }).pipe(
          Effect.provide(
            replaySession([
              [
                startSession('question-session'),
                wrote('progress.txt', 'kept'),
                {
                  type: 'text',
                  text:
                    '```tools\n' +
                    JSON.stringify([{ tool: 'workflow.ask', input: { question: 'Continue?' } }]) +
                    '\n```',
                },
              ],
            ])
          )
        )
      );
      expect(asked).toMatchObject({
        status: 'waiting',
        step: 'work',
        reason: 'Continue?',
        sessions: { work: { id: 'question-session' } },
      });
      expect(await test.run(Effect.flatMap(Store, store => store.readChecks(asked!.id)))).toEqual([]);
      expect(readFileSync(join(asked!.workspace!.dir, 'progress.txt'), 'utf8')).toBe('kept');
      const saved = await test.run(Effect.flatMap(Store, store => store.getRecord(asked!.id)));
      expect(await test.run(runSteps(configured.workflows.plain!, saved!, configured))).toMatchObject({ drove: false });
      const input = {
        instance: 'plain-question',
        id: asked!.id,
        text: 'Continue with the retained files.',
        key: 'one-answer',
      };
      const call = callAs('operator');
      const accepted = await call(engine.inputRun, input);
      expect(await call(engine.inputRun, input)).toEqual(accepted);
      await expect(
        test.run(
          runSteps(configured.workflows.plain!, saved!, configured).pipe(
            Effect.updateService(Store, store => ({
              ...store,
              put: next =>
                Effect.andThen(
                  store.put(next),
                  next.answers?.some(answer => answer.call === accepted.id)
                    ? Effect.die('after saved question answer')
                    : Effect.void
                ),
            }))
          )
        )
      ).rejects.toThrow('after saved question answer');
      const received = await test.run(Effect.flatMap(Store, store => store.getRecord(asked!.id)));
      const cap = {
        instance: 'plain-question',
        id: asked!.id,
        key: 'budget',
        when: { measure: spendMeasures.usd, comparison: 'atLeast' as const, value: 0 },
        action: { kind: 'command' as const, command: 'session.wait' as const, why: 'Budget held' },
      };
      const policy = await callAs('capper')(engine.setWatch, cap);
      const blocked = await test.run(runSteps(configured.workflows.plain!, received!, configured));
      expect(blocked.run).toMatchObject({
        status: 'waiting',
        waiting: { why: 'Budget held' },
        answers: [{ question: 'Continue?', answer: input.text, call: accepted.id }],
      });
      await callAs('capper')(engine.removeWatch, {
        instance: cap.instance,
        id: cap.id,
        key: cap.key,
        revision: policy.revision,
      });
      const completed = await test.run(
        runSteps(configured.workflows.plain!, blocked.run, configured).pipe(
          Effect.provide(
            replaySession([
              [
                startSession('question-session'),
                wrote('progress.txt', 'answered'),
                { type: 'text', text: 'Answered.' },
              ],
            ])
          )
        )
      );
      expect(completed.run).toMatchObject({
        status: 'done',
        answers: [{ question: 'Continue?', answer: input.text, call: accepted.id }],
      });
      const lines = await test.run(Effect.flatMap(Store, store => Stream.runCollect(store.read(asked!.id))));
      expect(lines.flatMap(line => ('prompt' in line ? [line.prompt.resume?.id] : []))).toEqual([
        undefined,
        'question-session',
      ]);
      expect(lines.filter(line => 'handled' in line && line.handled.events.includes(accepted.id))).toHaveLength(1);
    }
  );

  it.each([
    { passes: true, visits: 'xx', rounds: { review: 1 }, reason: 'One more revision.' },
    { passes: false, visits: 'x', rounds: {}, reason: expect.stringContaining('verify') },
  ])('applies plain workflow back only after passing checks ($passes)', async ({ passes, visits, rounds, reason }) => {
    const test = await setup();
    const configured = await test.load(
      {
        prepare: { run: 'printf x >> visits.txt' },
        review: {
          agent: 'worker',
          back: 'prepare',
          until: 'the files are ready',
          rounds: 1,
          checks: ['verify'],
          tries: 1,
        },
      },
      { verify: { run: passes ? 'true' : 'false', mode: 'block' } },
      [],
      { worker: {} }
    );
    const watching = makeWatchHost();
    await watching.serve({
      name: 'plain-back',
      repo: configured.repo,
      every: 5,
      data: test.data,
      graph: configured,
      drive: instruction => test.run(runInstruction(configured, instruction)),
    });
    onTestFinished(() => watching.stop());
    const [result] = await test.run(
      runInstruction(configured, {
        id: 'plain-back',
        at: new Date().toISOString(),
        source: { origin: 'cli', actor: 'human', trusted: true },
        verb: 'start',
        workflow: 'plain',
        input: {},
      }).pipe(
        Effect.provide(
          replaySession([
            [
              startSession('first-review'),
              {
                type: 'text',
                text:
                  '```tools\n' +
                  JSON.stringify([{ tool: 'workflow.back', input: { why: 'Revise the files.' } }]) +
                  '\n```',
              },
            ],
            [
              startSession('second-review'),
              {
                type: 'text',
                text:
                  '```tools\n' +
                  JSON.stringify([{ tool: 'workflow.back', input: { why: 'One more revision.' } }]) +
                  '\n```',
              },
            ],
          ])
        )
      )
    );
    expect(result).toMatchObject({ status: 'waiting', step: 'review', rounds, reason });
    expect(readFileSync(join(result!.workspace!.dir, 'visits.txt'), 'utf8')).toBe(visits);
  });

  it('refuses a plain back draft when the step has no configured return', async () => {
    const test = await setup();
    const configured = await test.load({ work: { agent: 'worker' } }, {}, [], { worker: { tools: ['workflow.back'] } });
    const watching = makeWatchHost();
    await watching.serve({
      name: 'plain-no-back',
      repo: configured.repo,
      every: 5,
      data: test.data,
      graph: configured,
      drive: instruction => test.run(runInstruction(configured, instruction)),
    });
    onTestFinished(() => watching.stop());
    const [result] = await test.run(
      runInstruction(configured, {
        id: 'plain-no-back',
        at: new Date().toISOString(),
        source: { origin: 'cli', actor: 'human', trusted: true },
        verb: 'start',
        workflow: 'plain',
        input: {},
      }).pipe(
        Effect.provide(
          replaySession([
            [
              startSession('no-back'),
              {
                type: 'text',
                text:
                  '```tools\n' + JSON.stringify([{ tool: 'workflow.back', input: { why: 'Go elsewhere.' } }]) + '\n```',
              },
            ],
          ])
        )
      )
    );
    expect(result).toMatchObject({
      status: 'waiting',
      step: 'work',
      reason: expect.stringContaining('work may not propose back'),
    });
  });

  it.each([
    { response: { drafts: [{ kind: 'back', why: 7 }] }, why: 'workflow drafts' },
    {
      response: { drafts: [{ kind: 'run', workflow: 'plain', issue: 7 }] },
      why: 'plain workflow controls do not support run',
    },
    { response: { drafts: [], verdict: { problems: [] } }, why: 'cannot supply a source verdict or plan' },
  ])('refuses unsupported plain workflow draft responses ($why)', async ({ response, why }) => {
    const test = await setup([{ ...workflowPlugin, on: { ...workflowPlugin.on, drafts: async () => response } }]);
    const configured = await test.load({ work: { run: 'true' } });
    const [result] = await test.run(
      runInstruction(configured, {
        id: 'plain-bad-control',
        at: new Date().toISOString(),
        source: { origin: 'cli', actor: 'human', trusted: true },
        verb: 'start',
        workflow: 'plain',
        input: {},
      })
    );
    expect(result).toMatchObject({
      status: 'waiting',
      step: 'work',
      waiting: { on: 'engine' },
      reason: expect.stringContaining(why),
    });
  });

  it.each([
    { code: 0, status: 'done' },
    { code: 1, status: 'waiting' },
  ])('runs plain script checks with exit $code through the shared driver', async ({ code, status }) => {
    const test = await setup();
    const configured = await test.load(
      { write: { run: 'printf written > result.txt', checks: ['verify'], tries: 1 } },
      { verify: { run: `test "$(cat result.txt)" = written; exit ${code}`, mode: 'block' } }
    );
    const record = { ...test.record, workflow: 'plain', step: 'write', definition: configured.definition! };
    await test.run(Effect.flatMap(Store, store => store.put(record)));
    const result = await test.run(runSteps(configured.workflows.plain!, record, configured));
    expect(result.run.status).toBe(status);
    expect(await test.run(Effect.flatMap(Store, store => store.readChecks(record.id)))).toMatchObject([
      { check: { pass: true } },
      { check: { check: 'verify', pass: code === 0 } },
    ]);
    expect(result.run).not.toHaveProperty('subject');
  });

  it('resumes a saved plain file judge after a failed check and process reconstruction', async () => {
    const test = await setup();
    const configured = await test.load(
      {
        write: {
          run: 'if test -f result.txt; then printf good > result.txt; else printf bad > result.txt; fi',
          checks: ['verify'],
          tries: 1,
        },
      },
      { verify: { agent: 'judge', mode: 'block' } },
      [],
      { judge: { tools: ['read'], session: 'same' } }
    );
    const specs: SessionSpec[] = [];
    const judge = () =>
      Layer.succeed(Session, {
        open: spec => {
          specs.push(spec);
          return Stream.make(
            startSession('file-judge'),
            judgeResult({
              pass: readFileSync(join(spec.dir, 'result.txt'), 'utf8') === 'good',
              why: 'Review the retained files.',
            }),
            { type: 'end', final: '', ended: 'stop', exit: 0 }
          );
        },
      });
    const [blocked] = await test.run(
      runInstruction(configured, {
        id: 'plain-file-judge',
        at: new Date().toISOString(),
        source: { origin: 'cli', actor: 'human', trusted: true },
        verb: 'start',
        workflow: 'plain',
        input: {},
      }).pipe(Effect.provide(judge()))
    );
    expect(blocked).toMatchObject({
      status: 'waiting',
      step: 'write',
      judges: { verify: { id: 'file-judge', harness: 'claude' } },
    });
    const saved = await test.run(Effect.flatMap(Store, store => store.getRecord(blocked!.id)));
    expect(await test.run(runSteps(configured.workflows.plain!, saved!, configured))).toMatchObject({ drove: false });
    const [completed] = await test.run(
      runInstruction(configured, {
        id: 'plain-file-retry',
        at: new Date().toISOString(),
        source: { origin: 'cli', actor: 'human', trusted: true },
        verb: 'answer',
        run: saved!.id,
        input: { text: 'Review the corrected file.' },
      }).pipe(Effect.provide(judge()))
    );
    expect(completed).toMatchObject({
      status: 'done',
      workspace: saved!.workspace,
      judges: { verify: { id: 'file-judge' } },
    });
    expect(specs.map(spec => spec.resume?.id)).toEqual([undefined, 'file-judge']);
    expect(specs[1]!.prompt).toContain('Review the corrected file.');
    expect(specs.map(spec => spec.dir)).toEqual([saved!.workspace!.dir, saved!.workspace!.dir]);
    expect(existsSync(join(saved!.workspace!.dir, '.git'))).toBe(false);
    const checks = await test.run(Effect.flatMap(Store, store => store.readChecks(saved!.id)));
    expect(checks.filter(entry => entry.check.check === 'verify').map(entry => entry.check.pass)).toEqual([
      false,
      true,
    ]);
  });

  it('judges changed plain files again instead of reusing a pass without a work version', async () => {
    const test = await setup();
    const configured = await test.load(
      {
        first: { run: 'printf good > result.txt', checks: ['verify'] },
        second: { run: 'printf bad > result.txt', checks: ['verify'], tries: 1 },
      },
      { verify: { agent: 'judge', mode: 'block' } },
      [],
      { judge: { tools: ['read'], session: 'same' } }
    );
    const inspected: string[] = [];
    const judge = Layer.succeed(Session, {
      open: spec => {
        const text = readFileSync(join(spec.dir, 'result.txt'), 'utf8');
        inspected.push(text);
        return Stream.make(startSession('changing-files'), judgeResult({ pass: text === 'good' }), {
          type: 'end',
          final: '',
          ended: 'stop',
          exit: 0,
        });
      },
    });
    const [blocked] = await test.run(
      runInstruction(configured, {
        id: 'plain-changing-files',
        at: new Date().toISOString(),
        source: { origin: 'cli', actor: 'human', trusted: true },
        verb: 'start',
        workflow: 'plain',
        input: {},
      }).pipe(Effect.provide(judge))
    );
    expect(blocked).toMatchObject({ status: 'waiting', step: 'second' });
    expect(inspected).toEqual(['good', 'bad']);
    const checks = await test.run(Effect.flatMap(Store, store => store.readChecks(blocked!.id)));
    expect(checks.filter(entry => entry.check.check === 'verify').map(entry => entry.check.pass)).toEqual([
      true,
      false,
    ]);
  });

  it('recovers accepted plain judge checks after acceptance and saved-summary interruptions', async () => {
    const test = await setup();
    const configured = await test.load(
      { write: { run: 'printf retained > result.txt' } },
      { verify: { agent: 'judge', mode: 'warn' } },
      [],
      { judge: { tools: ['read'] } }
    );
    const [ended] = await test.run(
      runInstruction(configured, {
        id: 'plain-ended-judge',
        at: new Date().toISOString(),
        source: { origin: 'cli', actor: 'human', trusted: true },
        verb: 'start',
        workflow: 'plain',
        input: {},
      })
    );
    await test.run(Effect.flatMap(Store, store => store.put({ ...test.record, archived: new Date().toISOString() })));
    const specs: SessionSpec[] = [];
    const judge = Layer.succeed(Session, {
      open: spec => {
        specs.push(spec);
        return Stream.make(
          startSession('ended-judge'),
          judgeResult({ pass: readFileSync(join(spec.dir, 'result.txt'), 'utf8') === 'retained' }),
          { type: 'end', final: '', ended: 'stop', exit: 0 }
        );
      },
    });
    await expect(
      test.run(
        runInstruction(configured, { kind: 'check', checks: ['verify'] }).pipe(
          Effect.updateService(Store, store => ({
            ...store,
            put: next =>
              Effect.andThen(store.put(next), next.checkRequest ? Effect.die('after accepted judge') : Effect.void),
          }))
        )
      )
    ).rejects.toThrow('after accepted judge');
    await expect(
      test.run(
        scanStoredRuns(configured).pipe(
          Effect.provide(judge),
          Effect.updateService(Store, store => ({
            ...store,
            addChecks: (id, ...entries) =>
              Effect.andThen(
                store.addChecks(id, ...entries),
                entries.some(entry => entry.check.check === 'verify') ? Effect.die('after saved judgment') : Effect.void
              ),
          }))
        )
      )
    ).rejects.toThrow('after saved judgment');
    await test.run(scanStoredRuns(configured).pipe(Effect.provide(judge)));
    expect(specs).toMatchObject([{ readonly: true, dir: ended!.workspace!.dir }]);
    expect(specs).toHaveLength(1);
    const saved = await test.run(Effect.flatMap(Store, store => store.getRecord(ended!.id)));
    expect(saved).toMatchObject({ status: 'done', workspace: ended!.workspace });
    expect(saved).not.toHaveProperty('checkRequest');
    expect(saved).not.toHaveProperty('pendingChecks');
    const checks = await test.run(Effect.flatMap(Store, store => store.readChecks(ended!.id)));
    expect(checks.filter(entry => entry.check.check === 'verify')).toMatchObject([
      { later: true, check: { pass: true } },
    ]);
    expect(readFileSync(join(saved!.workspace!.dir, 'result.txt'), 'utf8')).toBe('retained');
  });

  it.each(['script', 'judge'])('checks command-sliced plain file items with a %s', async kind => {
    const test = await setup();
    const configured = await test.load(
      { write: { run: 'printf good > good.txt; printf bad > bad.txt', checks: ['verify'], tries: 1 } },
      {
        verify: {
          mode: 'block',
          each: "printf 'good.txt\\nbad.txt\\n'",
          ...(kind === 'script' ? { run: 'test "$(cat "$AGENTGRAPH_ITEM")" = good' } : { agent: 'judge' }),
        },
      },
      [],
      kind === 'judge' ? { judge: { tools: ['read'], session: 'same' } } : {}
    );
    const specs: SessionSpec[] = [];
    const judge = Layer.succeed(Session, {
      open: spec => {
        specs.push(spec);
        return Stream.make(startSession('item-judge'), judgeResult({ pass: spec.prompt.includes('good.txt') }), {
          type: 'end',
          final: '',
          ended: 'stop',
          exit: 0,
        });
      },
    });
    const [blocked] = await test.run(
      runInstruction(configured, {
        id: 'plain-items',
        at: new Date().toISOString(),
        source: { origin: 'cli', actor: 'human', trusted: true },
        verb: 'start',
        workflow: 'plain',
        input: {},
      }).pipe(Effect.provide(judge))
    );
    expect(blocked).toMatchObject({ status: 'waiting', step: 'write' });
    const checks = await test.run(Effect.flatMap(Store, store => store.readChecks(blocked!.id)));
    expect(checks.filter(entry => entry.check.check === 'verify')).toMatchObject([
      { item: 'good.txt', check: { pass: true } },
      { item: 'bad.txt', check: { pass: false } },
      { check: { pass: false, share: 0.5 } },
    ]);
    expect(specs.map(spec => spec.resume?.id)).toEqual(kind === 'judge' ? [undefined, 'item-judge'] : []);
    expect(existsSync(join(blocked!.workspace!.dir, '.git'))).toBe(false);
  });

  it.each([
    { each: 'files', max: 20, status: 'waiting', pass: false, why: 'Git checkout' },
    { each: 'hunks', max: 20, status: 'waiting', pass: false, why: 'Git checkout' },
    { each: 'merged', max: 20, status: 'waiting', pass: false, why: 'Git checkout' },
    { each: 'printf broken; exit 1', max: 20, status: 'waiting', pass: false, why: 'broken' },
    { each: "printf 'one\\ntwo\\n'", max: 1, status: 'waiting', pass: false, why: 'more than 1' },
    { each: "printf ''", max: 20, status: 'done', pass: true, why: 'no items' },
  ])('keeps bounded plain fan-out results visible for $each', async ({ each, max, status, pass, why }) => {
    const test = await setup();
    const configured = await test.load(
      { work: { run: 'true', checks: ['verify'], tries: 1 } },
      { verify: { each, max, run: 'touch must-not-exist', mode: 'block' } }
    );
    const [result] = await test.run(
      runInstruction(configured, {
        id: 'plain-slicer',
        at: new Date().toISOString(),
        source: { origin: 'cli', actor: 'human', trusted: true },
        verb: 'start',
        workflow: 'plain',
        input: {},
      })
    );
    expect(result).toMatchObject({ status });
    const checks = await test.run(Effect.flatMap(Store, store => store.readChecks(result!.id)));
    expect(checks.filter(entry => entry.check.check === 'verify')).toMatchObject([
      { check: { pass, empty: true, findings: expect.stringContaining(why) } },
    ]);
    expect(existsSync(join(result!.workspace!.dir, 'must-not-exist'))).toBe(false);
  });

  it('recovers a saved plain fan-out summary without repeating its read-only slicer or items', async () => {
    const test = await setup();
    const each = "printf 'one.txt\\ntwo.txt\\n'";
    const item = 'cat "$AGENTGRAPH_ITEM"';
    const configured = await test.load(
      { write: { run: 'printf one > one.txt; printf two > two.txt' } },
      { verify: { each, run: item, mode: 'warn' } }
    );
    const [ended] = await test.run(
      runInstruction(configured, {
        id: 'plain-ended-items',
        at: new Date().toISOString(),
        source: { origin: 'cli', actor: 'human', trusted: true },
        verb: 'start',
        workflow: 'plain',
        input: {},
      })
    );
    await test.run(Effect.flatMap(Store, store => store.put({ ...test.record, archived: new Date().toISOString() })));
    await expect(
      test.run(
        runInstruction(configured, { kind: 'check', checks: ['verify'] }).pipe(
          Effect.updateService(Store, store => ({
            ...store,
            addChecks: (id, ...entries) =>
              Effect.andThen(
                store.addChecks(id, ...entries),
                entries.some(entry => entry.check.check === 'verify' && entry.item === undefined)
                  ? Effect.die('after saved item summary')
                  : Effect.void
              ),
          }))
        )
      )
    ).rejects.toThrow('after saved item summary');
    await test.run(scanStoredRuns(configured));
    const saved = await test.run(Effect.flatMap(Store, store => store.getRecord(ended!.id)));
    expect(saved).toMatchObject({ status: 'done', workspace: ended!.workspace });
    expect(saved).not.toHaveProperty('checkRequest');
    expect(saved).not.toHaveProperty('pendingChecks');
    const checks = await test.run(Effect.flatMap(Store, store => store.readChecks(ended!.id)));
    expect(checks.filter(entry => entry.check.check === 'verify')).toMatchObject([
      { item: 'one.txt', later: true, check: { pass: true } },
      { item: 'two.txt', later: true, check: { pass: true } },
      { later: true, check: { pass: true, share: 1 } },
    ]);
    expect(test.commands.filter(command => command.args.includes(each))).toMatchObject([{ readonly: true }]);
    expect(test.commands.filter(command => command.args.includes(item))).toMatchObject([
      { readonly: true },
      { readonly: true },
    ]);
  });

  it('runs workflow end checks against the retained plain files', async () => {
    const test = await setup();
    const configured = await test.load(
      { write: { run: 'printf written > result.txt' } },
      { verify: { run: 'cat result.txt', mode: 'warn' } },
      ['verify']
    );
    const [ended] = await test.run(
      runInstruction(configured, {
        id: 'plain-end',
        at: new Date().toISOString(),
        source: { origin: 'cli', actor: 'human', trusted: true },
        verb: 'start',
        workflow: 'plain',
        input: {},
      })
    );
    expect(ended).toMatchObject({ status: 'done' });
    expect(ended).not.toHaveProperty('pendingChecks');
    expect(
      (await test.run(Effect.flatMap(Store, store => store.readChecks(ended!.id)))).filter(
        entry => entry.check.check === 'verify'
      )
    ).toMatchObject([{ check: { pass: true } }]);
    expect(test.commands.filter(command => command.args.includes('cat result.txt'))).toMatchObject([
      { readonly: true },
    ]);
  });

  it('recovers accepted plain file checks after saved acceptance and saved result interruptions', async () => {
    const test = await setup();
    const published: string[] = [];
    let unavailable = true;
    const configured = addTestHook(
      await test.load(
        { write: { run: 'printf written > result.txt' } },
        { verify: { run: 'cat result.txt', mode: 'warn' } }
      ),
      {
        name: 'notices',
        on: {
          status: ({ run }: { run: RunRecord }) => {
            if (run.checkRequest && !run.pendingChecks?.length) {
              published.push(run.id);
              if (unavailable) throw new Error('status unavailable');
            }
          },
        },
      }
    );
    const call = {
      id: 'plain-start',
      at: new Date().toISOString(),
      source: { origin: 'cli', actor: 'human', trusted: true },
      verb: 'start' as const,
      workflow: 'plain',
      input: {},
    };
    const [ended] = await test.run(runInstruction(configured, call));
    await test.run(Effect.flatMap(Store, store => store.put({ ...test.record, archived: new Date().toISOString() })));
    const checks = { kind: 'check' as const, checks: ['verify'] };
    await expect(
      test.run(
        runInstruction(configured, checks).pipe(
          Effect.updateService(Store, store => ({
            ...store,
            put: next =>
              Effect.andThen(store.put(next), next.checkRequest ? Effect.die('after accepted checks') : Effect.void),
          }))
        )
      )
    ).rejects.toThrow('after accepted checks');
    await expect(
      test.run(
        scanStoredRuns(configured).pipe(
          Effect.updateService(Store, store => ({
            ...store,
            addChecks: (id, ...entries) =>
              Effect.andThen(
                store.addChecks(id, ...entries),
                entries.some(entry => entry.check.check === 'verify') ? Effect.die('after saved check') : Effect.void
              ),
          }))
        )
      )
    ).rejects.toThrow('after saved check');
    await test.run(scanStoredRuns(configured));
    expect((await test.run(Effect.flatMap(Store, store => store.getRecord(ended!.id))))?.checkRequest).toBeDefined();
    unavailable = false;
    await test.run(scanStoredRuns(configured));
    expect(published).toEqual([ended!.id, ended!.id]);
    await test.run(runInstruction(configured, checks));
    const saved = await test.run(Effect.flatMap(Store, store => store.getRecord(ended!.id)));
    expect(saved).toMatchObject({ status: 'done' });
    expect(saved).not.toHaveProperty('pendingChecks');
    expect(saved).not.toHaveProperty('checkRequest');
    expect(
      (await test.run(Effect.flatMap(Store, store => store.readChecks(ended!.id)))).filter(
        entry => entry.check.check === 'verify'
      )
    ).toMatchObject([{ later: true, check: { pass: true } }]);
    expect(test.commands.filter(command => command.args.includes('cat result.txt'))).toMatchObject([
      { readonly: true },
    ]);
    expect(readFileSync(join(saved!.workspace!.dir, 'result.txt'), 'utf8')).toBe('written');
  });

  it('runs an agent with local files, saved session identity and script checks without Git or a source', async () => {
    const test = await setup();
    const configured = await test.load(
      { work: { agent: 'worker', checks: ['verify'] }, review: { wait: 'human' } },
      { verify: { run: 'test "$(cat result.txt)" = written', mode: 'block' } },
      [],
      { worker: { session: 'same' } }
    );
    const sessions = replaySession([
      [startSession('plain-session'), wrote('result.txt', 'written'), { type: 'text', text: 'Finished local work.' }],
    ]);
    const [result] = await test.run(
      runInstruction(configured, {
        id: 'plain-agent',
        at: new Date().toISOString(),
        source: { origin: 'cli', actor: 'human', trusted: true },
        verb: 'start',
        workflow: 'plain',
        input: { text: 'Write the local result.' },
      }).pipe(Effect.provide(sessions))
    );
    expect(result).toMatchObject({
      status: 'waiting',
      step: 'review',
      sessions: { work: { id: 'plain-session', same: true } },
      reported: { work: 'Finished local work.' },
    });
    expect(result).not.toHaveProperty('subject');
    expect(readFileSync(join(result!.workspace!.dir, 'result.txt'), 'utf8')).toBe('written');
    expect(existsSync(join(result!.workspace!.dir, '.git'))).toBe(false);
    const lines = await test.run(Effect.flatMap(Store, store => Stream.runCollect(store.read(result!.id))));
    expect(lines.flatMap(line => ('prompt' in line ? [line.prompt] : []))).toMatchObject([
      { system: 'Work only in this folder.', prompt: expect.stringContaining('Write the local result.') },
    ]);
    expect(await test.run(Effect.flatMap(Store, store => store.readChecks(result!.id)))).toMatchObject([
      { check: { check: 'verify', pass: true } },
    ]);
  });

  it('resumes the saved agent session after a blocking script check without a source', async () => {
    const test = await setup();
    const configured = await test.load(
      { work: { agent: 'worker', checks: ['verify'], tries: 2 } },
      { verify: { run: 'test "$(cat result.txt)" = good', mode: 'block' } },
      [],
      { worker: { session: 'same' } }
    );
    const sessions = replaySession([
      [startSession('same-session'), wrote('result.txt', 'bad')],
      [startSession('same-session'), wrote('result.txt', 'good'), { type: 'text', text: 'Corrected.' }],
    ]);
    const [result] = await test.run(
      runInstruction(configured, {
        id: 'plain-retry',
        at: new Date().toISOString(),
        source: { origin: 'cli', actor: 'human', trusted: true },
        verb: 'start',
        workflow: 'plain',
        input: {},
      }).pipe(Effect.provide(sessions))
    );
    expect(result).toMatchObject({
      status: 'done',
      sessions: { work: { id: 'same-session' } },
      reported: { work: 'Corrected.' },
    });
    const lines = await test.run(Effect.flatMap(Store, store => Stream.runCollect(store.read(result!.id))));
    expect(lines.flatMap(line => ('prompt' in line ? [line.prompt.resume?.id] : []))).toEqual([
      undefined,
      'same-session',
    ]);
    expect(
      (await test.run(Effect.flatMap(Store, store => store.readChecks(result!.id)))).map(entry => entry.check.pass)
    ).toEqual([false, true]);
  });

  it('interrupts an active plain agent through the existing stop command and call wakeup', async () => {
    const test = await setup();
    const configured = await test.load({ work: { agent: 'worker' } }, {}, [], { worker: {} });
    const opened = Deferred.makeUnsafe<void>();
    const session = Layer.succeed(Session, {
      open: () =>
        Stream.concat(
          Stream.make(startSession('active-session')).pipe(Stream.tap(() => Deferred.succeed(opened, undefined))),
          Stream.never
        ),
    });
    const watching = makeWatchHost();
    await watching.serve({
      name: 'plain-live',
      repo: configured.repo,
      every: 5,
      data: test.data,
      graph: configured,
      drive: instruction => test.run(runInstruction(configured, instruction, true)),
    });
    onTestFinished(() => watching.stop());
    const working = test.run(
      runInstruction(configured, {
        id: 'plain-active',
        at: new Date().toISOString(),
        source: { origin: 'cli', actor: 'human', trusted: true },
        verb: 'start',
        workflow: 'plain',
        input: {},
      }).pipe(Effect.provide(session))
    );
    await Effect.runPromise(Deferred.await(opened));
    const record = (await test.run(Effect.flatMap(Store, store => store.listRecords()))).find(
      run => run.workflow === 'plain'
    )!;
    await callAs('operator')(engine.stopRun, { instance: 'plain-live', id: record.id, why: 'Stop now' });
    const [stopped] = await working;
    expect(stopped).toMatchObject({ status: 'stopped', step: 'work', sessions: { work: { id: 'active-session' } } });
    const lines = await test.run(Effect.flatMap(Store, store => Stream.runCollect(store.read(record.id))));
    const stops = lines.flatMap(line => ('call' in line && line.call.verb === 'stop' ? [line.call.id] : []));
    expect(stops).toHaveLength(1);
    expect(lines.flatMap(line => ('handled' in line ? line.handled.events : []))).toEqual(stops);
    expect(lines.filter(line => 'prompt' in line)).toHaveLength(1);
  });

  it('accepts a foreground stop while the existing driver is releasing its session', async () => {
    const test = await setup();
    const configured = await test.load({ work: { agent: 'worker' } }, {}, [], { worker: {} });
    const opened = Deferred.makeUnsafe<void>();
    const released = Deferred.makeUnsafe<void>();
    onTestFinished(async () => {
      await Effect.runPromise(Deferred.succeed(released, undefined));
    });
    const session = Layer.succeed(Session, {
      open: () =>
        Stream.concat(
          Stream.make(startSession('foreground-session')).pipe(Stream.tap(() => Deferred.succeed(opened, undefined))),
          Stream.never
        ).pipe(Stream.ensuring(Deferred.await(released))),
    });
    const watching = makeWatchHost();
    await watching.serve({
      name: 'plain-foreground',
      repo: configured.repo,
      every: 5,
      data: test.data,
      graph: configured,
      drive: instruction => test.run(runInstruction(configured, instruction, false)),
    });
    onTestFinished(() => watching.stop());
    const working = test.run(
      runInstruction(configured, {
        id: 'plain-foreground-active',
        at: new Date().toISOString(),
        source: { origin: 'cli', actor: 'human', trusted: true },
        verb: 'start',
        workflow: 'plain',
        input: {},
      }).pipe(Effect.provide(session))
    );
    await Effect.runPromise(Deferred.await(opened));
    const record = (await test.run(Effect.flatMap(Store, store => store.listRecords()))).find(
      run => run.workflow === 'plain'
    )!;
    const accepted = await callAs('operator')(engine.stopRun, {
      instance: 'plain-foreground',
      id: record.id,
      why: 'Stop now',
    });
    expect(accepted).toMatchObject({ id: record.id, status: 'running' });
    await Effect.runPromise(Deferred.succeed(released, undefined));
    const [stopped] = await working;
    expect(stopped).toMatchObject({
      status: 'stopped',
      step: 'work',
      sessions: { work: { id: 'foreground-session' } },
    });
    const lines = await test.run(Effect.flatMap(Store, store => Stream.runCollect(store.read(record.id))));
    const stops = lines.flatMap(line => ('call' in line && line.call.verb === 'stop' ? [line.call.id] : []));
    expect(stops).toHaveLength(1);
    expect(lines.flatMap(line => ('handled' in line ? line.handled.events : []))).toEqual(stops);
    expect(lines.filter(line => 'prompt' in line)).toHaveLength(1);
  });

  it('preserves the live agent session and workspace through a native policy wait and recheck', async () => {
    const test = await setup();
    const configured = await test.load({ work: { agent: 'worker' } }, {}, [], { worker: { session: 'same' } });
    const opened = Deferred.makeUnsafe<void>();
    const session = Layer.succeed(Session, {
      open: () =>
        Stream.concat(
          Stream.make(startSession('policy-session')).pipe(Stream.tap(() => Deferred.succeed(opened, undefined))),
          Stream.never
        ),
    });
    const watching = makeWatchHost();
    await watching.serve({
      name: 'plain-budget',
      repo: configured.repo,
      every: 5,
      data: test.data,
      graph: configured,
      drive: async () => [],
    });
    onTestFinished(() => watching.stop());
    const working = test.run(
      runInstruction(configured, {
        id: 'plain-budgeted',
        at: new Date().toISOString(),
        source: { origin: 'cli', actor: 'human', trusted: true },
        verb: 'start',
        workflow: 'plain',
        input: {},
      }).pipe(Effect.provide(session))
    );
    await Effect.runPromise(Deferred.await(opened));
    const record = (await test.run(Effect.flatMap(Store, store => store.listRecords()))).find(
      run => run.workflow === 'plain'
    )!;
    const cap = {
      id: record.id,
      instance: 'plain-budget',
      key: 'output',
      when: { measure: spendMeasures.usd, comparison: 'atLeast' as const, value: 0 },
      action: { kind: 'command' as const, command: 'session.wait' as const, why: 'cap' },
    };
    await callAs('capper')(engine.setWatch, cap);
    const [blocked] = await working;
    expect(blocked).toMatchObject({
      status: 'waiting',
      step: 'work',
      waiting: { why: 'cap' },
      sessions: { work: { id: 'policy-session' } },
    });
    await callAs('capper')(engine.setWatch, { ...cap, when: { ...cap.when, value: 1 } });
    const completed = await test.run(
      runSteps(configured.workflows.plain!, blocked!, configured).pipe(
        Effect.provide(replaySession([[startSession('policy-session'), { type: 'text', text: 'Continued.' }]]))
      )
    );
    expect(completed.run).toMatchObject({
      status: 'done',
      workspace: blocked!.workspace,
      reported: { work: 'Continued.' },
    });
    const lines = await test.run(Effect.flatMap(Store, store => Stream.runCollect(store.read(record.id))));
    expect(lines.flatMap(line => ('prompt' in line ? [line.prompt.resume?.id] : []))).toEqual([
      undefined,
      'policy-session',
    ]);
  });

  it('drives a script into a human wait without a source or harness service', async () => {
    const test = await setup();
    const configured = await test.load({
      write: { run: 'printf written >> result.txt', limits: { cpus: 0.5, memory: '32m' } },
      review: { wait: 'human' },
      finish: { run: 'printf finished >> result.txt' },
    });
    const workflow = configured.workflows.plain!;
    const record = { ...test.record, workflow: 'plain', step: 'write', definition: configured.definition! };
    await test.run(Effect.flatMap(Store, store => store.put(record)));
    const first = await test.run(runSteps(workflow, record, configured));
    expect(first.run).toMatchObject({ status: 'waiting', step: 'review', workspace: { owner: 'workspace' } });
    expect(first.run).not.toHaveProperty('subject');
    expect(readFileSync(join(first.run.workspace!.dir, 'result.txt'), 'utf8')).toBe('written');
    expect(test.commands.find(command => command.cmd === 'sh')?.limits).toMatchObject({ cpus: 0.5, memory: '32m' });
    const again = await test.run(runSteps(workflow, first.run, configured));
    expect(again.drove).toBe(false);
    expect(readFileSync(join(first.run.workspace!.dir, 'result.txt'), 'utf8')).toBe('written');
    expect(await test.run(Effect.flatMap(Store, store => store.readChecks(record.id)))).toMatchObject([
      { step: 'write', check: { pass: true } },
    ]);
  });

  it('delivers queued text once after saved-answer interruption while preserving the human gate', async () => {
    const test = await setup();
    const configured = await test.load({
      write: { run: 'printf written >> result.txt' },
      review: { wait: 'human' },
      finish: { run: 'printf finished >> result.txt' },
    });
    const workflow = configured.workflows.plain!;
    const record = { ...test.record, workflow: 'plain', step: 'write', definition: configured.definition! };
    await test.run(Effect.flatMap(Store, store => store.put(record)));
    const watching = makeWatchHost();
    await watching.serve({
      name: 'plain-input',
      repo: configured.repo,
      every: 5,
      data: test.data,
      graph: configured,
      drive: async () => [],
    });
    onTestFinished(() => watching.stop());
    const call = callAs('sender');
    const input = { id: record.id, instance: 'plain-input', key: 'first', text: 'Keep the gate closed.' };
    const accepted = await call(engine.inputRun, input);
    expect(await call(engine.inputRun, input)).toEqual(accepted);
    const batched = await call(engine.inputRun, { ...input, key: 'batch', text: 'Also retain this.' });
    expect((await test.run(Effect.flatMap(Store, store => store.getRecord(record.id))))?.answers).toBeUndefined();
    const waiting = await test.run(runSteps(workflow, record, configured));
    expect(waiting.run).toMatchObject({
      status: 'waiting',
      step: 'review',
      answers: [
        { answer: input.text, call: accepted.id },
        { answer: 'Also retain this.', call: batched.id },
      ],
    });
    expect(readFileSync(join(waiting.run.workspace!.dir, 'result.txt'), 'utf8')).toBe('written');
    const followup = await call(engine.inputRun, { ...input, key: 'second', text: 'Review is still needed.' });
    await expect(
      test.run(
        runSteps(workflow, waiting.run, configured).pipe(
          Effect.updateService(Store, store => ({
            ...store,
            put: next =>
              Effect.andThen(
                store.put(next),
                next.answers?.some(answer => answer.call === followup.id)
                  ? Effect.die('after saved answer')
                  : Effect.void
              ),
          }))
        )
      )
    ).rejects.toThrow('after saved answer');
    const saved = await test.run(Effect.flatMap(Store, store => store.getRecord(record.id)));
    expect(saved).toMatchObject({
      status: 'waiting',
      step: 'review',
      answers: [{ call: accepted.id }, { call: batched.id }, { call: followup.id }],
    });
    const resumed = await test.run(runSteps(workflow, saved!, configured));
    expect(resumed.run).toMatchObject({ status: 'waiting', step: 'review' });
    expect(resumed.run.answers).toHaveLength(3);
    expect(readFileSync(join(waiting.run.workspace!.dir, 'result.txt'), 'utf8')).toBe('written');
    const lines = await test.run(Effect.flatMap(Store, store => Stream.runCollect(store.read(record.id))));
    expect(lines.filter(line => 'call' in line && line.call.id === accepted.id)).toHaveLength(1);
    expect(
      [accepted.id, batched.id, followup.id].map(
        id => lines.filter(line => 'handled' in line && line.handled.events.includes(id)).length
      )
    ).toEqual([1, 1, 1]);
    expect((await test.run(runSteps(workflow, resumed.run, configured))).drove).toBe(false);
  });

  it('returns the accepted keyed start while its driver is active and preserves input and storage errors', async () => {
    const test = await setup();
    const configured = await test.load({ work: { agent: 'worker' } }, {}, [], { worker: {} });
    const opened = Deferred.makeUnsafe<void>();
    const halted = new AbortController();
    onTestFinished(() => halted.abort());
    let sessions = 0;
    const harness = Layer.succeed(Session, {
      open: () => {
        sessions++;
        return Stream.concat(Stream.make(startSession('one-start')), Stream.never);
      },
    });
    const watching = makeWatchHost();
    await watching.serve({
      name: 'active-start',
      repo: configured.repo,
      every: 5,
      data: test.data,
      graph: configured,
      drive: instruction =>
        test.run(
          runInstruction(configured, instruction).pipe(
            Effect.provide(harness),
            Effect.updateService(Store, store => ({
              ...store,
              put: record =>
                Effect.andThen(
                  store.put(record),
                  record.sessions.work?.id === 'one-start' ? Deferred.succeed(opened, undefined) : Effect.void
                ),
            }))
          ),
          halted.signal
        ),
    });
    onTestFinished(() => watching.stop());
    const call = callAs('operator');
    const input = { instance: 'active-start', workflow: 'plain', key: 'one-key', text: 'Original task.' };
    const first = call(engine.startRun, input);
    void first.catch(() => {});
    await Effect.runPromise(Deferred.await(opened));
    const original = (await test.run(Effect.flatMap(Store, store => store.listRecords()))).find(
      run => run.workflow === 'plain'
    )!;
    expect(await call(engine.startRun, input)).toMatchObject({
      id: original.id,
      status: 'running',
      sessions: { work: { id: 'one-start' } },
    });
    await expect(call(engine.startRun, { ...input, text: 'Changed task.' })).rejects.toThrow('other files or text');
    const retry = {
      id: input.key,
      at: new Date().toISOString(),
      source: { origin: 'operator', actor: 'operator', trusted: true },
      verb: 'start',
      workflow: 'plain',
      input: { text: input.text },
    };
    await expect(test.run(runInstruction(configured, { ...retry, files: { 'notes.txt': 'changed' } }))).rejects.toThrow(
      'other files or text'
    );
    await expect(
      test.run(
        runInstruction(configured, retry).pipe(
          Effect.updateService(Store, store => ({
            ...store,
            lock: (id, kind) =>
              id === original.id && kind === undefined
                ? Effect.fail(new StoreError({ path: id, cause: new Error('disk failed') }))
                : store.lock(id, kind),
          }))
        )
      )
    ).rejects.toThrow('disk failed');
    expect(
      (await test.run(Effect.flatMap(Store, store => store.listRecords()))).filter(run => run.workflow === 'plain')
    ).toHaveLength(1);
    expect(sessions).toBe(1);
    const runDir = await test.run(Effect.map(Store, store => store.getRunDir(original.id)));
    expect(existsSync(join(runDir, 'files', 'notes.txt'))).toBe(false);
    expect((await test.run(Effect.flatMap(Store, store => store.getRecord(original.id))))?.startHash).toBe(
      original.startHash
    );
    halted.abort();
    await first.catch(() => {});
  });

  it('starts fresh through the public API and discovers accepted source-free work', async () => {
    const test = await setup();
    const configured = await test.load({ write: { run: 'printf passed >> result.txt; printf "Tests passed"' } });
    await test.run(Effect.flatMap(Store, store => store.put({ ...test.record, status: 'done' })));
    const watching = makeWatchHost();
    await watching.serve({
      name: 'plain-start',
      repo: configured.repo,
      every: 5,
      data: test.data,
      graph: configured,
      drive: instruction => test.run(runInstruction(configured, instruction)),
    });
    onTestFinished(() => watching.stop());
    const call = callAs('schedule');
    const input = { instance: 'plain-start', workflow: 'plain', key: 'nightly', text: 'Run the tests.' };
    const first = await call(engine.startRun, input);
    expect(first).toMatchObject({ status: 'done', reported: { write: 'Tests passed\n' } });
    expect(first).not.toHaveProperty('subject');
    expect(first).not.toHaveProperty('parent');
    expect(await call(engine.listRuns, { instance: input.instance, workflow: 'plain' })).toMatchObject([
      { id: first.id },
    ]);
    expect((await call(engine.readRun, { instance: input.instance, id: first.id })).run).toMatchObject({
      reported: first.reported,
    });
    expect((await call(engine.startRun, input)).id).toBe(first.id);
    await expect(call(engine.startRun, { ...input, text: 'Different.' })).rejects.toThrow('other files or text');
    expect(readFileSync(join(first.workspace!.dir, 'result.txt'), 'utf8')).toBe('passed');
    const queued = await test.run(
      runInstruction(
        configured,
        {
          id: 'later',
          at: '2026-12-01T10:00:00.000Z',
          verb: 'start',
          workflow: 'plain',
          input: {},
          source: { origin: 'schedule', actor: 'schedule', trusted: true },
        },
        true
      )
    );
    expect(queued[0]).toMatchObject({ status: 'running' });
    expect(queued[0]!.workspace).toBeUndefined();
    const discovered = await test.run(scanStoredRuns(configured));
    expect(discovered).toMatchObject([{ id: queued[0]!.id, status: 'done', reported: { write: 'Tests passed\n' } }]);
    expect(await test.run(scanStoredRuns(configured))).toEqual([]);
    const interrupted = {
      id: 'pending-recovery',
      at: '2026-12-01T10:01:00.000Z',
      verb: 'start',
      workflow: 'plain',
      input: {},
      source: { origin: 'schedule', actor: 'schedule', trusted: true },
    };
    await expect(
      test.run(
        runInstruction(configured, interrupted, true).pipe(
          Effect.updateService(Store, store => ({
            ...store,
            put: run =>
              Effect.andThen(store.put(run), run.pendingStart ? Effect.die('after pending start') : Effect.void),
          }))
        )
      )
    ).rejects.toThrow('after pending start');
    const pending = await test.run(Effect.flatMap(Store, store => store.listRecords()));
    expect(pending.find(run => run.startKey === interrupted.id)).toMatchObject({ pendingStart: true });
    const recovered = await test.run(scanStoredRuns(configured));
    expect(recovered).toMatchObject([{ status: 'done', reported: { write: 'Tests passed\n' } }]);
    expect(readFileSync(join(recovered[0]!.workspace!.dir, 'result.txt'), 'utf8')).toBe('passed');
    const heldGraph = await test.load({ review: { wait: 'human' } });
    await watching.serve({
      name: 'plain-stop',
      repo: heldGraph.repo,
      every: 5,
      data: test.data,
      graph: heldGraph,
      drive: instruction => test.run(runInstruction(heldGraph, instruction)),
    });
    const held = await call(engine.startRun, { instance: 'plain-stop', workflow: 'plain', key: 'held' });
    expect(held).toMatchObject({ status: 'waiting', step: 'review' });
    const stopped = await call(engine.stopRun, { instance: 'plain-stop', id: held.id, why: 'Done' });
    expect(stopped).toMatchObject({ status: 'stopped', reason: 'Done' });
  });

  it.each(['attachment', 'hash'])('refuses a pending start with a changed %s before side effects', async mode => {
    const test = await setup();
    const configured = await test.load({ review: { wait: 'human' } });
    await test.run(Effect.flatMap(Store, store => store.put({ ...test.record, status: 'done' })));
    const call = {
      id: 'pending-integrity',
      at: '2026-12-01T10:00:00.000Z',
      verb: 'start',
      workflow: 'plain',
      input: { text: 'Accepted.' },
      files: { 'notes.txt': 'accepted' },
      source: { origin: 'operator', actor: 'operator', trusted: true },
    };
    await expect(
      test.run(
        runInstruction(configured, call, true).pipe(
          Effect.updateService(Store, store => ({
            ...store,
            put: run => Effect.andThen(store.put(run), run.pendingStart ? Effect.die('interrupted') : Effect.void),
          }))
        )
      )
    ).rejects.toThrow('interrupted');
    const pending = (await test.run(Effect.flatMap(Store, store => store.listRecords()))).find(
      r => r.startKey === call.id
    )!;
    const dir = await test.run(Effect.map(Store, store => store.getRunDir(pending.id)));
    if (mode === 'attachment') {
      const setup = JSON.parse(readFileSync(join(dir, 'start.json'), 'utf8'));
      setup.files['notes.txt'] = 'tampered';
      writeFileSync(join(dir, 'start.json'), JSON.stringify(setup));
    } else await test.run(Effect.flatMap(Store, store => store.put({ ...pending, startHash: 'forged' })));
    const before = await test.run(Effect.flatMap(Store, store => Stream.runCollect(store.read(pending.id))));
    expect(existsSync(join(dir, 'definition'))).toBe(false);
    await expect(test.run(scanStoredRuns(configured))).rejects.toThrow('saved start input');
    const after = await test.run(Effect.flatMap(Store, store => Stream.runCollect(store.read(pending.id))));
    expect(after).toEqual(before);
    expect(existsSync(join(dir, 'files', 'notes.txt'))).toBe(false);
    expect(existsSync(join(dir, 'definition'))).toBe(false);
    expect((await test.run(Effect.flatMap(Store, store => store.getRecord(pending.id))))?.pendingStart).toBe(true);
  });

  it('queues the verified input when the saved call copy diverges', async () => {
    const test = await setup();
    const configured = await test.load({ review: { wait: 'human' } });
    await test.run(Effect.flatMap(Store, store => store.put({ ...test.record, status: 'done' })));
    const call = {
      id: 'pending-copy',
      at: '2026-12-01T10:00:00.000Z',
      verb: 'start',
      workflow: 'plain',
      input: { text: 'Accepted.' },
      source: { origin: 'operator', actor: 'operator', trusted: true },
    };
    await expect(
      test.run(
        runInstruction(configured, call, true).pipe(
          Effect.updateService(Store, store => ({
            ...store,
            put: run => Effect.andThen(store.put(run), run.pendingStart ? Effect.die('interrupted') : Effect.void),
          }))
        )
      )
    ).rejects.toThrow('interrupted');
    const pending = (await test.run(Effect.flatMap(Store, store => store.listRecords()))).find(
      r => r.startKey === call.id
    )!;
    const dir = await test.run(Effect.map(Store, store => store.getRunDir(pending.id)));
    const saved = JSON.parse(readFileSync(join(dir, 'start.json'), 'utf8'));
    saved.input = { text: 'Accepted.' };
    saved.call.input.text = 'Tampered.';
    writeFileSync(join(dir, 'start.json'), JSON.stringify(saved));
    await test.run(scanStoredRuns(configured));
    const lines = await test.run(Effect.flatMap(Store, store => Stream.runCollect(store.read(pending.id))));
    expect(lines.flatMap(line => ('call' in line && line.call.verb === 'start' ? [line.call.input.text] : []))).toEqual(
      ['Accepted.']
    );
  });

  it.each(['drive', 'restart'])('continues scanning other runs when a %s lock is held', async mode => {
    const test = await setup();
    const configured = await test.load({ write: { run: 'printf advanced' }, review: { wait: 'human' } });
    await test.run(Effect.flatMap(Store, store => store.put({ ...test.record, status: 'done' })));
    const [first] = await test.run(runInstruction(configured, makeScanStart('first'), mode === 'drive'));
    const [second] = await test.run(runInstruction(configured, makeScanStart('second'), true));
    if (mode === 'restart')
      await test.run(
        runStoredRestart(configured, { ...makeScanStart('restart'), verb: 'restart', run: first!.id }, true)
      );
    mkdirSync(join(test.data, '.locks'), { recursive: true });
    const release = await createLock(join(test.data, '.locks', `${first!.id}.lock`));
    onTestFinished(release);
    const changed = await test.run(scanStoredRuns(configured));
    expect(changed).toMatchObject([{ id: second!.id, status: 'waiting' }]);
  });

  it('still propagates a scan lock failure that is not contention', async () => {
    const test = await setup();
    const configured = await test.load({ write: { run: 'printf advanced' } });
    await test.run(Effect.flatMap(Store, store => store.put({ ...test.record, status: 'done' })));
    const [queued] = await test.run(
      runInstruction(
        configured,
        {
          id: 'disk-error',
          at: '2026-12-01T10:00:00.000Z',
          verb: 'start',
          workflow: 'plain',
          input: {},
          source: { origin: 'operator', actor: 'operator', trusted: true },
        },
        true
      )
    );
    await expect(
      test.run(
        scanStoredRuns(configured).pipe(
          Effect.updateService(Store, store => ({
            ...store,
            lock: (id, kind) =>
              id === queued!.id && kind === undefined
                ? Effect.fail(new StoreError({ path: id, cause: new Error('disk failed') }))
                : store.lock(id, kind),
          }))
        )
      )
    ).rejects.toThrow('disk failed');
  });

  it('recovers a source-free archive child after its pending start was saved', async () => {
    const test = await setup();
    const steps = { write: { run: 'printf parent > result.txt' } };
    await test.load(steps);
    writeFileSync(
      join(test.data, 'workflow', 'workflows', 'retro.md'),
      `---\n${JSON.stringify({ on: { archived: {} }, steps: { summarize: { run: 'printf child >> result.txt' } } })}\n---\n`
    );
    const configured = await test.load(steps);
    await test.run(Effect.flatMap(Store, store => store.put({ ...test.record, status: 'done' })));
    const watching = makeWatchHost();
    await watching.serve({
      name: 'plain-archive',
      repo: configured.repo,
      every: 5,
      data: test.data,
      graph: configured,
      drive: instruction => test.run(runInstruction(configured, instruction)),
    });
    onTestFinished(() => watching.stop());
    const call = callAs('operator');
    const parent = await call(engine.startRun, { instance: 'plain-archive', workflow: 'plain', key: 'parent' });
    const archived = {
      id: 'archive-op',
      at: '2026-12-01T10:00:00.000Z',
      verb: 'archive',
      run: parent.id,
      input: {},
      source: { origin: 'operator', actor: 'operator', trusted: true },
    };
    await expect(
      test.run(
        runInstruction(configured, archived).pipe(
          Effect.updateService(Store, store => ({
            ...store,
            put: run =>
              Effect.andThen(
                store.put(run),
                run.workflow === 'retro' && run.pendingStart ? Effect.die('after archive child save') : Effect.void
              ),
          }))
        )
      )
    ).rejects.toThrow('after archive child save');
    const recovered = await test.run(scanStoredRuns(configured));
    expect(recovered).toMatchObject([{ workflow: 'retro', status: 'done', parent: parent.id }]);
    expect(readFileSync(join(recovered[0]!.workspace!.dir, 'result.txt'), 'utf8')).toBe('child');
    await call(engine.archiveRun, { instance: 'plain-archive', id: parent.id });
    expect(await call(engine.listRuns, { instance: 'plain-archive', workflow: 'retro' })).toHaveLength(1);
    const restored = await call(engine.unarchiveRun, { instance: 'plain-archive', id: parent.id });
    expect(restored.archived).toBeUndefined();
    await call(engine.archiveRun, { instance: 'plain-archive', id: parent.id, at: '2026-12-02T10:00:00.000Z' });
    expect((await test.run(scanStoredRuns(configured))).map(run => run.workflow)).toEqual(['retro']);
    expect(await call(engine.listRuns, { instance: 'plain-archive', workflow: 'retro' })).toHaveLength(2);
    expect(readFileSync(join(parent.workspace!.dir, 'result.txt'), 'utf8')).toBe('parent');
  });

  it('accepts one active restart before stopping and drives its keyed child without another poll', async () => {
    const test = await setup();
    const halted = new AbortController();
    onTestFinished(() => halted.abort());
    const configured = await test.load(
      { work: { agent: 'worker' }, write: { run: 'printf child >> result.txt' }, review: { wait: 'human' } },
      {},
      [],
      { worker: {} }
    );
    const opened = Deferred.makeUnsafe<void>();
    const released = Deferred.makeUnsafe<void>();
    let sessions = 0;
    const harness = Layer.succeed(Session, {
      open: () =>
        ++sessions === 1
          ? Stream.concat(
              Stream.make(startSession('old-session')).pipe(Stream.tap(() => Deferred.succeed(opened, undefined))),
              Stream.never
            ).pipe(Stream.ensuring(Deferred.await(released)))
          : Stream.fromIterable([
              startSession('child-session'),
              { type: 'end', final: 'Child finished.', ended: 'stop', exit: 0 },
            ]),
    });
    const watching = makeWatchHost();
    await watching.serve({
      name: 'active-restart',
      repo: configured.repo,
      every: 5,
      data: test.data,
      graph: configured,
      drive: instruction => test.run(runInstruction(configured, instruction, true)),
    });
    onTestFinished(() => watching.stop());
    onTestFinished(async () => {
      await Effect.runPromise(Deferred.succeed(released, undefined));
    });
    const working = test.run(
      runInstruction(configured, {
        id: 'plain-active-restart',
        at: new Date().toISOString(),
        source: { origin: 'cli', actor: 'human', trusted: true },
        verb: 'start',
        workflow: 'plain',
        input: {},
      }).pipe(Effect.provide(harness)),
      halted.signal
    );
    void working.catch(() => {});
    await Effect.runPromise(Deferred.await(opened));
    const original = (await test.run(Effect.flatMap(Store, store => store.listRecords()))).find(
      run => run.workflow === 'plain'
    )!;
    writeFileSync(
      join(test.data, 'workflow', 'workflows', 'plain.md'),
      `---\n${JSON.stringify({ on: {}, steps: { changed: { run: 'false' } } })}\n---\n`
    );
    const call = callAs('operator');
    const restart = { instance: 'active-restart', id: original.id, key: 'one-restart' };
    expect((await call(engine.restartRun, restart)).id).toBe(original.id);
    expect((await call(engine.restartRun, restart)).id).toBe(original.id);
    await expect(call(engine.restartRun, { ...restart, step: 'work' })).rejects.toThrow('other input');
    await expect(call(engine.restartRun, { ...restart, key: 'another' })).rejects.toThrow('another restart');
    const before = await test.run(Effect.flatMap(Store, store => Stream.runCollect(store.read(original.id))));
    const queued = before.flatMap(line => ('call' in line && line.call.verb === 'restart' ? [line.call.id] : []));
    expect(queued).toHaveLength(1);
    expect(before.flatMap(line => ('handled' in line ? line.handled.events : []))).toEqual([]);
    await Effect.runPromise(Deferred.succeed(released, undefined));
    const [stopped] = await working;
    expect(stopped).toMatchObject({ id: original.id, status: 'stopped', restarted: true });
    const children = (await test.run(Effect.flatMap(Store, store => store.listRecords()))).filter(
      run => run.parent === original.id
    );
    expect(children).toHaveLength(1);
    expect(children[0]).toMatchObject({
      status: 'waiting',
      step: 'review',
      sessions: { work: { id: 'child-session' } },
    });
    expect(readFileSync(join(children[0]!.workspace!.dir, 'result.txt'), 'utf8')).toBe('child');
    expect(children[0]!.workspace!.dir).not.toBe(original.workspace!.dir);
    expect(children[0]!.started).toBe(
      before.flatMap(line => ('call' in line && line.call.verb === 'restart' ? [line.call.at] : []))[0]
    );
    expect((await call(engine.restartRun, restart)).id).toBe(children[0]!.id);
    const after = await test.run(Effect.flatMap(Store, store => Stream.runCollect(store.read(original.id))));
    expect(after.flatMap(line => ('handled' in line ? line.handled.events : []))).toEqual(queued);
    expect(sessions).toBe(2);
  });

  it('recovers active restart intent after an interrupted acceptance before any acknowledgement', async () => {
    const test = await setup();
    const configured = await test.load({ work: { agent: 'worker' }, review: { wait: 'human' } }, {}, [], {
      worker: {},
    });
    await test.run(Effect.flatMap(Store, store => store.put({ ...test.record, archived: new Date().toISOString() })));
    const opened = Deferred.makeUnsafe<void>();
    const halted = new AbortController();
    onTestFinished(() => halted.abort());
    const session = Layer.succeed(Session, {
      open: () =>
        Stream.concat(
          Stream.make(startSession('interrupted-parent')).pipe(Stream.tap(() => Deferred.succeed(opened, undefined))),
          Stream.never
        ),
    });
    const working = test.run(
      runInstruction(configured, {
        id: 'plain-before-crash',
        at: new Date().toISOString(),
        source: { origin: 'cli', actor: 'human', trusted: true },
        verb: 'start',
        workflow: 'plain',
        input: {},
      }).pipe(Effect.provide(session)),
      halted.signal
    );
    void working.catch(() => {});
    await Effect.runPromise(Deferred.await(opened));
    const original = (await test.run(Effect.flatMap(Store, store => store.listRecords()))).find(
      run => run.workflow === 'plain'
    )!;
    const restart = {
      id: 'durable-restart',
      at: '2026-12-01T10:00:00.000Z',
      source: { origin: 'cli', actor: 'human', trusted: true },
      verb: 'restart',
      run: original.id,
      input: {},
    };
    await expect(
      test.run(
        runInstruction(configured, restart).pipe(
          Effect.updateService(Store, store => ({
            ...store,
            trace: (id, ...lines) =>
              Effect.andThen(
                store.trace(id, ...lines),
                lines.some(line => 'call' in line && line.call.verb === 'restart')
                  ? Effect.die('after saved restart')
                  : Effect.void
              ),
          }))
        )
      )
    ).rejects.toThrow('after saved restart');
    expect(
      (await test.run(Effect.flatMap(Store, store => store.listRecords()))).filter(run => run.parent === original.id)
    ).toEqual([]);
    halted.abort();
    await working.catch(() => {});
    await test.run(
      scanStoredRuns(configured).pipe(
        Effect.provide(replaySession([[startSession('recovered-child'), { type: 'text', text: 'Recovered.' }]]))
      )
    );
    await test.run(scanStoredRuns(configured));
    const records = await test.run(Effect.flatMap(Store, store => store.listRecords()));
    expect(records.find(run => run.id === original.id)).toMatchObject({ status: 'stopped', restarted: true });
    const children = records.filter(run => run.parent === original.id);
    expect(children).toHaveLength(1);
    expect(children[0]).toMatchObject({
      started: restart.at,
      status: 'waiting',
      step: 'review',
      sessions: { work: { id: 'recovered-child' } },
    });
    const lines = await test.run(Effect.flatMap(Store, store => Stream.runCollect(store.read(original.id))));
    const calls = lines.flatMap(line => ('call' in line && line.call.verb === 'restart' ? [line.call.id] : []));
    expect(calls).toHaveLength(1);
    expect(lines.flatMap(line => ('handled' in line ? line.handled.events : []))).toEqual(calls);
  });

  it('fences archival against concurrent restart acceptance with the existing calls lock', async () => {
    const test = await setup();
    const configured = await test.load({ write: { run: 'true' } });
    const [ended] = await test.run(
      runInstruction(configured, {
        id: 'archive-fence',
        at: new Date().toISOString(),
        source: { origin: 'cli', actor: 'human', trusted: true },
        verb: 'start',
        workflow: 'plain',
        input: {},
      })
    );
    const archive = {
      id: 'archive',
      at: new Date().toISOString(),
      source: { origin: 'cli', actor: 'human', trusted: true },
      verb: 'archive',
      run: ended!.id,
      input: {},
    };
    await expect(
      test.run(
        Effect.gen(function* () {
          yield* (yield* Store).lock(ended!.id, 'calls');
          return yield* writeArchive(configured, archive);
        })
      )
    ).rejects.toThrow('busy');
    expect((await test.run(Effect.flatMap(Store, store => store.getRecord(ended!.id))))?.archived).toBeUndefined();
  });

  it('wakes the existing scheduler when a restart creates a queued child after the driver exited', async () => {
    const test = await setup();
    const configured = await test.load({ write: { run: 'printf written >> result.txt' } });
    await test.run(Effect.flatMap(Store, store => store.put({ ...test.record, archived: new Date().toISOString() })));
    const [original] = await test.run(
      runInstruction(configured, {
        id: 'plain-before-wake',
        at: new Date().toISOString(),
        source: { origin: 'cli', actor: 'human', trusted: true },
        verb: 'start',
        workflow: 'plain',
        input: {},
      })
    );
    let driven = Deferred.makeUnsafe<void, unknown>();
    let pokes = 0;
    const watching = makeWatchHost();
    await watching.serve({
      name: 'restart-wake',
      repo: configured.repo,
      every: 5,
      data: test.data,
      graph: configured,
      drive: instruction => test.run(runInstruction(configured, instruction, true)),
      poke: () => {
        pokes++;
        void test.run(scanStoredRuns(configured)).then(
          () => Effect.runPromise(Deferred.succeed(driven, undefined)),
          cause => Effect.runPromise(Deferred.fail(driven, cause))
        );
      },
    });
    onTestFinished(() => watching.stop());
    await Effect.runPromise(Deferred.await(driven));
    driven = Deferred.makeUnsafe<void, unknown>();
    pokes = 0;
    const child = await callAs('operator')(engine.restartRun, {
      instance: 'restart-wake',
      id: original!.id,
      key: 'queued',
    });
    await Effect.runPromise(Deferred.await(driven));
    const saved = await test.run(Effect.flatMap(Store, store => store.getRecord(child.id)));
    expect(saved).toMatchObject({ status: 'done', parent: original!.id });
    expect(readFileSync(join(saved!.workspace!.dir, 'result.txt'), 'utf8')).toBe('written');
    expect(pokes).toBe(1);
  });

  it('restarts with the accepted task and attachments after loading a changed workflow', async () => {
    const test = await setup();
    const configured = await test.load(
      { skip: { run: 'printf skipped > skipped.txt' }, work: { agent: 'worker' }, review: { wait: 'human' } },
      {},
      [],
      { worker: {} }
    );
    const seen: Array<Pick<SessionSpec, 'prompt' | 'system'> & { file: string | undefined }> = [];
    const harness = Layer.succeed(Session, {
      open: spec => {
        const path = join(spec.input!, 'files', 'notes.txt');
        seen.push({
          prompt: spec.prompt,
          system: spec.system,
          file: existsSync(path) ? readFileSync(path, 'utf8') : undefined,
        });
        return Stream.make(startSession(`task-${seen.length}`), {
          type: 'end',
          final: 'Finished.',
          ended: 'stop',
          exit: 0,
        });
      },
    });
    const [original] = await test.run(
      runInstruction(configured, {
        id: 'original-task',
        at: new Date().toISOString(),
        source: { origin: 'cli', actor: 'human', trusted: true },
        verb: 'start',
        workflow: 'plain',
        input: { text: 'Keep the original task.', step: 'work' },
        files: { 'notes.txt': 'accepted attachment' },
      }).pipe(Effect.provide(harness))
    );
    expect(original).toMatchObject({ status: 'waiting', step: 'review' });
    writeFileSync(join(original!.workspace!.dir, 'progress.txt'), 'parent progress');
    writeFileSync(
      join(test.data, 'workflow', 'agents', 'worker.md'),
      '---\nharness: claude\n---\nChanged instructions.'
    );
    const current = await test.load({ changed: { agent: 'worker' } });
    const watching = makeWatchHost();
    await watching.serve({
      name: 'input-restart',
      repo: current.repo,
      every: 5,
      data: test.data,
      graph: current,
      drive: instruction => test.run(runInstruction(current, instruction).pipe(Effect.provide(harness))),
    });
    onTestFinished(() => watching.stop());
    const call = callAs('operator');
    const request = { instance: 'input-restart', id: original!.id, key: 'carry-input' };
    const child = await call(engine.restartRun, request);
    expect(child).toMatchObject({
      parent: original!.id,
      status: 'waiting',
      step: 'review',
      startHash: original!.startHash,
    });
    expect(seen).toMatchObject([
      { prompt: expect.stringContaining('Keep the original task.'), file: 'accepted attachment' },
      {
        prompt: expect.stringContaining('Keep the original task.'),
        system: 'Work only in this folder.',
        file: 'accepted attachment',
      },
    ]);
    expect(existsSync(join(child.workspace!.dir, 'skipped.txt'))).toBe(false);
    expect(existsSync(join(child.workspace!.dir, 'progress.txt'))).toBe(false);
    expect(readFileSync(join(original!.workspace!.dir, 'progress.txt'), 'utf8')).toBe('parent progress');
    expect((await call(engine.restartRun, request)).id).toBe(child.id);
    const selected = await call(engine.restartRun, { ...request, key: 'explicit-step', step: 'review' });
    expect(selected).toMatchObject({ status: 'waiting', step: 'review' });
    const selectedDir = await test.run(Effect.map(Store, store => store.getRunDir(selected.id)));
    expect(readFileSync(join(selectedDir, 'files', 'notes.txt'), 'utf8')).toBe('accepted attachment');
    expect(selected.startHash).not.toBe(original!.startHash);
    expect(seen).toHaveLength(2);
  });

  it.each(['missing', 'changed'])('refuses unverified restart input %s', async mode => {
    const test = await setup();
    const configured = await test.load({ review: { wait: 'human' } });
    const [original] = await test.run(
      runInstruction(configured, {
        id: 'verified-input',
        at: new Date().toISOString(),
        source: { origin: 'cli', actor: 'human', trusted: true },
        verb: 'start',
        workflow: 'plain',
        input: { text: 'Original task.' },
      })
    );
    const dir = await test.run(Effect.map(Store, store => store.getRunDir(original!.id)));
    if (mode === 'missing') rmSync(join(dir, 'start.json'), { force: true });
    else writeFileSync(join(dir, 'start.json'), JSON.stringify({ input: { text: 'Tampered task.' } }));
    await expect(
      test.run(
        runInstruction(configured, {
          id: 'refused-restart',
          at: new Date().toISOString(),
          source: { origin: 'cli', actor: 'human', trusted: true },
          verb: 'restart',
          run: original!.id,
          input: {},
        })
      )
    ).rejects.toThrow('saved start input');
    expect(await test.run(Effect.flatMap(Store, store => store.getRecord(original!.id)))).toMatchObject({
      status: 'waiting',
      step: 'review',
    });
    expect(
      (await test.run(Effect.flatMap(Store, store => store.listRecords()))).filter(run => run.parent === original!.id)
    ).toEqual([]);
    const lines = await test.run(Effect.flatMap(Store, store => Stream.runCollect(store.read(original!.id))));
    expect(lines.filter(line => 'call' in line && line.call.verb === 'restart')).toEqual([]);
  });

  it('keeps accepted input when another start collides with its explicit run id', async () => {
    const test = await setup();
    const configured = await test.load({ review: { wait: 'human' } });
    const original = await test.run(
      startRecordRun(
        configured,
        { workflow: 'plain' },
        { id: 'fixed-input', startKey: 'original' },
        { input: { text: 'Original task.' }, files: { 'notes.txt': 'original' } }
      )
    );
    expect(
      await test.run(
        startRecordRun(
          configured,
          { workflow: 'plain' },
          { id: original!.id, startKey: 'different' },
          { input: { text: 'Different task.' }, files: { 'notes.txt': 'different' } }
        )
      )
    ).toBeUndefined();
    const [child] = await test.run(
      runInstruction(configured, {
        id: 'collision-restart',
        at: new Date().toISOString(),
        source: { origin: 'cli', actor: 'human', trusted: true },
        verb: 'restart',
        run: original!.id,
        input: {},
      })
    );
    const dir = await test.run(Effect.map(Store, store => store.getRunDir(child!.id)));
    expect(readFileSync(join(dir, 'files', 'notes.txt'), 'utf8')).toBe('original');
    const lines = await test.run(Effect.flatMap(Store, store => Stream.runCollect(store.read(child!.id))));
    expect(lines.flatMap(line => ('call' in line && line.call.verb === 'start' ? [line.call.input.text] : []))).toEqual(
      ['Original task.']
    );
  });

  it('restarts from the saved definition and recovers one pending child', async () => {
    const test = await setup();
    let configured = await test.load({ write: { run: 'printf old >> result.txt' } });
    await test.run(Effect.flatMap(Store, store => store.put({ ...test.record, status: 'done' })));
    const watching = makeWatchHost();
    await watching.serve({
      name: 'plain-restart',
      repo: configured.repo,
      every: 5,
      data: test.data,
      get graph() {
        return configured;
      },
      drive: instruction => test.run(runInstruction(configured, instruction)),
    });
    onTestFinished(() => watching.stop());
    const call = callAs('operator');
    const original = await call(engine.startRun, { instance: 'plain-restart', workflow: 'plain', key: 'original' });
    configured = await test.load({ write: { run: 'printf new >> result.txt' }, review: { wait: 'human' } });
    const input = { instance: 'plain-restart', id: original.id, key: 'same-restart' };
    const restarted = await call(engine.restartRun, input);
    expect(restarted).toMatchObject({
      status: 'done',
      parent: original.id,
      definition: { hash: original.definition!.hash },
    });
    expect(restarted.workspace!.dir).not.toBe(original.workspace!.dir);
    expect(readFileSync(join(restarted.workspace!.dir, 'result.txt'), 'utf8')).toBe('old');
    expect((await call(engine.restartRun, input)).id).toBe(restarted.id);
    await expect(call(engine.restartRun, { ...input, step: 'write' })).rejects.toThrow('other input');
    expect(readFileSync(join(original.workspace!.dir, 'result.txt'), 'utf8')).toBe('old');
    const waiting = await call(engine.startRun, { instance: 'plain-restart', workflow: 'plain', key: 'waiting' });
    const restart = {
      id: 'pending-restart',
      at: '2026-12-01T10:00:00.000Z',
      verb: 'restart',
      run: waiting.id,
      input: {},
      source: { origin: 'operator', actor: 'operator', trusted: true },
    };
    await expect(
      test.run(
        runInstruction(configured, restart).pipe(
          Effect.updateService(Store, store => ({
            ...store,
            put: run =>
              Effect.andThen(
                store.put(run),
                run.parent === waiting.id && run.pendingStart ? Effect.die('after restart child save') : Effect.void
              ),
          }))
        )
      )
    ).rejects.toThrow('after restart child save');
    expect(await test.run(Effect.flatMap(Store, store => store.getRecord(waiting.id)))).toMatchObject({
      status: 'stopped',
      restarted: true,
    });
    await expect(
      test.run(writeArchive(configured, { ...restart, id: 'archive-race', verb: 'archive' }))
    ).rejects.toThrow('finishing a restart');
    const recovered = await test.run(scanStoredRuns(configured));
    expect(recovered).toMatchObject([{ parent: waiting.id, status: 'waiting', step: 'review' }]);
    const children = (await call(engine.listRuns, { instance: 'plain-restart' })).filter(
      run => run.parent === waiting.id
    );
    expect(children).toHaveLength(1);
    expect(readFileSync(join(children[0]!.workspace!.dir, 'result.txt'), 'utf8')).toBe('new');
    expect(await test.run(scanStoredRuns(configured))).toEqual([]);
    expect(readFileSync(join(waiting.workspace!.dir, 'result.txt'), 'utf8')).toBe('new');
  });

  it('finishes a restart whose child was accepted before its parent receipt', async () => {
    const test = await setup();
    const configured = await test.load({ write: { run: 'printf once >> result.txt' }, review: { wait: 'human' } });
    await test.run(Effect.flatMap(Store, store => store.put({ ...test.record, status: 'done' })));
    const [parent] = await test.run(
      runInstruction(configured, {
        id: 'parent',
        at: '2026-12-01T10:00:00.000Z',
        verb: 'start',
        workflow: 'plain',
        input: {},
        source: { origin: 'operator', actor: 'operator', trusted: true },
      })
    );
    const call = {
      id: 'receipt-restart',
      at: '2026-12-01T10:01:00.000Z',
      verb: 'restart',
      run: parent!.id,
      input: {},
      source: { origin: 'operator', actor: 'operator', trusted: true },
    };
    await expect(
      test.run(
        runInstruction(configured, call).pipe(
          Effect.updateService(Store, store => ({
            ...store,
            trace: (id, ...lines) =>
              id === parent!.id && lines.some(line => 'handled' in line)
                ? Effect.die('before restart receipt')
                : store.trace(id, ...lines),
          }))
        )
      )
    ).rejects.toThrow('before restart receipt');
    const before = await test.run(Effect.flatMap(Store, store => store.listRecords()));
    const child = before.find(run => run.parent === parent!.id)!;
    expect(child).toMatchObject({ status: 'running' });
    expect(child.workspace).toBeUndefined();
    const recovered = await test.run(scanStoredRuns(configured));
    expect(recovered).toMatchObject([{ id: child.id, status: 'waiting', step: 'review' }]);
    expect(readFileSync(join(recovered[0]!.workspace!.dir, 'result.txt'), 'utf8')).toBe('once');
    expect(await test.run(scanStoredRuns(configured))).toEqual([]);
    const lines = await test.run(Effect.flatMap(Store, store => Stream.runCollect(store.read(parent!.id))));
    expect(lines.filter(line => 'handled' in line)).toHaveLength(1);
  });

  it('holds a plain script at an inclusive gate and resumes without opening another source', async () => {
    const test = await setup();
    const configured = await test.load({ write: { run: 'printf written > result.txt' } });
    const workflow = configured.workflows.plain!;
    const record = { ...test.record, workflow: 'plain', step: 'write', definition: configured.definition! };
    await test.run(Effect.flatMap(Store, store => store.put(record)));
    const watching = makeWatchHost();
    await watching.serve({
      name: 'plain-policy',
      repo: configured.repo,
      every: 5,
      data: test.data,
      graph: configured,
      drive: async () => [],
    });
    onTestFinished(() => watching.stop());
    const call = callAs('cap');
    const input = {
      id: record.id,
      instance: 'plain-policy',
      key: 'output',
      when: { measure: spendMeasures.usd, comparison: 'atLeast' as const, value: 0 },
      action: { kind: 'command' as const, command: 'session.wait' as const, why: 'cap' },
    };
    await call(engine.setWatch, input);
    const blocked = await test.run(runSteps(workflow, record, configured));
    expect(blocked.run).toMatchObject({ status: 'waiting', step: 'write', waiting: { why: 'cap' } });
    expect(blocked.run.workspace).toBeUndefined();
    expect(await call(engine.listWatches, { id: record.id, instance: 'plain-policy' })).toHaveLength(1);
    await call(engine.setWatch, { ...input, when: { ...input.when, value: 1 } });
    const done = await test.run(runSteps(workflow, blocked.run, configured));
    expect(done.run).toMatchObject({ status: 'done', step: 'write' });
    expect(readFileSync(join(done.run.workspace!.dir, 'result.txt'), 'utf8')).toBe('written');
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
