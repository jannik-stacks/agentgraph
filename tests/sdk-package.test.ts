import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';

it('builds and runs a plugin and runner from the packed public entrypoints outside the repository', () => {
  const root = resolve(import.meta.dirname, '..');
  const temp = mkdtempSync(join(tmpdir(), 'agentgraph-sdk-'));
  const stage = join(temp, 'stage');
  const consumer = join(temp, 'consumer');
  const env = { ...process.env, NODE_OPTIONS: '', npm_config_cache: join(temp, 'npm-cache') };
  const run = (file: string, args: string[], cwd = root) =>
    execFileSync(file, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    mkdirSync(stage);
    cpSync(join(root, 'package.json'), join(stage, 'package.json'));
    cpSync(join(root, 'examples/starter'), join(stage, 'examples/starter'), { recursive: true });
    cpSync(join(root, 'infra'), join(stage, 'infra'), { recursive: true });
    const build = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts.build as string;
    for (const command of build.split(' && ')) {
      const args = command.split(' ');
      run(process.execPath, [
        join(root, 'node_modules/tsdown/dist/run.mjs'),
        ...args.slice(1),
        '--out-dir',
        join(stage, 'dist'),
      ]);
    }
    const packed = JSON.parse(run('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', temp], stage));
    const modules = join(consumer, 'node_modules');
    mkdirSync(join(modules, '@jannik-stacks/agi'), { recursive: true });
    run('tar', [
      '-xzf',
      join(temp, packed[0].filename),
      '--strip-components=1',
      '-C',
      join(modules, '@jannik-stacks/agi'),
    ]);
    for (const name of ['effect', 'jose', 'yaml', '@modelcontextprotocol', '@types'])
      symlinkSync(join(root, 'node_modules', name), join(modules, name), 'dir');
    writeFileSync(join(consumer, 'package.json'), '{"type":"module"}\n');
    const examples = join(root, 'examples/plugins');
    const imports = readdirSync(examples, { recursive: true, encoding: 'utf8' })
      .filter(path => path.endsWith('.ts'))
      .flatMap(path =>
        Array.from(
          readFileSync(join(examples, path), 'utf8').matchAll(
            /^import\s+(?:type\s+)?(?:\{[^}]*\}|\*\s+as\s+\w+|\w+)\s+from\s+['"]@jannik-stacks\/agi(?:\/[^'"]*)?['"];?/gm
          ),
          match => match[0]
        )
      );
    expect(imports.length).toBeGreaterThan(0);
    const exampleFiles = imports.map((line, index) => {
      const path = `example-${index}.ts`;
      writeFileSync(join(consumer, path), line);
      return path;
    });
    writeFileSync(
      join(consumer, 'consumer.ts'),
      `
import { Effect, Schema, Stream } from 'effect';
import { definePlugin, ListRunRecords, ReadRunFacts, RunCommand, type PageHost } from '@jannik-stacks/agi/plugins';
import { type SandboxRunner, type RunnerHost, SandboxError } from '@jannik-stacks/agi/runners';
import { folder, makeSubjectHandlers } from '@jannik-stacks/agi/trackers';
import { engine, ListRunRecords as RootListRunRecords, ReadRunFacts as RootReadRunFacts } from '@jannik-stacks/agi';
const readPageRun = ({ call }: Pick<PageHost, 'call'>) => call(engine.readRun, { id: 'r1' });
const readPageFacts = async ({ call }: Pick<PageHost, 'call'>) => {
  const runs = await call(ListRunRecords, {});
  return call(ReadRunFacts, { id: runs[0]!.id });
};
const runner: SandboxRunner = { open: () => Effect.succeed({ lines: () => Stream.make('hello', { code: 0 }) }) };
const plugin = definePlugin({
  name: 'consumer', runner: (_host: RunnerHost) => Effect.succeed(runner),
  tools: { read: {
    description: 'Read the run identity', input: Schema.Struct({ text: Schema.String }),
    run: async (_input, { run }) => {
      const { subject, ...plain } = run;
      const independent: typeof run = plain;
      return subject?.id ?? independent.id;
    },
  } },
});
const opened = await Effect.runPromise(Effect.scoped(runner.open({ dir: '.', input: '.' })));
const lines = await Effect.runPromise(Effect.scoped(Stream.runCollect(opened.lines({ cmd: 'unused', args: [], dir: '.', env: {}, network: 'none', minutes: 1 }))));
console.log(JSON.stringify([plugin.name, [...lines], typeof RunCommand, typeof SandboxError, typeof folder, typeof makeSubjectHandlers, typeof engine, typeof readPageRun, typeof readPageFacts, typeof RootListRunRecords, typeof RootReadRunFacts]));
`
    );
    execFileSync(
      process.execPath,
      [
        join(root, 'node_modules/typescript/bin/tsc'),
        '--target',
        'es2025',
        '--module',
        'nodenext',
        '--moduleResolution',
        'nodenext',
        '--strict',
        '--types',
        'node',
        '--outDir',
        'out',
        'consumer.ts',
        ...exampleFiles,
      ],
      { cwd: consumer, env, stdio: 'inherit' }
    );
    expect(JSON.parse(run(process.execPath, ['out/consumer.js'], consumer))).toEqual([
      'consumer',
      ['hello', { code: 0 }],
      'function',
      'function',
      'function',
      'function',
      'object',
      'function',
      'function',
      'function',
      'function',
    ]);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
