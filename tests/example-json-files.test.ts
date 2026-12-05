import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { readPlugins } from '../src/plugin.ts';
import { pickTracker } from '../src/services.ts';
import { FindSubjects, ReadSubject } from '../src/subjects.ts';
import { ReadEvents } from '../src/plugins/requests.ts';
import { tmp } from './kit.ts';

it('serves subjects from one JSON file each', async () => {
  const dir = tmp('json-files');
  const fields = { body: 'it crashes', labels: ['bug'], author: 'ada' };
  const event = { id: 'c1', issue: 1, kind: 'comment', actor: 'ada', bot: false, trusted: true };
  const events = [
    { ...event, at: '2026-11-01T00:00:00Z' },
    { ...event, id: 'c2', at: '2026-11-03T00:00:00Z' },
  ];
  writeFileSync(join(dir, '1.json'), JSON.stringify({ ...fields, title: 'Crash', state: 'open', events }));
  writeFileSync(join(dir, '2.json'), JSON.stringify({ ...fields, title: 'Old', state: 'closed' }));
  writeFileSync(join(dir, 'notes.txt'), 'ignored');
  const registry = await readPlugins(
    [],
    { './json-files.ts': {} },
    { dir: join(import.meta.dirname, '../examples/plugins') }
  );
  const tracker = { plugin: 'json-files', dir };
  const subject = { plugin: 'json-files', id: '1' };
  const engine = registry.openRequests('engine', { data: dir, env: {}, tracker }, undefined, subject);

  expect(pickTracker(registry)).toEqual({ plugin: 'json-files' });
  expect(await engine.call(ReadSubject, undefined)).toMatchObject({
    number: 1,
    title: 'Crash',
    labels: ['bug'],
    events,
  });
  const later = await engine.call(ReadEvents, { cursor: '2026-11-02T00:00:00Z' });
  expect(later).toMatchObject([{ id: 'c2' }]);
  const open = await engine.call(FindSubjects, { state: 'open' });
  expect(open).toMatchObject([{ number: 1, title: 'Crash' }]);
  expect(open).toHaveLength(1);
  expect(await engine.call(FindSubjects, { query: 'crashes', state: 'all' })).toHaveLength(2);
  expect(await engine.call(FindSubjects, { query: 'no such words' })).toEqual([]);
});
