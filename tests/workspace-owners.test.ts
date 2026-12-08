import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect } from 'effect';
import { expect, it, onTestFinished } from 'vitest';
import { fileStore, Store } from '../src/store.ts';
import { tmp } from './kit.ts';
import { graph, w, world, services, driveStored, fresh } from './world.ts';
import { reply, start, wrote } from './fixtures.ts';
import { readPlugins } from '../src/plugin.ts';
import workspacePlugin from '../src/plugins/workspace.ts';
import gitPlugin from '../src/plugins/git.ts';
import { runSteps } from '../src/run/steps.ts';
import { queueVerbCall } from '../src/run/events.ts';

it.each(['documents', 'versions'])(
  'reopens a source-bound workspace through %s after a hard preparation exit and wait',
  async owner => {
    const root = tmp('workspace-owner');
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, 'graph/workflows'), { recursive: true });
    writeFileSync(join(root, 'graph/settings.yaml'), '{}');
    writeFileSync(
      join(root, 'graph/workflows/owned.md'),
      `---\n${JSON.stringify({
        on: {},
        steps: {
          work: { run: 'printf processed- >> output.txt; cat input.txt >> output.txt' },
          review: { wait: 'human' },
          finish: { run: "printf '%s' -finished >> output.txt" },
        },
      })}\n---\n`
    );
    writeFileSync(join(root, 'document.txt'), 'accepted');
    const records = () =>
      Effect.runPromise(
        Effect.flatMap(Store, store => store.listRecords()).pipe(Effect.provide(fileStore(join(root, 'data'))))
      );
    const command = (selected: string, phase: string) =>
      spawnSync(process.execPath, [join(import.meta.dirname, 'fixtures/workspace-owner.ts'), root, selected, phase], {
        encoding: 'utf8',
        timeout: 15000,
        env: { ...process.env, AGENTGRAPH_DATA: join(root, 'data') },
      });
    const prepared = command(owner, 'prepare');
    expect(prepared.status, prepared.stderr).toBe(23);
    const [accepted] = await records();
    expect(accepted).toMatchObject({ subject: { plugin: 'tasks', id: '17' }, status: 'running', workspace: { owner } });
    expect(existsSync(join(accepted!.workspace!.dir, 'output.txt'))).toBe(false);
    writeFileSync(join(root, 'document.txt'), 'edited-after-acceptance');
    const resumed = command(owner, 'resume');
    expect(resumed.status, resumed.stderr).toBe(0);
    const [waiting] = await records();
    expect(waiting).toMatchObject({
      id: accepted!.id,
      status: 'waiting',
      step: 'review',
      title: 'Process the selected document',
      body: 'Keep its accepted input.',
      workspace: accepted!.workspace,
    });
    expect(readFileSync(join(waiting!.workspace!.dir, 'output.txt'), 'utf8')).toBe('processed-accepted');
    expect(JSON.stringify(waiting)).not.toContain('change-set:7@draft');
    expect(existsSync(join(waiting!.workspace!.dir, '.git'))).toBe(false);
    expect(JSON.parse(readFileSync(join(root, 'data/plugins/tasks/status.json'), 'utf8'))).toMatchObject({
      id: accepted!.id,
      subject: { plugin: 'tasks', id: '17' },
      status: 'waiting',
    });
    const wrong = command('another-owner', 'finish');
    expect(wrong.status).not.toBe(0);
    expect(wrong.stderr).toContain(`saved workspace owner ${owner} is not configured`);
    expect((await records())[0]!.workspace).toEqual(accepted!.workspace);
    const finished = command(owner, 'finish');
    expect(finished.status, finished.stderr).toBe(0);
    expect((await records())[0]).toMatchObject({ id: accepted!.id, status: 'done', subject: accepted!.subject });
    expect(readFileSync(join(waiting!.workspace!.dir, 'output.txt'), 'utf8')).toBe('processed-accepted-finished');
  }
);

it('refuses to discard accepted Git work when an explicit generic opener replaces its preparation', async () => {
  const where = world();
  const { run } = services(where, [
    [start('git-session'), wrote('preserved.txt', 'uncommitted work'), reply({ kind: 'ask', question: 'Continue?' })],
  ]);
  const saved = await run(driveStored(w, fresh(), graph));
  expect(saved).toHaveProperty('checkout');
  expect(saved).toHaveProperty('startCommit');
  const registry = await readPlugins([workspacePlugin, gitPlugin]);
  await run(
    queueVerbCall(saved, {
      id: 'resume-git',
      at: new Date().toISOString(),
      run: saved.id,
      verb: 'answer',
      input: { text: 'Continue' },
      source: { origin: 'operator', actor: 'operator', trusted: true },
    })
  );
  const blocked = await run(runSteps(w, saved, { ...graph, registry }));
  expect(blocked.run).toMatchObject({
    status: 'waiting',
    waiting: { on: 'engine' },
    reason: expect.stringContaining('saved Git work cannot switch'),
    checkout: saved.checkout,
    startCommit: saved.startCommit,
  });
  expect(blocked.run).not.toHaveProperty('workspace');
});
