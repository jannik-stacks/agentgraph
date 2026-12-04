import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { folder, writeIssueFile, makeFolderLayer } from '../examples/plugins/trackers/folder.ts';
import type { Issue } from '../src/event.ts';
import { isTemplateBranch } from '../src/workflow.ts';
import { findBranchPull } from '../src/event.ts';
import { waitForLock } from '../src/owner.ts';
import { type Engine, makePluginFiles } from '../src/plugin.ts';
import { findSubjects, readSubject, writeSubject, type Subjects } from '../src/subjects.ts';
import { makeTestContext, tmp, unusedEngine } from './kit.ts';
import { makeTestEvent } from './world.ts';

const readOpenNumbers = (dir: string) =>
  Effect.runPromise(findSubjects({ state: 'open' }).pipe(Effect.provide(makeFolderLayer(dir)))).then(issues =>
    issues.map(issue => issue.number)
  );

describe('folder tracker', () => {
  it('ignores a numbered folder without issue.md even when its pull.json cannot be read', async () => {
    const dir = tmp('tracker-orphan');
    await writeIssueFile(dir, { title: 'Real', author: 'alice', labels: [] }, 'body');
    mkdirSync(join(dir, '2', 'pull.json'), { recursive: true });
    expect(await readOpenNumbers(dir)).toEqual([1]);
  });

  it('reads what an issue stacks on and depends on from its frontmatter and its body lines', async () => {
    const dir = tmp('tracker-links');
    await writeIssueFile(
      dir,
      { title: 'Bye', author: 'alice', labels: [], dependsOn: [5] },
      'Add bye.\n\nStacks on #3\nDepends on #4'
    );
    const [issue] = await Effect.runPromise(findSubjects({ state: 'open' }).pipe(Effect.provide(makeFolderLayer(dir))));
    expect([issue?.stacksOn, issue?.dependsOn]).toEqual([3, [5, 4]]);
  });

  it('turns label edits in the frontmatter into events by the author, a removal into an unlabel, and adopts an old timeline quietly', async () => {
    const dir = tmp('tracker-label-sync');
    await writeIssueFile(dir, { title: 'Grow', author: 'alice', labels: ['agent:ready'] }, 'body');
    const events = (...work: (() => Effect.Effect<unknown, unknown, Subjects>)[]) =>
      Effect.runPromise(
        Effect.andThen(
          Effect.forEach(work, f => f()),
          readSubject(1)
        ).pipe(Effect.provide(makeFolderLayer(dir)))
      ).then(i => i.events.map(m => [m.kind, m.label, m.actor, m.trusted]));
    const adopted = ['label', 'agent:ready', 'alice', true];
    expect(await events()).toEqual([adopted]);
    const file = join(dir, '1', 'issue.md');
    writeFileSync(file, readFileSync(file, 'utf8').replace('- agent:ready', '- agent:usd-per-run:20'));
    const edited = [
      adopted,
      ['unlabel', 'agent:ready', 'alice', true],
      ['label', 'agent:usd-per-run:20', 'alice', true],
    ];
    expect(await events()).toEqual(edited);
    expect(await events(() => writeSubject(1, { kind: 'label', remove: ['agent:usd-per-run:20'] }))).toEqual([
      ...edited,
      ['unlabel', 'agent:usd-per-run:20', 'agentgraph[bot]', false],
    ]);
    expect(await events()).toHaveLength(4);
    writeFileSync(join(dir, '1', 'events.jsonl'), '');
    rmSync(join(dir, '1', 'labels.json'));
    writeFileSync(file, readFileSync(file, 'utf8').replace('labels: []', 'labels: [agent:ready]'));
    expect([await events(), readFileSync(file, 'utf8')]).toEqual([[], expect.stringContaining('agent:ready')]);
  });
});

describe('branch pulls', () => {
  const pull = (number: number, state: Issue['state'], branch = 'agentgraph/7'): Issue => ({
    number,
    title: '',
    body: '',
    state,
    labels: [],
    author: 'alice',
    pull: { branch, base: 'main', head: `h${number}` },
    url: '',
  });

  it.each([
    [[pull(8, 'closed'), pull(9, 'open'), pull(10, 'closed')], 9],
    [[pull(8, 'merged'), pull(10, 'closed')], 10],
    [[pull(8, 'open', 'agentgraph/7-2')], undefined],
  ])('picks an open pull request on the branch over a closed one, then the newest', (issues, expected) => {
    expect(findBranchPull(issues, 'agentgraph/7')?.number).toBe(expected);
  });

  it.each([
    ['agentgraph/{issue}', 'agentgraph/12', 12, true],
    ['agentgraph/{issue}', 'agentgraph/12-2', 12, true],
    ['agentgraph/{issue}', 'agentgraph/12-2', 2, false],
    ['agentgraph/{parent}/{issue}', 'agentgraph/1/2', undefined, true],
    ['agentgraph/{parent}/{issue}', 'agentgraph/1/2/3', 3, true],
    ['fix-{number}', 'fix-1', undefined, true],
    ['agent.{issue}', 'agentx12', undefined, false],
  ])('matches %s against %s for issue %s', (template, branch, issue, expected) => {
    expect(isTemplateBranch(template, branch, issue)).toBe(expected);
  });
});

describe('folder watch', () => {
  it('sleeps through lock files and wakes on an issue edit after them', async () => {
    const dir = tmp('tracker-watch');
    const sweeps: unknown[] = [];
    const stop = await folder().watch!({
      ...makeTestContext(),
      engine: unusedEngine,
      readInstances: async () => [
        {
          name: 'a',
          repo: 'o/r',
          every: 5,
          on: {},
          dir,
          files: { dir, read: async () => undefined, write: async () => {} },
          readEvents: async () => [],
        },
      ],
      deliver: async delivery => (sweeps.push(delivery), { added: 0, dropped: 0 }),
    });
    try {
      await sleep(200);
      const release = await waitForLock('.tracker', dir);
      await release();
      await sleep(300);
      const afterLocks = sweeps.length;
      writeFileSync(join(dir, 'edit.md'), 'changed');
      await vi.waitFor(() => expect(sweeps.length).toBeGreaterThan(0));
      expect([afterLocks, sweeps[0]]).toEqual([0, { instance: 'a', events: [], sweep: true }]);
    } finally {
      await stop();
    }
  });

  it('starts a closed workflow about a second after a close lands in the folder', async () => {
    const dir = tmp('tracker-watch-close');
    const work = { workflow: 'issue', subject: { id: '7' }, started: '2026-10-16T00:00:01.000Z', status: 'done' };
    const close = makeTestEvent({
      issue: 7,
      kind: 'closed',
      actor: 'morgan',
      trusted: true,
      at: '2026-10-16T00:00:03Z',
    });
    const started: string[] = [];
    const engine = {
      listRuns: async () => [work],
      startRun: async ({ workflow }: { workflow: string }) => void started.push(workflow),
    } as unknown as Engine;
    const stop = await folder().watch!({
      ...makeTestContext(),
      engine,
      readInstances: async () => [
        {
          name: 'a',
          repo: 'o/r',
          every: 5,
          on: { issue: {}, retro: { closed: {} } },
          dir,
          files: makePluginFiles(tmp('tracker-watch-close-files'), 'folder'),
          readEvents: async () => (existsSync(join(dir, 'closed')) ? [close] : []),
        },
      ],
      deliver: async () => ({ added: 0, dropped: 0 }),
    });
    try {
      await sleep(1500);
      writeFileSync(join(dir, 'closed'), '');
      await vi.waitFor(() => expect(started).toEqual(['retro']), { timeout: 3000 });
    } finally {
      await stop();
    }
  });
});
