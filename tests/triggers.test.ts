import { makeIssueSubject } from './kit.ts';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'vitest';
import { loadGraph } from '../src/folder.ts';
import { makePlugin, readPlugins } from '../src/plugin.ts';
import { comments, defaults, github, schedule } from '../src/plugins/index.ts';
import { folder } from '../examples/plugins/trackers/folder.ts';
import shippedClaims from '../src/shipped.json' with { type: 'json' };
import { syncIssue } from '../src/run/sync.ts';
import { findTriggerCalls } from '../src/verbs.ts';
import { Store } from '../src/store.ts';
import type { Event } from '../src/event.ts';
import { reply, start } from './fixtures.ts';
import { fresh, graph, makeTestEvent, say, services, w, world } from './world.ts';

const edited = (body: string, at: string): Event =>
  makeTestEvent({
    issue: 7,
    kind: 'comment',
    actor: 'morgan',
    trusted: true,
    at,
    comment: {
      id: 'c-edit',
      author: 'morgan',
      body,
      at: '2026-10-16T00:00:00.500Z',
      edited: at,
    },
  });

describe('triggers', () => {
  it('still accepts on: pull_request and starts nothing from it', async () => {
    const where = world();
    const merge = graph.workflows.merge!;
    expect(merge.on).toEqual({ pull_request: { branches: ['agentgraph/*'] } });
    const { specs, run } = services(where, []);
    expect(await run(syncIssue({ ...graph, workflows: { merge } }))).toEqual([]);
    expect(specs).toEqual([]);
  });

  it('still answers a waiting run with an edited comment', async () => {
    const where = world();
    const { run } = services(where, [[start('a'), reply({ kind: 'ask', question: 'Hello or hi?' })]]);
    const waiting = {
      ...fresh(),
      status: 'waiting' as const,
      reason: 'Which greeting?',
      eventCursor: '2026-10-16T00:00:01.000Z',
    };
    await run(Effect.flatMap(Store, s => s.put(waiting)));
    say(where, edited('/agent use hi', '2026-10-16T00:00:05.000Z'));
    const [answered] = await run(syncIssue(graph, { issue: 7 }));
    expect(answered).toMatchObject({
      id: waiting.id,
      eventCursor: '2026-10-16T00:00:05.000Z',
    });
  });

  it.each(['/agent hello', '/agent:restart'])('starts or restarts nothing on an edited %s', async body => {
    const where = world();
    const { specs, run } = services(where, []);
    await run(
      Effect.flatMap(Store, s =>
        s.put({
          ...fresh(),
          status: 'done',
          ended: '2026-10-16T00:00:02.000Z',
        })
      )
    );
    say(where, edited(body, '2026-10-16T00:00:05.000Z'));
    expect(await run(syncIssue(graph, { issue: 7, marked: true }))).toEqual([]);
    expect(await run(Effect.flatMap(Store, s => s.list({ subject: makeIssueSubject(7) })))).toHaveLength(1);
    expect(specs).toEqual([]);
  });
});

const makeGraphDir = async (files: Record<string, string>) => {
  const dir = await mkdtemp(join(tmpdir(), 'agentgraph-triggers-'));
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), text);
  }
  return dir;
};

const stars = makePlugin({
  name: 'stars',
  triggers: {
    starred: {
      settingsSchema: Schema.Struct({ label: Schema.String }),
      match: (event, { label }) => {
        const claimed = { verb: 'start', input: {}, trusted: true, source: { trusted: true } };
        return event.kind === 'label' && event.label === label ? claimed : undefined;
      },
    },
  },
});

const starredGraph = async () => {
  const { triggers } = await readPlugins([stars]);
  const star = { ...w, name: 'star', on: { starred: { label: 'star' } } };
  return { ...graph, workflows: { star }, registry: { ...graph.registry, triggers } };
};

const starred = (actor: string, trusted: boolean): Event =>
  makeTestEvent({ issue: 7, kind: 'label', label: 'star', actor, trusted, at: '2026-10-16T00:00:03.000Z' });

describe('plugin triggers', () => {
  it('fails the graph load on an on key no listed plugin claims, naming a shipped plugin that does', async () => {
    const dir = await makeGraphDir({
      'workflows/w.md': '---\non: { stars: {} }\nsteps:\n  a: { run: make }\n---\n',
      'workflows/v.md': '---\non: { approved: pass }\nsteps:\n  a: { run: make }\n---\n',
    });
    const problems = await Effect.runPromise(Effect.flip(loadGraph(dir, [], undefined, [])));
    expect(problems.problems.map(p => `${p.path}: ${p.message}`)).toEqual([
      'workflows/v.md: on.approved: no listed plugin claims approved; list github or folder in agentgraph.config.ts',
      'workflows/w.md: on.stars: no listed plugin claims stars',
    ]);
  });

  it('names in src/shipped.json every on key a shipped plugin claims', () => {
    const claims: Record<string, string[]> = {};
    const shipped: { name: string; triggers?: object; claims?: readonly { at: string; key: string }[] }[] = [
      github(),
      folder(),
      comments(),
      defaults(),
      schedule(),
    ];
    for (const p of shipped)
      for (const key of [
        ...Object.keys(p.triggers ?? {}),
        ...(p.claims ?? []).flatMap(c => (c.at === 'on' ? [c.key] : [])),
      ])
        (claims[key] ??= []).push(p.name);
    expect(claims).toEqual(shippedClaims);
  });

  it('loads review keys with only the folder tracker listed, and refuses two different triggers on one key', async () => {
    const { triggers } = await readPlugins([folder(), makePlugin({ name: 'other', triggers: folder().triggers! })]);
    expect([Object.keys(triggers), triggers.merged?.plugin]).toEqual([
      ['approved', 'changes_requested', 'merged'],
      'folder',
    ]);
    const twin = makePlugin({ name: 'twin', triggers: { merged: { settingsSchema: Schema.Null } } });
    await expect(readPlugins([folder(), twin])).rejects.toThrow(
      'plugin twin: trigger merged already defined in plugin folder'
    );
  });

  it('starts a run from a trigger a plugin registered', async () => {
    const where = world();
    say(where, starred('morgan', true));
    const { run } = services(where, [[start('a'), reply({ kind: 'ask', question: 'Hello or hi?' })]]);
    const [begun] = await run(syncIssue(await starredGraph(), { issue: 7, marked: true }));
    expect(begun).toMatchObject({ workflow: 'star', subject: { id: '7' }, status: 'waiting' });
  });

  it('copies actor and trust from the event, whatever the plugin returns', async () => {
    const where = world();
    const g = await starredGraph();
    expect(findTriggerCalls(g, g.workflows.star, starred('mallory', false))).toEqual([
      { verb: 'start', input: {}, source: { origin: 'stars', actor: 'mallory', trusted: false } },
    ]);
    say(where, starred('mallory', false));
    const { specs, run } = services(where, []);
    expect(await run(syncIssue(g, { issue: 7, marked: true }))).toEqual([]);
    expect(specs).toEqual([]);
  });
});
