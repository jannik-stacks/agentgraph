import { describe, expect, it } from 'vitest';
import type { HookContext } from '../src/plugin.ts';
import { findShipped } from './fixtures.ts';
import { makeTestHookContext } from './kit.ts';

const board = findShipped('board');

const settings = {
  project: 'acme/3',
  fields: { Status: { 'needs-review': 'In Review' }, Needs: { 'needs-answer': 'Stuck' } },
};

const fake = (ok = true) => {
  const calls: unknown[][] = [];
  const context: HookContext<typeof settings> = makeTestHookContext(settings, async (...args) => {
    calls.push(args);
    return { proposal: args[1], ok, ...(!ok && { reason: 'the folder tracker has no project boards' }) };
  });
  return { calls, context };
};

describe('the board plugin', () => {
  it('writes the mapped option of each field', async () => {
    const { calls, context } = fake();
    await board().on!.status!(
      { run: 'run-7', issue: 7, repo: 'acme/app', from: 'working', to: 'needs-answer' },
      context
    );
    expect(calls).toEqual([
      [7, { kind: 'field', project: 'acme/3', field: 'Status', value: null }],
      [7, { kind: 'field', project: 'acme/3', field: 'Needs', value: 'Stuck' }],
    ]);
  });

  it('clears a field that has no option for the status', async () => {
    const { calls, context } = fake();
    await board().on!.status!({ run: 'run-7', issue: 7, repo: 'acme/app', from: 'needs-answer', to: 'done' }, context);
    expect(calls).toEqual([
      [7, { kind: 'field', project: 'acme/3', field: 'Status', value: null }],
      [7, { kind: 'field', project: 'acme/3', field: 'Needs', value: null }],
    ]);
  });

  it('fails on a tracker that refuses project fields, after the first write', async () => {
    const { calls, context } = fake(false);
    const change = { run: 'run-7', issue: 7, repo: 'acme/app', to: 'needs-review' } as const;
    await expect(board().on!.status!(change, context)).rejects.toThrow('the folder tracker has no project boards');
    expect(calls).toHaveLength(1);
  });

  it('writes nothing without a project', async () => {
    const { calls, context } = fake();
    await board().on!.status!({ run: 'run-7', issue: 7, repo: 'acme/app', to: 'done' }, { ...context, settings: {} });
    expect(calls).toEqual([]);
  });
});
