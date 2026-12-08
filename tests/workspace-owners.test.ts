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

it.each(['documents', 'versions'])(
  'restarts a selected source workspace through %s with accepted input and definition',
  async owner => {
    const root = tmp('source-workspace-restart');
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, 'graph/workflows'), { recursive: true });
    writeFileSync(join(root, 'graph/settings.yaml'), '{}');
    const path = join(root, 'graph/workflows/owned.md');
    writeFileSync(
      path,
      `---\n${JSON.stringify({ on: {}, steps: { work: { run: 'printf old > output.txt' }, review: { wait: 'human' } } })}\n---\n`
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
    expect(command(owner, 'prepare').status).toBe(23);
    const resumed = command(owner, 'resume');
    expect(resumed.status, resumed.stderr).toBe(0);
    const [parent] = await records();
    writeFileSync(join(parent!.workspace!.dir, 'parent.txt'), 'kept');
    writeFileSync(
      path,
      `---\n${JSON.stringify({ on: {}, steps: { changed: { run: 'printf changed > output.txt' } } })}\n---\n`
    );
    const foreign = command(owner, 'foreign-restart');
    expect(foreign.status).not.toBe(0);
    expect(foreign.stderr).toContain('belongs to another subject owner');
    const wrong = command('another-owner', 'restart');
    expect(wrong.status).not.toBe(0);
    expect(wrong.stderr).toContain(`saved workspace owner ${owner} is not configured`);
    expect(await records()).toHaveLength(1);
    expect((await records())[0]!.status).toBe('waiting');
    const interrupted = command(owner, 'restart-crash');
    expect(interrupted.status, interrupted.stderr).toBe(24);
    const pending = (await records()).find(run => run.parent === parent!.id)!;
    expect(pending).toMatchObject({
      subject: parent!.subject,
      pendingStart: true,
      opener: owner,
      definition: parent!.definition,
      startHash: parent!.startHash,
    });
    const changedOwner = command('another-owner', 'restart');
    expect(changedOwner.status).not.toBe(0);
    expect(changedOwner.stderr).toContain(`saved workspace owner ${owner} is not configured`);
    expect(await records()).toHaveLength(2);
    const recovered = command(owner, 'recover');
    expect(recovered.status, recovered.stderr).toBe(0);
    const restarted = command(owner, 'restart');
    expect(restarted.status, restarted.stderr).toBe(0);
    const all = await records();
    expect(all).toHaveLength(2);
    const child = all.find(run => run.parent === parent!.id)!;
    expect(child).toMatchObject({
      id: pending.id,
      subject: parent!.subject,
      step: 'review',
      status: 'waiting',
      workspace: { owner },
      definition: parent!.definition,
      startHash: parent!.startHash,
    });
    expect(child).not.toHaveProperty('opener');
    expect(child.workspace!.dir).not.toBe(parent!.workspace!.dir);
    expect(readFileSync(join(child.workspace!.dir, 'output.txt'), 'utf8')).toBe('old');
    expect(existsSync(join(child.workspace!.dir, 'parent.txt'))).toBe(false);
    expect(readFileSync(join(parent!.workspace!.dir, 'parent.txt'), 'utf8')).toBe('kept');
    const childDir = join(root, 'data', child.id);
    expect(readFileSync(join(childDir, 'files/notes.txt'), 'utf8')).toBe('accepted attachment');
    expect(JSON.parse(readFileSync(join(childDir, 'start.json'), 'utf8')).input.text).toBe('Keep the accepted task.');
    const retry = command(owner, 'restart');
    expect(retry.status, retry.stderr).toBe(0);
    expect(await records()).toHaveLength(2);
    const raced = command(owner, 'archive-race');
    expect(raced.status).not.toBe(0);
    expect(raced.stderr).toContain('busy');
    expect((await records()).find(run => run.id === parent!.id)).not.toHaveProperty('archived');
    const pendingArchive = command(owner, 'archive-pending');
    expect(pendingArchive.status).not.toBe(0);
    expect(pendingArchive.stderr).toContain('finishing a restart');
    expect((await records()).find(run => run.id === parent!.id)).not.toHaveProperty('archived');
  }
);

it.each(['work', 'review'])(
  'delivers native source-bound workspace input at %s through its acceptance wake without an unrelated poll',
  async initial => {
    const root = tmp('source-workspace-input');
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, 'graph/workflows'), { recursive: true });
    writeFileSync(join(root, 'graph/settings.yaml'), '{}');
    writeFileSync(
      join(root, 'graph/workflows/owned.md'),
      `---\n${JSON.stringify({ on: {}, steps: initial === 'work' ? { work: { run: 'printf kept > output.txt' }, review: { wait: 'human' } } : { review: { wait: 'human' } } })}\n---\n`
    );
    writeFileSync(join(root, 'document.txt'), 'accepted');
    const records = () =>
      Effect.runPromise(
        Effect.flatMap(Store, store => store.listRecords()).pipe(Effect.provide(fileStore(join(root, 'data'))))
      );
    const command = (phase: string) =>
      spawnSync(
        process.execPath,
        [join(import.meta.dirname, 'fixtures/workspace-owner.ts'), root, 'documents', phase],
        {
          encoding: 'utf8',
          timeout: 15000,
          env: { ...process.env, AGENTGRAPH_DATA: join(root, 'data') },
        }
      );
    const accepted = command(initial === 'work' ? 'prepare' : 'accept');
    expect(accepted.status, accepted.stderr).toBe(initial === 'work' ? 23 : 0);
    const waiting = command('resume');
    expect(waiting.status, waiting.stderr).toBe(0);
    const [before] = await records();
    const delivered = command('input-wake');
    expect(delivered.status, delivered.stderr).toBe(0);
    const receipt = JSON.parse(delivered.stdout.trim().split('\n').at(-1)!);
    expect(receipt.status).toBe('delivered');
    expect((await records())[0]).toMatchObject({
      id: before!.id,
      status: 'waiting',
      step: 'review',
      ...(before!.workspace ? { workspace: before!.workspace } : { opener: 'documents' }),
      answers: [{ answer: 'Keep this source input.', call: receipt.id }],
    });
    const retry = command('input-wake');
    expect(retry.status, retry.stderr).toBe(0);
    expect(JSON.parse(retry.stdout.trim().split('\n').at(-1)!)).toEqual(receipt);
    expect((await records())[0]!.answers).toHaveLength(1);
    const output = before!.workspace && readFileSync(join(before!.workspace.dir, 'output.txt'), 'utf8');
    expect(output).toBe(initial === 'work' ? 'kept' : undefined);
  }
);

it('refreshes source scan records when recovery creates the missing restart child', async () => {
  const root = tmp('source-restart-refresh');
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'graph/workflows'), { recursive: true });
  writeFileSync(join(root, 'graph/settings.yaml'), '{}');
  writeFileSync(
    join(root, 'graph/workflows/owned.md'),
    `---\n${JSON.stringify({ on: {}, steps: { work: { run: 'printf recovered > output.txt' }, review: { wait: 'human' } } })}\n---\n`
  );
  writeFileSync(join(root, 'document.txt'), 'accepted');
  const records = () =>
    Effect.runPromise(
      Effect.flatMap(Store, store => store.listRecords()).pipe(Effect.provide(fileStore(join(root, 'data'))))
    );
  const command = (phase: string) =>
    spawnSync(process.execPath, [join(import.meta.dirname, 'fixtures/workspace-owner.ts'), root, 'documents', phase], {
      encoding: 'utf8',
      timeout: 15000,
      env: { ...process.env, AGENTGRAPH_DATA: join(root, 'data') },
    });
  expect(command('prepare').status).toBe(23);
  const ready = command('resume');
  expect(ready.status, ready.stderr).toBe(0);
  const stopped = command('restart-parent-crash');
  expect(stopped.status, stopped.stderr).toBe(25);
  const before = await records();
  expect(before).toHaveLength(1);
  expect(before[0]).toMatchObject({ status: 'stopped', restarted: true });
  const recovered = command('recover');
  expect(recovered.status, recovered.stderr).toBe(0);
  expect(JSON.parse(recovered.stdout.trim().split('\n').at(-1)!)).toEqual({ lists: 3 });
  const after = await records();
  expect(after).toHaveLength(2);
  const child = after.find(run => run.parent === before[0]!.id)!;
  expect(child).toMatchObject({ status: 'waiting', step: 'review', workspace: { owner: 'documents' } });
  expect(readFileSync(join(child.workspace!.dir, 'output.txt'), 'utf8')).toBe('recovered');
});
