import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import shipped, { writeIssueFile, makeFolderLayer } from '../examples/plugins/trackers/folder.ts';
import type { Issue } from '../src/event.ts';
import { isTemplateBranch } from '../src/workflow.ts';
import { findBranchPull } from '../src/event.ts';
import { waitForLock } from '../src/owner.ts';
import { readDataDir, readPlugins } from '../src/plugin.ts';
import { makeProcessArgs } from '../src/serve.ts';
import { findSubjects, readSubject, writeSubject, type Subjects } from '../src/subjects.ts';
import { appendIssueAt, defineFakeEngine, issuePath, makeIssueSubject, makeRun, tmp, writeIssueAt } from './kit.ts';
import { makeTestEvent } from './world.ts';

const trackers = new URL('../examples/plugins/trackers/', import.meta.url).pathname;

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
  it('sleeps through lock files and polls again on an issue edit after them', async () => {
    const dir = tmp('tracker-watch');
    writeIssueAt(issuePath(dir, 7), '---\ntitle: Greet\nstate: open\nauthor: morgan\nlabels: []\n---\nHello\n');
    const started: string[] = [];
    const work = makeRun({ id: 'work', subject: makeIssueSubject(7), started: '2026-10-16T00:00:01.000Z' });
    defineFakeEngine({
      restoreRuns: () => ({ needed: false }),
      listRuns: () => [],
      startRun: ({ workflow }: { workflow: string }) => (started.push(workflow), { ...work, workflow }),
    });
    rmSync(join(Effect.runSync(readDataDir), 'plugins', 'folder'), { recursive: true, force: true });
    const registry = await readPlugins([shipped]);
    const host = { data: tmp('tracker-watch-data'), env: {} };
    const on = { issue: { issues: { label: 'go' } } };
    const instances = [{ name: 'a', repo: dir, every: 5, data: 'data', on, tracker: { plugin: 'folder', dir } }];
    await registry.instancesChanged.folder!({ ...host, instances });
    const stop = () => registry.instancesChanged.folder!({ ...host, instances: [] });
    try {
      await sleep(200);
      const release = await waitForLock('.tracker', dir);
      await release();
      await sleep(1300);
      const afterLocks = started.length;
      const at = new Date().toISOString();
      appendIssueAt(
        issuePath(dir, 7, 'events.jsonl'),
        `${JSON.stringify(makeTestEvent({ issue: 7, kind: 'label', label: 'go', actor: 'morgan', trusted: true, at }))}\n`
      );
      await vi.waitFor(() => expect(started).toEqual(['issue']), { timeout: 4000 });
      expect(afterLocks).toBe(0);
    } finally {
      await stop();
    }
  });

  it('wakes the live run of an issue a new event touched once, without a sweep', async () => {
    const dir = tmp('tracker-wake');
    writeIssueAt(issuePath(dir, 7), '---\ntitle: Greet\nstate: open\nauthor: morgan\nlabels: []\n---\nHello\n');
    const work = makeRun({ id: 'work', subject: makeIssueSubject(7), started: '2026-10-16T00:00:01.000Z' });
    const woken: string[] = [];
    defineFakeEngine({
      restoreRuns: () => ({ needed: false }),
      listRuns: () => [{ ...work, status: 'waiting' }],
      wakeRun: ({ id }: { id: string }) => (woken.push(id), work),
    });
    rmSync(join(Effect.runSync(readDataDir), 'plugins', 'folder'), { recursive: true, force: true });
    const registry = await readPlugins([shipped]);
    const host = { data: tmp('tracker-wake-data'), env: {} };
    const instances = [{ name: 'a', repo: dir, every: 60, data: 'data', on: {}, tracker: { plugin: 'folder', dir } }];
    const at = new Date().toISOString();
    appendIssueAt(
      issuePath(dir, 7, 'events.jsonl'),
      `${JSON.stringify(makeTestEvent({ issue: 7, kind: 'label', label: 'docs', actor: 'morgan', trusted: true, at }))}\n`
    );
    await registry.instancesChanged.folder!({ ...host, instances });
    await registry.instancesChanged.folder!({ ...host, instances: [] });
    await registry.instancesChanged.folder!({ ...host, instances });
    await registry.instancesChanged.folder!({ ...host, instances: [] });
    expect(woken).toEqual(['work']);
  });

  it('wakes the live run of an issue a plain edit of its text touched, without an event or a sweep', async () => {
    const dir = tmp('tracker-edit');
    const file = issuePath(dir, 7);
    writeIssueAt(file, '---\ntitle: Greet\nstate: open\nauthor: morgan\nlabels: []\n---\nHello\n');
    const work = makeRun({ id: 'work', subject: makeIssueSubject(7), started: '2026-10-16T00:00:01.000Z' });
    const woken: string[] = [];
    defineFakeEngine({
      restoreRuns: () => ({ needed: false }),
      listRuns: () => [{ ...work, status: 'waiting' }],
      wakeRun: ({ id }: { id: string }) => (woken.push(id), work),
    });
    rmSync(join(Effect.runSync(readDataDir), 'plugins', 'folder'), { recursive: true, force: true });
    const registry = await readPlugins([shipped]);
    const host = { data: tmp('tracker-edit-data'), env: {} };
    const instances = [{ name: 'a', repo: dir, every: 60, data: 'data', on: {}, tracker: { plugin: 'folder', dir } }];
    const serve = (list: typeof instances) => registry.instancesChanged.folder!({ ...host, instances: list });
    await serve(instances);
    await serve([]);
    const quiet = [...woken];
    writeFileSync(file, readFileSync(file, 'utf8').replace('Hello', 'Hello\n\nDepends on #5'));
    await serve(instances);
    await serve([]);
    await serve(instances);
    await serve([]);
    expect([quiet, woken]).toEqual([[], ['work']]);
  });

  it('reads back to the oldest live run the folder keeps when the engine and the poll lost their data', async () => {
    const dir = tmp('tracker-restore');
    writeIssueAt(issuePath(dir, 7), '---\ntitle: Greet\nstate: open\nauthor: morgan\nlabels: []\n---\nHello\n');
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
    const kept = makeRun({ id: 'kept', subject: makeIssueSubject(7), status: 'waiting', started: ago(3_600_000) });
    writeFileSync(issuePath(dir, 7, 'runs.json'), JSON.stringify([kept]));
    const label = makeTestEvent({
      issue: 7,
      kind: 'label',
      label: 'go',
      actor: 'morgan',
      trusted: true,
      at: ago(1_800_000),
    });
    appendIssueAt(issuePath(dir, 7, 'events.jsonl'), `${JSON.stringify(label)}\n`);
    const started: string[] = [];
    defineFakeEngine({
      restoreRuns: ({ runs }: { runs?: unknown[] }) => ({ needed: !runs }),
      listRuns: () => [],
      startRun: ({ workflow }: { workflow: string }) => (started.push(workflow), { ...kept, workflow }),
    });
    rmSync(join(Effect.runSync(readDataDir), 'plugins', 'folder'), { recursive: true, force: true });
    const registry = await readPlugins([shipped]);
    const host = { data: tmp('tracker-restore-data'), env: {} };
    const on = { issue: { issues: { label: 'go' } } };
    const instances = [{ name: 'restore', repo: dir, every: 60, data: 'data', on, tracker: { plugin: 'folder', dir } }];
    await registry.instancesChanged.folder!({ ...host, instances });
    await registry.instancesChanged.folder!({ ...host, instances: [] });
    expect(started).toEqual(['issue']);
  });

  it('gives back its runs on a later poll when the engine lost them while it served', async () => {
    const dir = tmp('tracker-lost');
    writeIssueAt(issuePath(dir, 7), '---\ntitle: Greet\nstate: open\nauthor: morgan\nlabels: []\n---\nHello\n');
    const kept = makeRun({ id: 'kept', subject: makeIssueSubject(7), status: 'waiting' });
    writeFileSync(issuePath(dir, 7, 'runs.json'), JSON.stringify([kept]));
    let lost = false;
    const given: string[][] = [];
    defineFakeEngine({
      restoreRuns: ({ runs }: { runs?: { id: string }[] }) => {
        if (runs) given.push(runs.map(r => r.id));
        return { needed: lost && !runs };
      },
      listRuns: () => [],
    });
    rmSync(join(Effect.runSync(readDataDir), 'plugins', 'folder'), { recursive: true, force: true });
    const registry = await readPlugins([shipped]);
    const host = { data: tmp('tracker-lost-data'), env: {} };
    const instances = [{ name: 'a', repo: dir, every: 60, data: 'data', on: {}, tracker: { plugin: 'folder', dir } }];
    const at = new Date().toISOString();
    try {
      await registry.instancesChanged.folder!({ ...host, instances });
      lost = true;
      const said = makeTestEvent({ issue: 7, kind: 'comment', actor: 'morgan', trusted: true, at });
      appendIssueAt(issuePath(dir, 7, 'events.jsonl'), `${JSON.stringify(said)}\n`);
      await vi.waitFor(() => expect(given).toEqual([['kept']]), { timeout: 4000 });
    } finally {
      await registry.instancesChanged.folder!({ ...host, instances: [] });
    }
  });

  it('catches up after downtime from its own cursor and starts a missed label once', async () => {
    const dir = tmp('tracker-catch-up');
    writeIssueAt(issuePath(dir, 7), '---\ntitle: Greet\nstate: open\nauthor: morgan\nlabels: []\n---\nHello\n');
    const work = makeRun({ id: 'work', subject: makeIssueSubject(7), started: '2026-10-16T00:00:01.000Z' });
    const started: string[] = [];
    defineFakeEngine({
      restoreRuns: () => ({ needed: false }),
      listRuns: () => [],
      startRun: ({ workflow }: { workflow: string }) => (started.push(workflow), { ...work, workflow }),
    });
    rmSync(join(Effect.runSync(readDataDir), 'plugins', 'folder'), { recursive: true, force: true });
    const registry = await readPlugins([shipped]);
    const host = { data: tmp('tracker-catch-up-data'), env: {} };
    const on = { issue: { issues: { label: 'go' } } };
    const instances = [{ name: 'a', repo: dir, every: 60, data: 'data', on, tracker: { plugin: 'folder', dir } }];
    const serve = (list: typeof instances) => registry.instancesChanged.folder!({ ...host, instances: list });
    await serve(instances);
    await serve([]);
    const at = new Date().toISOString();
    appendIssueAt(
      issuePath(dir, 7, 'events.jsonl'),
      `${JSON.stringify(makeTestEvent({ issue: 7, kind: 'label', label: 'go', actor: 'morgan', trusted: true, at }))}\n`
    );
    const missed = [...started];
    await serve(instances);
    await serve([]);
    await serve(instances);
    await serve([]);
    expect([missed, started]).toEqual([[], ['issue']]);
  });

  it.each([
    ['in the engine process', [shipped], undefined],
    ['served in its own process', [], { './folder.ts': { container: true } }],
  ] as const)(
    'starts a closed workflow about a second after a close lands in the folder, %s',
    async (_, list, settings) => {
      const dir = tmp('tracker-watch-close');
      writeIssueAt(issuePath(dir, 7), '---\ntitle: Greet\nstate: open\nauthor: morgan\nlabels: []\n---\nHello\n');
      const work = makeRun({ id: 'work', subject: makeIssueSubject(7), started: '2026-10-16T00:00:01.000Z' });
      const started: string[] = [];
      defineFakeEngine({
        restoreRuns: () => ({ needed: false }),
        listRuns: () => [work],
        startRun: ({ workflow }: { workflow: string }) => (
          started.push(workflow),
          { ...work, id: `run-${started.length}`, workflow }
        ),
      });
      rmSync(join(Effect.runSync(readDataDir), 'plugins', 'folder'), { recursive: true, force: true });
      const registry = await readPlugins(list, settings, { dir: trackers, launch: makeProcessArgs });
      const host = { data: tmp('tracker-watch-close-data'), env: {} };
      const instances = [
        {
          name: 'a',
          repo: dir,
          every: 5,
          data: 'data',
          on: { issue: {}, retro: { closed: {} } },
          tracker: { plugin: 'folder', dir },
        },
      ];
      try {
        await registry.instancesChanged.folder!({ ...host, instances });
        const at = new Date().toISOString();
        appendIssueAt(
          issuePath(dir, 7, 'events.jsonl'),
          `${JSON.stringify(makeTestEvent({ issue: 7, kind: 'closed', actor: 'morgan', trusted: true, at }))}\n`
        );
        await sleep(500);
        expect(started).toEqual([]);
        await vi.waitFor(() => expect(started).toEqual(['retro']), { timeout: 4000 });
      } finally {
        await registry.instancesChanged.folder!({ ...host, instances: [] });
      }
    }
  );
});
