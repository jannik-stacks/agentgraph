import { Effect } from 'effect';
import type { Issue } from '../../event.ts';
import { Sandbox } from '../../sandbox.ts';
import { Store } from '../../store.ts';
import { Tracker } from '../../tracker.ts';
import type { Workflow } from '../../workflow.ts';
import { context, formatParagraphs } from '../../context.ts';
import type { Run } from '../../types.ts';
import { formatSettled } from '../start.ts';
import { readEarlierBranch } from './branch.ts';

const findFreeBranch = (named: string) =>
  Effect.gen(function* () {
    const runs = yield* (yield* Store).list();
    const tracker = yield* Tracker;
    const sandbox = yield* Sandbox;
    for (let n = 2; ; n++) {
      const branch = `${named}-${n}`;
      if (runs.some(r => r.checkout?.branch === branch)) continue;
      if ((yield* tracker.issues({ branch })).length > 0) continue;
      if (yield* Effect.isSuccess(sandbox.readHead(branch))) continue;
      return branch;
    }
  });

const formatClosedAttempt = (
  earlier: Effect.Success<ReturnType<typeof readEarlierBranch>> & { pull: Issue },
  feedback?: string
) =>
  Effect.gen(function* () {
    const pull = yield* (yield* Tracker).issue(earlier.pull.number);
    return formatParagraphs([
      `## The earlier attempt\n\nPull request #${pull.number} from ${earlier.branch} was closed without merging: ${pull.url}. This run starts over on a new branch from the current base. Learn from it; do not copy it blindly.`,
      earlier.before && `Its run: ${formatSettled(earlier.before)}.`,
      context({ issue: pull }),
      feedback,
    ]);
  });

export const readOwnBranch = (w: Workflow, run: Run, named: string | undefined) =>
  Effect.gen(function* () {
    const earlier = !run.checkout && named ? yield* readEarlierBranch(w, run, named) : undefined;
    const closed = earlier?.pull?.state === 'closed' ? { ...earlier, pull: earlier.pull } : undefined;
    const own = run.checkout?.branch ?? (closed && named ? yield* findFreeBranch(named) : earlier?.branch) ?? named;
    return { own, ...(closed && { feedback: yield* formatClosedAttempt(closed, run.feedback) }) };
  });
