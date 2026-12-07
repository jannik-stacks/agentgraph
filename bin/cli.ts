import { Effect, FileSystem, Layer, Path, Stdio, Terminal } from 'effect';
import { Argument, CliConfig, CliError, CliOutput, Command, Flag, GlobalFlag } from 'effect/cli';
import { ChildProcessSpawner } from 'effect/process';

const text = (flag: Flag.Flag<string>) =>
  flag.pipe(
    Flag.atLeast(0),
    Flag.map(values => values.at(-1))
  );
const many = (flag: Flag.Flag<string>) =>
  flag.pipe(
    Flag.atLeast(0),
    Flag.map(values => (values.length ? [...values] : undefined))
  );
const presence = new Set<string>();
const flag = (name: string) => {
  presence.add(`--${name}`);
  return Flag.Boolean(name).pipe(Flag.withoutNegation, Flag.withDefault(false));
};
const shared = {
  data: text(Flag.String('data')),
  instance: many(Flag.String('instance')),
  repo: text(Flag.String('repo')),
  base: text(Flag.String('base')),
  dir: text(Flag.String('dir')),
  config: text(Flag.String('config').pipe(Flag.withDescription('<file>'))),
  runner: text(Flag.String('runner').pipe(Flag.withDescription('<name>'))),
  logs: text(Flag.String('logs').pipe(Flag.withDescription('all|failed|off'))),
  'read-only': flag('read-only'),
  provider: text(Flag.String('provider')),
  save: flag('save'),
  harness: text(Flag.String('harness')),
  model: text(Flag.String('model')),
};
const own = {
  host: text(Flag.String('host')),
  port: text(Flag.String('port')),
  workflow: text(Flag.String('workflow')),
  step: text(Flag.String('step')),
  issue: text(Flag.String('issue')),
  from: text(Flag.String('from').pipe(Flag.withDescription('<commit>'))),
  once: flag('once'),
  detach: flag('detach'),
  force: flag('force'),
  parallel: text(Flag.String('parallel').pipe(Flag.withDescription('<n>'))),
  apply: flag('apply'),
  runs: flag('runs'),
  parked: flag('parked'),
};
const table: [verb: string, args: string | undefined, flags: (keyof typeof own)[], what: string][] = [
  ['start', 'text', ['workflow', 'issue', 'step'], 'starts --workflow, optionally on --issue n, asked the text'],
  ['label', 'run|<store>/<run> key=value|key-', [], 'sets or removes labels on a run and prints them'],
  [
    'loop',
    'stop|restart',
    ['once', 'parallel', 'detach', 'force'],
    'drives every open issue of one or more instances, again every AGENTGRAPH_EVERY minutes; loop stop stops the loops and waits until they let go (--force ends them now); loop restart stops them, then starts one in the background',
  ],
  ['move', 'run pass|back why', [], 'explicitly passes or returns a human wait step'],
  ['stop', 'run|n why', [], 'stops a run, or the live run on issue n'],
  ['cancel', 'n', [], 'cancels the session of the running run on issue n; the run then waits for an answer'],
  ['restart', 'n step', [], 'stops the run on issue n and starts its workflow again, at the step when given'],
  ['answer', 'run|n text', [], 'answers the run on issue n, or starts one when none is live'],
  ['show', 'run|n|graph', [], 'what needs you and every issue, one issue in full, or the graph'],
  ['check', 'check', ['runs', 'issue', 'workflow'], 'validates the graph, or runs checks again on ended runs'],
  ['resume', 'run', ['parked'], 'resumes runs parked by engine errors'],
  ['archive', 'run', [], 'archives an ended run and starts the on: archived workflows on its issue'],
  ['unarchive', 'run', [], 'unarchives a run'],
  ['studio', undefined, ['host', 'port'], 'starts the studio for this repo and prints its URL'],
  ['prune-logs', undefined, ['apply'], 'counts the check logs no run names, or deletes them'],
  ['import', 'commit|patch issue-file', ['from'], 'records a change as an ended run, for check --runs'],
];

type Values = {
  [K in keyof typeof shared | keyof typeof own]: (typeof shared & typeof own)[K] extends Flag.Flag<infer A>
    ? A | undefined
    : never;
};
const cli = Layer.mergeAll(
  CliConfig.layer({ builtIns: [GlobalFlag.Help, GlobalFlag.Version] }),
  CliOutput.layer({
    ...CliOutput.defaultFormatter(),
    formatVersion: (_name, version) => version,
  }),
  FileSystem.layerNoop({}),
  Path.layer,
  Stdio.layerTest({}),
  Layer.succeed(
    Terminal.Terminal,
    Terminal.make({
      columns: Effect.succeed(process.stdout.columns ?? 80),
      rows: Effect.succeed(process.stdout.rows ?? 24),
      readInput: Effect.die('no input'),
      readLine: Effect.die('no input'),
      display: out => Effect.sync(() => void process.stdout.write(out)),
    })
  ),
  Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() => Effect.die('no processes'))
  )
);

const asPresence = (argv: string[]) => {
  const end = argv.includes('--') ? argv.indexOf('--') : argv.length;
  const valued = argv
    .slice(0, end)
    .map(arg => arg.replace(/=.*/s, ''))
    .find((name, i) => name !== argv[i] && presence.has(name));
  if (valued) return `${valued} takes no value`;
  return argv.map((arg, i) => (i < end && presence.has(arg) ? `${arg}=true` : arg));
};

export const readArgs = async (
  argv: string[],
  version: string,
  verbs: Record<string, { args?: string; flags?: readonly string[]; description: string }> = {}
) => {
  const args = asPresence(argv);
  if (typeof args === 'string') {
    console.error(args);
    return 2;
  }
  let parsed: { verb: string; values: Values; rest: string[]; flags: Record<string, string[] | undefined> } | undefined;
  const agi = Command.make('agi').pipe(
    Command.withSharedFlags(shared),
    Command.withDescription('drives issues through an agent graph')
  );
  const commands = table.map(([name, args, flags, what]) =>
    Command.make(
      name,
      {
        ...Object.fromEntries(flags.map(flag => [flag, own[flag]])),
        ...(args && { rest: Argument.String(args).pipe(Argument.variadic()) }),
      },
      input =>
        Effect.map(agi, top => {
          const { rest = [], ...values } = input as Values & {
            rest?: string[];
          };
          parsed = {
            verb: name,
            values: { ...top, ...values },
            rest: [...rest],
            flags: {},
          };
        })
    ).pipe(Command.withDescription(what))
  );
  const taken = table.find(([name]) => Object.hasOwn(verbs, name));
  if (taken) throw new Error(`a plugin verb ${taken[0]} shadows the agi verb`);
  const added = Object.entries(verbs).map(([name, verb]) =>
    Command.make(
      name,
      {
        ...Object.fromEntries((verb.flags ?? []).map(flag => [flag, many(Flag.String(flag))])),
        ...(verb.args && { rest: Argument.String(verb.args).pipe(Argument.variadic()) }),
      },
      input =>
        Effect.map(agi, top => {
          const { rest = [], ...flags } = input as { rest?: string[] } & Record<string, string[] | undefined>;
          parsed = { verb: name, values: top as Values, rest: [...rest], flags };
        })
    ).pipe(Command.withDescription(verb.description))
  );
  const run = Command.runWith(agi.pipe(Command.withSubcommands([...commands, ...added])), {
    version,
  });
  return Effect.runPromise(run(args.length ? args : ['--help']).pipe(Effect.provide(cli))).then(
    () => parsed ?? 0,
    (e: unknown) => {
      if (!(e instanceof CliError.ShowHelp)) console.error(e instanceof Error ? e.message : e);
      return e instanceof CliError.ShowHelp && !e.errors.length ? 0 : 2;
    }
  );
};
