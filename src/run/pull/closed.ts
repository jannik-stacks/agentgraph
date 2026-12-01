import { Effect } from 'effect';
import type { Rpc } from 'effect/rpc';
import { Sandbox } from '../../sandbox.ts';
import { Store } from '../../store.ts';
import { findSubjects, type PickBranch, readSubject } from '../../subjects.ts';
import { formatParagraphs } from '../../workflow.ts';
import { context } from '../../context.ts';
import type { Run } from '../../types.ts';
import { formatSettled } from '../start.ts';

const findFreeBranch = (named: string) =>
  Effect.gen(function* () {
    const runs = yield* (yield* Store).list();
    const sandbox = yield* Sandbox;
    for (let n = 2; ; n++) {
      const branch = `${named}-${n}`;
      if (runs.some(r => r.checkout?.branch === branch)) continue;
      if ((yield* findSubjects({ branch })).length > 0) continue;
      if (yield* Effect.isSuccess(sandbox.readHead(branch))) continue;
      return branch;
    }
  });

export const readOwnBranch = (run: Run, { own, fresh, closed, earlier }: Rpc.Success<typeof PickBranch>) =>
  Effect.gen(function* () {
    const branch = fresh ? yield* findFreeBranch(fresh) : own;
    if (!closed) return { own: branch };
    const pull = yield* readSubject(closed);
    const before = earlier && (yield* (yield* Store).get(earlier));
    const feedback = formatParagraphs([
      `## The earlier attempt\n\nPull request #${pull.number} from ${own} was closed without merging: ${pull.url}. This run starts over on a new branch from the current base. Learn from it; do not copy it blindly.`,
      before && `Its run: ${formatSettled(before)}.`,
      context({ issue: pull }),
      run.feedback,
    ]);
    return { own: branch, feedback };
  });
