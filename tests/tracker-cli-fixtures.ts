import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect, Layer } from 'effect';
import type { Rpc } from 'effect/rpc';
import { afterEach } from 'vitest';
import {
  findSubjects,
  readSubject,
  runSubjectRequest,
  SubjectClose,
  type Subjects,
  readSubjectEvents,
  writeSubject,
} from '../src/subjects.ts';
import { mergePull as mergeEnginePull, PullExport, PullReview, runPullRequest } from '../src/plugins/pulls.ts';
import { folder, writeComment, writeIssueFile, makeFolderLayer } from '../examples/plugins/trackers/folder.ts';
import type { Instance } from '../src/settings.ts';
import { formatIssueList, formatIssueTimeline } from '../bin/status.ts';
import { type Instruction } from '../src/run/instruction.ts';
import { fileStore } from '../src/store.ts';
import { start as main } from '../src/main.ts';
import { Sandbox } from '../src/sandbox.ts';
import type { Settings } from '../src/services.ts';
import { hostSandbox } from './doubles/sandbox.ts';
import { replaySession } from './doubles/session.ts';
import { harnesses, loadShippedGraph, seeded, readTestSetup, makeCallLayer, markCall } from './fixtures.ts';
import { readPlugins } from '../src/plugin.ts';
import { pickTriggerSettings } from '../src/run/events.ts';
import { makeWatchHost } from '../src/run/watch.ts';
import { git, issuePath } from './kit.ts';
import { type SessionEvent, SandboxError, type TrackerError } from '../src/types.ts';

const sandboxGraph = join(import.meta.dirname, '..', 'examples', 'sandbox');

export const takeFolderStarts = async (
  dir: string,
  data: string,
  setup: Parameters<typeof main>[0]['setup'],
  services: Parameters<typeof main>[1]
) => {
  const loaded = await Effect.runPromise(loadShippedGraph(sandboxGraph, harnesses));
  const { instancesChanged } = await readPlugins([folder()]);
  const watching = makeWatchHost();
  await watching.serve({
    name: 'seed',
    repo: 'acme/app',
    every: Infinity,
    dir,
    data,
    graph: loaded,
    tracker: 'folder',
    instancesChanged: { folder: more => instancesChanged.folder!({ data, env: {}, ...more }) },
    readEvents: since =>
      Effect.runPromise(
        readSubjectEvents(since, pickTriggerSettings(loaded)).pipe(Effect.provide(makeFolderLayer(dir)))
      ),
    drive: instruction => main({ graph: sandboxGraph, issue: 'all', data, instruction, queue: true, setup }, services),
    lap: () => {},
    sweep: () => {},
  });
  await watching.stop();
};

const runOn = <A>(i: Pick<Instance, 'tracker' | 'owner'>, effect: Effect.Effect<A, TrackerError, Subjects>) =>
  Effect.runPromise(effect.pipe(Effect.provide(makeFolderLayer(i.tracker, i.owner))));

const writePullEvent = (
  i: Pick<Instance, 'tracker' | 'owner' | 'data'>,
  n: number,
  review: Pick<Rpc.Payload<typeof PullReview>, 'kind' | 'comment'>
) => runOn(i, runPullRequest(PullReview, i.data, n, review));

export const writeClosed = (dir: string, as: string, n: number) =>
  runOn({ tracker: dir, owner: as }, runSubjectRequest(SubjectClose, n, {}));

export const mergePull = (i: Pick<Instance, 'tracker' | 'owner' | 'data'>, n: number) =>
  runOn(i, mergeEnginePull(i.data, n));

export const writePullToRepo = (
  i: Instance,
  n: number,
  to: Pick<Rpc.Payload<typeof PullExport>, 'as' | 'patch' | 'auto'> = {}
) => runOn(i, runPullRequest(PullExport, i.data, n, { checkout: i.checkout, ...to }));

export const writeLineComment = (
  i: Pick<Instance, 'tracker' | 'owner' | 'data'>,
  n: number,
  body: string,
  line: string
) => {
  const [, path = '', at] = /^(.+):(\d+)$/.exec(line) ?? [];
  return writePullEvent(i, n, { kind: 'comment', comment: { body, path, line: Number(at) } });
};

export const writeReview = (
  i: Pick<Instance, 'tracker' | 'owner' | 'data'>,
  n: number,
  verdict: 'approved' | 'changes_requested',
  text: string
) => writePullEvent(i, n, { kind: verdict, comment: { body: text } });

export const writeLabels = (dir: string, as: string, n: number, add: string[]) =>
  Effect.runPromise(writeSubject(n, { kind: 'label', add, remove: [] }).pipe(Effect.provide(makeFolderLayer(dir, as))));

export const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  delete process.env.AGENTGRAPH_TRACKER_DIR;
  delete process.env.AGENTGRAPH_PROXY_KEYS;
  delete process.env.AGENTGRAPH_TRUST;
});

export const makeTrackerWorld = () => {
  const { root, seed } = seeded('tracker-cli', {
    'package.json': JSON.stringify({ scripts: { test: '! grep -q TODO hello.txt' } }),
  });
  dirs.push(root);
  git(seed, 'config', 'user.name', 'morgan');
  const data = join(root, 'instances', 'seed', 'data');
  const dir = join(root, 'tracker');
  const as = 'morgan';
  const tracker = async (verb: string, ...args: string[]): Promise<string> => {
    const flag = (name: string) => {
      const at = args.indexOf(`--${name}`);
      return at < 0 ? undefined : args.splice(at, 2)[1];
    };
    const n = Number(args[0]);
    switch (verb) {
      case 'init':
        git(root, 'init', '-q', '--bare', '-b', 'main', join(dir, 'origin.git'));
        git(seed, 'push', '-q', join(dir, 'origin.git'), `${flag('at') ?? 'main'}:refs/heads/main`);
        return '';
      case 'issue': {
        const body = flag('body');
        const label = flag('label');
        const text = body ? readFileSync(body, 'utf8').trim() : '';
        return `#${await writeIssueFile(dir, { title: args[0]!, author: as, labels: label ? [label] : [] }, text)}`;
      }
      case 'label':
        await Effect.runPromise(
          writeSubject(n, { kind: 'label', add: [args[1]!] }).pipe(Effect.provide(makeFolderLayer(dir, as)))
        );
        return '';
      case 'comment': {
        const line = flag('line');
        const body = args.slice(1).join(' ');
        await (line
          ? writeLineComment({ tracker: dir, owner: as, data }, n, body, line)
          : writeComment(dir, as, n, body));
        const events = issuePath(dir, n, 'events.jsonl');
        const lines = readFileSync(events, 'utf8').split('\n').filter(Boolean);
        writeFileSync(events, lines.map(l => `${JSON.stringify(markCall(JSON.parse(l)))}\n`).join(''));
        return '';
      }
      case 'review':
        await writeReview(
          { tracker: dir, owner: as, data },
          n,
          args[1] === 'approve' ? 'approved' : 'changes_requested',
          args.slice(2).join(' ')
        );
        return '';
      case 'close':
        await writeClosed(dir, as, n);
        return '';
      case 'merge': {
        const pull = await mergePull({ tracker: dir, owner: as, data }, n);
        return `${pull.base} at ${pull.head}`;
      }
      case 'show': {
        const layer = makeFolderLayer(dir);
        if (!args[0]) return formatIssueList(await Effect.runPromise(findSubjects().pipe(Effect.provide(layer))));
        const diff = issuePath(dir, n, 'diff.patch');
        return formatIssueTimeline(
          await Effect.runPromise(readSubject(n).pipe(Effect.provide(layer))),
          existsSync(diff) ? readFileSync(diff, 'utf8') : ''
        ).trim();
      }
    }
    throw new Error(`no tracker verb ${verb}`);
  };
  Object.assign(process.env, { AGENTGRAPH_TRACKER_DIR: dir, AGENTGRAPH_PROXY_KEYS: 'implementor=k1,reviewer=k2' });
  const seen: Settings[] = [];
  const run = async (
    turns: SessionEvent[][],
    issue: number | 'all' = 'all',
    instruction?: Instruction,
    failures = 0,
    marked?: true
  ) => {
    let left = failures;
    const services = (s: Settings) => {
      seen.push(s);
      const { trackerDir } = s;
      return Layer.mergeAll(
        makeCallLayer(trackerDir),
        fileStore(s.data),
        Layer.effect(
          Sandbox,
          Effect.map(Sandbox, sandbox => ({
            ...sandbox,
            checkout: (...args) =>
              Effect.suspend(() =>
                left-- > 0
                  ? Effect.fail(new SandboxError({ reason: 'infra', detail: 'no commit for main' }))
                  : sandbox.checkout(...args)
              ),
          }))
        ).pipe(Layer.provide(hostSandbox(join(trackerDir, 'origin.git')))),
        replaySession(turns)
      );
    };
    const setup = await readTestSetup();
    await takeFolderStarts(dir, data, setup, services);
    return main(
      { graph: sandboxGraph, issue, data, ...(instruction && { instruction }), ...(marked && { marked }), setup },
      services
    );
  };
  return { root, seed, dir, data, origin: join(dir, 'origin.git'), tracker, run, seen };
};
