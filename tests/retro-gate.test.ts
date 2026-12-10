import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Effect, Layer } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { syncIssue } from '../src/run/sync.ts';
import type { Event } from '../src/plugins/events.ts';

import { fileStore, Store } from '../src/store.ts';
import { hostSandbox } from './doubles/sandbox.ts';
import { makeBlockReplay } from '../src/plugins/runners/replay.ts';
import type { Replay } from '../src/runner.ts';
import { Sandbox } from '../src/sandbox.ts';
import type { SandboxCommand } from '../src/exec.ts';
import { runShell } from '../src/run/execute.ts';
import { replaySession } from './doubles/session.ts';
import { harnesses, reply, seeded, start, wrote, loadShippedGraph } from './fixtures.ts';
import { makeFolderLayer } from '../examples/plugins/trackers/folder.ts';
import { appendIssueAt, issuePath, writeIssueAt } from './kit.ts';
import { services, takeStarts } from './world.ts';
import { formatReason } from '../src/record.ts';
import type { SessionEvent } from '../src/schemas.ts';

const graph = await Effect.runPromise(loadShippedGraph(join(import.meta.dirname, 'fixtures', 'retro-gate'), harnesses));

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const world = () => {
  const { root, data } = seeded('retro-gate', { 'README.md': 'demo\n' }, 'tracker/origin.git');
  dirs.push(root);
  const tracker = join(root, 'tracker');
  writeIssueAt(
    issuePath(tracker, 1),
    '---\ntitle: Issue 1\nstate: open\nauthor: morgan\nlabels: []\n---\n\nSay hello.\n'
  );
  const label: Event = {
    id: 'label-1',
    issue: 1,
    kind: 'label',
    label: 'agent:ready',
    actor: 'morgan',
    bot: false,
    trusted: true,
    at: '2026-10-16T00:00:01.000Z',
  };
  appendIssueAt(issuePath(tracker, 1, 'events.jsonl'), `${JSON.stringify(label)}\n`);
  return { origin: join(tracker, 'origin.git'), tracker, data };
};

const implement: SessionEvent[] = [
  start('i1'),
  wrote('hello.txt', 'hello\n'),
  reply(
    { kind: 'push', branch: 'agentgraph/1', message: 'say hello' },
    { kind: 'pull_request', branch: 'agentgraph/1', base: 'main', title: 'Say hello', body: 'Closes #1' }
  ),
];

const ticks = async (where: ReturnType<typeof world>, turns: SessionEvent[][][], g = graph, replay?: Replay) => {
  const layer = (sessions: SessionEvent[][]) =>
    Layer.mergeAll(
      makeFolderLayer(where.tracker),
      fileStore(where.data),
      hostSandbox(where.origin, undefined, replay),
      replaySession(sessions)
    );
  for (const sessions of turns) {
    await takeStarts(where, services(where, []).run, g);
    await Effect.runPromise(syncIssue(g).pipe(Effect.provide(layer(sessions))));
  }
  return Effect.runPromise(Effect.flatMap(Store, s => s.list()).pipe(Effect.provide(fileStore(where.data))));
};

const gating = (run: string, tools: readonly string[] = []) => {
  const issue = graph.workflows.issue!;
  const back = { to: 'implement', until: 'the gate passes', rounds: 1 };
  const steps = issue.steps.map(s => (s.name === 'gate' ? { ...s, does: { run, tools }, back } : s));
  return { ...graph, workflows: { ...graph.workflows, issue: { ...issue, steps } } };
};

describe('a script step', () => {
  const head = `'"$(git ls-remote origin refs/heads/agentgraph/1 | cut -f1)"'`;
  const secret = 'checkout secret 42';
  const agi = `node --import "${join(import.meta.dirname, 'doubles/internal-dns.mjs')}" "${join(import.meta.dirname, '../infra/local/sandbox/agi.mjs')}"`;
  const printing = (proposal: object) =>
    gating(`printf '%s\\n' '\`\`\`agentgraph' '${JSON.stringify([proposal]).replace('HEAD', head)}' '\`\`\`'`);
  const calling = ([tool, input]: readonly [string, object]) =>
    gating(`${agi} tool ${tool} '${JSON.stringify(input).replace('HEAD', head)}'`, [tool]);
  const proposals = {
    merge: { kind: 'merge', number: 2, head: 'HEAD' },
    push: { kind: 'push', branch: 'agentgraph/1', message: 'again' },
    pull_request: { kind: 'pull_request', branch: 'agentgraph/1', base: 'main', title: 'Hello', body: 'Closes #1' },
    ask: { kind: 'ask', question: secret },
    back: { kind: 'back', why: secret },
  } as const;
  const kinds = Object.keys(proposals) as (keyof typeof proposals)[];
  const trackerText = (where: ReturnType<typeof world>) =>
    readdirSync(where.tracker, { recursive: true, withFileTypes: true })
      .filter(f => f.isFile() && !f.parentPath.includes('origin.git'))
      .map(f => readFileSync(join(f.parentPath, f.name), 'utf8'))
      .join('\n');

  it.each(kinds)('ignores a %s it prints in an agentgraph block', async kind => {
    const where = world();
    const [run] = await ticks(where, [[implement]], printing(proposals[kind]));
    expect([run!.step, run!.status, run!.reason, trackerText(where).includes(secret)]).toEqual([
      'merge',
      'waiting',
      undefined,
      false,
    ]);
  });

  const granted = {
    merge: ['merge', 'waiting', undefined],
    push: ['merge', 'waiting', undefined],
    pull_request: ['merge', 'waiting', undefined],
    ask: ['gate', 'waiting', secret],
    back: ['implement', 'waiting', expect.any(String)],
  };

  const tools = {
    merge: ['folder.merge', { number: 2, head: 'HEAD' }],
    push: ['git.push', { message: 'again' }],
    pull_request: ['folder.openPr', { title: 'Hello', body: 'Closes #1' }],
    ask: ['workflow.ask', { question: secret }],
    back: ['workflow.back', { why: secret }],
  } as const;

  it.each(kinds)('proposes %s through its tool', async kind => {
    const [run] = await ticks(world(), [[implement]], calling(tools[kind]));
    expect([run!.step, run!.status, formatReason(run!)]).toEqual(granted[kind]);
  });
  it('gives a script with tools no network beyond its tool relay', async () => {
    const seen: SandboxCommand[] = [];
    const box = Layer.succeed(Sandbox, {
      exec: (c: SandboxCommand) => Effect.sync(() => (seen.push(c), { code: 0, output: '' })),
    } as never);
    const mcp = { url: 'http://tools-run.internal:4321/run', secret: 's', host: '127.0.0.1' };
    await Effect.runPromise(
      runShell('true', graph, { dir: '/w', input: '' }, {}, 'none', mcp).pipe(Effect.provide(box))
    );
    expect(seen).toMatchObject([{ network: 'none', tools: { url: mcp.url, host: mcp.host } }]);
  });
  it('replays the tool calls a script prints in a box', async () => {
    const block = JSON.stringify([{ tool: 'workflow.back', input: { why: secret } }]);
    const run = `printf '%s\\n' '\`\`\`tools' '${block}' '\`\`\`'`;
    const [done] = await ticks(world(), [[implement]], gating(run, ['workflow.back']), makeBlockReplay());
    expect([done!.step, done!.status]).toEqual(granted.back.slice(0, 2));
  });
});
