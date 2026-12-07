import { engine, type RequestContext, type RunView, type WorkIdentity } from './sdk.ts';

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

export async function recoverAcceptedChecks(
  context: RequestContext,
  run: RunView,
  work: typeof WorkIdentity.Type,
  key: string
) {
  await context.call(engine.checkRun, { instance: run.instance, id: run.id, key, checks: ['tests'], work });
  return context.call(engine.readOperation, { instance: run.instance, id: run.id, key });
}

export async function readBudgetUsage(context: RequestContext, instance: string, after?: string) {
  const history = await context.call(engine.readUsage, { instance, ...(after ? { after } : {}) });
  const live = await context.call(engine.observeUsage, { instance, after: history.cursor });
  return { history, live };
}

export async function runFolderChecks(
  context: RequestContext,
  instance: string,
  input: { id: string; text: string; revision: string }
) {
  const run = await context.call(engine.startRun, {
    instance,
    workflow: 'repair',
    key: `${input.id}:start:${input.revision}`,
    text: input.text,
    subject: { plugin: 'folder', id: input.id },
  });
  const operation = await recoverAcceptedChecks(
    context,
    run,
    { plugin: 'folder', revision: input.revision },
    `${input.id}:checks:${input.revision}`
  );
  return { run, operation };
}
