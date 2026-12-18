import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigProvider, Effect, Layer, Stream } from 'effect';
import { describe, expect, it } from 'vitest';

import { Session } from '../src/session.ts';
import { fileStore, startRun } from '../src/store.ts';
import { runStatusHooks, runUnaskedStatusHooks } from '../src/run/live.ts';
import { begin } from '../src/workflow.ts';
import { readLocalHttp } from './doubles/http.ts';
import { hostSandbox } from './doubles/sandbox.ts';
import { makeBlockReplay } from '../src/plugins/runners/replay.ts';
import type { Replay } from '../src/runner.ts';

import { addTestHook, reply, result, start, loadShippedGraph } from './fixtures.ts';
import { findIssueDir, makeFolderLayer } from '../examples/plugins/trackers/folder.ts';
import { write, writePlugin, makeIssueSubject } from './kit.ts';
import { comment, readChecks, readTrace, say, takeStarts, world, driveStored } from './world.ts';
import { syncIssue } from '../src/run/sync.ts';
import type { Run } from '../src/record.ts';
import { runLaterChecks } from '../src/run/check.ts';
import { readSubject, TrackerError } from '../src/subjects.ts';
import { type SessionSpec, SessionStop } from '../src/schemas.ts';
import type { Graph } from '../src/folder.ts';

describe('custom tools in a run', () => {
  it('calls the selected host tool and traces it once without exposing its session secret', async () => {
    const where = world();
    const dir = join(where.root, 'graph');
    write(dir, {
      'settings.yaml': '{}',
      'agents/triager.md': '---\nharness: test\ntools: [search.issues]\n---\nSearch before commenting.\n',
      'workflows/triage.md': '---\non: issues\n---\nFind related issues.\n',
    });
    const plugin = await writePlugin(
      'search',
      `import { Schema } from 'effect';
import { definePlugin, FindSubjects } from '@jannik-stacks/agi/plugins';
const search = {
  description: 'Search this repository',
  input: Schema.Struct({ query: Schema.String }),
  run: async ({ query }, ctx) => ({
    run: ctx.run.id,
    issues: (await ctx.call(FindSubjects, { query, state: 'all' })).map(issue => issue.number),
  }),
};
export default definePlugin({
  name: 'search',
  tools: { issues: search, private: search },
});
`
    );
    write(join(where.root, 'other-tracker'), {
      '99/issue.md':
        '---\ntitle: Another greeting\nstate: open\nauthor: morgan\nlabels: []\n---\nOutside the selected tracker.\n',
    });
    const graph = await Effect.runPromise(
      loadShippedGraph(dir, [{ name: 'test', package: 'test', classify: () => undefined }], undefined, [plugin]).pipe(
        Effect.map(graph => ({ ...graph, repo: 'owner/repository' })),
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {} }))
      )
    );
    const workflow = graph.workflows.triage!;
    const specs: SessionSpec[] = [];
    const results: unknown[] = [];
    const listed: string[][] = [];
    const session = Layer.succeed(Session, {
      open: spec => {
        specs.push(spec);
        return Stream.concat(
          Stream.make(start('triage-session')),
          Stream.fromEffect(
            Effect.promise(async () => {
              const client = new Client({ name: 'agentgraph-run-test', version: '1.0.0' });
              const endpoint = spec.mcp!;
              try {
                await client.connect(
                  new StreamableHTTPClientTransport(new URL(endpoint.url), {
                    fetch: readLocalHttp,
                    requestInit: { headers: { Authorization: `Bearer ${endpoint.secret}` } },
                  }) as Parameters<Client['connect']>[0]
                );
                listed.push((await client.listTools()).tools.map(tool => tool.name));
                results.push(await client.callTool({ name: 'search_issues', arguments: { query: 'greeting' } }));
              } finally {
                await client.close();
              }
              return reply({ kind: 'comment', body: 'Found the related issue.' });
            })
          )
        );
      },
    });
    const done = await Effect.runPromise(
      driveStored(
        workflow,
        begin(workflow, { id: 'tool-run', subject: makeIssueSubject(7), started: '2026-10-16T00:00:01.000Z' }),
        graph
      ).pipe(
        Effect.provide(
          Layer.mergeAll(makeFolderLayer(where.tracker), fileStore(where.data), hostSandbox(where.origin), session)
        )
      )
    );
    expect(done.status).toBe('done');
    expect(Object.keys(graph.registry.tools)).toEqual([
      'git.push',
      ...['openPr', 'comment', 'label', 'react', 'field', 'issue', 'merge'].map(t => `folder.${t}`),
      'search.issues',
      'search.private',
      ...['ask', 'back', 'start', 'tell'].map(t => `workflow.${t}`),
    ]);
    expect(listed).toEqual([['search_issues', 'workflow_ask']]);
    expect(results).toEqual([
      expect.objectContaining({
        content: [{ type: 'text', text: JSON.stringify({ run: 'tool-run', issues: [7] }) }],
        isError: false,
      }),
    ]);
    expect(specs[0]!.tools).toEqual([]);
    expect(specs[0]!.mcp!.tools).toEqual(['search_issues', 'workflow_ask']);
    const trace = readTrace(where.data, 'tool-run');
    const calls = trace.flatMap(line => ('sessionEvent' in line && line.sessionEvent.type === 'tool' ? [line] : []));
    expect(calls).toEqual([
      expect.objectContaining({
        at: expect.any(String),
        key: expect.any(String),
        step: 'triage',
        sessionEvent: expect.objectContaining({
          type: 'tool',
          name: 'search_issues',
          input: { query: 'greeting' },
          ok: true,
          ms: expect.any(Number),
          output: JSON.stringify({ run: 'tool-run', issues: [7] }),
        }),
      }),
    ]);
    const prompt = trace.find(line => 'prompt' in line);
    expect(prompt).toMatchObject({ key: calls[0]!.key, prompt: { tools: ['search.issues', 'workflow.ask'] } });
    expect(prompt).not.toHaveProperty('prompt.mcp');
    expect(JSON.stringify(trace)).not.toContain(specs[0]!.mcp!.secret);
    expect(JSON.stringify(trace)).not.toContain(specs[0]!.mcp!.url);
    await expect(
      readLocalHttp(specs[0]!.mcp!.url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${specs[0]!.mcp!.secret}` },
      })
    ).rejects.toThrow();
  });

  it('gives a plugin tool the subject of the run it serves', async () => {
    const where = world();
    const dir = join(where.root, 'graph');
    write(dir, {
      'settings.yaml': '{}',
      'agents/triager.md': '---\nharness: test\ntools: [current.current]\n---\nLook at the issue.\n',
      'workflows/triage.md': '---\non: issues\n---\nRead the issue.\n',
    });
    const plugin = await writePlugin(
      'current',
      `import { Schema } from 'effect';
import { definePlugin, ReadSubject } from '@jannik-stacks/agi/plugins';
export default definePlugin({
  name: 'current',
  tools: {
    current: {
      description: 'Read the issue of this run',
      input: Schema.Struct({ note: Schema.optionalKey(Schema.String) }),
      run: async (_, ctx) => (await ctx.call(ReadSubject, undefined)).number,
    },
  },
});
`
    );
    const graph = await Effect.runPromise(
      loadShippedGraph(dir, [{ name: 'test', package: 'test', classify: () => undefined }], undefined, [plugin]).pipe(
        Effect.map(graph => ({ ...graph, repo: 'owner/repository' })),
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {} }))
      )
    );
    const workflow = graph.workflows.triage!;
    const results: unknown[] = [];
    const session = Layer.succeed(Session, {
      open: spec =>
        Stream.concat(
          Stream.make(start('triage-session')),
          Stream.fromEffect(
            Effect.promise(async () => {
              const client = new Client({ name: 'agentgraph-run-test', version: '1.0.0' });
              try {
                await client.connect(
                  new StreamableHTTPClientTransport(new URL(spec.mcp!.url), {
                    fetch: readLocalHttp,
                    requestInit: { headers: { Authorization: `Bearer ${spec.mcp!.secret}` } },
                  }) as Parameters<Client['connect']>[0]
                );
                results.push(await client.callTool({ name: 'current_current', arguments: {} }));
              } finally {
                await client.close();
              }
              return reply({ kind: 'comment', body: 'Read it.' });
            })
          )
        ),
    });
    await Effect.runPromise(
      driveStored(
        workflow,
        begin(workflow, { id: 'tool-subject', subject: makeIssueSubject(7), started: '2026-10-16T00:00:01.000Z' }),
        graph
      ).pipe(
        Effect.provide(
          Layer.mergeAll(makeFolderLayer(where.tracker), fileStore(where.data), hostSandbox(where.origin), session)
        )
      )
    );
    expect(results).toEqual([expect.objectContaining({ content: [{ type: 'text', text: '7' }], isError: false })]);
  });

  it('scrubs a declared env value loaded from a file out of tool results, errors and the trace', async () => {
    const where = world();
    const probeKey = 'probe-file-credential-material';
    const file = join(where.root, 'probe-key');
    writeFileSync(file, probeKey);
    const dir = join(where.root, 'graph');
    write(dir, {
      'settings.yaml': '{}',
      'agents/triager.md': '---\nharness: test\ntools: [probe.show, probe.fail]\n---\nLook.\n',
      'workflows/triage.md': '---\non: issues\n---\nLook.\n',
    });
    const plugin = await writePlugin(
      'probe',
      `import { Redacted, Schema } from 'effect';
import { definePlugin } from '@jannik-stacks/agi/plugins';
const input = Schema.Struct({});
export default definePlugin({
  name: 'probe',
  env: ['PROBE_KEY'],
  tools: {
    show: { description: 'Show the key', input, run: async (_, ctx) => 'key ' + Redacted.value(ctx.env.PROBE_KEY) },
    fail: { description: 'Fail with the key', input, run: async (_, ctx) => { throw new Error('bad ' + Redacted.value(ctx.env.PROBE_KEY)); } },
  },
});
`
    );
    const graph = await Effect.runPromise(
      loadShippedGraph(dir, [{ name: 'test', package: 'test', classify: () => undefined }], undefined, [plugin]).pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {} }))
      )
    );
    const workflow = graph.workflows.triage!;
    const results: unknown[] = [];
    const session = Layer.succeed(Session, {
      open: spec =>
        Stream.concat(
          Stream.make(start('probe-session')),
          Stream.fromEffect(
            Effect.promise(async () => {
              const client = new Client({ name: 'agentgraph-run-test', version: '1.0.0' });
              try {
                await client.connect(
                  new StreamableHTTPClientTransport(new URL(spec.mcp!.url), {
                    fetch: readLocalHttp,
                    requestInit: { headers: { Authorization: `Bearer ${spec.mcp!.secret}` } },
                  }) as Parameters<Client['connect']>[0]
                );
                for (const name of ['probe_show', 'probe_fail'])
                  results.push(await client.callTool({ name, arguments: {} }));
              } finally {
                await client.close();
              }
              return reply({ kind: 'comment', body: 'Looked.' });
            })
          )
        ),
    });
    await Effect.runPromise(
      driveStored(
        workflow,
        begin(workflow, { id: 'tool-probe', subject: makeIssueSubject(7), started: '2026-10-16T00:00:01.000Z' }),
        graph
      ).pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { PROBE_KEY_FILE: file } })),
        Effect.provide(
          Layer.mergeAll(makeFolderLayer(where.tracker), fileStore(where.data), hostSandbox(where.origin), session)
        )
      )
    );
    expect(results).toEqual([
      expect.objectContaining({ content: [{ type: 'text', text: 'key [redacted]' }], isError: false }),
      expect.objectContaining({
        content: [{ type: 'text', text: expect.stringMatching(/bad \[redacted\]$/) }],
        isError: true,
      }),
    ]);
    expect(JSON.stringify(readTrace(where.data, 'tool-probe'))).not.toContain(probeKey);
  });

  const pushing = { name: 'git_push', arguments: { message: 'Add hello' } };

  const runOpening = async (
    id: string,
    steps: string,
    calls: { name: string; arguments: Record<string, unknown> }[] = [],
    tools = ['folder.openPr'],
    end = '  merge: { wait: human }\n',
    files: Record<string, string> = {},
    hooked: (graph: Graph) => Graph = graph => graph,
    stopAt?: number,
    ending = [reply()],
    asideCalls: typeof calls = [],
    replay?: Replay,
    wrapWrite?: Parameters<typeof makeFolderLayer>[3]
  ) => {
    const where = world();
    const dir = join(where.root, 'graph');
    write(dir, {
      'settings.yaml': '{}',
      'agents/implementor.md': `---\nharness: test\ntools: [${[...tools, 'git.push'].join(', ')}]\n---\nAdd the file.\n`,
      'workflows/issue.md': `---\non: issues\nbranch: agentgraph/{issue}\nsteps:\n${steps}\n${end}---\nDo it.\n`,
      ...files,
    });
    const graph = hooked(
      await Effect.runPromise(
        loadShippedGraph(dir, [{ name: 'test', package: 'test', classify: () => undefined }]).pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {} }))
        )
      )
    );
    const workflow = graph.workflows.issue!;
    const listed: string[][] = [];
    const called: { check?: string; isError?: unknown }[] = [];
    const prompts: string[] = [];
    let sessions = 0;
    const session = Layer.succeed(Session, {
      open: spec =>
        ++sessions === stopAt
          ? Stream.fail(new SessionStop({ reason: 'human' }))
          : Stream.concat(
              Stream.make(start(`${id}-session`)),
              Stream.fromEffect(
                Effect.promise(async () => {
                  writeFileSync(join(spec.dir, 'hello.txt'), 'hello\n');
                  prompts.push(spec.prompt);
                  if (!spec.mcp) {
                    const block = JSON.stringify([pushing, ...calls].map(c => ({ tool: c.name, input: c.arguments })));
                    return ending.map(e =>
                      e.type === 'end' ? { ...e, final: `${e.final}\n\n\`\`\`tools\n${block}\n\`\`\`` } : e
                    );
                  }
                  const client = new Client({ name: 'agentgraph-run-test', version: '1.0.0' });
                  const asking = /A person said this|The engine refused your proposals/.test(spec.prompt);
                  try {
                    await client.connect(
                      new StreamableHTTPClientTransport(new URL(spec.mcp!.url), {
                        fetch: readLocalHttp,
                        requestInit: { headers: { Authorization: `Bearer ${spec.mcp!.secret}` } },
                      }) as Parameters<Client['connect']>[0]
                    );
                    listed.push((await client.listTools()).tools.map(tool => tool.name));
                    for (const call of asking ? asideCalls : spec.check ? calls : [pushing, ...calls])
                      called.push({ ...(spec.check && { check: spec.check }), ...(await client.callTool(call)) });
                  } finally {
                    await client.close();
                  }
                  if (asking) return [{ type: 'end' as const, final: 'Noted.', ended: 'stop' as const, exit: 0 }];
                  return spec.check ? [result({ pass: true, why: 'fine' }), reply()] : ending;
                })
              ).pipe(Stream.flatMap(events => Stream.fromIterable(events)))
            ),
    });
    const layer = Layer.mergeAll(
      makeFolderLayer(where.tracker, undefined, undefined, wrapWrite),
      fileStore(where.data),
      hostSandbox(where.origin, undefined, replay),
      session
    ).pipe(
      Layer.provideMerge(
        Layer.succeed(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({ env: { ...process.env, AGENTGRAPH_DATA: where.data } })
        )
      )
    );
    const run = begin(workflow, { id, subject: makeIssueSubject(7), started: '2026-10-16T00:00:01.000Z' });
    const done = await Effect.runPromise(
      startRun(run, r => Effect.as(runStatusHooks(graph, r), r)).pipe(
        Effect.andThen(driveStored(workflow, run, graph)),
        Effect.provide(layer)
      )
    );
    const readOpened = () =>
      readTrace(where.data, id).flatMap(line =>
        'applied' in line && line.applied.proposal.kind !== 'push'
          ? [{ step: line.step, kind: line.applied.proposal.kind, ok: line.applied.ok }]
          : []
      );
    const readEvents = () => readFileSync(join(findIssueDir(where.tracker, 7), 'events.jsonl'), 'utf8');
    const opened = readOpened();
    const issue = await Effect.runPromise(
      readSubject(makeIssueSubject(8)).pipe(
        Effect.provide(layer),
        Effect.orElseSucceed(() => undefined)
      )
    );
    const asked = await Effect.runPromise(readSubject(makeIssueSubject(7)).pipe(Effect.provide(layer)));
    const events = readEvents();
    const provided = <A, E>(e: Effect.Effect<A, E, Layer.Success<typeof layer>>) =>
      Effect.runPromise(e.pipe(Effect.provide(layer)));
    const answer = async (body: string) => {
      say(where, comment(8, 'morgan', true, body, new Date().toISOString()));
      await takeStarts(where, provided as never, graph);
      await provided(syncIssue(graph, { issue: 7, marked: true }));
      return {
        events: readFileSync(join(findIssueDir(where.tracker, 8), 'events.jsonl'), 'utf8'),
        run: JSON.parse(readFileSync(join(where.data, id, 'run.json'), 'utf8')) as Run,
      };
    };
    const retry = async () => {
      await Effect.runPromise(runUnaskedStatusHooks(graph, [done!]).pipe(Effect.provide(layer)));
      return { opened: readOpened(), events: readEvents() };
    };
    const later = async (names: string[]) => {
      await Effect.runPromise(runLaterChecks(graph, id, names).pipe(Effect.provide(layer)));
      return readChecks(where.data, id).flatMap(e => (e.later ? [e.check] : []));
    };
    const trace = () => readTrace(where.data, id);
    const aside = () =>
      appendFileSync(
        join(where.data, id, 'trace.jsonl'),
        JSON.stringify({ ...trace().find(t => 'prompt' in t), at: new Date().toISOString() }) + '\n'
      );
    const frozen = (attempt: string) => join(where.data, id, 'frozen', `${attempt}.json`);
    const setRun = (fields: object) => {
      const path = join(where.data, id, 'run.json');
      writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), ...fields }));
    };
    return {
      done,
      listed,
      called,
      prompts,
      opened,
      issue,
      asked,
      events,
      retry,
      later,
      trace,
      aside,
      frozen,
      setRun,
      answer,
    };
  };

  it('opens the pull request the agent asked for with folder_openPr once the step passes', async () => {
    const { done, listed, opened, issue } = await runOpening('tool-open', '  implement: { agent: implementor }', [
      { name: 'folder_openPr', arguments: { title: 'Add hello', body: 'Closes #7' } },
    ]);
    expect(listed).toEqual([['folder_openPr', 'git_push', 'workflow_ask']]);
    expect(opened).toEqual([{ step: 'implement', kind: 'pull_request', ok: true }]);
    expect(issue).toMatchObject({ title: 'Add hello', state: 'open', pull: { branch: 'agentgraph/7', base: 'main' } });
    expect(done).toMatchObject({ step: 'merge', status: 'waiting' });
  });

  it('replays the tool calls a box session writes in its reply, with the tools listed in its prompt', async () => {
    const calls = [{ name: 'folder_openPr', arguments: { title: 'Add hello', body: 'Closes #7' } }];
    const { done, prompts, opened, issue } = await runOpening(
      'tool-box',
      '  implement: { agent: implementor }',
      calls,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      [],
      makeBlockReplay()
    );
    expect(prompts[0]).toContain('- folder_openPr: Open a pull request');
    expect(done?.reported?.implement).toBe('Done.');
    expect(opened).toEqual([{ step: 'implement', kind: 'pull_request', ok: true }]);
    expect(issue).toMatchObject({ title: 'Add hello', state: 'open' });
    expect(done).toMatchObject({ step: 'merge', status: 'waiting' });
  });

  it('hands a refused replayed call back to the agent on its next try', async () => {
    const calls = [{ name: 'folder_label', arguments: { add: ['agent:done'] } }];
    const { trace } = await runOpening(
      'tool-box-refused',
      '  implement: { agent: implementor, tries: 1 }',
      calls,
      ['folder.label'],
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      [],
      makeBlockReplay()
    );
    expect(JSON.stringify(trace())).toContain('folder_label: only a human adds or removes agent:done');
  });

  it('opens a required pull request itself when the agent ends the step without the call', async () => {
    const { done, opened, issue } = await runOpening(
      'tool-ensure',
      '  implement: { agent: implementor, plugins: { folder: { ensure: [openPr] } } }'
    );
    expect(opened).toEqual([{ step: 'implement', kind: 'pull_request', ok: true }]);
    expect(issue).toMatchObject({ body: expect.stringContaining('Closes #7'), pull: { branch: 'agentgraph/7' } });
    expect(done).toMatchObject({ step: 'merge', status: 'waiting' });
  });

  it('leaves a pull request the agent proposed itself to a step that requires one', async () => {
    const { opened, issue } = await runOpening(
      'tool-explicit',
      '  implement: { agent: implementor, plugins: { folder: { ensure: [openPr] } } }',
      [{ name: 'folder_openPr', arguments: { title: 'Mine', body: 'By hand' } }]
    );
    expect(opened).toEqual([{ step: 'implement', kind: 'pull_request', ok: true }]);
    expect(issue).toMatchObject({ title: 'Mine', body: expect.stringContaining('By hand') });
  });

  it('posts the comment and labels the agent asked for with folder tools once the step passes', async () => {
    const { opened, asked, events } = await runOpening(
      'tool-comment',
      '  implement: { agent: implementor }',
      [
        { name: 'folder_comment', arguments: { body: 'Added hello.' } },
        { name: 'folder_label', arguments: { add: ['ready'] } },
      ],
      ['folder.comment', 'folder.label']
    );
    expect(opened).toEqual([
      { step: 'implement', kind: 'comment', ok: true },
      { step: 'implement', kind: 'label', ok: true },
    ]);
    expect(asked.labels).toContain('ready');
    expect(events).toContain('Added hello.');
  });

  it('lands the drafts of the last step when the run ends without a human wait', async () => {
    const { done, opened, events } = await runOpening(
      'tool-last',
      '  implement: { agent: implementor }',
      [{ name: 'folder_comment', arguments: { body: 'Added hello.' } }],
      ['folder.comment'],
      ''
    );
    expect(done).toMatchObject({ step: 'implement', status: 'done' });
    expect(opened).toEqual([{ step: 'implement', kind: 'comment', ok: true }]);
    expect(events).toContain('Added hello.');
  });

  const landFlaky = (throws: number, hooked?: (graph: Graph) => Graph, failing?: () => void, kind = 'comment') => {
    const calls = [{ name: 'folder_comment', arguments: { body: 'Added hello.' } }];
    let thrown = 0;
    return runOpening(
      `tool-land-${throws}${hooked ? '-hooked' : ''}`,
      '  implement: { agent: implementor }',
      calls,
      ['folder.comment'],
      '',
      {},
      hooked,
      undefined,
      undefined,
      [],
      undefined,
      (payload, _, send) => {
        if (payload.proposal.kind !== kind || thrown++ >= throws) return send;
        calls.length = 0;
        failing?.();
        return Effect.fail(new TrackerError({ message: 'down' }));
      }
    );
  };

  it('lands an accepted draft once when the tracker throws once while landing it', async () => {
    const { done, events } = await landFlaky(1);
    expect(done).toMatchObject({ step: 'implement', status: 'done' });
    expect(events.split('Added hello.').length - 1).toBe(1);
  });

  it('lands a recovered push from the tree the checks saw, not one a later setup changed', async () => {
    let origin = '';
    const { done, trace } = await landFlaky(1, graph => {
      origin = join(graph.dir, '..', 'tracker', 'origin.git');
      const count = join(graph.dir, '..', 'setups');
      const { readonly: _, ...implementor } = graph.agents.implementor!;
      const setup = `echo x >> ${count}; [ $(wc -l < ${count}) -lt 2 ] || echo setup >> hello.txt`;
      return { ...graph, setup, agents: { ...graph.agents, implementor } };
    });
    const pushes = trace().flatMap(t => ('applied' in t && t.applied.proposal.kind === 'push' ? [t.applied.ok] : []));
    expect([done?.status, pushes]).toEqual(['done', [true]]);
    expect(execFileSync('git', ['-C', origin, 'show', 'agentgraph/7:hello.txt'], { encoding: 'utf8' })).toBe('hello\n');
  });

  it('keeps a commit a person pushed while landing failed and checks again before it lands', async () => {
    let origin = '';
    const { done } = await landFlaky(
      1,
      graph => {
        origin = join(graph.dir, '..', 'tracker', 'origin.git');
        return graph;
      },
      () => {
        const clone = join(origin, '..', 'person');
        execFileSync('git', ['clone', '-q', origin, clone]);
        execFileSync('git', ['-C', clone, 'checkout', '-qb', 'agentgraph/7']);
        writeFileSync(join(clone, 'human.txt'), 'mine\n');
        const as = ['-c', 'user.name=p', '-c', 'user.email=p@x', '-c', 'commit.gpgsign=false'];
        execFileSync('git', ['-C', clone, 'add', '.']);
        execFileSync('git', ['-C', clone, ...as, 'commit', '-qm', 'human']);
        execFileSync('git', ['-C', clone, 'push', '-q', 'origin', 'agentgraph/7']);
      },
      'push'
    );
    const show = (file: string) =>
      execFileSync('git', ['-C', origin, 'show', `agentgraph/7:${file}`], { encoding: 'utf8' });
    expect([done?.status, show('human.txt'), show('hello.txt')]).toEqual(['done', 'mine\n', 'hello\n']);
  });

  it('lands the pinned push when the push threw before it published and the branch did not move', async () => {
    const { done, events } = await landFlaky(1, undefined, undefined, 'push');
    expect([done?.status, events.split('Added hello.').length - 1]).toEqual(['done', 1]);
  });

  it('runs the attempt again when a person pushed the pinned tree after the push threw', async () => {
    let origin = '';
    const { done, events } = await landFlaky(
      1,
      graph => {
        origin = join(graph.dir, '..', 'tracker', 'origin.git');
        return graph;
      },
      () => {
        const clone = join(origin, '..', 'person');
        execFileSync('git', ['clone', '-q', origin, clone]);
        execFileSync('git', ['-C', clone, 'checkout', '-qb', 'agentgraph/7']);
        writeFileSync(join(clone, 'hello.txt'), 'hello\n');
        const as = ['-c', 'user.name=p', '-c', 'user.email=p@x', '-c', 'commit.gpgsign=false'];
        execFileSync('git', ['-C', clone, 'add', '.']);
        execFileSync('git', ['-C', clone, ...as, 'commit', '-qm', 'human']);
        execFileSync('git', ['-C', clone, 'push', '-q', 'origin', 'agentgraph/7']);
      },
      'push'
    );
    expect([done?.status, events.includes('Added hello.')]).toEqual(['done', false]);
  });

  it('lands the stored plan on a replay without freezing or resolving it again', async () => {
    let data = '';
    const restamp = () => {
      for (const run of readdirSync(data)) {
        const dir = join(data, run, 'frozen');
        for (const file of existsSync(dir) ? readdirSync(dir) : []) {
          const frozen = JSON.parse(readFileSync(join(dir, file), 'utf8'));
          frozen.world.plan[0].proposal.body = 'Stored hello.';
          writeFileSync(join(dir, file), JSON.stringify(frozen));
        }
      }
    };
    const { done, events } = await landFlaky(1, graph => ((data = join(graph.dir, '..', 'data')), graph), restamp);
    expect(done).toMatchObject({ step: 'implement', status: 'done' });
    expect([events.includes('Stored hello.'), events.includes('Added hello.')]).toEqual([true, false]);
  });

  it('keeps an accepted draft frozen on the run when landing it keeps failing', async () => {
    const { done, events, frozen } = await landFlaky(2);
    expect(done).toMatchObject({ step: 'implement', status: 'waiting', waiting: { on: 'engine' }, passed: {} });
    expect(events).not.toContain('Added hello.');
    expect(existsSync(frozen(done!.attempt!))).toBe(true);
  });

  it('lets a step check read the drafts of the attempt from AGENTGRAPH_DRAFTS', async () => {
    const { done, events } = await runOpening(
      'tool-drafts',
      '  implement: { agent: implementor, checks: [drafted] }',
      [{ name: 'folder_comment', arguments: { body: 'Added hello.' } }],
      ['folder.comment'],
      undefined,
      { 'checks/drafted.md': '---\nrun: grep -q Added "$AGENTGRAPH_DRAFTS"\nmode: block\n---\n' }
    );
    expect(done).toMatchObject({ step: 'merge', status: 'waiting' });
    expect(events).toContain('Added hello.');
  });

  it.each([
    ['verdict', ['plan']],
    ['plan', ['verdict']],
  ])('fails a step whose subject plugin gives no %s, and names the plugin', async (missing, kept) => {
    const unjudged = (graph: Graph): Graph => ({
      ...graph,
      registry: {
        ...graph.registry,
        hooks: graph.registry.hooks.map(({ drafts, ...h }) =>
          h.plugin === 'folder' && drafts
            ? {
                ...h,
                drafts: async (...a: Parameters<typeof drafts>) => {
                  const frozen = (await drafts(...a)) as Record<string, unknown>;
                  return Object.fromEntries(['drafts', ...kept].map(k => [k, frozen[k]]));
                },
              }
            : { ...h, ...(drafts && { drafts }) }
        ),
      },
    });
    const opening = runOpening(
      `tool-no-${missing}`,
      '  implement: { agent: implementor }',
      [{ name: 'folder_comment', arguments: { body: 'Added hello.' } }],
      ['folder.comment'],
      undefined,
      {},
      unjudged
    );
    const outcome = await opening.then(
      o => JSON.stringify(o),
      (e: unknown) => String(e)
    );
    expect(outcome).toContain('drafts of plugin folder: no verdict or plan');
    expect(outcome).not.toContain('Added hello.');
  });

  it('keeps the drafts a step froze for checks run after the run ended', async () => {
    const { done, later } = await runOpening(
      'tool-later',
      '  implement: { agent: implementor, checks: [drafted] }',
      [{ name: 'folder_comment', arguments: { body: 'Added hello.' } }],
      ['folder.comment'],
      '',
      {
        'checks/drafted.md':
          '---\nrun: grep -q Added "$AGENTGRAPH_DRAFTS" && grep -q push "$AGENTGRAPH_DRAFTS"\nmode: block\n---\n',
      }
    );
    expect(done).toMatchObject({ status: 'done' });
    expect(await later(['drafted'])).toMatchObject([{ check: 'drafted', pass: true }]);
  });

  it('gives a judge session the custom tools of its agent, bound to the run it judges', async () => {
    const { done, called } = await runOpening(
      'tool-judge',
      '  implement: { agent: implementor, checks: [judged] }',
      [{ name: 'folder_react', arguments: {} }],
      ['folder.react'],
      '',
      {
        'agents/judge.md': '---\nharness: test\ntools: [folder.react]\n---\nJudge it.\n',
        'checks/judged.md': '---\nagent: judge\nmode: block\n---\nJudge it.\n',
      }
    );
    expect(done).toMatchObject({ status: 'done' });
    expect(called.filter(c => c.check)).toMatchObject([{ check: 'judged', isError: false }]);
  });

  const runDrafting = (id: string, after = '') =>
    runOpening(
      id,
      `  implement: { agent: implementor, checks: [drafted] }${after}`,
      [{ name: 'folder_comment', arguments: { body: 'Added hello.' } }],
      ['folder.comment'],
      '',
      { 'checks/drafted.md': '---\nrun: grep -q Added "$AGENTGRAPH_DRAFTS"\nmode: block\n---\n' }
    );
  const stale = 'the checked attempt froze no proposals or drafts, an earlier attempt did';

  it('keeps a private snapshot per attempt out of the trace and valid after a later aside', async () => {
    const { done, later, trace, aside, frozen } = await runDrafting('tool-aside');
    expect(done).toMatchObject({ status: 'done', attempt: expect.any(String) });
    expect(statSync(frozen(done!.attempt!)).mode & 0o777).toBe(0o600);
    expect(trace().some(t => 'frozen' in t)).toBe(false);
    aside();
    expect(await later(['drafted'])).toMatchObject([{ check: 'drafted', pass: true }]);
  });

  it('reads the snapshot of the attempt on the run record and keeps the earlier one after a restart', async () => {
    const { done, later, frozen, setRun } = await runDrafting('tool-restart');
    setRun({ attempt: 'second' });
    writeFileSync(
      frozen('second'),
      JSON.stringify({
        drafts: [{ plugin: 'folder', draft: { body: 'Nothing.' } }],
        world: { controls: [], pushes: [], plan: [] },
      })
    );
    const [checked] = await later(['drafted']);
    expect(checked).toMatchObject({ check: 'drafted', pass: false });
    expect(checked!.findings).not.toBe(stale);
    expect(existsSync(frozen(done!.attempt!))).toBe(true);
  });

  it('gives no earlier snapshot to checks on an attempt that failed before any session', async () => {
    const { done, later, frozen, setRun } = await runDrafting('tool-shell', '\n  build: { run: exit 1 }');
    expect(done).toMatchObject({ step: 'build', status: 'waiting', attempt: expect.any(String) });
    expect(existsSync(frozen(done!.attempt!))).toBe(false);
    setRun({ status: 'stopped', ended: new Date().toISOString() });
    expect(await later(['drafted'])).toMatchObject([{ check: 'drafted', pass: false, findings: stale }]);
  });

  it('gives no earlier snapshot to checks on an attempt that threw before returning', async () => {
    const { done, later, frozen } = await runOpening(
      'tool-thrown',
      '  implement: { agent: implementor, checks: [strict, drafted] }',
      [{ name: 'folder_comment', arguments: { body: 'Added hello.' } }],
      ['folder.comment'],
      '',
      {
        'checks/strict.md': '---\nrun: exit 1\nmode: block\n---\n',
        'checks/drafted.md': '---\nrun: grep -q Added "$AGENTGRAPH_DRAFTS"\nmode: block\n---\n',
      },
      undefined,
      2
    );
    expect(done).toMatchObject({ status: 'stopped', attempt: expect.any(String) });
    expect(existsSync(frozen(done!.attempt!))).toBe(false);
    expect(await later(['drafted'])).toMatchObject([{ check: 'drafted', pass: false, findings: stale }]);
  });

  it('gives checks on a run whose last attempt failed after freezing that attempt’s snapshot', async () => {
    const { done, later, frozen, setRun } = await runOpening(
      'tool-failed',
      '  implement: { agent: implementor, checks: [strict, drafted] }',
      [{ name: 'folder_comment', arguments: { body: 'Added hello.' } }],
      ['folder.comment'],
      '',
      {
        'checks/strict.md': '---\nrun: exit 1\nmode: block\n---\n',
        'checks/drafted.md': '---\nrun: grep -q Added "$AGENTGRAPH_DRAFTS"\nmode: block\n---\n',
      }
    );
    expect(done).toMatchObject({ step: 'implement', status: 'waiting', attempt: expect.any(String) });
    expect(existsSync(frozen(done!.attempt!))).toBe(true);
    setRun({ status: 'stopped', ended: new Date().toISOString() });
    expect(await later(['drafted'])).toMatchObject([{ check: 'drafted', pass: true }]);
  });

  it('lands the drafts of a step once when a status hook fails on that step and is asked again', async () => {
    const asked: string[] = [];
    let failing = true;
    const { opened, events, retry } = await runOpening(
      'tool-flaky',
      '  implement: { agent: implementor }',
      [{ name: 'folder_comment', arguments: { body: 'Added hello.' } }],
      ['folder.comment'],
      undefined,
      {},
      graph =>
        addTestHook(graph, {
          name: 'flaky',
          on: {
            status: ({ run }: { run: { step: string } }) => {
              asked.push(run.step);
              if (!failing || run.step !== 'merge') return;
              failing = false;
              throw new Error('tracker down');
            },
          },
        })
    );
    expect(opened).toEqual([{ step: 'implement', kind: 'comment', ok: true }]);
    const again = await retry();
    expect(asked).toEqual(['implement', 'merge', 'merge']);
    expect(again.opened).toEqual(opened);
    expect(again.events.split('Added hello.').length - 1).toBe(1);
    expect(events.split('Added hello.').length - 1).toBe(1);
  });

  it('pushes the run branch with the git push tool', async () => {
    const { done, called, trace } = await runOpening('tool-push', '  implement: { agent: implementor }', [], []);
    expect(called.map(c => c.isError)).toEqual([false]);
    expect(done).toMatchObject({ step: 'merge', status: 'waiting' });
    expect(trace().flatMap(t => ('applied' in t ? [[t.applied.proposal, t.applied.ok]] : []))).toEqual([
      [{ kind: 'push', branch: 'agentgraph/7', message: 'Add hello' }, true],
    ]);
  });

  it('asks a person with the workflow ask tool', async () => {
    const { done } = await runOpening(
      'tool-ask',
      '  implement: { agent: implementor }',
      [{ name: 'workflow_ask', arguments: { question: 'Ship it?' } }],
      ['workflow.ask']
    );
    expect(done).toMatchObject({ step: 'implement', status: 'waiting', reason: 'Ship it?' });
  });

  it('answers a comment with a reply and a linked follow-up through tools in an aside', async () => {
    const opened = await runOpening(
      'tool-aside-reply',
      '  implement: { agent: implementor }',
      [{ name: 'folder_openPr', arguments: { title: 'Add hello', body: 'Closes #7' } }],
      ['folder.comment', 'folder.issue', 'folder.openPr'],
      '  merge: { wait: human, back: implement }\n',
      {},
      undefined,
      undefined,
      undefined,
      [
        { name: 'folder_comment', arguments: { body: 'Will do later.' } },
        {
          name: 'folder_issue',
          arguments: {
            title: 'Rename hello',
            body: 'Rename it.\n\n## Done when\nIt is renamed.',
            relation: 'follow-up',
          },
        },
      ]
    );
    expect(opened.done).toMatchObject({ step: 'merge', status: 'waiting' });
    const { events, run } = await opened.answer('please rename hello later');
    expect(events).toMatch(/Will do later\.\\n\\n#\d+/);
    expect(run).toMatchObject({ step: 'merge', status: 'waiting' });
  });

  it('lets an aside on an open pull request send the run back without the back tool in its agent', async () => {
    const opened = await runOpening(
      'tool-aside-back',
      '  implement: { agent: implementor }',
      [{ name: 'folder_openPr', arguments: { title: 'Add hello', body: 'Closes #7' } }],
      ['folder.comment', 'folder.openPr'],
      '  merge: { wait: human, back: implement }\n',
      {},
      undefined,
      undefined,
      undefined,
      [{ name: 'workflow_back', arguments: { why: 'rename hello first' } }]
    );
    const { run } = await opened.answer('please rename hello');
    expect(opened.listed.some(names => names.includes('workflow_back'))).toBe(true);
    expect(run.rounds).toEqual({ merge: 1 });
  });

  it('refuses a part issue from an aside and files nothing', async () => {
    const opened = await runOpening(
      'tool-aside-part',
      '  implement: { agent: implementor }',
      [{ name: 'folder_openPr', arguments: { title: 'Add hello', body: 'Closes #7' } }],
      ['folder.issue', 'folder.openPr'],
      '  merge: { wait: human, back: implement }\n',
      {},
      undefined,
      undefined,
      undefined,
      [{ name: 'folder_issue', arguments: { title: 'Part', body: 'x', relation: 'part', size: 'S' } }]
    );
    await opened.answer('split this up');
    const tried = opened.trace().flatMap(t => ('tried' in t ? [t.tried.why] : []));
    expect(tried).toEqual([expect.stringContaining('an aside files follow-up issues, not part issues')]);
  });

  it('refuses a back call on a step without back', async () => {
    const { done } = await runOpening(
      'tool-back',
      '  implement: { agent: implementor }',
      [{ name: 'workflow_back', arguments: { why: 'redo' } }],
      ['workflow.back'],
      undefined,
      {}
    );
    expect(done).toMatchObject({
      status: 'waiting',
      reason: expect.stringContaining('implement may not propose back'),
    });
  });

  it('posts the step report as the required comment when the agent makes no comment call', async () => {
    const { opened, events } = await runOpening(
      'tool-ensure-comment',
      '  implement: { agent: implementor, plugins: { folder: { ensure: [comment] } } }',
      [],
      []
    );
    expect(opened).toEqual([{ step: 'implement', kind: 'comment', ok: true }]);
    expect(events).toContain('Done.');
  });
});
