import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect, Layer, Schema } from 'effect';
import { definePlugin, makeHandler } from '../../src/define.ts';
import { readPlugins } from '../../src/plugin.ts';
import workspacePlugin from '../../src/plugins/workspace.ts';
import gitPlugin from '../../src/plugins/git.ts';
import { OpenWorkspace, RunCommand } from '../../src/requests.ts';
import { FindSubjects, ReadSubject, TrackerError, makeSubjectsLayer, type Subjects } from '../../src/subjects.ts';
import { loadGraph } from '../../src/folder.ts';
import { type Sandbox, makeSandbox } from '../../src/sandbox.ts';
import { Store, fileStore } from '../../src/store.ts';
import { runSteps } from '../../src/run/steps.ts';
import { startWorkflowRun } from '../../src/run/start.ts';
import { queueVerbCall } from '../../src/run/events.ts';
import { makePlainRunner } from './plain-runner.ts';

const run = async (root: string, owner: string, phase: string) => {
  const data = join(root, 'data');
  const task = { number: 17, title: 'Process the selected document', body: 'Keep its accepted input.', state: 'open' as const,
    author: 'operator', labels: [], url: 'https://example.com/tasks/17', events: [] };
  const source = definePlugin({ name: 'tasks', handles: [ReadSubject, FindSubjects], hooks: {
    'subject.read': async (_, { subject }) => {
      if (subject?.plugin !== 'tasks' || subject.id !== '17') throw new TrackerError({ message: 'task is not owned here' });
      return task;
    },
    'subjects.find': async () => [task],
    'status.changed': async ({ run }, { files }) => {
      if (run.subject?.plugin === 'tasks') await files.write('status.json', JSON.stringify({ id: run.id, subject: run.subject, status: run.status, step: run.step }));
    },
  } });
  const opener = { ...workspacePlugin, name: owner, handles: { ...workspacePlugin.handles,
    ...makeHandler(OpenWorkspace, async (input, host) => {
      const work = Schema.decodeUnknownSync(OpenWorkspace.successSchema)(await workspacePlugin.handles![OpenWorkspace._tag]!.hook(input, host));
      const receipt = join(work.input, 'selection.json');
      if (!existsSync(receipt)) {
        const selected = { revision: owner === 'versions' ? 'change-set:7@draft' : 'document:accepted', text: readFileSync(join(root, 'document.txt'), 'utf8') };
        writeFileSync(receipt, JSON.stringify(selected));
        writeFileSync(join(work.dir, 'input.txt'), selected.text);
        writeFileSync(join(work.dir, '.selected-version'), selected.revision);
      }
      return work;
    }),
  } };
  const runnerPlugin = makePlainRunner();
  const registry = await readPlugins([source, gitPlugin, opener, runnerPlugin], undefined, { data, picks: { 'command.run': 'process' } });
  const host = { data, env: {}, tracker: { plugin: 'tasks' } };
  const sourceLayer = makeSubjectsLayer(host.tracker, (subject, operation) => registry.openRequests('engine', host, undefined, subject, operation), request => registry.handlers.has(request._tag));
  const sandbox = Layer.unwrap(Effect.map(registry.runners.process!(host), runner => makeSandbox({
    openRequests: signal => registry.openRequests('engine', host, signal),
    run: (payload, signal) => registry.openRequests('engine', host, signal).call(RunCommand, payload), runner,
  })));
  const provide = <A, E>(effect: Effect.Effect<A, E, Store | Sandbox | Subjects>) => Effect.runPromise(effect.pipe(
    Effect.scoped, Effect.provide(Layer.mergeAll(fileStore(data), sandbox, sourceLayer))));
  const graph = await Effect.runPromise(loadGraph(join(root, 'graph'), [], undefined, [], undefined, registry));
  const workflow = graph.workflows.owned!;
  if (phase === 'prepare') {
    const record = await provide(startWorkflowRun(graph, { workflow: 'owned', issue: 17 }, { startKey: 'one-start' }));
    if (!record) throw new Error('start was not accepted');
    await provide(runSteps(workflow, record, graph).pipe(Effect.updateService(Store, store => ({ ...store,
      put: next => Effect.andThen(store.put(next), next.workspace ? Effect.sync(() => process.exit(23)) : Effect.void),
    }))));
    throw new Error('execution did not reach the selected workspace');
  }
  const [record] = await provide(Effect.flatMap(Store, store => store.listRecords()));
  if (!record) throw new Error('the accepted run is missing');
  if (phase === 'finish') await provide(queueVerbCall(record, {
    id: 'one-move', at: new Date().toISOString(), run: record.id, verb: 'move', input: { move: 'pass' },
    source: { origin: 'operator', actor: 'operator', trusted: true },
  }));
  const result = await provide(runSteps(workflow, record, graph));
  console.log(JSON.stringify(result.run));
};

if (process.argv[1] === import.meta.filename) {
  const [root, owner, phase] = process.argv.slice(2);
  if (!root || !owner || !phase) throw new Error('workspace owner fixture needs root, owner and phase');
  await run(root, owner, phase);
}
