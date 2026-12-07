import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { expect, it } from 'vitest';

const root = join(import.meta.dirname, '..');
const shipped = join(root, 'src', 'plugins');
const allowed = new Set(['src/services.ts', 'src/plugin.ts', 'src/trackers.ts', 'src/runners.ts']);

const readSources = (dir: string): string[] =>
  readdirSync(join(root, dir), { recursive: true, encoding: 'utf8' })
    .filter(file => /\.tsx?$/.test(file) && !file.includes('node_modules'))
    .map(file => join(dir, file));

it('imports the shipped plugins only from services, the entry files, bin and tests, and their requests and proposals from anywhere', () => {
  const importers = [...readSources('src'), ...readSources('studio')].filter(
    file => !file.startsWith('src/plugins/') && !allowed.has(file)
  );
  const found = importers.flatMap(file =>
    [...readFileSync(join(root, file), 'utf8').matchAll(/['"]((?:\.{1,2}\/|src\/)[^'"]*\.ts)['"]/g)]
      .map(([, path]) => resolve(path!.startsWith('src/') ? root : dirname(join(root, file)), path!))
      .filter(path => path.startsWith(shipped + '/') && !/\/(requests|proposal|events|next)\.ts$/.test(path))
      .map(path => `${file} > ${relative(root, path)}`)
  );
  expect(importers.length).toBeGreaterThan(50);
  expect(found).toEqual([]);
});
