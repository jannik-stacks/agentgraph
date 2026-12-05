import { getSha } from './hash.ts';
import { readOrUndefined } from './read.ts';
import { readdir, readFile } from 'node:fs/promises';
import { basename, join, relative, resolve } from 'node:path';
import { Data, Effect, Result, Schema, SchemaIssue, Struct } from 'effect';
import { parse } from 'yaml';
import { PositiveInt } from './event.ts';
import { ProposalKind } from './proposal.ts';
import { readPlugins } from './plugin.ts';
import { compileKeys, type EngineKeys, type GraphKeys, splitKeys, splitWorkflowKeys } from './keys.ts';
import { isRecord } from './meta.ts';
import { formatRetiredAdvice, retiredWords } from './retired.ts';
import { defaultPass, defaultReturns, whyPassUndecided } from './result.ts';
import {
  compileWorkflow,
  splitFrontmatter,
  StepFile,
  WorkflowFrontmatter,
  type Doc,
  type Problem,
  type Workflow,
} from './workflow.ts';
import { Agent, Check, CommandSettings, Positive, Strings } from './schemas.ts';
import { type Run } from './types.ts';
import { CommandLimits } from './exec.ts';
import { archiveVerbs, isVerb } from './verbs.ts';
import shippedClaims from './shipped.json' with { type: 'json' };

const Limits = Schema.Struct({
  ...CommandLimits.fields,
  minutes: Positive.pipe(Schema.withDecodingDefaultType(Effect.succeed(30))),
  parallel: PositiveInt.pipe(Schema.withDecodingDefaultType(Effect.succeed(2))),
  sessions: PositiveInt.pipe(Schema.withDecodingDefaultType(Effect.succeed(2))),
});

export type Graph = Omit<typeof GraphSettings.Type, 'plugins'> & {
  dir: string;
  repo: string;
  registry: Awaited<ReturnType<typeof readPlugins>>;
  keys: GraphKeys;
  sha: string;
  trust?: string[];
  agents: Record<string, Doc<Agent> & { readonly?: true; package?: string }>;
  skills: Record<string, Doc<SkillFile>>;
  checks: Record<string, Doc<Check> & { version: string }>;
  workflows: Record<string, Workflow>;
};

export class GraphError extends Data.TaggedError('GraphError')<{ problems: Problem[] }> {
  override get message() {
    return this.problems.map(p => `${p.path}: ${p.message}`).join('\n');
  }
}

export const GraphSettings = Schema.Struct({
  plugins: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  setup: Schema.optionalKey(Schema.String),
  toolchain: Schema.optionalKey(Schema.String),
  image: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-z0-9][\w./:@-]*$/))),
  network: Schema.optionalKey(Schema.Literals(['egress', 'models'])),
  stacks: Schema.optionalKey(Schema.Boolean),
  commands: Schema.optionalKey(CommandSettings),
  limits: Limits.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
});

const engineKeys = {
  settings: Object.keys(GraphSettings.fields),
  workflow: Object.keys(WorkflowFrontmatter.fields),
  step: Object.keys(StepFile.fields),
  agent: Object.keys(Agent.fields),
  check: Object.keys(Check.fields),
} satisfies EngineKeys;

export const parseGraphSettings = (text: string | undefined, say: (message: string) => void, keys?: GraphKeys) => {
  let data: unknown = {};
  try {
    data = (text && parse(text)) ?? {};
  } catch (e) {
    say(`yaml: ${(e as Error).message}`);
  }
  return decode(
    GraphSettings,
    splitKeys(keys, { at: 'settings', name: '', path: 'settings.yaml' }, data, engineKeys),
    say
  );
};

const SkillFile = Schema.Struct({
  description: Schema.optionalKey(Schema.String),
  uses: Schema.optionalKey(Strings),
});
type SkillFile = typeof SkillFile.Type;

const folders = new Set(['agents', 'skills', 'checks', 'workflows', 'scripts', 'fixtures', 'node_modules']);

const reads = (texts: string[], name: string) =>
  texts.some(text => new RegExp(`AGENTGRAPH_DIR[^\\n]*['"\`/]${name.replace(/\W/g, '\\$&')}['"\`/]`).test(text));

const unknownKinds = (body: string, say: (message: string) => void) => {
  const known = new Set<string>();
  for (const [, name] of body.matchAll(/"kind":\s*"([\w-]+)"/g)) {
    if (known.has(name!) || Schema.is(ProposalKind)(name)) continue;
    known.add(name!);
    say(`names the proposal kind ${name}, which the engine does not have`);
  }
};

export const retiredIn = (text: string, say: (message: string) => void) => {
  for (const retired of retiredWords) {
    const found = retired.text?.exec(text);
    if (found) say(`says ${JSON.stringify(found[0].trim())}, which is retired; ${formatRetiredAdvice(retired)}`);
  }
};

const formatLeaf: SchemaIssue.LeafHook = issue =>
  issue._tag === 'UnexpectedKey' && issue.ast._tag === 'Objects'
    ? `is unexpected, expected: ${issue.ast.propertySignatures.map(p => `"${String(p.name)}"`).join(' | ')}`
    : SchemaIssue.defaultLeafHook(issue);

const formatIssues = (issue: SchemaIssue.Issue, at: string[] = []) => {
  const known = new Set<string>();
  return SchemaIssue.makeFormatterStandardSchemaV1({ leafHook: formatLeaf })(issue)
    .issues.map(({ path, message }) => ({ key: [...at, ...(path ?? [])].join('.') || 'frontmatter', message }))
    .filter(({ key }) => !known.has(key) && known.add(key));
};

const decode = <S extends Schema.ConstraintDecoder<unknown>>(
  schema: S,
  data: unknown,
  say: (message: string) => void
): S['Type'] | undefined => {
  const decoded = Schema.decodeUnknownResult(schema, { onExcessProperty: 'error', errors: 'all' })(data);
  if (Result.isSuccess(decoded)) return decoded.success;
  for (const { key, message } of formatIssues(decoded.failure.issue)) say(`${key}: ${message}`);
  return undefined;
};

type File = { path: string; text: string };

const markdown = async (dir: string, sub: string): Promise<File[]> => {
  const entries = (await readdir(join(dir, sub), { withFileTypes: true }).catch(readOrUndefined)) ?? [];
  const paths = entries
    .map(e => (e.isDirectory() ? `${sub}/${e.name}/SKILL.md` : e.name.endsWith('.md') ? `${sub}/${e.name}` : ''))
    .filter(path => path && (sub === 'skills' || !path.endsWith('/SKILL.md')))
    .sort();
  const files = await Promise.all(
    paths.map(path =>
      readFile(join(dir, path), 'utf8')
        .catch(readOrUndefined)
        .then(text => (text === undefined ? undefined : { path, text }))
    )
  );
  return files.filter(f => f !== undefined);
};

const getDocName = (path: string) => (path.endsWith('/SKILL.md') ? basename(path.slice(0, -9)) : basename(path, '.md'));

const readDocs = <T>(
  files: File[],
  problems: Problem[],
  read: (data: unknown, say: (m: string) => void, name: string, path: string) => T | undefined
) => {
  const out: Record<string, Doc<T>> = {};
  for (const file of files) {
    const say = (message: string) => problems.push({ path: file.path, message });
    const name = getDocName(file.path);
    let parsed: ReturnType<typeof splitFrontmatter> | undefined;
    try {
      parsed = splitFrontmatter(file.text);
    } catch (e) {
      say(`frontmatter: ${(e as Error).message}`);
    }
    const value = parsed && read(parsed.data, say, name, file.path);
    if (name in out) say(`${name} is defined twice`);
    if (value !== undefined) out[name] = { ...value, name, path: file.path, body: parsed!.body };
  }
  return out;
};

export const compileWorkflows = (
  files: File[],
  problems: Problem[],
  names: Parameters<typeof compileWorkflow>[2],
  keys?: GraphKeys
) =>
  readDocs(files, problems, (data, say, name) => {
    const front = decode(WorkflowFrontmatter, splitWorkflowKeys(keys, name, data, engineKeys), say);
    return front && compileWorkflow(front, name, names, say);
  });

export const compileTriggers = (
  workflows: Record<string, Workflow>,
  triggers: Graph['registry']['triggers'],
  problems: Problem[]
) => {
  for (const w of Object.values(workflows))
    for (const [key, value] of Object.entries(w.on)) {
      if (!Object.hasOwn(triggers, key)) {
        const shipped = Object.hasOwn(shippedClaims, key) ? (shippedClaims as Record<string, string[]>)[key]! : [];
        const list = shipped.length ? `; list ${shipped.join(' or ')} in agentgraph.config.ts` : '';
        problems.push({ path: w.path, message: `on.${key}: no listed plugin claims ${key}${list}` });
        continue;
      }
      const decoded = Schema.decodeUnknownResult(triggers[key]!.settingsSchema, { onExcessProperty: 'error' })(value);
      if (Result.isSuccess(decoded)) w.on[key] = decoded.success ?? {};
      else
        for (const issue of formatIssues(decoded.failure.issue, ['on', key]))
          problems.push({ path: w.path, message: `${issue.key}: ${issue.message}` });
    }
};

const compile = (
  settingsText: string | undefined,
  groups: Record<'agents' | 'skills' | 'checks' | 'workflows', File[]>,
  harnesses: readonly HarnessCheck[],
  forced = ''
) => {
  const problems: Problem[] = [];
  const sayer = (path: string) => (message: string) => problems.push({ path, message });
  const keys: GraphKeys = [];
  const settings = parseGraphSettings(settingsText, sayer('settings.yaml'), keys);
  const agents = readDocs(groups.agents, problems, (data, say, name, path) => {
    const decoded = decode(Agent, splitKeys(keys, { at: 'agent', name, path }, data, engineKeys), say);
    const agent = decoded && { ...decoded, harness: forced || decoded.harness || (harnesses[0]?.name ?? '') };
    const harness = agent && harnesses.find(h => h.name === agent.harness);
    if (agent && !harness)
      say(`harness: ${agent.harness} is not in the config, which has ${harnesses.map(h => h.name).join(', ')}`);
    return agent;
  });
  const skills = readDocs(groups.skills, problems, (data, say) =>
    decode(SkillFile, isRecord(data) ? Struct.pick(data, ['description', 'uses']) : data, say)
  );
  const used = new Set(Object.values(skills).flatMap(s => s.uses ?? []));
  for (const skill of Object.values(skills))
    for (const name of skill.uses ?? []) if (!(name in skills)) sayer(skill.path)(`uses: unknown skill ${name}`);
  const checks = readDocs(groups.checks, problems, (data, say, name, path): Check | undefined => {
    const check = decode(Check, splitKeys(keys, { at: 'check', name, path }, data, engineKeys), say);
    if (!check) return;
    if (check.run === undefined && check.agent === undefined) say('name run, agent or both');
    if (check.agent !== undefined && !(check.agent in agents)) say(`agent: unknown agent ${check.agent}`);
    if (check.mode === 'info' && check.pass) say('pass: an info check never fails, so it takes no pass');
    const undecided = whyPassUndecided(check.returns ?? defaultReturns, check.pass ?? defaultPass);
    if (check.mode !== 'info' && undecided)
      say(`pass: ${undecided}; give the check a pass that reads it, or make it info`);
    return check;
  });

  for (const doc of [...Object.values(agents), ...Object.values(skills), ...Object.values(checks)])
    unknownKinds(doc.body, sayer(doc.path));
  for (const file of Object.values(groups).flat()) retiredIn(file.text, sayer(file.path));

  const names = {
    agents: Object.keys(agents),
    skills: Object.keys(skills),
    checks: Object.keys(checks),
    judged: Object.values(checks).flatMap(c => (c.agent === undefined ? [] : [c.name])),
    warned: Object.values(checks).flatMap(c => (c.mode === 'warn' || c.mode === 'info' ? [c.name] : [])),
  };
  const workflows: Record<string, Workflow> = compileWorkflows(groups.workflows, problems, names, keys);
  for (const w of Object.values(workflows))
    for (const step of w.steps) {
      if ('agent' in step.does && step.does.skill) used.add(step.does.skill);
      if (step.conflict && !['back', 'ask'].includes(step.conflict) && !workflows[step.conflict]?.on.conflict)
        sayer(w.path)(`steps.${step.name}.conflict: back, ask or a workflow on conflict, not ${step.conflict}`);
    }
  for (const w of Object.values(workflows))
    if (isVerb(w.name)) sayer(w.path)(`${w.name} is the verb ${w.name}; rename the workflow`);
  for (const name of Object.keys(settings?.commands ?? {}))
    if (!isVerb(name) && !archiveVerbs.includes(name) && !workflows[name]?.on.issue_comment)
      sayer('settings.yaml')(`commands.${name}: no verb or comment workflow is named ${name}`);
  if (Object.keys(workflows).length === groups.workflows.length) {
    const steps = Object.values(workflows).flatMap(w => w.steps);
    const usedChecks = new Set([...steps, ...Object.values(workflows)].flatMap(s => s.checks));
    const usedAgents = new Set([
      ...steps.flatMap(step => ('agent' in step.does ? [step.does.agent] : [])),
      ...Object.values(checks).flatMap(check => (check.agent === undefined ? [] : [check.agent])),
    ]);
    for (const skill of Object.values(skills))
      if (!used.has(skill.name))
        sayer(skill.path)(
          `no step names ${skill.name} and no skill uses it; name it as a step's skill or in a skill's uses, or remove it`
        );
    for (const check of Object.values(checks))
      if (!usedChecks.has(check.name))
        sayer(check.path)(`no step or workflow names ${check.name} in its checks; name it in one or remove it`);
    for (const agent of Object.values(agents))
      if (!usedAgents.has(agent.name))
        sayer(agent.path)(`no step or check names ${agent.name} as its agent; name it in a step or remove it`);
  }
  return { settings, agents, skills, checks, workflows, keys, problems };
};

export type HarnessCheck = {
  name: string;
  package: string;
  classify: (tool: string) => 'read' | 'write' | undefined;
  check?: (agent: Agent) => string[];
};

const readDocText = (files: File[], name?: string) => files.find(f => getDocName(f.path) === name)?.text ?? '';

export const loadGraph = (
  dir: string,
  harnesses: readonly HarnessCheck[],
  harness: string | undefined,
  plugins: readonly unknown[],
  data?: string
): Effect.Effect<Graph, GraphError> =>
  Effect.gen(function* () {
    const entries = yield* Effect.tryPromise({
      try: () => readdir(dir, { withFileTypes: true }),
      catch: e =>
        new GraphError({
          problems: [
            {
              path: dir,
              message:
                e instanceof Error && 'code' in e && e.code === 'ENOENT'
                  ? 'no graph found; copy an example into this folder or choose an existing graph folder'
                  : `unreadable: ${String(e)}`,
            },
          ],
        }),
    });
    const read = yield* Effect.tryPromise({
      try: async () => {
        const settingsText = await readFile(join(dir, 'settings.yaml'), 'utf8').catch(readOrUndefined);
        const [agents, skills, checks, workflows] = await Promise.all(
          (['agents', 'skills', 'checks', 'workflows'] as const).map(sub => markdown(dir, sub))
        );
        const groups = { agents: agents!, skills: skills!, checks: checks!, workflows: workflows! };
        const scripts = await Promise.all(
          ((await readdir(join(dir, 'scripts'), { recursive: true, withFileTypes: true }).catch(readOrUndefined)) ?? [])
            .filter(e => e.isFile())
            .map(e => join(e.parentPath, e.name))
            .sort()
            .map(async p => ({ path: relative(dir, p), text: await readFile(p, 'utf8') }))
        );
        const texts = [settingsText ?? '', ...scripts.map(f => f.text)];
        texts.push(...Object.values(groups).flatMap(files => files.map(f => f.text)));
        const unread = entries
          .filter(e => e.isDirectory() && !e.name.startsWith('.') && !folders.has(e.name))
          .map(e => e.name)
          .filter(name => !reads(texts, name));
        return { settingsText, groups, scripts, unread };
      },
      catch: e => new GraphError({ problems: [{ path: dir, message: `unreadable: ${String(e)}` }] }),
    });
    const { settings, problems, ...parts } = compile(read.settingsText, read.groups, harnesses, harness);
    for (const name of read.unread)
      problems.push({
        path: name,
        message: `nothing reads ${name}/; the engine loads agents, skills, checks and workflows, and a graph script reads a folder through $AGENTGRAPH_DIR`,
      });
    const registry = settings
      ? yield* Effect.tryPromise({
          try: () =>
            readPlugins(plugins, settings.plugins ?? {}, {
              dir,
              ...(data && { data }),
            }),
          catch: error => ({ path: 'plugins', message: (error as Error).message }),
        }).pipe(
          Effect.match({
            onFailure: problem => void problems.push(problem),
            onSuccess: registry => registry,
          })
        )
      : undefined;
    const qualify = (names: readonly string[], path: string, field: string, builtin?: HarnessCheck['classify']) =>
      names.map(name => {
        const found = [
          ...(typeof builtin === 'function' && builtin(name) ? [name] : []),
          ...(registry && !name.includes('.') ? Object.keys(registry.tools).filter(k => k.endsWith(`.${name}`)) : []),
        ];
        if (found.length > 1) problems.push({ path, message: `${field}: ${name} names ${found.join(' and ')}` });
        return found.length === 1 ? found[0]! : name;
      });
    const agents: Graph['agents'] = {};
    for (const listed of Object.values(parts.agents)) {
      const harness = harnesses.find(harness => harness.name === listed.harness);
      const agent = { ...listed, tools: qualify(listed.tools, listed.path, 'tools', harness?.classify) };
      agents[agent.name] = agent;
      if (!harness) continue;
      const builtins = agent.tools.filter(name => !registry || !Object.hasOwn(registry.tools, name));
      const checked: Agent['tools'] = [];
      let reads = true;
      for (const name of builtins) {
        const kind = typeof harness.classify === 'function' ? harness.classify(name) : undefined;
        reads &&= kind === 'read';
        if (kind === 'read' || kind === 'write') checked.push(name);
        else if (registry) problems.push({ path: agent.path, message: `tools: unknown tool ${name}` });
      }
      agents[agent.name] = { ...agent, package: harness.package, ...(reads && { readonly: true as const }) };
      for (const message of harness.check?.({ ...agent, tools: checked }) ?? [])
        problems.push({ path: agent.path, message: `harness: ${harness.name} ${message}` });
    }
    const workflows = { ...parts.workflows };
    for (const [key, w] of Object.entries(parts.workflows))
      for (const [i, step] of w.steps.entries()) {
        const tools = 'run' in step.does ? qualify(step.does.tools, w.path, `steps.${step.name}.tools`) : [];
        if ('run' in step.does)
          workflows[key] = { ...w, steps: workflows[key]!.steps.with(i, { ...step, does: { ...step.does, tools } }) };
        for (const name of tools)
          if (registry && !Object.hasOwn(registry.tools, name))
            problems.push({ path: w.path, message: `steps.${step.name}.tools: unknown tool ${name}` });
        const agent = 'agent' in step.does ? agents[step.does.agent] : undefined;
        const why = !agent?.readonly
          ? 'give it only tools that read'
          : agent.session === 'same' && 'drop session: same';
        if (agent && why && step.beside)
          problems.push({
            path: w.path,
            message: `steps.${step.name}.agent: ${agent.name} runs beside other steps, so ${why}`,
          });
      }
    if (registry) compileTriggers(workflows, registry.triggers, problems);
    compileKeys(parts.keys, registry?.keys ?? {}, engineKeys, problems);
    if (problems.length > 0 || !settings || !registry) return yield* new GraphError({ problems });
    const { plugins: _plugins, ...rest } = settings;
    const scripts = read.scripts.map(f => `${f.path}\0${f.text}`).join('\0');
    const checks = Object.fromEntries(
      Object.entries(parts.checks).map(([name, check]) => [
        name,
        {
          ...check,
          version: getSha(
            [
              readDocText(read.groups.checks, name),
              readDocText(read.groups.agents, check.agent),
              scripts,
              check.agent && parts.agents[check.agent]?.harness,
              check.agent && parts.agents[check.agent]?.model,
            ].join('\0'),
            12
          ),
        },
      ])
    );
    return {
      dir: resolve(dir),
      repo: '',
      sha: getSha(
        [
          { path: 'settings.yaml', text: read.settingsText ?? '' },
          ...Object.values(read.groups).flat(),
          ...read.scripts,
        ]
          .map(file => `${file.path}\0${file.text}\0`)
          .join('')
      ),
      ...rest,
      registry,
      ...parts,
      agents,
      workflows,
      checks,
    };
  });

export const makeRunGraph = (graph: Graph, run: Pick<Run, 'minutes'>): Graph =>
  run.minutes === undefined ? graph : { ...graph, limits: { ...graph.limits, minutes: run.minutes } };
