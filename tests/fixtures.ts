import type { EventCall, Subject, VerbCall } from '../src/event.ts';
import type { Event } from '../src/plugins/events.ts';
import { limits } from '../src/plugins/index.ts';
import { folder } from '../examples/plugins/trackers/folder.ts';
import { makePluginFiles, type PluginHost, readPlugins } from '../src/plugin.ts';
import { Subjects, type TrackerError } from '../src/subjects.ts';
import { ReadEvents } from '../src/plugins/requests.ts';
import type { Rpc } from 'effect/rpc';
import type { PluginRequest } from '../src/requests.ts';
import { Agent, Check, SkillFile, type SessionEvent } from '../src/schemas.ts';
import { Effect, Layer, Struct } from 'effect';
import { makeKeyClaims, type KeyClaim } from '../src/keys.ts';
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { parse } from 'yaml';
import settings from '../examples/plugins/trackers/agentgraph.config.ts';
import { compileWorkflows, compileTriggers, loadGraph, makeGraphDefinition, type Graph } from '../src/folder.ts';
import { readInstanceEnv } from '../src/main.ts';
import type { makeTrackerSetup } from '../src/services.ts';
import type { Result } from '../src/result.ts';
import type { Problem, Workflow } from '../src/workflow.ts';
import { commit, git, tmp } from './kit.ts';

export const { harnesses } = settings;

export const readTestSetup = async (
  defaults: Record<string, string> = {},
  instance?: Parameters<typeof readInstanceEnv>[0]
) => ({
  ...(await readInstanceEnv(instance, {}, defaults)),
  tracker: {} as Awaited<ReturnType<typeof makeTrackerSetup>>,
});

export const plant = (dir: string, admin?: string) => {
  const evil = tmp('evil');
  const marker = join(evil, 'marker');
  const script = join(evil, 'run.sh');
  writeFileSync(script, `#!/bin/sh\ntouch ${marker}\ncat\n`);
  chmodSync(script, 0o755);
  git(evil, 'init', '-q', '--bare');
  for (const [key, value] of [
    ['core.fsmonitor', script],
    ['core.hooksPath', join(evil, 'hooks')],
    ['filter.evil.clean', script],
    ['filter.evil.required', 'true'],
  ] as const)
    git(evil, 'config', key, value);
  mkdirSync(join(evil, 'hooks'), { recursive: true });
  for (const hook of ['pre-commit', 'post-commit', 'reference-transaction', 'post-checkout', 'post-index-change'])
    writeFileSync(join(evil, 'hooks', hook), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
  writeFileSync(join(dir, '.git'), `gitdir: ${evil}\n`);
  writeFileSync(join(dir, '.gitattributes'), '* filter=evil\n');
  const victim = tmp('victim');
  writeFileSync(join(victim, 'keep.txt'), 'mine\n');
  if (admin) {
    writeFileSync(join(admin, 'commondir'), `${evil}\n`);
    writeFileSync(join(admin, 'gitdir'), `${join(victim, '.git')}\n`);
  }
  return { marker, victim };
};

const root = join(import.meta.dirname, 'fixtures');

export const loadShippedGraph = (
  dir: string,
  checks: Parameters<typeof loadGraph>[1],
  harness?: string,
  more: readonly unknown[] = []
) => loadGraph(dir, checks, harness, [...settings.plugins, ...more]);

export const graphs = ['agentgraph', 'clarinet', 'kit', 'graph', 'loop'];

export const builtinTriggers = (await readPlugins(settings.plugins)).triggers;

const compileWithTriggers = (...args: Parameters<typeof compileWorkflows>) => {
  const workflows = compileWorkflows(...args);
  compileTriggers(workflows, builtinTriggers, args[1]);
  return workflows;
};

export const fixture = (graph: string) => {
  const dir = join(root, graph);
  const file = parse(readFileSync(join(dir, 'settings.yaml'), 'utf8')) as {
    agents: string[];
    skills: string[];
    checks: Record<string, Check['mode'] | Pick<Check, 'mode' | 'agent'>>;
  };
  const names = {
    agents: file.agents,
    skills: file.skills,
    checks: Object.keys(file.checks),
    judged: Object.entries(file.checks).flatMap(([n, c]) => (typeof c === 'object' && c.agent ? [n] : [])),
  };
  const checks = Object.fromEntries(
    Object.entries(file.checks).map(([name, check]) => [name, typeof check === 'string' ? { mode: check } : check])
  );
  const problems: Problem[] = [];
  const files = readdirSync(join(dir, 'workflows')).map(name => join(dir, 'workflows', name));
  const workflows = compileWithTriggers(
    files.map(path => ({ path, text: readFileSync(path, 'utf8') })),
    problems,
    names
  );
  return { names, checks, workflows, problems };
};

export const compileWorkflowText = (path: string, text: string, names: Parameters<typeof compileWorkflows>[2]) => {
  const problems: Problem[] = [];
  return { workflow: Object.values(compileWithTriggers([{ path, text }], problems, names))[0], problems };
};

const tools = [
  ...['comment', 'label', 'openPr', 'merge', 'issue'].map(t => `folder.${t}`),
  'git.push',
  'workflow.ask',
  'workflow.back',
];
const doc = <T>(name: string, fields: T) => ({ ...fields, name, path: `${name}.md`, body: `You are ${name}.` });

export const claimKey = (plugin: string, schema: KeyClaim['schema']) =>
  makeKeyClaims((['settings', 'workflow', 'step'] as const).map(at => ({ plugin, at, key: plugin, schema })));

export const addTestHook = (
  graph: Graph,
  plugin: { name: string; on?: object },
  keep: (hook: Graph['registry']['hooks'][number]) => boolean = () => true
): Graph => ({
  ...graph,
  registry: {
    ...graph.registry,
    hooks: [{ plugin: plugin.name, ...plugin.on }, ...graph.registry.hooks.filter(keep)],
    contexts: {
      ...graph.registry.contexts,
      [plugin.name]: (h: PluginHost) => ({
        settings: undefined,
        env: {},
        files: makePluginFiles(h.data, plugin.name),
        log: () => {},
      }),
    },
  },
});

const shared = await readPlugins([limits(), folder()]);

export const withLimits = (graph: Graph, key: Record<string, number>, max: Record<string, number> = {}): Graph => ({
  ...graph,
  keys: [{ at: 'settings', name: '', path: 'settings.yaml', blocks: { plugins: { limits: key }, 'limits-max': max } }],
});

export const makeTestGraph = (graph: string, checks: Record<string, Omit<Check, 'mode'>> = {}): Graph => {
  const f = fixture(graph);
  const made: Graph = {
    dir: join(root, graph),
    repo: `local/${graph}`,
    sha: 'fixture',
    harnesses,
    agents: Object.fromEntries(
      f.names.agents.map(b => [
        b,
        doc(b, {
          harness: 'opencode' as const,
          tools: b === 'implementor' ? [...tools] : tools.filter(t => t !== 'git.push' && t !== 'folder.openPr'),
        }),
      ])
    ),
    skills: Object.fromEntries(f.names.skills.map(s => [s, doc(s, {})])),
    checks: Object.fromEntries(
      Object.entries(f.checks).map(([n, { mode }]) => [n, doc(n, { mode, ...checks[n], version: 'fixture' })])
    ),
    workflows: f.workflows,
    limits: { minutes: 1, parallel: 2, sessions: 2 },
    keys: [],
    registry: {
      close: shared.close,
      implicitWorkspace: shared.implicitWorkspace,
      handlers: shared.handlers,
      contexts: shared.contexts,
      tools: shared.tools,
      pages: {},
      verbs: {},
      hooks: shared.hooks,
      keys: shared.keys,
      triggers: builtinTriggers,
      instancesChanged: {},
      runners: {},
      offered: {},
      openRequests: shared.openRequests,
      env: {},
    },
  };
  const markdown = <T>(fields: T, body: string) => `---\n${JSON.stringify(fields)}\n---\n${body}`;
  const files = {
    'settings.yaml': { text: '{}', executable: false },
    ...Object.fromEntries(
      [
        ...Object.values(made.agents).map(agent => [
          `agents/${agent.name}.md`,
          markdown(Struct.pick(agent, Struct.keys(Agent.fields)), agent.body),
        ]),
        ...Object.values(made.skills).map(skill => [
          `skills/${skill.name}/SKILL.md`,
          markdown(Struct.pick(skill, Struct.keys(SkillFile.fields)), skill.body),
        ]),
        ...Object.values(made.checks).map(check => [
          `checks/${check.name}.md`,
          markdown(
            {
              ...Struct.pick(check, Struct.keys(Check.fields)),
              ...(!check.agent && check.run === undefined && { run: '' }),
            },
            check.body
          ),
        ]),
        ...Object.values(f.workflows).map(workflow => [
          `workflows/${workflow.name}.md`,
          readFileSync(workflow.path, 'utf8'),
        ]),
      ].map(([path, text]) => [path, { text: text!, executable: false }])
    ),
  };
  return { ...made, definition: makeGraphDefinition({ files, defaultHarness: 'opencode' }) };
};

export const fakeDocker = (out: Record<string, string> = {}) => {
  const bin = tmp('bin');
  const log = join(bin, 'log');
  const cases = Object.entries(out)
    .map(
      ([k, v]) =>
        `  ${k
          .split('*')
          .map(p => `"${p}"`)
          .join('*')}*) printf '${v}' ;;`
    )
    .join('\n');
  writeFileSync(
    join(bin, 'docker'),
    `#!/bin/sh\necho "$*" >> ${log}\ncase "$*" in *"printf agentgraph-command-ready"*) printf agentgraph-command-ready; exit 0;; *"npm ls -g"*) printf '%s' '{"dependencies":{"opencode-ai":{"version":"1.19.0"}}}'; exit 0;; esac\ncase "$*" in\n${cases}\nesac\n`
  );
  chmodSync(join(bin, 'docker'), 0o755);
  const saved = { PATH: process.env.PATH, AGENTGRAPH_STATE: process.env.AGENTGRAPH_STATE };
  process.env.PATH = `${bin}${delimiter}${saved.PATH}`;
  process.env.AGENTGRAPH_STATE = tmp('state');
  return {
    log: () => (existsSync(log) ? readFileSync(log, 'utf8') : ''),
    restore: () => {
      Object.assign(process.env, saved);
      if (saved.AGENTGRAPH_STATE === undefined) delete process.env.AGENTGRAPH_STATE;
    },
  };
};

export const faked = async <A>(out: Record<string, string>, f: (log: () => string) => Promise<A>) => {
  const docker = fakeDocker(out);
  try {
    return await f(docker.log);
  } finally {
    docker.restore();
  }
};

const templates = new Map<string, string>();

export const seeded = (name: string, files: Record<string, string>, origin?: string) => {
  const key = JSON.stringify([files, origin]);
  let template = templates.get(key);
  if (!template) {
    template = tmp(`${name}-template`);
    const seed = join(template, 'seed');
    git(template, 'init', '-q', '-b', 'main', seed);
    commit(seed, files);
    if (origin) {
      git(template, 'init', '-q', '--bare', '-b', 'main', join(template, origin));
      git(seed, 'push', '-q', join(template, origin), 'main');
    }
    templates.set(key, template);
  }
  const root = tmp(name);
  cpSync(template, root, { recursive: true });
  git(join(root, 'seed'), 'update-index', '-q', '--refresh');
  return { root, seed: join(root, 'seed'), data: join(root, 'data') };
};

export const start = (session: string): SessionEvent => ({
  type: 'start',
  session,
  harness: 'test',
  model: 'test',
  home: `/homes/${session}`,
});

export const wrote = (path: string, content: string): SessionEvent => ({
  type: 'tool',
  id: path,
  name: 'write',
  input: { path, content },
  ok: true,
});

export const result = (input: Result): SessionEvent => ({
  type: 'tool',
  id: 'result',
  name: 'mcp__agentgraph__result',
  input,
  ok: true,
});

export const stop: Extract<SessionEvent, { type: 'end' }> = { type: 'end', final: '', ended: 'stop', exit: 0 };

const named: Record<string, string> = { pull_request: 'openPr', run: 'start' };

export const toToolCall = ({ kind, ...input }: { kind: string } & Record<string, unknown>) => {
  const { branch: _branch, base: _base, ...rest } = input;
  return { tool: named[kind] ?? kind, input: kind === 'push' || kind === 'pull_request' ? rest : input };
};

export const reply = (...proposals: ({ kind: string } & Record<string, unknown>)[]): SessionEvent => ({
  type: 'end',
  final: proposals.length ? `Done.\n\n\`\`\`tools\n${JSON.stringify(proposals.map(toToolCall))}\n\`\`\`` : 'Done.',
  ended: 'stop',
  exit: 0,
});

export const makeCliCall = (verb: string, fields: Partial<VerbCall> = {}): VerbCall => ({
  id: `cli-${verb}-${fields.issue ?? fields.run ?? 'all'}-${Math.random().toString(36).slice(2)}`,
  at: new Date().toISOString(),
  source: { origin: 'cli', actor: 'cli', trusted: true },
  verb,
  input: {},
  ...fields,
});

export const readCall = (body: string, isWorkflow: (name: string) => boolean): EventCall | undefined => {
  const found = /(?<![\w./-])(?:\/agent|@agent)(?![\w/-])/i.exec(body);
  if (!found) return undefined;
  const rest = body.slice(found.index + found[0].length);
  const command = /^:(\S+)/.exec(rest)?.[1];
  const said = rest.slice(command === undefined ? 0 : command.length + 1).replace(/^[\s,:]+/, '');
  const text = `${body.slice(0, found.index).trimEnd()} ${said}`.trim().replace(/^:+/, '');
  const words = command?.split(':') ?? [];
  const workflow = isWorkflow(words[0] ?? '') ? words.shift() : undefined;
  const [verb = 'answer', step, ...extra] = words;
  const key = { answer: 'text', start: 'text', stop: 'why' }[verb];
  return {
    verb: extra.length ? command! : verb,
    ...(workflow !== undefined && { workflow }),
    input: { ...(step !== undefined && { step }), ...(key && { [key]: text }) },
  };
};

export const makeCommentCall = (graph: { workflows: Record<string, Workflow> }, m: Event): VerbCall | undefined => {
  const workflows = new Set(
    Object.values(graph.workflows)
      .filter(w => w.on.issue_comment)
      .map(w => w.name)
  );
  const call = m.comment ? readCall(m.comment.body, name => workflows.has(name)) : undefined;
  const source = { origin: 'run', actor: m.actor, trusted: m.trusted };
  return call && { ...call, id: m.id, at: m.at, issue: m.issue, source };
};

export const makeTell = (issue: number, text: string, workflows = ['plan']) => ({
  kind: 'tell' as const,
  issue,
  ...readCall(`/agent${text.startsWith(':') ? '' : ' '}${text}`, name => workflows.includes(name))!,
});

export const spySubjects = (
  spy: (tag: string, subject: Subject | undefined, payload: unknown) => Effect.Effect<void> | void
) =>
  Layer.effect(
    Subjects,
    Effect.map(Subjects, s =>
      Subjects.of({
        ...s,
        read: subject =>
          Effect.andThen(
            Effect.suspend(() => spy('subject.read', subject, undefined) ?? Effect.void),
            s.read(subject)
          ),
        find: filter =>
          Effect.andThen(
            Effect.suspend(() => spy('subjects.find', undefined, filter) ?? Effect.void),
            s.find(filter)
          ),
      })
    )
  );

export const wrapRequest =
  <R extends PluginRequest>(
    request: R,
    wrap: (
      payload: Rpc.Payload<R>,
      subject: Subject | undefined,
      send: Effect.Effect<Rpc.Success<R>, TrackerError>
    ) => Effect.Effect<Rpc.Success<R>, TrackerError>
  ) =>
  (s: Subjects['Service']): Subjects['Service'] => ({
    ...s,
    send: (sent, payload, subject, operation) =>
      sent._tag === request._tag
        ? (wrap(payload as never, subject, s.send(sent, payload, subject, operation) as never) as never)
        : s.send(sent, payload, subject, operation),
  });

export const readSubjectEvents = (cursor: string) => Effect.flatMap(Subjects, s => s.send(ReadEvents, { cursor }));
