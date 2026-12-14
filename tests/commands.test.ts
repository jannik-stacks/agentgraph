import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { tmp, write } from './kit.ts';

const root = resolve(import.meta.dirname, '..');

describe('commands', () => {
  it('fails a missing bin file, command, flag and npm script, one line each', () => {
    const dir = tmp('commands');
    for (const path of [
      'bin/commands.mjs',
      'bin/usage.mjs',
      'bin/run.ts',
      'bin/cli.ts',
      'examples/plugins/trackers/folder-cli.ts',
      'src/plugins/github/setup-app.ts',
      'package.json',
      'studio/package.json',
    ]) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      cpSync(join(root, path), join(dir, path));
    }
    write(dir, {
      'README.md':
        'Run `node bin/run.ts check --dir x` and `npm run dev`.\n' +
        '`node bin/run.ts say 1 hi --line a:1` and `node bin/run.ts start --issue 1 --workflow triage`.\n' +
        '`agi file put /tmp/image.png` runs in the sandbox.\n',
      'infra/github/README.md': '',
      'infra/local/sandbox/agi.mjs': readFileSync(join(root, 'infra/local/sandbox/agi.mjs'), 'utf8'),
      'docs/local.md':
        'Run `node bin/run.ts serve`, `node bin/sim.ts`, `npm run retro` and `agi sim`.\nUse `node bin/run.ts --dir x --watch`; `--dir` and `--nope` are flags.\n',
      'examples/agentgraph/README.md': '`npm run -s check`\n',
    });
    const { status, stderr } = spawnSync('node', [join(dir, 'bin/commands.mjs')], { encoding: 'utf8' });
    expect(status).toBe(1);
    expect(stderr.trim().split('\n')).toEqual([
      'docs/local.md:1: bin/run.ts has no serve command',
      'docs/local.md:1: bin/sim.ts does not exist',
      'docs/local.md:1: bin/run.ts has no sim command',
      'docs/local.md:1: there is no npm script retro',
      'docs/local.md:2: bin/run.ts has no --watch option',
      'docs/local.md:2: no bin file reads --nope',
    ]);
  });
});

describe('refs coverage', () => {
  it('reports an agi flag no docs page names', () => {
    const dir = tmp('refs');
    for (const path of ['bin', 'src', 'docs']) cpSync(join(root, path), join(dir, path), { recursive: true });
    symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'));
    symlinkSync(join(root, 'studio'), join(dir, 'studio'));
    for (const page of readdirSync(join(dir, 'docs')).filter(f => f.endsWith('.md'))) {
      const path = join(dir, 'docs', page);
      writeFileSync(path, readFileSync(path, 'utf8').replaceAll('--parked', ''));
    }
    const { status, stdout } = spawnSync('node', [join(dir, 'bin/refs.mjs'), '--coverage'], { encoding: 'utf8' });
    expect([status, stdout.split('\n').filter(line => line.startsWith('uncited CLI'))]).toEqual([
      1,
      ['uncited CLI flag: --parked (bin/cli.ts)'],
    ]);
  });
});
