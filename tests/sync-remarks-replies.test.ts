import { Effect, Stream } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { syncIssue } from '../src/run/sync.ts';
import { Store } from '../src/store.ts';
import { Session } from '../src/session.ts';
import { reply, start, wrote } from './fixtures.ts';
import { issuePath, writeIssueAt, makeIssueSubject } from './kit.ts';
import {
  takeStarts,
  world,
  services,
  say,
  comment,
  readTrace,
  push,
  pullRequest,
  syncWithStarts,
  driveStored,
} from './world.ts';
import { merging, waiting } from './tick-fixtures.ts';
import {
  beginRemarkWorkflow as begin,
  flow,
  asked,
  answer,
  makeInlineRemark as inline,
  makeRemarkSetup as setup,
  readRemarkOutcome as readOutcome,
  makeEndedRemarks as ended,
  readRemarkPendingKeys as readPendingKeys,
  readRemarkBodies as readBodies,
  failed,
  readRemarkComments as readComments,
} from './sync-remarks-fixtures.ts';

describe('a plain comment on the pull request of a run', () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-10-16T00:10:00.000Z') }));
  afterEach(() => void vi.useRealTimers());
  it('ignores remarks older than a day on an ended run', async () => {
    const { where, specs, run } = await ended();
    say(where, inline(asked, '2026-10-16T00:05:00.000Z'));
    vi.setSystemTime(Date.parse('2026-10-17T00:06:00.000Z'));
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    expect(specs).toHaveLength(0);
  });

  it('answers an issue comment through the waiting run when a newer run on the issue cannot answer', async () => {
    const triage = { ...flow, name: 'triage', steps: flow.steps.slice(0, -1) };
    const both = { ...merging, workflows: { issue: flow, triage } };
    const { where, specs, run } = setup([start('f'), reply(answer)]);
    await run(waiting(where));
    await run(
      Effect.flatMap(Store, s =>
        s.put({
          ...begin(triage, { id: 'run-9', subject: makeIssueSubject(7), started: '2026-10-16T00:00:02.000Z' }),
          status: 'done',
        })
      )
    );
    say(where, comment(7, 'morgan', true, 'on the issue', '2026-10-16T00:00:05.000Z'));
    await syncWithStarts(where, run, both, { issue: 7, marked: true });
    expect(specs.map(s => s.prompt.includes('on the issue'))).toEqual([true]);
  });

  it('leaves a plain comment next to an approval for the aside when the work step enters the wait', async () => {
    const { where, run } = setup([start('f'), wrote('hello.txt', 'hello\n'), reply(push)]);
    pullRequest(where);
    const speak = () => {
      say(where, inline(asked, '2026-10-16T00:00:05.000Z'));
      say(where, {
        issue: 8,
        kind: 'approved',
        actor: 'morgan',
        trusted: true,
        at: '2026-10-16T00:00:06.000Z',
        comment: { id: 'ok', author: 'morgan', body: '', at: '2026-10-16T00:00:06.000Z' },
      });
    };
    const begun = begin(flow, { id: 'run-7', subject: makeIssueSubject(7), started: '2026-10-16T00:00:01.000Z' });
    await run(
      Effect.updateService(driveStored(flow, begun, merging), Session, s => ({
        open: (spec: Parameters<typeof s.open>[0], work: Parameters<typeof s.open>[1]) => (speak(), s.open(spec, work)),
      }))
    );
    await takeStarts(where, run, merging);
    await run(syncIssue(merging, { issue: 7, marked: true }));
    const stored = await run(Effect.flatMap(Store, s => s.get('run-7')));
    expect([stored?.status, readPendingKeys(where)]).toEqual(['done', ['8:r-2026-10-16T00:00:05.000Z']]);
    const later = services(where, [[start('g'), reply(answer)]]);
    await syncWithStarts(where, later.run, merging, { issue: 7, marked: true });
    expect(later.specs.map(s => s.prompt.includes(asked))).toEqual([true]);
    expect(await later.run(Effect.flatMap(Store, s => s.get('run-7')))).toMatchObject({ status: 'done' });
  });

  it('moves the run on an approval to another live step and still answers the note written with it', async () => {
    const steps = [
      ...flow.steps.slice(0, -1),
      { name: 'review', does: { wait: 'human' as const }, checks: [], tries: 1, back: { to: 'implement' } },
      flow.steps.at(-1)!,
    ];
    const twice = { ...merging, workflows: { issue: { ...flow, steps } } };
    const { where, specs, run } = setup([start('f'), reply(answer)]);
    await run(
      Effect.andThen(
        waiting(where),
        Effect.flatMap(Store, s => Effect.flatMap(s.get('run-7'), r => s.put({ ...r!, step: 'review' })))
      )
    );
    say(where, {
      issue: 8,
      kind: 'approved',
      actor: 'morgan',
      trusted: true,
      at: '2026-10-16T00:00:06.000Z',
      comment: { id: 'ok', author: 'morgan', body: 'ship it, but why the greeting?', at: '2026-10-16T00:00:06.000Z' },
    });
    await syncWithStarts(where, run, twice, { issue: 7, marked: true });
    await syncWithStarts(where, run, twice, { issue: 7, marked: true });
    expect(await readOutcome(run)).toMatchObject({ status: 'waiting', replies: [answer.body] });
    expect((await run(Effect.flatMap(Store, s => s.get('run-7'))))!.step).toBe('merge');
    expect(specs.map(s => s.prompt.includes('why the greeting?'))).toEqual([true]);
  });

  it.each([7, 8])('traces a plain question on #%i at a wait that nothing can answer and keeps waiting', async on => {
    const still = {
      ...merging,
      workflows: {
        issue: {
          ...flow,
          steps: flow.steps.map(s => (s.name === 'merge' ? (({ back: _back, ...rest }) => rest)(s) : s)),
        },
      },
    };
    const where = world();
    if (on === 8) pullRequest(where);
    const { specs, run } = services(where, [[start('f'), reply(answer)]]);
    await run(
      Effect.flatMap(Store, s =>
        s.put({
          ...begin(still.workflows.issue, {
            id: 'run-7',
            subject: makeIssueSubject(7),
            started: '2026-10-16T00:00:01.000Z',
          }),
          step: 'merge',
          status: 'waiting',
        })
      )
    );
    say(where, comment(on, 'morgan', true, 'why the greeting?', '2026-10-16T00:00:05.000Z'));
    await syncWithStarts(where, run, still, { issue: 7, marked: true });
    await syncWithStarts(where, run, still, { issue: 7, marked: true });
    expect(specs).toEqual([]);
    expect(readTrace(where.data, 'run-7').flatMap(t => ('handled' in t ? [t.handled] : []))).toEqual([
      { events: [`${on}:2026-10-16T00:00:05.000Z`], why: 'no step of issue answers comments' },
    ]);
    expect(await run(Effect.flatMap(Store, s => s.get('run-7')))).toEqual(
      expect.objectContaining({ step: 'merge', status: 'waiting' })
    );
    expect((await run(Effect.flatMap(Store, s => s.get('run-7'))))!.waiting).toBeUndefined();
  });

  it.each(['ended', 'waiting'])(
    'refuses the comments with the limit text and buys no session once the %s run spent its usd-per-run limit',
    async state => {
      const turns = [start('f'), { type: 'usage', input: 1, output: 1, usd: 0.5 } as const, reply(answer)];
      const { where, specs, run } = state === 'ended' ? await ended(turns) : setup(turns);
      if (state === 'waiting') await run(waiting(where));
      say(where, inline(asked, '2026-10-16T00:05:00.000Z'));
      await syncWithStarts(where, run, merging, { issue: 7, marked: true });
      const limit = 'agent:usd-per-run:0.4';
      writeIssueAt(
        issuePath(where.tracker, 7),
        `---\ntitle: Add a greeting\nstate: open\nauthor: morgan\nlabels: [${limit}]\n---\n\nAdd hello.txt.\n`
      );
      say(where, {
        issue: 7,
        kind: 'label',
        label: limit,
        actor: 'morgan',
        trusted: true,
        at: '2026-10-16T00:05:30.000Z',
      });
      const before = await run(Effect.flatMap(Store, s => s.get('run-7')));
      say(where, inline('one more thing', '2026-10-16T00:06:00.000Z'));
      await syncWithStarts(where, run, merging, { issue: 7, marked: true });
      await syncWithStarts(where, run, merging, { issue: 7, marked: true });
      say(where, comment(7, 'morgan', true, 'and this', '2026-10-16T00:07:00.000Z'));
      await syncWithStarts(where, run, merging, { issue: 7, marked: true });
      await syncWithStarts(where, run, merging, { issue: 7, marked: true });
      expect(specs).toHaveLength(1);
      const lines = readTrace(where.data, 'run-7');
      expect(
        lines.filter(t => 'outcome' in t && t.outcome.kind === 'ask' && !/Catch-up/.test(t.outcome.question ?? ''))
      ).toEqual([]);
      expect(lines.flatMap(t => ('handled' in t && t.handled.why ? [t.handled.why] : []))).toEqual([
        expect.stringContaining('Spent $0.50 of the $0.4 usd-per-run limit'),
        expect.stringContaining('Spent $0.50 of the $0.4 usd-per-run limit'),
      ]);
      const after = await run(Effect.flatMap(Store, s => s.get('run-7')));
      expect([after!.step, after!.status, after!.waiting]).toEqual([before!.step, before!.status, before!.waiting]);
      const refusals = [...readComments(where, 8), ...readComments(where, 7)].flatMap(m =>
        m.comment!.body.startsWith('agentgraph') ? [[m.issue, m.comment!.under, m.comment!.body]] : []
      );
      expect(refusals).toEqual([
        [8, 'r-2026-10-16T00:06:00.000Z', expect.stringContaining('agent:usd-per-run')],
        [7, undefined, expect.stringContaining('agent:usd-per-run')],
      ]);
      expect(refusals.map(r => r[2])).toEqual(
        Array(2).fill(
          expect.stringMatching(/^agentgraph did not answer this: Spent \$0\.50 of the \$0\.4 usd-per-run limit/)
        )
      );
      expect((await readOutcome(run)).replies.filter(b => !b.startsWith('agentgraph'))).toEqual([answer.body]);
    }
  );

  it.each(['', '/agent '])(
    'refuses the comment %j with the limit text when its aside spends past usd-per-run',
    async prefix => {
      const turns = [start('f'), { type: 'usage', input: 1, output: 1, usd: 0.5 } as const, reply(answer)];
      const { where, specs, run } = setup(turns);
      await run(waiting(where));
      const limit = 'agent:usd-per-run:0.4';
      writeIssueAt(
        issuePath(where.tracker, 7),
        `---\ntitle: Add a greeting\nstate: open\nauthor: morgan\nlabels: [${limit}]\n---\n\nAdd hello.txt.\n`
      );
      say(where, { issue: 7, kind: 'label', label: limit, actor: 'morgan', trusted: true, at: '2026-10-16T00:04:00Z' });
      say(where, inline(`${prefix}${asked}`, '2026-10-16T00:05:00.000Z'));
      for (const minutes of [0, 30, 60]) {
        await takeStarts(where, run, merging);
        await run(
          Effect.andThen(
            Effect.sync(() => vi.setSystemTime(Date.parse('2026-10-16T00:10:00.000Z') + minutes * 60_000)),
            syncIssue(merging, { issue: 7, marked: true })
          )
        );
      }
      const lines = readTrace(where.data, 'run-7');
      const stored = await run(Effect.flatMap(Store, s => s.get('run-7')));
      expect([specs.length, stored!.status, stored!.waiting, readPendingKeys(where)]).toEqual([
        1,
        'waiting',
        undefined,
        [],
      ]);
      expect(lines.filter(t => 'outcome' in t && /SessionStop/.test(JSON.stringify(t.outcome)))).toEqual([]);
      expect(readBodies(where, 8)).toEqual([
        expect.stringMatching(/^agentgraph did not answer this: Spent \$0\.50 of the \$0\.4 usd-per-run limit/),
      ]);
    }
  );

  it('refuses a comment at a wait after two failed asides and keeps the run waiting', async () => {
    const { where, specs, run } = setup(failed);
    await run(waiting(where));
    say(where, inline(asked, '2026-10-16T00:00:05.000Z'));
    for (const minutes of [0, 0, 30, 60]) {
      await takeStarts(where, run, merging);
      await run(
        Effect.andThen(
          Effect.sync(() => vi.setSystemTime(Date.parse('2026-10-16T00:10:00.000Z') + minutes * 60_000)),
          syncIssue(merging, { issue: 7, marked: true })
        )
      );
    }
    const stored = await run(Effect.flatMap(Store, s => s.get('run-7')));
    expect([specs.length, stored!.status, stored!.waiting, readPendingKeys(where)]).toEqual([
      4,
      'waiting',
      undefined,
      [],
    ]);
    expect(
      readComments(where, 8).map(m => [m.comment!.under, m.comment!.body.includes('Stopped after two tries')])
    ).toEqual([['r-2026-10-16T00:00:05.000Z', true]]);
  });

  it('posts the pause notice of a step that keeps failing on the engine once across timer retries and unrelated labels', async () => {
    const where = world();
    const { run } = services(where, []);
    const dying = (minutes: number) =>
      Effect.andThen(
        Effect.sync(() => {
          const now = Date.parse('2026-10-16T00:10:00.000Z') + minutes * 60_000;
          vi.setSystemTime(now);
          if (minutes > 0)
            say(where, {
              issue: 7,
              kind: 'label',
              label: `note-${minutes}`,
              actor: 'morgan',
              trusted: true,
              at: new Date(now - 60_000).toISOString(),
            });
        }),
        Effect.updateService(syncIssue(merging, { issue: 7, marked: true }), Session, () => ({
          open: () => Stream.die(new Error('spawn E2BIG')),
        }))
      );
    await takeStarts(where, run, merging);
    for (const minutes of [0, 11, 32, 73, 154]) await run(dying(minutes));
    const id = (await run(Effect.flatMap(Store, s => s.list())))[0]!.id;
    const trace = readTrace(where.data, id);
    const retries = trace.filter(
      t => 'outcome' in t && t.outcome.kind === 'answer' && /engine error/.test(t.outcome.text)
    );
    const notices = readComments(where, 7).filter(m => m.comment!.body.includes('Paused on an agentgraph problem'));
    expect([retries.length >= 2, notices.length]).toEqual([true, 1]);
  });
});
