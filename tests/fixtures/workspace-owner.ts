import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect, Layer, Schema, type Scope } from 'effect';
import { definePlugin, makeHandler } from '../../src/define.ts';
import { readPlugins } from '../../src/plugin.ts';
import workspacePlugin from '../../src/plugins/workspace.ts';
import gitPlugin from '../../src/plugins/git.ts';
import { OpenWorkspace, RunCommand, engine } from '../../src/requests.ts';
import { FindSubjects, ReadSubject, TrackerError, makeSubjectsLayer, type Subjects } from '../../src/subjects.ts';
import { loadGraph } from '../../src/folder.ts';
import { type Sandbox, makeSandbox } from '../../src/sandbox.ts';
import { makeRunnerCall } from '../../src/services.ts';
import { Store, fileStore } from '../../src/store.ts';
import { runSteps } from '../../src/run/steps.ts';
import { startWorkflowRun } from '../../src/run/start.ts';
import { runInstruction } from '../../src/run/instruction.ts';
import { makeWatchHost } from '../../src/run/watch.ts';
import { scanIssuesAndRunningRuns } from '../../src/run/scan.ts';
import { writeArchive } from '../../src/run/archive.ts';
import { runStoredRestart } from '../../src/run/restart.ts';
import { queueVerbCall } from '../../src/run/events.ts';
import { makePlainRunner } from './plain-runner.ts';
import { replaySession } from '../doubles/session.ts';

const run = async (root: string, owner: string, phase: string) => {
  const data = join(root, 'data');
  const task = { number: 17, title: 'Process the selected document', body: 'Keep its accepted input.', state: 'open' as const,
    author: 'operator', labels: [], url: 'https://example.com/tasks/17', events: [] };
  const tracker = phase === 'foreign-restart' ? 'other-tasks' : 'tasks';
  const source = definePlugin({ name: tracker, handles: [ReadSubject, FindSubjects], hooks: {
    'subject.read': async (_, { subject }) => {
      if (subject?.plugin !== tracker || subject.id !== '17') throw new TrackerError({ message: 'task is not owned here' });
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
  const host = { data, env: {}, tracker: { plugin: tracker } };
  const sourceLayer = makeSubjectsLayer(host.tracker, (subject, operation) => registry.openRequests('engine', host, undefined, subject, operation), request => registry.handlers.has(request._tag));
  const sandbox = Layer.unwrap(Effect.map(registry.runners.process!(host), runner => makeSandbox({
    openRequests: signal => registry.openRequests('engine', host, signal),
    run: makeRunnerCall((payload: typeof RunCommand.payloadSchema.Type, signal) => registry.openRequests('engine', host, signal).call(RunCommand, payload)), runner,
  })));
  const provide = <A, E>(effect: Effect.Effect<A, E, Store | Sandbox | Subjects | Scope.Scope>) => Effect.runPromise(effect.pipe(
    Effect.scoped, Effect.provide(Layer.mergeAll(fileStore(data), sandbox, sourceLayer))));
  const graph = await Effect.runPromise(loadGraph(join(root, 'graph'), [], undefined, [], undefined, registry));
  const workflow = graph.workflows.owned!;
  if (phase === 'prepare' || phase === 'accept') {
    const record = await provide(startWorkflowRun(graph, { workflow: 'owned', issue: 17 }, { startKey: 'one-start' }, { input: { text: 'Keep the accepted task.' }, files: { 'notes.txt': 'accepted attachment' } }));
    if (!record) throw new Error('start was not accepted');
    if (phase === 'accept') { console.log(JSON.stringify(record)); return; }
    await provide(runSteps(workflow, record, graph).pipe(Effect.updateService(Store, store => ({ ...store,
      put: next => Effect.andThen(store.put(next), next.workspace ? Effect.sync(() => process.exit(23)) : Effect.void),
    }))));
    throw new Error('execution did not reach the selected workspace');
  }
  const record = (await provide(Effect.flatMap(Store, store => store.listRecords()))).find(run => !run.parent);
  if (!record) throw new Error('the accepted run is missing');
  if (phase === 'archive-pending') {
    const source = { origin: 'operator', actor: 'operator', trusted: true };
    await provide(runStoredRestart(graph, { id: 'archive-pending', at: new Date().toISOString(), run: record.id, verb: 'restart', input: {}, source }, true));
    await provide(writeArchive(graph, { id: 'archive-pending', at: new Date().toISOString(), run: record.id, verb: 'archive', input: {}, source }));
    return;
  }
  if (phase === 'archive-race') {
    await provide(Effect.gen(function* () {
      yield* (yield* Store).lock(record.id, 'calls');
      return yield* writeArchive(graph, { id: 'archive-race', at: new Date().toISOString(), run: record.id, verb: 'archive', input: {}, source: { origin: 'operator', actor: 'operator', trusted: true } });
    }));
    return;
  }
  if (phase === 'input-wake') {
    const watching = makeWatchHost();
    let ready = false;
    let driven = Promise.resolve();
    await watching.serve({ name: 'owned', repo: graph.repo, data, tracker, graph, every: 60, drive: instruction => provide(runInstruction(graph, instruction)),
      poke: () => { if (ready) driven = driven.then(() => provide(scanIssuesAndRunningRuns(graph).pipe(Effect.provide(replaySession([]))))).then(() => undefined); },
    });
    ready = true;
    try {
      const requests = registry.openRequests(tracker, host);
      const accepted = await requests.call(engine.inputRun, { instance: 'owned', id: record.id, key: 'one-input', text: 'Keep this source input.' });
      await driven;
      console.log(JSON.stringify(await requests.call(engine.readInput, { instance: 'owned', id: record.id, call: accepted.id })));
    } finally { await watching.stop(); }
    return;
  }
  if (phase === 'recover') {
    await provide(scanIssuesAndRunningRuns(graph).pipe(Effect.provide(replaySession([]))));
    let lists = 0;
    await provide(scanIssuesAndRunningRuns(graph).pipe(Effect.provide(replaySession([])), Effect.updateService(Store, store => ({ ...store,
      list: filter => Effect.andThen(Effect.sync(() => lists++), store.list(filter)),
      listRecords: filter => Effect.andThen(Effect.sync(() => lists++), store.listRecords(filter)),
    }))));
    console.log(JSON.stringify({ lists }));
    return;
  }
  if (phase === 'restart' || phase === 'restart-crash' || phase === 'foreign-restart' || phase === 'restart-parent-crash') {
    const watching = makeWatchHost();
    await watching.serve({ name: 'owned', repo: graph.repo, data, tracker, graph, every: 60,
      drive: instruction => provide(runInstruction(graph, instruction).pipe(Effect.updateService(Store, store => ({ ...store,
        put: next => Effect.andThen(store.put(next), phase === 'restart-crash' && next.parent && next.pendingStart ? Effect.sync(() => process.exit(24)) : phase === 'restart-parent-crash' && next.id === record.id && next.status === 'stopped' && next.restarted ? Effect.sync(() => process.exit(25)) : Effect.void),
      })))),
    });
    try {
      const child = await registry.openRequests(tracker, host).call(engine.restartRun, { instance: 'owned', id: record.id, key: 'one-restart' });
      console.log(JSON.stringify(child));
    } finally { await watching.stop(); }
    return;
  }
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
  process.exit(0);
}
