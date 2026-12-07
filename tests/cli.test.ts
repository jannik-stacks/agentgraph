import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Schema } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readArgs } from '../bin/cli.ts';
import openList from '../examples/plugins/open-list.ts';
import { verbs } from '../examples/plugins/trackers/folder-cli.ts';
import { PluginFile } from '../src/define.ts';
import { git, tmp } from './kit.ts';
import manifest from '../package.json' with { type: 'json' };

const runTs = join(import.meta.dirname, '..', 'bin', 'run.ts');

afterEach(() => vi.restoreAllMocks());

const quietly = (argv: string[]) => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  return readArgs(argv, '1.2.3', verbs);
};

const listVerbs = (help: string) =>
  ['open', 'say', 'review', 'merge', 'export', 'close'].filter(v => help.includes(`  ${v} `));

describe('agi arguments', () => {
  it.each([
    ['open', 'opens an issue on the folder tracker and drives it until it waits or ends'],
    ['open-list', 'print the open issues, one per line'],
  ])('prints the existing %s plugin help description', async (name, description) => {
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await readArgs([name, '--help'], '1.2.3', { ...verbs, ...openList.cli })).toBe(0);
    expect(
      output.mock.calls
        .map(([text]) => String(text))
        .join('')
        .replace(/\s+/g, ' ')
    ).toContain(description);
  });

  it('accepts description and rejects the old what field in the plugin schema', () => {
    const run = verbs.close!.run;
    expect(Schema.is(PluginFile)({ name: 'example', cli: { hello: { description: 'say hello', run } } })).toBe(true);
    expect(Schema.is(PluginFile)({ name: 'example', cli: { hello: { what: 'say hello', run } } })).toBe(false);
  });

  it.each([
    [['merge', '3'], { verb: 'merge', rest: ['3'], values: { data: undefined } }],
    [['merge', '3', '--data', '/d', '--read-only'], { verb: 'merge', values: { data: '/d', 'read-only': true } }],
    [
      ['--dir', 'g', 'check', 'tests', '--runs', '--issue', '4'],
      {
        verb: 'check',
        rest: ['tests'],
        values: { dir: 'g', runs: true, issue: '4' },
      },
    ],
    [['loop', '--once', '--logs', 'off'], { verb: 'loop', values: { once: true, logs: 'off' } }],
    [['loop'], { verb: 'loop', values: { once: false } }],
    [
      ['studio', '--host', '127.0.0.1', '--port', '5197'],
      { verb: 'studio', values: { host: '127.0.0.1', port: '5197' } },
    ],
    [
      ['export', '3', '--as', 'mine', '--patch', 'p.diff'],
      { verb: 'export', flags: { as: ['mine'], patch: ['p.diff'] } },
    ],
    [
      ['start', 'go', '--issue', '3', '--workflow', 'w', '--step', 's'],
      {
        verb: 'start',
        rest: ['go'],
        values: { issue: '3', workflow: 'w', step: 's' },
      },
    ],
    [['resume', '--parked'], { verb: 'resume', rest: [], values: { parked: true } }],
    [['prune-logs', '--apply'], { verb: 'prune-logs', values: { apply: true } }],
    [
      ['say', '3', 'hi', '--line', 'a.ts:1', '--label', 'x'],
      { verb: 'say', flags: { line: ['a.ts:1'], label: ['x'] } },
    ],
    [
      ['open', 'Fix it', '--label', 'a', '--label', 'b', '--workflow', 'w'],
      {
        verb: 'open',
        rest: ['Fix it'],
        flags: { label: ['a', 'b'], workflow: ['w'] },
      },
    ],
    [['open', 'Fix it'], { verb: 'open', flags: { label: undefined } }],
    [
      ['show', '--provider', 'p', '--harness', 'h', '--model', 'm', '--save', '--base', 'main', '--repo', 'r'],
      {
        verb: 'show',
        values: {
          provider: 'p',
          harness: 'h',
          model: 'm',
          save: true,
          base: 'main',
          repo: 'r',
        },
      },
    ],
    [
      ['open', 'Fix it', '--run-label', 'arm=v2', '--run-label', 'old-'],
      {
        verb: 'open',
        rest: ['Fix it'],
        flags: { 'run-label': ['arm=v2', 'old-'] },
      },
    ],
    [['open', 'Fix it'], { verb: 'open', flags: { 'run-label': undefined } }],
    [['label', 'run-1', 'arm=v2', 'old-'], { verb: 'label', rest: ['run-1', 'arm=v2', 'old-'] }],
    [['label', 'run-1'], { verb: 'label', rest: ['run-1'] }],
    [
      ['import', 'HEAD', 'issue.md', '--from', 'HEAD~1'],
      {
        verb: 'import',
        rest: ['HEAD', 'issue.md'],
        values: { from: 'HEAD~1' },
      },
    ],
    [
      ['import', 'p.diff'],
      {
        verb: 'import',
        rest: ['p.diff'],
        values: { from: undefined },
      },
    ],
    [
      ['--data', 'd1', '--data', 'd2', 'show', '--dir', 'g1', '--dir=g2'],
      { verb: 'show', values: { data: 'd2', dir: 'g2' } },
    ],
    [
      [
        'open',
        'x',
        '--workflow',
        'a',
        '--label',
        'l1',
        '--workflow',
        'b',
        '--label',
        'l2',
        '--run-label',
        'k=1',
        '--run-label',
        'j=2',
      ],
      {
        verb: 'open',
        flags: {
          workflow: ['a', 'b'],
          label: ['l1', 'l2'],
          'run-label': ['k=1', 'j=2'],
        },
      },
    ],
    [['import', 'HEAD', '--from', 'a', '--from', 'b'], { verb: 'import', values: { from: 'b' } }],
    [['say', '1', '--read-only', 'yes'], { verb: 'say', rest: ['1', 'yes'], values: { 'read-only': true } }],
    [
      ['start', '--read-only', 'false', 'Fix it'],
      {
        verb: 'start',
        rest: ['false', 'Fix it'],
        values: { 'read-only': true },
      },
    ],
    [['show', '--read-only', '1'], { verb: 'show', rest: ['1'], values: { 'read-only': true } }],
    [['check'], { verb: 'check', rest: [] }],
    [['check', '--runs', '1'], { verb: 'check', rest: ['1'], values: { runs: true } }],
    [['export', '--save', '0'], { verb: 'export', rest: ['0'], values: { save: true } }],
    [['loop', '--once', '--once'], { verb: 'loop', values: { once: true } }],
    [['say', '1', '--', '--once'], { verb: 'say', rest: ['1', '--once'], values: { 'read-only': false } }],
  ])('reads %j', async (argv, expected) => {
    expect(await quietly(argv)).toMatchObject(expected);
  });

  it.each([
    [['merge', '3', '--once']],
    [['start', 'x', '--parked']],
    [['loop', '--apply']],
    [['studio', '--label', 'x']],
    [['show', '--port', '5197']],
    [['loop', '--host', '127.0.0.1']],
    [['show', '--workflow', 'w']],
    [['status']],
    [['merge', '--nope']],
    [['say', '3', 'hi', '--run-label', 'arm=v2']],
    [['loop', '--tracker', 'a']],
    [['start', 'Fix it', '--label', 'x']],
    [['label', 'run-1', '--run-label', 'arm=v2']],
    [['label', 'run-1', '--from', 'x']],
    [['import', 'HEAD', '--label', 'x']],
    [['loop', '--once=false']],
    [['loop', '--once=true']],
    [['loop', '--no-once']],
    [['show', '--read-only=no']],
    [['--no-read-only', 'show']],
    [['check', '--meta', 'm.json']],
    [['show', '--forge', 'f']],
  ])('refuses %j with exit 2', async argv => {
    expect(await quietly(argv)).toBe(2);
  });

  it('offers plugin verbs only when a listed plugin brings them, and never over an agi verb', async () => {
    expect(await quietly(['merge', '3'])).toMatchObject({ verb: 'merge' });
    vi.restoreAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await readArgs(['merge', '3'], '1.2.3')).toBe(2);
    await expect(readArgs(['show'], '1.2.3', { show: verbs.close! })).rejects.toThrow(
      'a plugin verb show shadows the agi verb'
    );
  });

  it.each([[[]], [['--help']], [['-h']], [['--version']], [['check', '--help']]])(
    'answers %j with exit 0',
    async argv => {
      expect(await quietly(argv)).toBe(0);
    }
  );
});

describe('the agi command', () => {
  const run = (...args: string[]) => {
    const repo = tmp('cli-repo');
    const data = join(tmp('cli-data'), 'root');
    const tracker = join(tmp('cli-tracker'), 'tracker');
    git(repo, 'init', '-q');
    const ran = spawnSync(process.execPath, [runTs, ...args], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        NODE_OPTIONS: '',
        AGENTGRAPH_DATA: data,
        AGENTGRAPH_DIR: '',
      },
    });
    return { ...ran, data, tracker, repo };
  };

  it.each([
    [['merge', '3', '--once'], 'Unrecognized flag: --once'],
    [['open', 'Fix it', '--parked'], 'Unrecognized flag: --parked'],
    [['loop', '--apply'], 'Unrecognized flag: --apply'],
    [['prune-logs', '--label', 'x'], 'Unrecognized flag: --label'],
    [['say', '3', 'hi', '--run-label', 'arm=v2'], 'Unrecognized flag: --run-label'],
    [['import', 'HEAD', '--workflow', 'w'], 'Unrecognized flag: --workflow'],
  ])('refuses %j with exit 2 before it writes anything', (args, message) => {
    const ran = run(...args);
    const again = run(...args, '--data', ran.data);
    const seen = [ran, again].map(r => [
      r.status,
      r.stderr,
      existsSync(r.data),
      existsSync(r.tracker),
      readdirSync(r.repo),
    ]);
    const refused = [2, expect.stringContaining(message), false, false, ['.git']];
    expect(seen).toEqual([refused, refused]);
  });

  it.each([
    ['check', ['--runs', '--issue', '--workflow', '--data'], ['--once', '--label']],
    ['start', ['--workflow', '--issue', '--step', '--dir'], ['--label', '--run-label', '--runs', '--tracker']],
    ['open', ['--workflow', '--label', '--run-label', '--dir'], ['--runs', '--apply', '--from']],
    ['merge', ['--data', '--config'], ['--once', '--workflow', '--run-label', '--tracker']],
    ['label', ['--data', '--config'], ['--run-label', '--workflow', '--meta']],
    ['import', ['--from', '--data'], ['--run-label', '--workflow', '--once', '--meta']],
    ['studio', ['--host', '--port', '--data'], ['--once', '--workflow']],
  ])('prints the flags %s takes', (verb, shown, hidden) => {
    const ran = run(verb, '--help');
    expect(ran.status).toBe(0);
    expect(ran.stdout).toContain(`agi ${verb}`);
    expect([
      shown.filter(flag => !ran.stdout.includes(flag)),
      hidden.filter(flag => ran.stdout.includes(flag)),
    ]).toEqual([[], []]);
  });

  it('loads the --config file over AGENTGRAPH_CONFIG', () => {
    const starter = join(import.meta.dirname, '..', 'examples', 'starter');
    const ran = spawnSync(process.execPath, [runTs, 'check', '--dir', starter, '--config', 'flag.config.ts'], {
      cwd: tmp('cli-config'),
      encoding: 'utf8',
      env: { ...process.env, NODE_OPTIONS: '', AGENTGRAPH_CONFIG: 'env.config.ts', AGENTGRAPH_DATA: tmp('cli-data') },
    });
    expect([ran.stderr.includes('flag.config.ts'), ran.stderr.includes('env.config.ts')]).toEqual([true, false]);
  });

  it('lists the folder verbs in --help only when the plugin list has the folder tracker', () => {
    const listed = run('--help').stdout;
    const unlisted = spawnSync(process.execPath, [runTs, '--help'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        NODE_OPTIONS: '',
        AGENTGRAPH_CONFIG: join(import.meta.dirname, '..', 'agentgraph.config.ts'),
      },
    }).stdout;
    expect([listVerbs(listed), listVerbs(unlisted)]).toEqual([
      ['open', 'say', 'review', 'merge', 'export', 'close'],
      [],
    ]);
  });

  it.each([
    [[], 0, 'agi <subcommand>'],
    [['--version'], 0, manifest.version],
    [['nope'], 2, 'Unknown subcommand'],
  ] as const)('exits %j with %i', (args, code, text) => {
    const ran = run(...args);
    expect([ran.status, ran.stdout + ran.stderr]).toEqual([code, expect.stringContaining(text)]);
  });
});
