import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { engine, github } from '../src/plugins/requests.ts';

const root = resolve(import.meta.dirname, '..');
const importPattern = /(?:from|import)\s+['"]([^'"]+)['"]/g;

const readImports = (file: string) =>
  [...readFileSync(file, 'utf8').matchAll(importPattern)].map(m => m[1]!).filter(spec => spec.startsWith('.'));

const readClosure = (entry: string) => {
  const seen = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const spec of readImports(file)) visit(resolve(dirname(file), spec));
  };
  visit(entry);
  return [...seen].map(file => relative(root, file)).sort();
};

describe('request files', () => {
  it('load without the code of the plugin that answers them', () => {
    const loaded = readClosure(join(root, 'src/plugins/requests.ts'));
    expect(loaded).toContain('src/plugins/github/requests.ts');
    expect(
      loaded.filter(
        file => /^src\/plugins\/(?!(.*\/)?requests\.ts$|events\.ts$)/.test(file) || file === 'src/plugin.ts'
      )
    ).toEqual([]);
  });

  it('import only effect and other request files', () => {
    const file = join(root, 'src/plugins/github/requests.ts');
    const specs = [...readFileSync(file, 'utf8').matchAll(importPattern)].map(m => m[1]!);
    expect(specs.filter(spec => !spec.startsWith('effect') && !/(^|\/)requests\.ts$/.test(spec))).toEqual([]);
  });

  it('are exported from the package root by the plugin that answers them', () => {
    expect(github.setField._tag).toBe('github.setField');
    expect(engine.listRuns._tag).toBe('run.list');
  });
});
