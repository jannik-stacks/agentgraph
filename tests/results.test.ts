import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readRunResults } from '../bin/results.ts';
import { Schema } from 'effect';
import { findCheckFields, ResultSheet } from '../src/results.ts';
import { formatResultValue, type RunResults, splitRunsByAxis, getFieldSummary } from '../studio/src/results/result.ts';
import { makeRun, tmp, makeIssueSubject } from './kit.ts';
import { type CheckEntry, type RunRecord } from '../src/record.ts';

const run = (key: string, at: string, usd: number, pass = true, dead?: string): RunResults => ({
  key,
  at,
  ...(dead && { dead }),
  axes: { workflow: key.startsWith('a') ? 'issue' : 'triage' },
  results: { 'run-stats': { at, pass, value: { usd, tools: 10, ok: pass } } },
});

const checks = {
  'run-stats': {
    mode: 'warn' as const,
    returns: {
      type: 'object' as const,
      properties: { usd: { type: 'number' as const, unit: 'usd' as const, description: 'list price' } },
    },
    pass: { properties: { usd: { maximum: 2 } } },
  },
};

const entry = (at: string, usd: number, version = 'v1'): CheckEntry => ({
  at,
  step: 'end',
  version,
  usd: 0,
  check: { check: 'run-stats', pass: true, value: { usd }, ms: 0 },
});

describe('results', () => {
  it('types fields from the check, with its unit and the bound of its pass, else from the values', () => {
    const fields = findCheckFields([run('a1', '2026-10-01T00:00:00Z', 1)], checks);
    expect(fields).toEqual([
      {
        check: 'run-stats',
        field: 'usd',
        mode: 'warn',
        type: 'number',
        description: 'list price',
        unit: 'usd',
        limit: { maximum: 2 },
      },
      { check: 'run-stats', field: 'tools', mode: 'warn', type: 'number' },
      { check: 'run-stats', field: 'ok', mode: 'warn', type: 'boolean' },
    ]);
  });

  it('reads values by their unit', () => {
    expect(formatResultValue({ type: 'number', unit: 'usd' }, 0.004)).toBe('<$0.01');
    expect(formatResultValue({ type: 'number', unit: 'usd' }, 1.5)).toBe('$1.50');
    expect(formatResultValue({ type: 'number', unit: 'minutes' }, 75)).toBe('1 h 15 min');
    expect(formatResultValue({ type: 'number', unit: 'seconds' }, 30)).toBe('30 s');
    expect(formatResultValue({ type: 'number', unit: 'share' }, 0.5)).toBe('50%');
    expect(formatResultValue({ type: 'boolean' }, 0.25)).toBe('25%');
    expect(formatResultValue({ type: 'number', unit: 'tokens' }, 12_345)).toBe('12.3k');
  });

  it('summarizes a field without the dead runs, with failed results, values past the limit and a trend by day', () => {
    const runs = [
      run('a1', '2026-10-01T00:00:00Z', 1),
      run('a2', '2026-10-01T01:00:00Z', 3, false),
      run('a3', '2026-10-02T00:00:00Z', 1.5),
      run('a4', '2026-10-02T01:00:00Z', 9, false, 'no session started'),
    ];
    const [usd] = findCheckFields(runs, checks);
    const s = getFieldSummary(runs, usd!);
    expect(s.values).toEqual([1, 3, 1.5]);
    expect(s.median).toBe(1.5);
    expect(s.warned).toBe(1);
    expect(s.outside.map(r => r.key)).toEqual(['a2']);
    expect(s.dead).toBe(1);
    expect(s.trend).toEqual([2, 1.5]);
    expect([...splitRunsByAxis(runs, 'workflow').keys()]).toEqual(['issue']);
  });

  it('counts an imported run like any scored run, and an n/a result as neither warned nor a value', () => {
    const data = tmp('results-import');
    mkdirSync(join(data, 'import-1'));
    writeFileSync(
      join(data, 'import-1', 'run.json'),
      JSON.stringify(makeRun({ id: 'import-1', workflow: 'import', status: 'done', started: '2026-10-01T00:00:00Z' }))
    );
    const na = { ...entry('2', 0), check: { check: 'judge', pass: false, empty: true, na: true as const, ms: 0 } };
    writeFileSync(join(data, 'import-1', 'checks.jsonl'), [entry('2', 1), na].map(e => JSON.stringify(e)).join('\n'));
    const { fields, runs } = readRunResults(data, {
      checks: {
        'run-stats': { ...checks['run-stats'], version: 'v1' },
        judge: { mode: 'warn', version: 'v1' },
      } as never,
    });
    expect(runs[0]).not.toHaveProperty('dead');
    expect(runs[0]!.axes).not.toHaveProperty('issue');
    expect(runs[0]!.results.judge).toMatchObject({ pass: false, na: true });
    const s = getFieldSummary(
      runs,
      fields.find(f => f.field === 'usd')!
    );
    expect(s).toMatchObject({ values: [1], dead: 0, warned: 0 });
    const judged = getFieldSummary(runs, { check: 'judge', field: 'pass', type: 'boolean', mode: 'warn' } as never);
    expect(judged.warned).toBe(0);
  });

  it('reads each run of a data dir with the latest result of each check and why a run says nothing', () => {
    const data = tmp('results');
    const put = (id: string, status: RunRecord['status'], trace: object[], entries: CheckEntry[]) => {
      mkdirSync(join(data, id), { recursive: true });
      writeFileSync(
        join(data, id, 'run.json'),
        JSON.stringify(
          makeRun({
            id,
            subject: makeIssueSubject(1),
            workflow: 'issue',
            status,
            started: '2026-10-01T00:00:00Z',
            meta: { engine: { origin: { plugin: 'bench', version: 'v1', job: 'smoke', input: { arm: 'candidate' } } } },
            versions: { engine: 'v1-dirty', image: 'sha256:0123456789abcdef', harnesses: { pi: '1.1.0' } },
          })
        )
      );
      writeFileSync(join(data, id, 'trace.jsonl'), trace.map(t => JSON.stringify(t)).join('\n'));
      writeFileSync(join(data, id, 'checks.jsonl'), entries.map(e => JSON.stringify(e)).join('\n'));
    };
    put(
      'r1',
      'done',
      [{ at: '1', step: 'code', sessionEvent: { type: 'start', session: 's', model: 'm', home: '/h' } }],
      [entry('2', 1), entry('3', 2, 'v0')]
    );
    put('r2', 'stopped', [], []);
    writeFileSync(join(data, 'r2', 'labels.jsonl'), '{"key":"engine","value":"written"}\n');
    const { fields, runs } = readRunResults(data, {
      checks: { 'run-stats': { ...checks['run-stats'], version: 'v1' } } as never,
    });
    expect(fields.filter(f => f.check !== 'humans').map(f => f.field)).toEqual(['usd']);
    expect(fields.find(f => f.field === 'waitSeconds')).toMatchObject({
      check: 'humans',
      mode: 'info',
      unit: 'seconds',
    });
    expect(runs[0]!.results.humans).toMatchObject({ empty: true, value: { coverage: 'missing', comments: 0 } });
    expect(Schema.decodeUnknownSync(ResultSheet)({ fields, runs })).toEqual({ fields, runs });
    expect(runs[0]).toMatchObject({
      axes: { plugin: 'bench', job: 'smoke' },
      meta: { engine: { origin: { plugin: 'bench' } } },
    });
    expect(runs.map(r => r.axes)).toEqual([
      expect.objectContaining({ engine: 'v1-dirty', image: '0123456789ab', harnesses: 'pi@1.1.0' }),
      expect.objectContaining({ engine: 'written', harnesses: 'pi@1.1.0' }),
    ]);
    expect(runs.find(r => r.key === 'r1')!.results['run-stats']).toEqual({ at: '2', pass: true, value: { usd: 1 } });
    expect(runs.find(r => r.key === 'r2')!.dead).toBe('ended before any step passed or any session started');
  });
});

describe('result sheets', () => {
  it.each([
    { fields: [], runs: [{ ...run('a', 'now', 1), meta: { tool: { note: '<script>text</script>' } } }] },
    {
      fields: [],
      runs: [
        {
          ...run('b', 'now', 1),
          results: { empty: { at: 'now', pass: false, empty: true, later: true, older: true, share: 0 } },
        },
      ],
    },
  ])('round trips public measurements and owner metadata %#', sheet => {
    expect(Schema.decodeUnknownSync(ResultSheet)(sheet)).toEqual(sheet);
  });

  it.each([
    { fields: [], runs: [{ ...run('a', 'now', 1), href: 'javascript:alert(1)' }] },
    { fields: [], runs: [{ ...run('a', 'now', 1), href: '/\n/evil.example' }] },
    { fields: [], runs: [{ ...run('a', 'now', 1), href: '/results\n' }] },
    { fields: [], runs: [{ ...run('a', 'now', 1), href: '//evil.example' }] },
    { fields: [], runs: [{ ...run('a', 'now', 1), href: String.raw`/\evil.example` }] },
    { fields: [], runs: [{ ...run('a', 'now', 1), meta: { tool: 'x'.repeat(8192) } }] },
    {
      fields: [],
      runs: [{ ...run('a', 'now', 1), results: { cost: { at: 'now', pass: true, value: { usd: Infinity } } } }],
    },
    { fields: [{ check: 'c', field: 'f', limit: { maximum: Infinity } }], runs: [] },
  ])('refuses invalid result data %#', sheet => {
    expect(Schema.decodeUnknownResult(ResultSheet)(sheet)._tag).toBe('Failure');
  });
});
