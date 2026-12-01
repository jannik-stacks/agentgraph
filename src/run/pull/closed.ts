import { Effect } from 'effect';
import { Sandbox } from '../../sandbox.ts';
import { Store } from '../../store.ts';
import { findSubjects, readSubject } from '../../subjects.ts';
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

export const readOwnBranch = ({ plan, checkout, feedback }: Run) =>
  Effect.gen(function* () {
    const replaces = checkout ? undefined : plan?.replaces;
    const own = replaces && plan?.branch ? yield* findFreeBranch(plan.branch) : plan?.branch;
    if (!replaces) return { own };
    const pull = yield* readSubject(replaces.pull);
    const before = replaces.run && (yield* (yield* Store).get(replaces.run));
    return {
      own,
      feedback: formatParagraphs([
        `## The earlier attempt\n\nPull request #${pull.number} from ${pull.pull?.branch} was closed without merging: ${pull.url}. This run starts over on a new branch from the current base. Learn from it; do not copy it blindly.`,
        before && `Its run: ${formatSettled(before)}.`,
        context({ issue: pull }),
        feedback,
      ]),
    };
  });
