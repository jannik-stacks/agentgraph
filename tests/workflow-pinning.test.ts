import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { loadGraph } from '../src/folder.ts';
import { readRunGraph } from '../src/run/definition.ts';
import { startWorkflowRun } from '../src/run/start.ts';
import { fileStore, Store } from '../src/store.ts';
import { Subjects } from '../src/subjects.ts';
import { transition } from '../src/workflow.ts';
import { tmp } from './kit.ts';
import { runInstruction } from '../src/run/instruction.ts';
import { services, world } from './world.ts';

const harnesses = [{ name: 'fake', package: 'fake', classify: () => undefined }];
const writeDefinition = (dir: string, step: string, instruction: string) => {
  const files = {
    'settings.yaml': '{}',
    'agents/worker.md': '---\nharness: fake\n---\nWorker instructions.',
    'skills/rules/SKILL.md': `---\ndescription: Rules\n---\n${instruction}`,
    'scripts/check.sh': `printf '%s' '${instruction}'`,
    'workflows/repair.md': `---\non: {}\nsteps:\n  ${step}: { agent: worker, skill: rules }\n  approval: { wait: human, back: ${step} }\n---\nRepair files.`,
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
};
const load = (dir: string) => Effect.runPromise(loadGraph(dir, harnesses, undefined, []));
const runWithStore = <A, E>(data: string, effect: Effect.Effect<A, E, Store | Subjects>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(fileStore(data)),
      Effect.provideService(Subjects, { tracker: { plugin: 'folder' } } as Subjects['Service'])
    )
  );

it('pins accepted routes, referenced instructions and scripts across source edits and restart', async () => {
  const source = tmp('pin-source');
  const data = tmp('pin-data');
  writeDefinition(source, 'draft', 'Original instruction.');
  const startup = await load(source);
  writeDefinition(source, 'build', 'New instruction.');
  const accepted = await runWithStore(data, startWorkflowRun(startup, { workflow: 'repair', issue: 1 }));
  const restarted = await load(source);
  rmSync(source, { recursive: true });
  const saved = await runWithStore(
    data,
    Effect.flatMap(Store, store => store.get(accepted!.id))
  );
  const oldGraph = await runWithStore(data, readRunGraph(restarted, saved!));
  const oldWorkflow = oldGraph.workflows.repair!;
  const returned = transition(
    oldWorkflow,
    { ...saved!, step: 'approval', status: 'waiting' },
    { kind: 'back', why: 'Changes.' }
  );
  const next = await runWithStore(data, startWorkflowRun(restarted, { workflow: 'repair', issue: 2 }));
  expect({
    oldSteps: oldWorkflow.steps.map(step => step.name),
    instruction: oldGraph.skills.rules?.body,
    script: readFileSync(join(oldGraph.dir, 'scripts/check.sh'), 'utf8'),
    returned: returned.step,
    newStep: next?.step,
    savedHash: saved?.definition?.hash,
    startupHash: startup.definition?.hash,
  }).toEqual({
    oldSteps: ['draft', 'approval'],
    instruction: 'Original instruction.',
    script: "printf '%s' 'Original instruction.'",
    returned: 'draft',
    newStep: 'build',
    savedHash: startup.definition?.hash,
    startupHash: startup.definition?.hash,
  });
});

it('refuses a legacy run without saved definition instead of using current sources', async () => {
  const source = tmp('pin-source');
  const data = tmp('pin-data');
  writeDefinition(source, 'draft', 'Original instruction.');
  const graph = await load(source);
  const accepted = await runWithStore(data, startWorkflowRun(graph, { workflow: 'repair', issue: 1 }));
  const { definition: _definition, ...legacy } = accepted!;
  await expect(runWithStore(data, readRunGraph(graph, legacy))).rejects.toThrow('saved workflow definition is missing');
});

it('materializes the same saved definition for concurrent readers', async () => {
  const source = tmp('pin-source');
  const data = tmp('pin-data');
  writeDefinition(source, 'draft', 'Original instruction.');
  const graph = await load(source);
  const accepted = await runWithStore(data, startWorkflowRun(graph, { workflow: 'repair', issue: 1 }));
  const results = await runWithStore(
    data,
    Effect.all([readRunGraph(graph, accepted!), readRunGraph(graph, accepted!)], { concurrency: 'unbounded' })
  );
  expect(results.map(saved => saved.definition?.hash)).toEqual([
    accepted!.definition!.hash,
    accepted!.definition!.hash,
  ]);
});

it.each([{}, { step: 'draft' }])('keeps the saved definition through the public restart command %j', async input => {
  const where = world();
  const source = tmp('pin-source');
  const writeWaiting = (step: string, instruction: string) => {
    writeDefinition(source, step, instruction);
    const path = join(source, 'workflows/repair.md');
    writeFileSync(
      path,
      readFileSync(path, 'utf8').replace(
        `${step}: { agent: worker, skill: rules }`,
        `${step}: { wait: human }\n  prepare: { agent: worker, skill: rules }`
      )
    );
  };
  writeWaiting('draft', 'Original instruction.');
  const startup = await load(source);
  const { run } = services(where, []);
  const accepted = await run(startWorkflowRun(startup, { workflow: 'repair', issue: 7 }));
  writeWaiting('build', 'New instruction.');
  const restarted = await load(source);
  await run(
    runInstruction(restarted, {
      id: 'restart-saved-definition',
      at: '2099-01-01T00:00:00.000Z',
      verb: 'restart',
      run: accepted!.id,
      issue: 7,
      input,
      source: { origin: 'folder', actor: 'operator', trusted: true },
    })
  );
  const runs = await run(Effect.flatMap(Store, store => store.list()));
  const next = runs.find(saved => saved.id !== accepted!.id);
  expect({ step: next?.step, hash: next?.definition?.hash }).toEqual({
    step: 'draft',
    hash: accepted!.definition!.hash,
  });
});
