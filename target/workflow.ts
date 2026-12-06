import { engine } from './requests.ts';
import type { RequestContext, Workflow } from './types.ts';

export const repair = {
  name: 'repair',
  steps: {
    fix: { does: { agent: 'builder' }, checks: ['tests'], tries: 2 },
    review: { needs: ['fix'], does: { ask: 'Which change should the release note mention?' } },
    note: { needs: ['review'], does: { agent: 'writer' }, checks: ['readable'] },
  },
  checks: { tests: { run: ['npm', 'test'] }, readable: { judge: 'editor' } },
  endChecks: ['tests'],
} satisfies Workflow;

export const answerReview = (ctx: RequestContext, instance: string, id: string, key: string, text: string) =>
  ctx.call(engine.tellRun, { instance, id, key, text });
