import { Effect } from 'effect';
import { Sandbox } from '../../sandbox.ts';
import { Store } from '../../store.ts';
import { findSubjects, readContext, readSubject } from '../../subjects.ts';
import { type Workflow, formatParagraphs } from '../../workflow.ts';
import type { Run } from '../../types.ts';
import { formatSettled } from '../start.ts';
import { readEarlierBranch } from './branch.ts';

const findFreeBranch = (named: string) =>
  Effect.gen(function* () {
    const runs = yield* (yield* Store).list();
    const sandbox = yield* Sandbox;
    for (let n = 2; ; n++) {
      const branch = `${named}-${n}`;
      if (runs.some(r => r.checkout?.branch === branch)) continue;
      if ((yield* findSubjects({ branch })).length > 0) continue;
      if (yield* Effect.isSuccess(sandbox.readHead({ ref: branch }))) continue;
      return branch;
    }
  });

export const readOwnBranch = (w: Workflow, run: Run, named: string | undefined) =>
  Effect.gen(function* () {
    const earlier = !run.checkout && named ? yield* readEarlierBranch(w, run, named) : undefined;
    const closed = earlier?.pull?.state === 'closed' ? earlier.pull : undefined;
    const own = run.checkout?.branch ?? (closed && named ? yield* findFreeBranch(named) : earlier?.branch) ?? named;
    if (!earlier || !closed) return { own };
    const pull = yield* readSubject(closed.number);
    const feedback = formatParagraphs([
      `## The earlier attempt\n\nPull request #${pull.number} from ${earlier.branch} was closed without merging: ${pull.url}. This run starts over on a new branch from the current base. Learn from it; do not copy it blindly.`,
      earlier.before && `Its run: ${formatSettled(earlier.before)}.`,
      (yield* readContext(run.subject, { read: { issue: pull } })).context,
      run.feedback,
    ]);
    return { own, feedback };
  });
