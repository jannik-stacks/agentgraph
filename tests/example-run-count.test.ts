import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Schema } from 'effect';
import { expect, it } from 'vitest';
import { makeInstanceHost } from '../src/engine.ts';
import { PageData } from '../src/page.ts';
import { readPlugins } from '../src/plugin.ts';
import { makePageHost } from '../studio/plugins.ts';
import { makeRun, tmp } from './kit.ts';

it('counts the runs of an instance by status on its page', async () => {
  const data = tmp('run-count');
  (['done', 'done', 'waiting'] as const).forEach((status, i) => {
    mkdirSync(join(data, `r${i}`));
    writeFileSync(join(data, `r${i}`, 'run.json'), JSON.stringify(makeRun({ id: `r${i}`, status })));
  });
  const { pages } = await readPlugins(
    [],
    { './run-count.ts': {} },
    { dir: join(import.meta.dirname, '../examples/plugins') }
  );
  const host = { ...makePageHost(makeInstanceHost({ data }), 'run-count'), data, env: {} };
  const page = await pages['run-count']!.read(host);
  expect(Schema.is(PageData)(page)).toBe(true);
  expect(page).toEqual({ views: [{ view: 'text', text: 'done: 2\nwaiting: 1' }] });
});
