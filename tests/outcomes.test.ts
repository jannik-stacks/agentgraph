import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ensureOutcomes, outcomeTools, writeOwedOutcomes } from '../src/plugins/outcomes.ts';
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
    expect(JSON.parse(readFileSync(join(dir, 'outcomes', 'r1.json'), 'utf8')).owed).toHaveLength(1);

    const written: Proposal[] = [];
    const write = async (_: number, proposal: Proposal) => (written.push(proposal), { proposal, ok: true });
    await writeOwedOutcomes('main', write, { call: makeCall(traced, () => false), files, log });
    expect(written).toEqual([{ kind: 'comment', body: 'Added hello.' }]);
    expect(traced).toEqual([{ tool: 'comment', by: 'agent' }]);
    expect(JSON.parse(readFileSync(join(dir, 'outcomes', 'r1.json'), 'utf8')).owed).toEqual([]);
  });
});
