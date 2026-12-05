import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Effect, Result } from 'effect';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { readConfiguredGraph } from '../src/harnesses.ts';
import { readInstanceEnv } from '../src/main.ts';

import { harnesses, loadShippedGraph } from './fixtures.ts';

const graphDir = (files: Record<string, string>) => {
  const dir = mkdtempSync(join(tmpdir(), 'agentgraph-graph-'));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
};

const fromFixture = (name: string) => {
  const fixture = join(import.meta.dirname, 'fixtures', name);
  const names = parse(readFileSync(join(fixture, 'settings.yaml'), 'utf8')) as {
    agents: string[];
    skills: string[];
    checks: Record<string, string | { mode: string; agent: string }>;
  };
  const dir = graphDir({
    'settings.yaml': 'limits: { minutes: 20 }\n',
    ...Object.fromEntries(names.agents.map(b => [`agents/${b}.md`, `---\nharness: opencode\n---\nYou are ${b}.\n`])),
    ...Object.fromEntries(
      names.skills.map((s, i) => [
        i % 2 ? `skills/${s}.md` : `skills/${s}/SKILL.md`,
        `---\nname: ${s}\ndescription: Do ${s}.\n---\nSteps for ${s}.\n`,
      ])
    ),
    ...Object.fromEntries(
      Object.entries(names.checks).map(([c, check]) => {
        const { mode, agent } = typeof check === 'string' ? { mode: check, agent: undefined } : check;
        return [`checks/${c}.md`, `---\nmode: ${mode}\nrun: make ${c}\n${agent ? `agent: ${agent}\n` : ''}---\n`];
      })
    ),
  });
  cpSync(join(fixture, 'workflows'), join(dir, 'workflows'), { recursive: true });
  return { dir, names };
};

const problems = async (dir: string) => {
  const result = await Effect.runPromise(Effect.result(loadShippedGraph(dir, harnesses)));
  if (Result.isSuccess(result)) throw new Error('expected problems');
  return result.failure.message.split('\n');
};

describe('graph directory errors', () => {
  it('reports unreadable graph sections instead of dropping them', async () => {
    const dir = graphDir({ 'settings.yaml': '{}', agents: 'unreadable directory' });
    const result = await Effect.runPromise(Effect.result(loadShippedGraph(dir, harnesses)));
    expect(Result.isFailure(result) && result.failure.problems).toEqual(
      expect.arrayContaining([expect.objectContaining({ message: expect.stringContaining('ENOTDIR') })])
    );
  });
});

describe('loadGraph', () => {
  it('rejects a missing graph folder with copy guidance', async () => {
    const dir = join(graphDir({}), 'absent');
    expect(await problems(dir)).toEqual([
      `${dir}: no graph found; copy an example into this folder or choose an existing graph folder`,
    ]);
  });

  it('still allows an existing empty graph folder', async () => {
    const graph = await Effect.runPromise(loadShippedGraph(graphDir({}), harnesses));
    expect(graph.workflows).toEqual({});
  });

  it.each(['agentgraph', 'clarinet', 'kit', 'graph', 'loop'])('loads a graph around the %s fixture', async name => {
    const { dir, names } = fromFixture(name);
    const graph = await Effect.runPromise(loadShippedGraph(dir, harnesses));
    expect(Object.keys(graph.agents).sort()).toEqual([...names.agents].sort());
    expect(Object.keys(graph.skills).sort()).toEqual([...names.skills].sort());
    expect(Object.keys(graph.checks).sort()).toEqual(Object.keys(names.checks).sort());
    expect(Object.keys(graph.workflows).length).toBeGreaterThan(0);
  });

  it('fills the defaults and keeps each file as a doc', async () => {
    const { dir } = fromFixture('kit');
    const graph = await Effect.runPromise(loadShippedGraph(dir, harnesses));
    expect(graph.repo).toBe('');
    expect(graph.limits).toEqual({ minutes: 20, parallel: 2, sessions: 2 });
    expect(graph.agents.implementor).toEqual({
      harness: 'opencode',
      tools: [],
      returns: ['comment'],
      name: 'implementor',
      path: 'agents/implementor.md',
      body: 'You are implementor.',
      readonly: true,
      package: 'opencode-ai',
    });
    expect(graph.skills.implement!.description).toBe('Do implement.');
    expect(graph.checks.safety).toMatchObject({ mode: 'stop', run: 'make safety', body: '' });
    expect(graph.workflows.issue!.path).toBe('workflows/issue.md');
    expect(graph.sha).toMatch(/^[0-9a-f]{64}$/);
    expect((await Effect.runPromise(loadShippedGraph(dir, harnesses))).sha).toBe(graph.sha);
  });

  it('loads graph resource limits and a step override', async () => {
    const graph = await Effect.runPromise(
      loadShippedGraph(
        graphDir({
          'settings.yaml': 'limits: { memory: 6g, cpus: 2 }',
          'workflows/w.md': "---\non: issues\nsteps:\n  x: { run: 'true', limits: { memory: 8g } }\n---\n",
        }),
        harnesses
      )
    );
    expect(graph.limits).toMatchObject({ memory: '6g', cpus: 2 });
    expect(graph.workflows.w!.steps[0]!.limits).toEqual({ memory: '8g' });
  });

  it.each(['6m', '8192M', '64g', '6291456b', '67108864k', '68719476736'])(
    'accepts Docker memory size %s',
    async memory => {
      const graph = await Effect.runPromise(
        loadShippedGraph(
          graphDir({
            'settings.yaml': `limits: { memory: '${memory}', cpus: 64 }`,
          }),
          harnesses
        )
      );
      expect(graph.limits).toMatchObject({ memory, cpus: 64 });
    }
  );

  it.each(['0', '5m', '65g', '1t', '8gb', '8.5g', '-8g', '8g --privileged', '8', 'null'])(
    'rejects invalid memory %s at graph and step scope',
    async value => {
      const found = await problems(
        graphDir({
          'settings.yaml': `limits: { memory: ${value} }`,
          'workflows/w.md': `---\non: issues\nsteps:\n  x: { run: 'true', limits: { memory: ${value} } }\n---\n`,
        })
      );
      expect(found.join('\n')).not.toContain('is unexpected');
      expect(found).toContainEqual(expect.stringMatching(/^settings.yaml: limits.memory:/));
      expect(found).toContainEqual(expect.stringMatching(/^workflows\/w.md: steps.x.limits.memory:/));
    }
  );

  it.each(['0', '0.001', '-1', '65', '.inf', '.nan', 'many', 'null'])(
    'rejects invalid cpus %s at graph and step scope',
    async value => {
      const found = await problems(
        graphDir({
          'settings.yaml': `limits: { cpus: ${value} }`,
          'workflows/w.md': `---\non: issues\nsteps:\n  x: { run: 'true', limits: { cpus: ${value} } }\n---\n`,
        })
      );
      expect(found.join('\n')).not.toContain('is unexpected');
      expect(found).toContainEqual(expect.stringMatching(/^settings.yaml: limits.cpus:/));
      expect(found).toContainEqual(expect.stringMatching(/^workflows\/w.md: steps.x.limits.cpus:/));
    }
  );

  it.each([
    ['minutes', '0'],
    ['minutes', '-5'],
    ['minutes', '.inf'],
    ['parallel', '0'],
    ['parallel', '1.5'],
    ['sessions', '0'],
    ['sessions', '-1'],
  ])('rejects %s %s', async (key, value) => {
    const found = await problems(graphDir({ 'settings.yaml': `limits: { ${key}: ${value} }` }));
    expect(found).toContainEqual(expect.stringMatching(new RegExp(`^settings.yaml: limits.${key}:`)));
  });

  it.each([
    ['{ usd-per-run: 0 }', 'plugins.limits.usd-per-run:'],
    ['{ usd-per-run: .nan }', 'plugins.limits.usd-per-run:'],
    ['{ usd-per-run: .inf }', 'plugins.limits.usd-per-run:'],
    ['{ usd-per-run: -1 }', 'plugins.limits.usd-per-run:'],
    ['{ minutes: -5 }', 'plugins.limits.minutes:'],
    ['{ max: { minutes: 5 } }', 'plugins.limits.max: Expected no excess property'],
  ])('rejects plugins.limits %s', async (limits, message) => {
    const found = await problems(graphDir({ 'settings.yaml': `plugins: { limits: ${limits} }\n` }));
    expect(found.join('\n')).toContain(message);
  });

  it('reports wrong values, unknown keys, unknown agents and checks without a command or agent', async () => {
    const dir = graphDir({
      'settings.yaml': 'limits: { parallel: many }\n',
      'agents/a.md': '---\nharness: opencode\ncolor: red\n---\n',
      'checks/judged.md': '---\nmode: block\nagent: ghost\n---\n',
      'checks/empty.md': '---\nmode: warn\n---\n',
      'workflows/w.md': '---\non: issues\nsteps:\n  x: { agent: a, checks: [judged, nope] }\n---\n',
    });
    const found = await problems(dir);
    expect(found.some(p => p.startsWith('settings.yaml: limits.parallel: '))).toBe(true);
    expect(found.some(p => p.startsWith('agents/a.md: color: '))).toBe(true);
    expect(found).toContain('checks/judged.md: agent: unknown agent ghost');
    expect(found).toContain('checks/empty.md: name run, agent or both');
    expect(found).toContain('workflows/w.md: steps.x.checks: unknown check nope');
  });

  it('names the keys it expects next to an unexpected one', async () => {
    const found = await problems(
      graphDir({
        'settings.yaml': 'limits: { usdPerRun: 5 }\n',
        'workflows/w.md': '---\non: issues\nsteps:\n  x: { agent: a, bogus: 1 }\n---\n',
      })
    );
    expect(found).toContain(
      'settings.yaml: limits.usdPerRun: is unexpected, expected: "memory" | "cpus" | "minutes" | "parallel" | "sessions"'
    );
    expect(found).toContainEqual(
      expect.stringMatching(
        /^workflows\/w\.md: steps\.x\.bogus: is unexpected, no listed plugin claims it, expected: "agent" \| "run" \|/
      )
    );
  });

  it.each([
    ['milestone', 'settings.yaml: milestone: is unexpected', { 'settings.yaml': 'milestone: v1\n' }],
    [
      'branches',
      'workflows/w.md: on.issues.branches: is unexpected',
      { 'workflows/w.md': '---\non: { issues: { branches: [main] } }\n---\n' },
    ],
    [
      'feedback',
      'workflows/w.md: on.feedback: no listed plugin claims feedback',
      { 'workflows/w.md': '---\non: feedback\n---\n' },
    ],
    ['agent', 'workflows/w.md: agent: is unexpected', { 'workflows/w.md': '---\non: issues\nagent: a\n---\n' }],
    [
      'reads',
      'workflows/w.md: steps.x.reads: is unexpected',
      { 'workflows/w.md': "---\non: issues\nsteps:\n  x: { run: 'true', reads: traces }\n---\n" },
    ],
  ])('refuses %s', async (_key, start, files) => {
    const found = await problems(graphDir({ 'agents/a.md': '---\n---\n', ...files }));
    expect(found).toContainEqual(expect.stringMatching(new RegExp(`^${start.replaceAll('.', '\\.')}`)));
  });

  it('checks each agent harness against the config and asks the harness about its tools', async () => {
    const found = await problems(
      graphDir({
        'agents/a.md': '---\nharness: ghost\n---\n',
        'agents/b.md': '---\nharness: claude\ntools: [read, lsp, constructor]\n---\n',
        'agents/c.md': "---\nharness: pi\ntools: [read, 'bash(git diff*)']\n---\n",
      })
    );
    expect(found).toContain('agents/a.md: harness: ghost is not in the config, which has opencode, claude, pi, codex');
    expect(found).toContain('agents/b.md: tools: unknown tool lsp');
    expect(found).toContain('agents/b.md: tools: unknown tool constructor');
    expect(found).toContain('agents/c.md: harness: pi cannot limit a tool to a pattern such as bash(git diff*)');
  });

  it('gives an agent without a harness the first harness of the config, and every agent the forced one', async () => {
    const dir = graphDir({
      'agents/a.md': '---\nmodel: smart\n---\n',
      'workflows/w.md': '---\non: issues\nsteps:\n  x: { agent: a }\n---\n',
    });
    const first = await Effect.runPromise(loadShippedGraph(dir, harnesses));
    expect(first.agents.a!.harness).toBe('opencode');
    const second = await Effect.runPromise(loadShippedGraph(dir, harnesses.toReversed()));
    expect(second.agents.a!.harness).toBe('codex');
    const named = graphDir({
      'agents/a.md': '---\nharness: claude\n---\n',
      'workflows/w.md': '---\non: issues\nsteps:\n  x: { agent: a }\n---\n',
    });
    expect((await Effect.runPromise(loadShippedGraph(named, harnesses, 'pi'))).agents.a!.harness).toBe('pi');
  });

  it('lets the harness validate its own file-reading tools', async () => {
    const dir = graphDir({
      'agents/a.md': '---\nharness: opencode\nreads: traces\ntools: [grep]\n---\n',
      'workflows/w.md': '---\non: issues\nsteps:\n  x: { agent: a }\n---\n',
    });
    const harness = harnesses.find(h => h.name === 'opencode')!;
    const error = await Effect.runPromise(
      Effect.flip(
        loadShippedGraph(dir, [
          {
            ...harness,
            check: agent => (agent.reads && !agent.tools.includes('read') ? ['traces need a file reader'] : []),
          },
        ])
      )
    );
    expect(error.message).toBe('agents/a.md: harness: opencode traces need a file reader');
  });

  it('refuses a pass that could never decide, a pass on an info check and an unknown schema word', async () => {
    const counted = 'returns: { type: object, required: [n], properties: { n: { type: number } } }';
    const dir = graphDir({
      'agents/a.md': '---\nharness: opencode\n---\n',
      'checks/gate.md': `---\nmode: block\n${counted}\nrun: "true"\n---\n`,
      'checks/note.md': `---\nmode: info\n${counted}\npass: { properties: { n: { maximum: 2 } } }\nrun: "true"\n---\n`,
      'checks/cap.md': `---\nmode: warn\n${counted}\npass: { properties: { n: { maximum: 2 } } }\nrun: "true"\n---\n`,
      'checks/odd.md': '---\nmode: warn\nreturns: { type: object, pattern: x }\nrun: "true"\n---\n',
      'workflows/w.md': '---\non: issues\nsteps:\n  x: { agent: a, checks: [gate, cap] }\nchecks: [note]\n---\n',
    });
    expect(await problems(dir)).toEqual([
      'checks/gate.md: pass: result.pass is not a required field of returns; give the check a pass that reads it, or make it info',
      'checks/note.md: pass: an info check never fails, so it takes no pass',
      expect.stringMatching(/^checks\/odd.md: returns.pattern: /),
    ]);
  });

  it('loads end checks that warn, and fails on one that blocks or that the graph lacks', async () => {
    const files = {
      'agents/a.md': '---\nharness: opencode\n---\n',
      'checks/lines.md':
        '---\nmode: info\nreturns: { type: object, required: [n], properties: { n: { type: number } } }\nrun: wc -l < a.txt\n---\n',
      'checks/gate.md': '---\nmode: block\nrun: "true"\n---\n',
      'workflows/w.md': '---\non: issues\nsteps:\n  x: { agent: a, checks: [gate] }\nchecks: [lines]\n---\n',
    };
    const graph = await Effect.runPromise(loadShippedGraph(graphDir(files), harnesses));
    expect(graph.workflows.w!.checks).toEqual(['lines']);
    expect(graph.checks.lines!.returns).toEqual({
      type: 'object',
      required: ['n'],
      properties: { n: { type: 'number' } },
    });
    const dir = graphDir({
      ...files,
      'workflows/w.md': files['workflows/w.md'].replace('[lines]', '[lines, gate, nope]'),
    });
    expect(await problems(dir)).toEqual([
      'workflows/w.md: checks: gate runs at the end, so its mode is info or warn',
      'workflows/w.md: checks: unknown check nope',
    ]);
  });

  it('fails on a skill that uses an unknown skill', async () => {
    const dir = graphDir({
      'agents/a.md': '---\nharness: opencode\n---\n',
      'skills/x.md': '---\nuses: [rules, ghost]\n---\nDo x.\n',
      'skills/rules.md': 'Keep it small.\n',
      'workflows/w.md': '---\non: issues\nsteps:\n  x: { agent: a }\n---\n',
    });
    expect(await problems(dir)).toEqual(['skills/x.md: uses: unknown skill ghost']);
  });

  it('fails on a skill no step names and no skill uses, and on a folder neither it nor a graph script reads', async () => {
    const dir = graphDir({
      'agents/a.md': '---\nharness: opencode\n---\n',
      'skills/x.md': '---\nuses: [rules]\n---\nDo x.\n',
      'skills/rules.md': 'Keep it small.\n',
      'skills/orphan.md': 'Never read.\n',
      'scripts/check.mjs': '',
      'fixtures/check.jsonl': '',
      'notes/style/a.md': 'A note.\n',
      'issues/1-a.md': 'An issue.\n',
      'scripts/brief.mjs': "const dir = join(process.env.AGENTGRAPH_DIR, 'issues');\n",
      'workflows/w.md': '---\non: issues\nsteps:\n  x: { agent: a }\n---\n',
    });
    expect(await problems(dir)).toEqual([
      "skills/orphan.md: no step names orphan and no skill uses it; name it as a step's skill or in a skill's uses, or remove it",
      'notes: nothing reads notes/; the engine loads agents, skills, checks and workflows, and a graph script reads a folder through $AGENTGRAPH_DIR',
    ]);
  });

  it('fails on a check and an agent no step names, and on a body naming a kind the engine lacks', async () => {
    const dir = graphDir({
      'agents/a.md': '---\nharness: opencode\n---\n',
      'agents/idle.md': '---\nharness: opencode\n---\nEnd with a `comment`.\n',
      'agents/judge.md': '---\nharness: opencode\n---\n',
      'checks/used.md': '---\nmode: warn\nagent: judge\n---\n',
      'checks/idle.md': '---\nmode: warn\nrun: "true"\n---\n',
      'skills/s.md': 'End with {"kind": "merge-request"}, never a `comment`.\n',
      'workflows/w.md': '---\non: issues\nsteps:\n  x: { agent: a, skill: s, checks: [used] }\n---\n',
    });
    expect(await problems(dir)).toEqual([
      'skills/s.md: names the proposal kind merge-request, which the engine does not have',
      'checks/idle.md: no step or workflow names idle in its checks; name it in one or remove it',
      'agents/idle.md: no step or check names idle as its agent; name it in a step or remove it',
    ]);
  });

  it('fails retired words in any graph prompt, naming the word and a clearer one', async () => {
    const dir = graphDir({
      'agents/a.md': '---\nharness: opencode\n---\nOpen a merge request.\n',
      'skills/s.md': 'A human answers with `/agentgraph <answer>` on the issue.\n',
      'checks/c.md': '---\nmode: warn\nrun: "true"\n---\nReads bots/triage.md.\n',
      'workflows/w.md':
        '---\non: issues\nsteps:\n  x: { agent: a, skill: s, checks: [c] }\n---\nThe persona runs for-each file.\n',
    });
    expect(await problems(dir)).toEqual([
      'agents/a.md: says "merge request", which is retired; find a clearer word, for example pull request',
      'skills/s.md: says "/agentgraph", which is retired; find a clearer word, for example a comment to the agent',
      'checks/c.md: says "bots/", which is retired; find a clearer word, for example agents/',
      'workflows/w.md: says "persona", which is retired; find a clearer word, for example agent',
      'workflows/w.md: says "for-each", which is retired; find a clearer word, for example `each:`',
    ]);
  });

  it('reads the trust list, unset by default, and leaves status to the tracker plugin', async () => {
    const set = await Effect.runPromise(
      readConfiguredGraph(graphDir({ 'settings.yaml': '{}' }), (await readInstanceEnv()).settings, {
        trust: ['ana', 'bob'],
      })
    );
    expect(set.trust).toEqual(['ana', 'bob']);
    const moved = await Effect.runPromise(
      Effect.flip(
        readConfiguredGraph(graphDir({ 'settings.yaml': 'status: false\n' }), (await readInstanceEnv()).settings)
      )
    );
    expect(String(moved)).toContain('status: is unexpected, no listed plugin claims it');
    const unset = await Effect.runPromise(loadShippedGraph(graphDir({ 'settings.yaml': '{}' }), harnesses));
    expect(unset.trust).toBeUndefined();
  });

  it('reads who may use each command, and refuses a command workflow or an entry no verb or comment workflow has', async () => {
    const { dir } = fromFixture('kit');
    writeFileSync(
      join(dir, 'settings.yaml'),
      'commands: { restart: [ana], stop: false, plan: true, archive: [ana], unarchive: false }\n'
    );
    const graph = await Effect.runPromise(loadShippedGraph(dir, harnesses));
    expect(graph.commands).toEqual({ restart: ['ana'], stop: false, plan: true, archive: ['ana'], unarchive: false });
    writeFileSync(join(dir, 'settings.yaml'), 'commands: { merge: true }\n');
    cpSync(join(dir, 'workflows/plan.md'), join(dir, 'workflows/restart.md'));
    expect(await problems(dir)).toEqual([
      'workflows/restart.md: restart is the verb restart; rename the workflow',
      'settings.yaml: commands.merge: no verb or comment workflow is named merge',
    ]);
  });

  it('takes AGENTGRAPH_REPO over the instance repo', async () => {
    const dir = graphDir({ 'settings.yaml': '{}' });
    const read = async (env: Record<string, string>) =>
      Effect.runPromise(
        readConfiguredGraph(dir, (await readInstanceEnv({ repo: 'o/r' }, {}, {}, env)).settings, { repo: 'o/r' })
      );
    expect((await read({})).repo).toBe('o/r');
    expect((await read({ AGENTGRAPH_REPO: '' })).repo).toBe('');
    expect((await read({ AGENTGRAPH_REPO: 'o/live' })).repo).toBe('o/live');
  });

  it('reads the image and network every command of a run gets, and refuses an image that reads as a flag', async () => {
    const graph = await Effect.runPromise(
      loadShippedGraph(
        graphDir({ 'settings.yaml': 'image: acme-rust:1\nnetwork: models\ntoolchain: cargo install cargo-nextest\n' }),
        harnesses
      )
    );
    expect([graph.image, graph.network, graph.toolchain]).toEqual([
      'acme-rust:1',
      'models',
      'cargo install cargo-nextest',
    ]);
    const found = await problems(graphDir({ 'settings.yaml': 'image: --privileged\nnetwork: open\n' }));
    expect(found.some(p => p.startsWith('settings.yaml: image: '))).toBe(true);
    expect(found.some(p => p.startsWith('settings.yaml: network: '))).toBe(true);
  });

  it('reports broken frontmatter and a skill defined twice', async () => {
    const dir = graphDir({
      'agents/a.md': '---\nharness: [claude\n---\n',
      'skills/s.md': '---\ndescription: one\n---\n',
      'skills/s/SKILL.md': '---\ndescription: two\n---\n',
    });
    const found = await problems(dir);
    expect(found[0]).toMatch(/^agents\/a\.md: frontmatter: /);
    expect(found).toContain('skills/s/SKILL.md: s is defined twice');
  });
});

it.each(['repo: owner/repository', 'trust: [owner]'])('rejects instance-owned graph input %s', async setting => {
  expect(await problems(graphDir({ 'settings.yaml': setting }))).toEqual([
    expect.stringMatching(/^settings.yaml: (repo|trust):.*[Uu]nexpected/),
  ]);
});
