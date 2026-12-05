import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Effect, Layer } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { syncIssue } from '../src/run/sync.ts';
import type { Event } from '../src/event.ts';

import { fileStore, Store } from '../src/store.ts';
import { hostSandbox } from './doubles/sandbox.ts';
import { replaySession } from './doubles/session.ts';
import { harnesses, reply, seeded, start, wrote, loadShippedGraph } from './fixtures.ts';
import { makeFolderLayer } from '../examples/plugins/trackers/folder.ts';
import { appendIssueAt, issuePath, writeIssueAt } from './kit.ts';
import { services, takeStarts } from './world.ts';
import { formatReason, type SessionEvent } from '../src/types.ts';
import { type Agent } from '../src/schemas.ts';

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

const ticks = async (where: ReturnType<typeof world>, turns: SessionEvent[][][], g = graph) => {
  const layer = (sessions: SessionEvent[][]) =>
    Layer.mergeAll(
      makeFolderLayer(where.tracker),
      fileStore(where.data),
      hostSandbox(where.origin),
      replaySession(sessions)
    );
  for (const sessions of turns) {
    await takeStarts(where, services(where, []).run, g);
    await Effect.runPromise(syncIssue(g).pipe(Effect.provide(layer(sessions))));
  }
  return Effect.runPromise(Effect.flatMap(Store, s => s.list()).pipe(Effect.provide(fileStore(where.data))));
};

describe('a script step', () => {
  const head = `'"$(git ls-remote origin refs/heads/agentgraph/1 | cut -f1)"'`;
  const secret = 'checkout secret 42';
  const printing = (proposal: object, returns: Agent['returns'] = ['run']) => {
    const issue = graph.workflows.issue!;
    const run = `printf '%s\\n' '\`\`\`agentgraph' '${JSON.stringify([proposal]).replace('HEAD', head)}' '\`\`\`'`;
    const back = { to: 'implement', until: 'the gate passes', rounds: 1 };
    const steps = issue.steps.map(s => (s.name === 'gate' ? { ...s, does: { run, returns }, back } : s));
    return { ...graph, workflows: { ...graph.workflows, issue: { ...issue, steps } } };
  };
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

  it.each(kinds.flatMap(kind => [[kind, undefined] as const, [kind, [] as Agent['returns']] as const]))(
    'may not propose %s with returns %j',
    async (kind, returns) => {
      const where = world();
      const [run] = await ticks(where, [[implement]], printing(proposals[kind], returns));
      expect([run!.step, run!.status, run!.reason, trackerText(where).includes(secret)]).toEqual([
        'gate',
        'waiting',
        expect.stringContaining(`gate may not propose ${kind}`),
        false,
      ]);
    }
  );

  const granted = {
    merge: ['merge', 'waiting', undefined],
    push: ['merge', 'waiting', undefined],
    pull_request: ['merge', 'waiting', undefined],
    ask: ['gate', 'waiting', secret],
    back: ['implement', 'waiting', expect.any(String)],
  };

  it.each(kinds)('proposes %s when its returns list it', async kind => {
    const [run] = await ticks(world(), [[implement]], printing(proposals[kind], [kind]));
    expect([run!.step, run!.status, formatReason(run!)]).toEqual(granted[kind]);
  });
});
