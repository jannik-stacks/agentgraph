import { engine, type RequestContext, type RunView } from './sdk.ts';

export async function readOwnedRuns(context: RequestContext, instance: string) {
  const githubRuns = await context.call(engine.listRuns, { instance, subject: { plugin: 'github', id: '7' } });
  const folderRuns = await context.call(engine.listRuns, { instance, subject: { plugin: 'folder', id: '7' } });
  return { githubRuns, folderRuns };
}

export async function startChild(context: RequestContext, parent: RunView) {
  return context.call(engine.startRun, {
    instance: parent.instance,
    workflow: 'repair',
    key: `${parent.id}:repair`,
    text: 'Resolve the waiting parent task.',
    parent: parent.id,
    ...(parent.subject ? { subject: parent.subject } : {}),
  });
}

export async function restartPinnedRun(context: RequestContext, run: RunView) {
  return context.call(engine.restartRun, { instance: run.instance, id: run.id, key: `${run.id}:restart` });
}

export async function adoptReviewedDefinition(context: RequestContext, run: RunView, hash: string) {
  return context.call(engine.restartRun, {
    instance: run.instance,
    id: run.id,
    key: `${run.id}:restart:${hash}`,
    definition: hash,
  });
}
