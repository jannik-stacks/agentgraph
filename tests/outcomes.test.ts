import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ensureOutcomes, outcomeTools, writePendingOutcomes } from '../src/plugins/outcomes.ts';
import type { Proposal } from '../src/proposal.ts';
import type { RunView } from '../src/requests.ts';

const run = (step: string) =>
  ({
    id: 'r1',
    instance: 'main',
    subject: { plugin: 'folder', id: '7' },
    workflow: 'issue',
    step,
    steps: ['implement', 'merge'],
    status: 'running',
    started: '2026-12-05T00:00:00.000Z',
  }) as unknown as typeof RunView.Type;

const makeCall = (traced: unknown[], refuse: () => boolean) =>
  (async (request: { _tag: string }, payload: { proposal?: Proposal; data?: unknown }) => {
    if (request._tag === 'run.read') return { run: run('merge') };
    if (request._tag === 'trace.write') {
      traced.push(payload.data);
      return { at: '' };
    }
    if (request._tag === 'subject.write')
      return refuse()
        ? { proposal: payload.proposal, ok: false, reason: 'down' }
        : { proposal: payload.proposal, ok: true };
    return [];
  }) as never;

describe('required outcomes', () => {
  it('keeps a comment that fails to post and posts it on the next poll', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'outcomes-'));
    const files = { dir } as never;
    const traced: unknown[] = [];
    const lines: string[] = [];
    const log = (line: string) => void lines.push(line);
    await ensureOutcomes(run('implement'), { call: makeCall(traced, () => true), files, log });
    await outcomeTools.comment.run({ body: 'Added hello.' }, { run: run('implement'), files });
    await ensureOutcomes(run('merge'), { call: makeCall(traced, () => true), files, log });
    expect(traced).toEqual([]);
    expect(lines).toEqual(['comment for run r1: down; tried again on the next poll']);
    expect(JSON.parse(readFileSync(join(dir, 'outcomes', 'r1.json'), 'utf8')).pending).toHaveLength(1);

    const written: Proposal[] = [];
    const write = async (_: number, proposal: Proposal) => (written.push(proposal), { proposal, ok: true });
    await writePendingOutcomes('main', write, { call: makeCall(traced, () => false), files, log });
    expect(written).toEqual([{ kind: 'comment', body: 'Added hello.' }]);
    expect(traced).toEqual([{ tool: 'comment', by: 'agent' }]);
    expect(JSON.parse(readFileSync(join(dir, 'outcomes', 'r1.json'), 'utf8')).pending).toEqual([]);
  });

  it('adds Stacks on and Replaces to the pull request the agent asked for', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'outcomes-'));
    const files = { dir } as never;
    const stacked = (step: string) =>
      ({
        ...run(step),
        branch: 'agentgraph/7',
        checkout: { base: 'main' },
        stackBase: { pull: 3, branch: 'agentgraph/3', sha: 'abc' },
      }) as typeof RunView.Type;
    const written: Proposal[] = [];
    const call = (async (request: { _tag: string }, payload: { proposal?: Proposal; state?: string }) => {
      if (request._tag === 'run.list')
        return [
          { ...run('merge'), id: 'r0', started: '2026-12-04T00:00:00.000Z', checkout: { branch: 'agentgraph/7-a' } },
        ];
      if (request._tag === 'subjects.find')
        return payload.state === 'closed' ? [{ number: 5, state: 'closed', pull: { branch: 'agentgraph/7-a' } }] : [];
      if (request._tag === 'subject.write')
        return written.push(payload.proposal!) && { proposal: payload.proposal, ok: true };
      return { at: '' };
    }) as never;
    const log = () => {};
    await ensureOutcomes(stacked('implement'), { call, files, log });
    await outcomeTools.openPr.run(
      { title: 'Add hello', body: 'Stacks on #9\nCloses #7' },
      { run: stacked('implement'), files }
    );
    await ensureOutcomes(stacked('merge'), { call, files, log });
    expect(written).toEqual([
      {
        kind: 'pull_request',
        branch: 'agentgraph/7',
        base: 'main',
        title: 'Add hello',
        body: 'Closes #7\n\nReplaces #5\n\nStacks on #3',
      },
    ]);
  });
});
