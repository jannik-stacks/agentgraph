import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { runGatedInstruction, runInstruction } from '../src/run/instruction.ts';
import { Store } from '../src/store.ts';
import { makeCliCall, reply, start } from './fixtures.ts';
import { git, issuePath } from './kit.ts';
import { comment, readPendingKeys, say, services, syncWithStarts, world } from './world.ts';
import { merging, waiting } from './tick-fixtures.ts';

const stop = (fields: Parameters<typeof makeCliCall>[1]) =>
  makeCliCall('stop', { input: { why: 'not now' }, ...fields });

const readStatus = (run: ReturnType<typeof services>['run'], id: string) =>
  run(
    Effect.map(
      Effect.flatMap(Store, s => s.get(id)),
      r => r?.status
    )
  );

describe('call ingress', () => {
  it('sends a call on a pull request to the run whose template branch it is, before any checkout', async () => {
    const where = world();
    const { run } = services(where, []);
    await run(waiting(where));
    await run(runGatedInstruction(merging, stop({ issue: 8 })));
    expect(await readStatus(run, 'run-7')).toBe('stopped');
  });

  it('sends a call with a run id to that run', async () => {
    const where = world();
    const { run } = services(where, []);
    await run(waiting(where));
    await run(runGatedInstruction(merging, stop({ run: 'run-7', issue: 8 })));
    expect(await readStatus(run, 'run-7')).toBe('stopped');
  });

  it('starts on the subject a start names, even when another run owns it', async () => {
    const where = world();
    const { run } = services(where, []);
    await run(waiting(where));
    const started = await run(
      runInstruction(merging, makeCliCall('start', { issue: 8, workflow: 'issue', input: {} }), undefined, true)
    );
    expect(started.map(r => r.subject.id)).toEqual(['8']);
  });

  it('checks a review thread on the pull request the call was made on', async () => {
    const where = world();
    const { run } = services(where, []);
    await run(waiting(where));
    const said = makeCliCall('answer', { issue: 8, input: { text: 'fix it', under: 'r1' } });
    const refused = await run(Effect.flip(runGatedInstruction(merging, said)));
    expect(refused.message).toBe('no review comment r1 on #8');
  });

  it('answers a call made on the pull request once, also after a restart', async () => {
    const where = world();
    git(join(where.root, 'seed'), 'push', '-q', where.origin, 'main:agentgraph/7');
    say(where, comment(8, 'morgan', true, 'why hello?', '2026-10-16T00:00:05.000Z'));
    const first = services(where, [[start('f'), reply({ kind: 'comment', body: 'Because.' })]]);
    await first.run(waiting(where));
    await syncWithStarts(where, first.run, merging, { issue: 7 });
    const again = services(where, []);
    await syncWithStarts(where, again.run, merging, { issue: 7 });
    const posted = readFileSync(issuePath(where.tracker, 8, 'events.jsonl'), 'utf8').split('Because.').length - 1;
    expect([first.specs.length, again.specs.length, posted, readPendingKeys(where.data, 'run-7')]).toEqual([
      1,
      0,
      1,
      [],
    ]);
  });
});
